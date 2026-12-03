import { randomBytes } from 'node:crypto';
import { CloudRoaring, InProcessKeystore, MemoryStorage } from '@/index';
import type { SegmentRef } from '@/index';
import { footerIdentityUnder } from '@/core/crbm-open';
import { compactFingerprint, fingerprintParts } from '@/core/crbm/fingerprint';
import { eraseIdFromSegment } from '@/core/erase-id';
import {
  IntegrityError,
  KeyUnavailableError,
  NotFoundError,
  SealMismatchError,
  UnsupportedError,
} from '@/core/errors';
import { usableSummary } from '@/core/summary';
import { plant } from '../helpers/crbm-extension';
import { forgeCrc } from '../helpers/crc-forge';
import { FOOTER, FOOTER_BYTES, FOOTER_CRC_COVERAGE } from '@/core/crbm/format';
import { destroySegment } from '@/core/erasure';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { storeCodec } from '../helpers/store-codec';
import { testEntropy } from '../helpers/entropy';

/**
 * What a store does with an encrypted object that is not the one its row, summary and ledger name: an object of the
 * earlier format under a row that only holds the current one, an object put back at a number taken again (with the
 * row's summary and with only the ledger), and the three-part fingerprint a store keeps.
 */
const NS = 'ns';
const A: SegmentRef = { namespace: NS, segment: 'a' };
const FIRST = [10, 20];
const SECOND = [10, 20, 30];

function world() {
  const keystore = new InProcessKeystore({ keys: { k1: randomBytes(32) }, activeKeyId: 'k1' });
  const backend = new MemoryStorage();
  const writer = new CloudRoaring({ storage: backend, retry: false, encryption: { keystore } });
  /** A store with the key, with nothing cached from the writer. */
  const reader = () =>
    new CloudRoaring({ storage: backend, retry: false, encryption: { keystore } });
  /** A store with no keystore: its rollback writes the row without a summary. */
  const keyless = () => new CloudRoaring({ storage: backend, retry: false });
  return { keystore, backend, writer, reader, keyless };
}
type W = ReturnType<typeof world>;

const bytesOf = async (w: W, generation: number): Promise<Uint8Array> =>
  Uint8Array.from((await w.backend.storage.getTail({ ...A, generation }, 1 << 30)).bytes);

async function putObject(w: W, generation: number, bytes: Uint8Array): Promise<void> {
  await w.backend.storage.delete({ ...A, generation });
  await w.backend.storage.putImmutable({ ...A, generation }, async (out) => out.write(bytes));
}

describe('an encrypted object of the earlier format under a row that only holds the current one', () => {
  it('a store read is a SealMismatchError with reason old-format, not UnsupportedError', async () => {
    const w = world();
    await w.writer.load(A, FIRST);
    await putObject(w, 0, plant(await bytesOf(w, 0), { minor: 0 }));
    const err = await w
      .reader()
      .segment('a', { namespace: NS })
      .has(10)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealMismatchError);
    expect((err as SealMismatchError).reason).toBe('old-format');
    expect(err).toBeInstanceOf(IntegrityError);
    expect(err).not.toBeInstanceOf(UnsupportedError);
  });

  it('the erasure still deletes one planted above the pointer, as an object it cannot search', async () => {
    const w = world();
    await w.writer.load(A, FIRST);
    await w.writer.load(A, SECOND);
    await w.writer.rollback(A, 0);
    await putObject(w, 1, plant(await bytesOf(w, 1), { minor: 0 }));
    const deps = {
      storage: w.backend.storage,
      registry: w.backend.registry,
      keystore: w.keystore,
      entropy: testEntropy,
      codec: storeCodec,
    };
    const result = await eraseIdFromSegment(A, 4242, deps);
    expect(result).toMatchObject({ erased: false, collected: [1] });
    const left: number[] = [];
    for await (const k of w.backend.storage.list(A)) left.push(k.generation);
    expect(left).toEqual([0]);
  });

  it('a direct open of the same object stays UnsupportedError with the export steps', async () => {
    const w = world();
    await w.writer.load(A, FIRST);
    const { CrbmReader } = await import('@/core/crbm/reader');
    const { BufferReader } = await import('@/core/blob');
    const old = plant(await bytesOf(w, 0), { minor: 0 });
    const err = await CrbmReader.open(new BufferReader(old), {
      crypto: undefined,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsupportedError);
    expect(String((err as Error).message)).toMatch(/export with the release that wrote it/);
  });
});

describe('an object put back at a number taken again', () => {
  /** Generation 1 written, then erased above the pointer, then written again with other ids. */
  async function takenAgain(w: W) {
    await w.writer.load(A, FIRST);
    await w.writer.load(A, SECOND);
    const old = await bytesOf(w, 1);
    await w.writer.rollback(A, 0);
    await w.writer.eraseSubject(30, { namespace: NS });
    expect(await w.writer.load(A, [10, 20, 99])).toMatchObject({ generation: 1, published: true });
    return old;
  }

  it('with the row’s summary: the first object is refused and its ids are never served', async () => {
    const w = world();
    const old = await takenAgain(w);
    const control = w.reader().segment('a', { namespace: NS });
    expect(await control.has(99)).toBe(true);
    await putObject(w, 1, old);
    const reader = w.reader().segment('a', { namespace: NS });
    const served = await reader.has(30).catch((e: unknown) => e);
    expect(served).not.toBe(true);
    expect(served).toBeInstanceOf(NotFoundError);
  });

  it('with the summary dropped by a keyless rollback: the ledger’s write id refuses it', async () => {
    const w = world();
    const old = await takenAgain(w);
    await w.keyless().rollback(A, 0);
    await w.keyless().rollback(A, 1);
    const row = (await w.backend.registry.get(A))!;
    expect(row.currentGen).toBe(1);
    expect(row.summary).toBeUndefined();
    const named = row.knownGens!.find((k) => k.generation === 1)!;
    expect(named.writeId).toMatch(/^[0-9a-f]{32}$/);
    await putObject(w, 1, old);
    const served = await w
      .reader()
      .segment('a', { namespace: NS })
      .has(30)
      .catch((e: unknown) => e);
    expect(served).not.toBe(true);
    expect(served).toBeInstanceOf(NotFoundError);
  });
});

describe('readFooter through the store holds an object to the generation asked for', () => {
  it('an object at another number is refused by the footer-only identity read', async () => {
    const w = world();
    await w.writer.load(A, FIRST);
    await w.writer.load(A, SECOND);
    await putObject(w, 1, await bytesOf(w, 0)); // generation 0's object under number 1
    await expect(
      footerIdentityUnder(w.backend.storage, { ...A, generation: 1 }),
    ).rejects.toBeInstanceOf(IntegrityError);
    expect(await footerIdentityUnder(w.backend.storage, { ...A, generation: 0 })).toMatchObject({
      writeId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });
});

describe('the three-part fingerprint through the store', () => {
  it('a row’s sealed summary names size, footer CRC and write id, and equal content gets different spellings', async () => {
    const w = world();
    const B: SegmentRef = { namespace: NS, segment: 'b' };
    await w.writer.load(A, FIRST);
    await w.writer.load(B, FIRST);
    const fingerprints: string[] = [];
    for (const ref of [A, B]) {
      const row = (await w.backend.registry.get(ref))!;
      const dek = await w.keystore.openDek(row.wrappedDeks!, ref);
      const summary = usableSummary(ref, row, dek)!;
      const parts = fingerprintParts(summary.fingerprint)!;
      expect(parts.writeId).toMatch(/^[0-9a-f]{32}$/);
      const { size } = await w.backend.storage.getTail({ ...ref, generation: 0 }, 1);
      expect(parts.size).toBe(size);
      const found = await footerIdentityUnder(w.backend.storage, { ...ref, generation: 0 });
      expect(found).toEqual({ footerCrc: parts.footerCrc, writeId: parts.writeId });
      fingerprints.push(summary.fingerprint);
    }
    expect(fingerprints[0]).not.toBe(fingerprints[1]);
    expect(compactFingerprint(fingerprints[0]!)).not.toBe(compactFingerprint(fingerprints[1]!));
  });
});

describe('the erasure over the objects an upgrade leaves behind', () => {
  const REF: SegmentRef = { segment: 's' };
  const keystore = () =>
    new InProcessKeystore({ keys: { k1: randomBytes(32) }, activeKeyId: 'k1' });
  const generations = async (storage: MemoryStorageDriver): Promise<number[]> => {
    const out: number[] = [];
    for await (const k of storage.list(REF)) out.push(k.generation);
    return out.sort((a, b) => a - b);
  };
  const rewrite = async (
    storage: MemoryStorageDriver,
    generation: number,
    change: (bytes: Uint8Array) => Uint8Array,
  ): Promise<void> => {
    const key = { ...REF, generation };
    const bytes = Uint8Array.from((await storage.getTail(key, 1 << 30)).bytes);
    await storage.delete(key);
    await storage.putImmutable(key, async (out) => out.write(change(bytes)));
  };

  it("a shredded old prefix, whose objects are of the earlier format, answers 'destroyed' and does not throw", async () => {
    const storage = new MemoryStorageDriver();
    const registry = new MemoryRegistryDriver();
    const ks = keystore();
    await bulkLoadCrbmGeneration(storage, { ...REF, generation: 0 }, [1, 2, 3], {
      registry,
      keystore: ks,
    });
    await destroySegment(REF, { registry }, { confirmSegment: 's' });
    await rewrite(storage, 0, (bytes) => plant(bytes, { minor: 0 }));
    const deps = { storage, registry, keystore: ks, entropy: testEntropy, codec: storeCodec };
    expect(await eraseIdFromSegment(REF, 2, deps)).toMatchObject({
      erased: false,
      reason: 'destroyed',
    });
    expect(await generations(storage)).toEqual([0]);
  });

  it('an encrypted object of the earlier format left under a cleartext row is deleted as an unsearchable holder', async () => {
    const storage = new MemoryStorageDriver();
    const registry = new MemoryRegistryDriver();
    await bulkLoadCrbmGeneration(storage, { ...REF, generation: 0 }, [1, 2, 3], { registry });
    await bulkLoadCrbmGeneration(storage, { ...REF, generation: 1 }, [9], {
      registry: new MemoryRegistryDriver(),
      keystore: keystore(),
      publish: false,
    });
    await rewrite(storage, 1, (bytes) => plant(bytes, { minor: 0 }));
    const deps = { storage, registry, entropy: testEntropy, codec: storeCodec };
    expect(await eraseIdFromSegment(REF, 4242, deps)).toMatchObject({
      erased: false,
      collected: [1],
    });
    expect(await generations(storage)).toEqual([0]);
  });
});

describe('what a replayed or forged object meets, and what a row that names nothing allows', () => {
  async function takenAgain(w: W) {
    await w.writer.load(A, FIRST);
    await w.writer.load(A, SECOND);
    const old = await bytesOf(w, 1);
    await w.writer.rollback(A, 0);
    await w.writer.eraseSubject(30, { namespace: NS });
    expect(await w.writer.load(A, [10, 20, 99])).toMatchObject({ generation: 1, published: true });
    return old;
  }

  it('limit that stays: a row with neither a summary nor a ledger entry holds a live open to no write', async () => {
    const w = world();
    const old = await takenAgain(w);
    const row = (await w.backend.registry.get(A))!;
    await w.backend.registry.compareAndSwap(A, row.token, {
      summary: undefined,
      knownGens: undefined,
    });
    await putObject(w, 1, old);
    // The first object is read as the segment's own: the key is the segment's and the number the row's. Nothing in the
    // row names the write, so it is held to nothing: the limit SECURITY.md states.
    expect(await w.reader().segment('a', { namespace: NS }).has(30)).toBe(true);
  });

  it('a rollback onto an object that reproduces the ledger checksum with another write id is refused, with the key or without it', async () => {
    const w = world();
    await w.writer.load(A, FIRST);
    await w.writer.load(A, SECOND);
    const genuine = await bytesOf(w, 0);
    const footerAt = genuine.length - FOOTER_BYTES;
    const wantCrc = new DataView(genuine.buffer, genuine.byteOffset + footerAt).getUint32(
      FOOTER.footerCrc32c,
      true,
    );
    // The write id's bytes are free CRC input: change some, solve the first four so the checksum is the genuine one's.
    const forged = Uint8Array.from(genuine);
    forged[footerAt + FOOTER.writeId + 8] = forged[footerAt + FOOTER.writeId + 8]! ^ 0xff; // another write id…
    forged.set(
      forgeCrc(forged.subarray(footerAt, footerAt + FOOTER_CRC_COVERAGE), FOOTER.writeId, wantCrc),
      footerAt,
    );
    new DataView(forged.buffer).setUint32(footerAt + FOOTER.footerCrc32c, wantCrc, true);
    expect(
      Buffer.from(forged.subarray(footerAt + FOOTER.writeId, footerAt + FOOTER.writeId + 16)),
    ).not.toEqual(
      Buffer.from(genuine.subarray(footerAt + FOOTER.writeId, footerAt + FOOTER.writeId + 16)),
    );
    await putObject(w, 0, forged);
    await expect(w.writer.rollback(A, 0)).rejects.toBeInstanceOf(IntegrityError);
    // A store holding the key opens the target and refuses it as sealed under another write; one with no key will not move
    // an encrypted segment onto a number its ledger does not vouch for, even told to allow an unknown target.
    await expect(w.writer.rollback(A, 0, { allowUnknown: true })).rejects.toBeInstanceOf(
      IntegrityError,
    );
    await expect(w.keyless().rollback(A, 0, { allowUnknown: true })).rejects.toBeInstanceOf(
      KeyUnavailableError,
    );
    expect((await w.backend.registry.get(A))!.currentGen).toBe(1);
  });

  it('two stores built on one seeded entropy source still write different write ids', async () => {
    const keystore = new InProcessKeystore({ keys: { k1: randomBytes(32) }, activeKeyId: 'k1' });
    const seeded = () => ({ entropy: (n: number) => new Uint8Array(n).fill(9) });
    const backend = new MemoryStorage();
    const a = new CloudRoaring({
      storage: backend,
      retry: false,
      encryption: { keystore },
      seams: seeded(),
    });
    const b = new CloudRoaring({
      storage: backend,
      retry: false,
      encryption: { keystore },
      seams: seeded(),
    });
    await a.load({ namespace: NS, segment: 'x' }, FIRST);
    await b.load({ namespace: NS, segment: 'y' }, FIRST);
    const ids = [] as string[];
    for (const segment of ['x', 'y']) {
      const found = await footerIdentityUnder(backend.storage, {
        namespace: NS,
        segment,
        generation: 0,
      });
      ids.push(found.writeId!);
    }
    expect(ids[0]).not.toBe(ids[1]);
  });
});
