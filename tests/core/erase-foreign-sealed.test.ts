import { randomBytes } from 'node:crypto';
import { RecordingAuditSink } from '@/core/audit';
import type { CodecBitmap } from '@/core/codec';
import { writeCrbmGenerationStream } from '../helpers/crbm-write';
import { crc32c } from '@/core/crbm/crc32c';
import { FOOTER, FOOTER_BYTES, FOOTER_CRC_COVERAGE } from '@/core/crbm/format';
import { aadFor, aeadSeeing } from '../helpers/aad';
import { plant } from '../helpers/crbm-extension';
import { eraseIdFromSegment } from '@/core/erase-id';
import {
  IntegrityError,
  isSealMismatchError,
  UnsupportedError,
  WriteConflictError,
} from '@/core/errors';
import { openGenerationReader } from '@/core/crbm-open';
import { loadSegment } from '@/core/load';
import type { IRegistryDriver, IStorageDriver, SegmentRef } from '@/core/ports';
import { rollbackSegment } from '@/core/rollback';
import { InProcessKeystore } from '@/drivers/crypto';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';
import { storeCodec } from '../helpers/store-codec';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { testEntropy } from '../helpers/entropy';

/**
 * On an encrypted segment, an object sealed under a key its row does not hold: a first load's that lost the race to the
 * one that published, or one that crashed before its publish, each under a key it made and never stored. No read of the
 * segment can open it, so the erasure cannot search it, and it counts as a holder, as it does on a row with no pointer:
 * it is deleted, above the pointer or below it, under the renewal of the row and a read of the row before each delete,
 * and listed in `collected`. Only a searched object that held the id makes the answer `erased: true`.
 *
 * Which objects those are is decided by the index: one whose index does not open under the row's key was never
 * sealed under it. One whose index opens under the row's key, and whose chunk then does not, is that segment's own
 * object, corrupt, and the erasure still says so with `IntegrityError`. The current generation is never deleted.
 */
const REF: SegmentRef = { segment: 's' };
const X = 9;
/** Loads keep five generations below the pointer, so a load's own collection leaves the objects these tests place. */
const KEEP = { keep: 5 };

function world() {
  const storage = new MemoryStorageDriver();
  const registry: IRegistryDriver = new MemoryRegistryDriver();
  const keystore = new InProcessKeystore({ keys: { A: randomBytes(32) }, activeKeyId: 'A' });
  const deps = { storage, registry, entropy: testEntropy, codec: storeCodec, keystore };
  return { storage, registry, keystore, deps };
}
type W = ReturnType<typeof world>;

async function generations(storage: IStorageDriver): Promise<number[]> {
  const out: number[] = [];
  for await (const k of storage.list(REF)) out.push(k.generation);
  return out.sort((a, b) => a - b);
}

/** A first load's object under a key it made and never stored: it read no row, wrote, and never published. */
async function sealedElsewhere(w: W, generation: number, ids: number[]): Promise<void> {
  await bulkLoadCrbmGeneration(w.storage, { ...REF, generation }, ids, {
    registry: new MemoryRegistryDriver(),
    keystore: w.keystore,
    publish: false,
  });
}

/** The whole object at `generation`. */
async function bytesOf(storage: IStorageDriver, generation: number): Promise<Uint8Array> {
  return (await storage.getTail({ ...REF, generation }, 1 << 30)).bytes;
}

/** Replace the object at `generation` with `change` of its bytes, as damage or a forger would. */
async function rewriteObject(
  storage: IStorageDriver,
  generation: number,
  change: (bytes: Uint8Array) => Uint8Array,
): Promise<void> {
  const changed = change(Uint8Array.from(await bytesOf(storage, generation)));
  await storage.delete({ ...REF, generation });
  await storage.putImmutable({ ...REF, generation }, async (out) => out.write(changed));
}

/** Where the footer starts, and its fields' offsets in it. */
const footerAt = (bytes: Uint8Array): number => bytes.length - FOOTER_BYTES;
const u64 = (bytes: Uint8Array, at: number): number =>
  Number(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(at, true));

/** A byte of the index flipped, its checksum left as it was. */
function flipIndexByte(bytes: Uint8Array): Uint8Array {
  bytes[u64(bytes, footerAt(bytes) + FOOTER.indexOffset)]! ^= 0x01;
  return bytes;
}

/** A byte of the footer flipped (its cardinality), its checksum left as it was. */
function flipFooterByte(bytes: Uint8Array): Uint8Array {
  bytes[footerAt(bytes) + FOOTER.totalCardinality]! ^= 0x01;
  return bytes;
}

/** A byte of the index's authentication tag flipped, the footer's checksum left as it was. */
function flipIndexTag(bytes: Uint8Array): Uint8Array {
  bytes[footerAt(bytes) + FOOTER.indexTag]! ^= 0x01;
  return bytes;
}

/** The index's checksum and the footer's computed again over what the object now holds, as a forger would. */
function rechecksummed(bytes: Uint8Array): Uint8Array {
  const at = footerAt(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const indexOffset = u64(bytes, at + FOOTER.indexOffset);
  const indexLength = u64(bytes, at + FOOTER.indexLength);
  view.setUint32(
    at + FOOTER.indexCrc32c,
    crc32c(bytes.subarray(indexOffset, indexOffset + indexLength)),
    true,
  );
  view.setUint32(
    at + FOOTER.footerCrc32c,
    crc32c(bytes.subarray(at, at + FOOTER_CRC_COVERAGE)),
    true,
  );
  return bytes;
}

/** An error that is an integrity error and not a seal mismatch: the kind a damaged object of the segment's own raises. */
const plainIntegrity = (e: unknown): boolean =>
  e instanceof IntegrityError && !isSealMismatchError(e);

/** The ids as the ascending chunks a generation is written from. */
async function* chunksOf(ids: number[]): AsyncGenerator<{ chunkKey: number; bitmap: CodecBitmap }> {
  const byChunk = new Map<number, number[]>();
  for (const id of ids) byChunk.set(id >>> 16, [...(byChunk.get(id >>> 16) ?? []), id & 0xffff]);
  for (const chunkKey of [...byChunk.keys()].sort((a, b) => a - b)) {
    yield { chunkKey, bitmap: storeCodec.fromValues(byChunk.get(chunkKey)!) };
  }
}

/** The segment's own object whose index and chunks open under the row's key and whose metadata was sealed for another generation. */
async function metadataCorruptUnderRowKey(w: W, generation: number, ids: number[]): Promise<void> {
  const row = (await w.registry.get(REF))!;
  const aead = await w.keystore.openDek(row.wrappedDeks!, REF);
  await writeCrbmGenerationStream(w.storage, { ...REF, generation }, chunksOf(ids), {
    metadata: { source: 'test' },
    crypto: {
      aead: aeadSeeing(aead, (aad, { scope }) =>
        scope === 2 ? aadFor(REF, generation + 1000, 'metadata') : aad,
      ),
      ref: REF,
      generation,
    },
  });
}

/**
 * An object sealed under the row's own key whose index opens, and whose chunks were sealed for another context, so
 * none of them opens: the segment's own object, corrupt.
 */
async function corruptUnderRowKey(w: W, generation: number, ids: number[]): Promise<void> {
  const row = (await w.registry.get(REF))!;
  const aead = await w.keystore.openDek(row.wrappedDeks!, REF);
  await writeCrbmGenerationStream(w.storage, { ...REF, generation }, chunksOf(ids), {
    crypto: {
      // The chunks are sealed for another generation than the index, which is the object's own.
      aead: aeadSeeing(aead, (aad, { scope, chunkKey }) =>
        scope === 0 ? aadFor(REF, generation + 1000, chunkKey) : aad,
      ),
      ref: REF,
      generation,
    },
  });
}

describe('an object sealed under a key the row does not hold', () => {
  it('below the pointer, with no searched holder: it alone goes, and the generation the window keeps stays', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP); // 0, kept below the pointer
    await sealedElsewhere(w, 1, [X]); // a first load that crashed, under a key of its own
    await loadSegment(REF, [1, 2, 3], w.deps, KEEP); // 2, current
    expect(await generations(w.storage)).toEqual([0, 1, 2]);
    const before = (await w.registry.get(REF))!;

    const audit = new RecordingAuditSink();
    expect(await eraseIdFromSegment(REF, 4242, w.deps, { audit })).toEqual({
      segment: 's',
      namespace: undefined,
      erased: false,
      reason: 'not-member',
      fromGeneration: 2,
      collected: [1],
    });
    expect(await generations(w.storage)).toEqual([0, 2]);
    const row = (await w.registry.get(REF))!;
    expect(row.currentGen).toBe(2);
    expect(row.pointerId).not.toBe(before.pointerId);
    // The deletion is audited, with no generation the id was found in, since none was.
    expect(audit.snapshot()).toEqual([
      { kind: 'segment.collect', segment: 's', incarnation: expect.any(String), collected: [1] },
    ]);
  });

  it('below the pointer, beside a searched holder: the collection takes it with the rest, and the id is erased', async () => {
    const w = world();
    await loadSegment(REF, [1, 2, 5], w.deps, KEEP); // 0 holds 5
    await sealedElsewhere(w, 1, [7]);
    await loadSegment(REF, [1, 2, 3], w.deps, KEEP); // 2, current, without 5
    expect(await eraseIdFromSegment(REF, 5, w.deps)).toMatchObject({
      erased: true,
      fromGeneration: 0,
      collected: [0, 1],
    });
    expect(await generations(w.storage)).toEqual([2]);
  });

  it('above the pointer: the object of a first load that lost the race goes under the fence', async () => {
    const w = world();
    await w.registry.create(REF, { currentGen: null }); // made ahead of its data
    await loadSegment(REF, [1, 2], w.deps, KEEP); // the first load that published: 0, under the key it made
    await sealedElsewhere(w, 1, [X]); // the one that lost, under the key it made
    const before = (await w.registry.get(REF))!;
    expect(await eraseIdFromSegment(REF, 4242, w.deps)).toMatchObject({
      erased: false,
      reason: 'not-member',
      fromGeneration: 0,
      collected: [1],
    });
    expect(await generations(w.storage)).toEqual([0]);
    const row = (await w.registry.get(REF))!;
    expect(row.currentGen).toBe(0);
    expect(row.pointerId).not.toBe(before.pointerId);
  });

  it('above the pointer, beside a holder: both go, and the id is erased from the one searched', async () => {
    const w = world();
    await loadSegment(REF, [1], w.deps, KEEP);
    await loadSegment(REF, [1, X], w.deps, KEEP);
    await rollbackSegment(REF, 0, w.deps); // 1, holding the id, is above the pointer
    await sealedElsewhere(w, 2, [3]);
    expect(await eraseIdFromSegment(REF, X, w.deps)).toMatchObject({
      erased: true,
      fromGeneration: 1,
      collected: [1, 2],
    });
    expect(await generations(w.storage)).toEqual([0]);
  });

  it('on a row with no pointer that holds a key: it goes as a sealed holder', async () => {
    const w = world();
    const minted = await w.keystore.createDek(REF);
    await w.registry.create(REF, {
      currentGen: null,
      wrappedDeks: minted.wrapped,
      sealVersion: 1,
    });
    await sealedElsewhere(w, 0, [X]);
    expect(await eraseIdFromSegment(REF, X, w.deps)).toEqual({
      segment: 's',
      namespace: undefined,
      erased: false,
      reason: 'no-generation',
      collected: [0],
    });
    expect(await generations(w.storage)).toEqual([]);
  });
});

describe('the last look at the bucket counts an object it cannot search', () => {
  it('one sealed elsewhere that appears during the deletes is left, and the erasure asks for a re-run', async () => {
    const w = world();
    const minted = await w.keystore.createDek(REF);
    await w.registry.create(REF, {
      currentGen: null,
      wrappedDeks: minted.wrapped,
      sealVersion: 1,
    });
    await sealedElsewhere(w, 0, [X]);
    // While the erasure deletes the object at 0, a first load of its own key writes one at 5.
    let planted = false;
    const storage = Object.create(w.storage) as IStorageDriver;
    storage.delete = async (key, options) => {
      await w.storage.delete(key, options);
      if (!planted) {
        planted = true;
        await sealedElsewhere(w, 5, [3]);
      }
    };
    await expect(eraseIdFromSegment(REF, X, { ...w.deps, storage })).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof WriteConflictError &&
        /generation 5, which cannot be searched, so may hold the id, .*re-run/.test(e.message),
    );
    expect(planted).toBe(true);
    expect(await generations(w.storage)).toEqual([5]);
  });
});

describe("an object sealed under the row's own key that does not open is corrupt, and says so", () => {
  it('above the pointer: IntegrityError, and nothing is deleted or written', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    await corruptUnderRowKey(w, 1, [X]);
    const before = (await w.registry.get(REF))!;
    await expect(eraseIdFromSegment(REF, X, w.deps)).rejects.toSatisfy(plainIntegrity);
    expect(await generations(w.storage)).toEqual([0, 1]);
    expect((await w.registry.get(REF))!.token).toBe(before.token);
  });

  it('below the pointer: IntegrityError, and nothing is deleted', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    await corruptUnderRowKey(w, 1, [X]);
    await loadSegment(REF, [1, 2, 3], w.deps, KEEP); // 2, current; 1 is below it
    await expect(eraseIdFromSegment(REF, X, w.deps)).rejects.toSatisfy(plainIntegrity);
    expect(await generations(w.storage)).toContain(1);
  });

  // Damage the segment's own object, sealed under its key, in every way its checks are there to catch: none of these
  // reaches the index's authentication, so each is corruption, reported with IntegrityError, and nothing is deleted.
  const damages: readonly [string, (bytes: Uint8Array) => Uint8Array][] = [
    ['an index byte flipped, its checksum left', flipIndexByte],
    ['a footer byte flipped, its checksum left', flipFooterByte],
    ["the index's tag flipped, the footer's checksum left", flipIndexTag],
    ['the last 10 bytes cut off', (b) => b.subarray(0, b.length - 10)],
    ['cut to half its length', (b) => b.subarray(0, Math.floor(b.length / 2))],
    ['cut to 50 bytes', (b) => b.subarray(0, 50)],
  ];
  /** Each place the erasure reads an object other than the current one, with the segment's own object at `at`. */
  const places: readonly [string, (w: W) => Promise<number>][] = [
    [
      'above the pointer',
      async (w) => {
        await loadSegment(REF, [1, 2], w.deps, KEEP);
        await loadSegment(REF, [1, 2, X], w.deps, KEEP);
        await rollbackSegment(REF, 0, w.deps);
        return 1;
      },
    ],
    [
      'below the pointer',
      async (w) => {
        await loadSegment(REF, [1, X], w.deps, KEEP);
        await loadSegment(REF, [1, 2], w.deps, KEEP);
        return 0;
      },
    ],
    [
      'on a row with no pointer that holds a key',
      async (w) => {
        const minted = await w.keystore.createDek(REF);
        await w.registry.create(REF, {
          currentGen: null,
          wrappedDeks: minted.wrapped,
          sealVersion: 1,
        });
        await bulkLoadCrbmGeneration(w.storage, { ...REF, generation: 0 }, [1, X], {
          registry: w.registry,
          keystore: w.keystore,
          publish: false,
        });
        return 0;
      },
    ],
  ];
  for (const [where, place] of places) {
    it.each(damages)(`${where}, %s: IntegrityError, and nothing is deleted`, async (_, damage) => {
      const w = world();
      const at = await place(w);
      await rewriteObject(w.storage, at, damage);
      const present = await generations(w.storage);
      const before = (await w.registry.get(REF))!;
      await expect(eraseIdFromSegment(REF, X, w.deps)).rejects.toSatisfy(plainIntegrity);
      expect(await generations(w.storage)).toEqual(present);
      expect((await w.registry.get(REF))!.token).toBe(before.token);
    });
  }

  it("an index altered with its checksums recomputed fails authentication under the row's key: it is counted sealed, and deleted", async () => {
    // What "sealed elsewhere" means is that the index does not authenticate under the row's key for this segment and
    // generation. An index someone altered and re-checksummed is indistinguishable from one sealed under another key,
    // and opens for no read either: it goes as one, and the id is not reported erased from it.
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    await loadSegment(REF, [1, 2, X], w.deps, KEEP);
    await rollbackSegment(REF, 0, w.deps); // 1, the segment's own object, is above the pointer
    await rewriteObject(w.storage, 1, (bytes) => rechecksummed(flipIndexByte(bytes)));
    expect(await eraseIdFromSegment(REF, X, w.deps)).toMatchObject({
      erased: false,
      reason: 'not-member',
      collected: [1],
    });
    expect(await generations(w.storage)).toEqual([0]);
  });

  it('the current generation is never deleted: one the row has no key for still throws', async () => {
    // A rollback with no key at hand onto a row with no record of its generations moves onto an object sealed under
    // another key. Every read of the segment then fails, and so does the erasure, which deletes nothing.
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    await sealedElsewhere(w, 1, [X]);
    await loadSegment(REF, [1, 2, 3], w.deps, KEEP); // numbers past the stray: 2
    // The row's record of its generations is gone (a registry of your own that drops the field), so a key-less rollback
    // below the pointer takes the rule for a row with no record, which checks only that the object is encrypted.
    const row = (await w.registry.get(REF))!;
    await w.registry.compareAndSwap(REF, row.token, { knownGens: undefined });
    await rollbackSegment(REF, 1, { storage: w.storage, registry: w.registry });
    expect((await w.registry.get(REF))!.currentGen).toBe(1);
    await expect(eraseIdFromSegment(REF, X, w.deps)).rejects.toSatisfy(isSealMismatchError);
    expect(await generations(w.storage)).toEqual([0, 1, 2]);
  });
});

describe('an encrypted object under a cleartext row with a pointer', () => {
  // A key is made only for a segment's first generation, onto no row or a row with no pointer and no key; a load onto a
  // cleartext row with a pointer writes cleartext, a publish that would add a key to it is refused, and a rollback
  // refuses an encrypted target on it. So an encrypted object there is a first load's that minted a key and crashed, or
  // lost the race to a cleartext first load: no reader of the row can open it.
  const plain = (w: W) => ({
    storage: w.storage,
    registry: w.registry,
    entropy: testEntropy,
    codec: storeCodec,
  });

  it('below the pointer: it is a holder the erasure cannot search, and goes', async () => {
    const w = world();
    await sealedElsewhere(w, 0, [X]); // an encrypted first load that crashed
    await loadSegment(REF, [1, 2], plain(w), KEEP); // a cleartext first load publishes 1
    expect((await w.registry.get(REF))!.wrappedDeks).toBeUndefined();
    expect(await eraseIdFromSegment(REF, 4242, w.deps)).toMatchObject({
      erased: false,
      reason: 'not-member',
      fromGeneration: 1,
      collected: [0],
    });
    expect(await generations(w.storage)).toEqual([1]);
  });

  it('above the pointer: the object of an encrypted first load that lost the race goes under the fence', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], plain(w), KEEP); // the cleartext first load that published 0
    await sealedElsewhere(w, 1, [X]); // the encrypted one that lost
    const before = (await w.registry.get(REF))!;
    expect(await eraseIdFromSegment(REF, X, plain(w))).toMatchObject({
      erased: false,
      reason: 'not-member',
      fromGeneration: 0,
      collected: [1],
    });
    expect(await generations(w.storage)).toEqual([0]);
    expect((await w.registry.get(REF))!.pointerId).not.toBe(before.pointerId);
  });

  it("the row's own cleartext object that is corrupt still throws IntegrityError, and nothing is deleted", async () => {
    const w = world();
    await loadSegment(REF, [1, X], plain(w), KEEP); // 0
    await loadSegment(REF, [1, 2], plain(w), KEEP); // 1, current
    await rewriteObject(w.storage, 0, flipIndexByte);
    await expect(eraseIdFromSegment(REF, X, plain(w))).rejects.toSatisfy(plainIntegrity);
    expect(await generations(w.storage)).toEqual([0, 1]);
  });
});

describe('the erasure deletes an object unsearched only on a seal mismatch', () => {
  /** The segment's own object at `generation`, opened with the row's key. */
  async function openWithRowKey(w: W, generation: number) {
    const row = (await w.registry.get(REF))!;
    const aead = await w.keystore.openDek(row.wrappedDeks!, REF);
    return openGenerationReader(w.storage, { ...REF, generation }, { aead, ref: REF, generation });
  }

  it("an object sealed under a foreign key at a holder's number is deleted", async () => {
    const w = world();
    await loadSegment(REF, [1, 2, X], w.deps, KEEP); // 0, holds the id
    await sealedElsewhere(w, 1, [X]); // foreign key, above the pointer
    const result = await eraseIdFromSegment(REF, X, w.deps);
    expect(result).toMatchObject({ erased: true });
    expect(result.collected).toContain(1);
  });

  it('a genuine object with one bit of its index tag flipped and the footer checksum repaired raises SealMismatchError, and is deleted unsearched', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    await loadSegment(REF, [1, 2, X], w.deps, KEEP);
    await rollbackSegment(REF, 0, w.deps); // 1 is the segment's own object, above the pointer
    await rewriteObject(w.storage, 1, (bytes) => rechecksummed(flipIndexTag(bytes)));
    const err = await openWithRowKey(w, 1).catch((e: unknown) => e);
    expect(isSealMismatchError(err)).toBe(true);
    expect(err).toBeInstanceOf(IntegrityError);
    expect((err as { reason: string }).reason).toBe('index-tag');
    expect(await eraseIdFromSegment(REF, X, w.deps)).toMatchObject({
      erased: false,
      reason: 'not-member',
      collected: [1],
    });
    expect(await generations(w.storage)).toEqual([0]);
  });

  it('a genuine object with a damaged index checksum still makes the erasure throw, and the reader raises a plain integrity error', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    await loadSegment(REF, [1, 2, X], w.deps, KEEP);
    await rollbackSegment(REF, 0, w.deps);
    await rewriteObject(w.storage, 1, flipIndexByte); // its checksum left as it was
    const err = await openWithRowKey(w, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrityError);
    expect(isSealMismatchError(err)).toBe(false);
    await expect(eraseIdFromSegment(REF, X, w.deps)).rejects.toSatisfy(plainIntegrity);
    expect(await generations(w.storage)).toEqual([0, 1]);
  });

  it('a chunk that fails after the index opened is a plain integrity error', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    await corruptUnderRowKey(w, 1, [X]); // the index opens; its chunks were sealed for another generation
    const reader = await openWithRowKey(w, 1);
    const err = await reader.getChunk(0).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrityError);
    expect(isSealMismatchError(err)).toBe(false);
  });

  it('an error other than an integrity error from the index open passes through unchanged', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    const row = (await w.registry.get(REF))!;
    const real = await w.keystore.openDek(row.wrappedDeks!, REF);
    const fault = new Error('the key service went away');
    const failing = (): never => {
      throw fault;
    };
    const aead = {
      ...real,
      seal: real.seal.bind(real),
      open: failing,
      // The key an open uses is the one derived for the object's write, so it fails as well.
      derive: (info: Uint8Array) => ({ ...real.derive(info), open: failing }),
      newWriteId: real.newWriteId.bind(real),
    };
    await expect(
      openGenerationReader(w.storage, { ...REF, generation: 0 }, { aead, ref: REF, generation: 0 }),
    ).rejects.toBe(fault);
  });

  it('an encrypted object of a newer format is refused as one: the erasure throws UnsupportedError and keeps it', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    await loadSegment(REF, [1, 2, X], w.deps, KEEP);
    await rollbackSegment(REF, 0, w.deps); // 1, the segment's own object, is above the pointer
    await rewriteObject(w.storage, 1, (bytes) => plant(bytes, { minor: 2 })); // header and checksums repaired
    await expect(eraseIdFromSegment(REF, X, w.deps)).rejects.toBeInstanceOf(UnsupportedError);
    expect(await generations(w.storage)).toEqual([0, 1]);
  });

  it("the segment's own object copied to another number does not open there: it is counted sealed, and deleted", async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP); // 0, current
    const copy = await bytesOf(w.storage, 0);
    await w.storage.putImmutable({ ...REF, generation: 1 }, async (out) => out.write(copy)); // above the pointer
    expect(isSealMismatchError(await openWithRowKey(w, 1).catch((e: unknown) => e))).toBe(true);
    expect(await eraseIdFromSegment(REF, 4242, w.deps)).toMatchObject({
      erased: false,
      reason: 'not-member',
      collected: [1],
    });
    expect(await generations(w.storage)).toEqual([0]);
  });

  it('sealed metadata that does not open after the index did is a plain integrity error: the erasure throws, and nothing is deleted', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, KEEP);
    await metadataCorruptUnderRowKey(w, 1, [X]);
    const err = await openWithRowKey(w, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrityError);
    expect(isSealMismatchError(err)).toBe(false);
    await expect(eraseIdFromSegment(REF, X, w.deps)).rejects.toSatisfy(plainIntegrity);
    expect(await generations(w.storage)).toEqual([0, 1]);
  });

  it('the brand reads across copies: an error carrying the registered symbol is recognised', () => {
    const err = Object.assign(new Error('from another copy'), { name: 'IntegrityError' });
    Object.defineProperty(err, Symbol.for('cloudbitmaps.error'), { value: true });
    Object.defineProperty(err, Symbol.for('cloudbitmaps.error.seal-mismatch'), { value: true });
    expect(isSealMismatchError(err)).toBe(true);
    expect(isSealMismatchError(new IntegrityError('plain'))).toBe(false);
  });
});
