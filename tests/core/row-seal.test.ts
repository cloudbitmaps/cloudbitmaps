import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CrbmStorageChunkSource } from '@/core/crbm-storage-source';
import { runConsistencyCheck } from '@/core/consistency';
import type { Aead, IKeystore, KeyContext, WrappedDek } from '@/core/crypto';
import { eraseIdFromSegment } from '@/core/erase-id';
import { dropSegment, destroySegment } from '@/core/erasure';
import { IntegrityError, UnsupportedError, ValidationError } from '@/core/errors';
import { takeLease } from '@/core/leases';
import { judgeLoad, loadSegment } from '@/core/load';
import type { IRegistryDriver, NewRegistryRecord, RegistryRecord, SegmentRef } from '@/core/ports';
import { MIN_EXPIRES_AT_MS, setSegmentRetention } from '@/core/retention';
import { retireExpired } from '@/core/retention-sweep';
import { listGenerations, rollbackSegment } from '@/core/rollback';
import { InProcessKeystore } from '@/drivers/crypto';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { collect } from '../helpers/chunk-stream';
import { testEntropy } from '../helpers/entropy';
import { storeCodec } from '../helpers/store-codec';
import { recordedWaits } from '../helpers/unanswered-registry';

/**
 * A row's `sealVersion` marks wrappings this build minted: set by the write that mints them and by no other, and an
 * encrypted row without it (one an earlier release wrote) is refused wherever a key is unwrapped or an encrypted
 * object is opened, while the operations that unwrap nothing still work on it.
 */

const REF: SegmentRef = { namespace: 'ns', segment: 'seg' };
const KEK = randomBytes(32);

/** Counts the keys a keystore is asked to open, so a test can show a refusal came before any unwrap. */
class SpyKeystore implements IKeystore {
  opened = 0;
  private readonly inner: InProcessKeystore;
  constructor(storeId?: string) {
    this.inner = new InProcessKeystore({ keys: { A: KEK }, activeKeyId: 'A', storeId });
  }
  createDek(ctx: KeyContext): Promise<{ wrapped: WrappedDek[]; aead: Aead }> {
    return this.inner.createDek(ctx);
  }
  openDek(wrapped: readonly WrappedDek[], ctx: KeyContext): Promise<Aead> {
    this.opened += 1;
    return this.inner.openDek(wrapped, ctx);
  }
}

const NOW = MIN_EXPIRES_AT_MS + 1000;

function world(options: { old?: boolean } = {}) {
  const storage = new MemoryStorageDriver();
  let registry = new MemoryRegistryDriver({ now: () => NOW });
  const keystore = new SpyKeystore();
  const waits = recordedWaits();
  const deps = {
    storage,
    registry: registry as IRegistryDriver,
    entropy: testEntropy,
    codec: storeCodec,
    keystore,
    clock: waits.clock,
    rng: waits.rng,
  };
  const w = {
    storage,
    get registry(): MemoryRegistryDriver {
      return registry;
    },
    keystore,
    deps,
    old: options.old === true,
    /** The row as an earlier release left it: the same wrappings, with no marker. */
    async makeOld(): Promise<void> {
      const row = (await registry.get(REF))!;
      registry = new MemoryRegistryDriver({ now: () => NOW });
      deps.registry = registry;
      await registry.create(REF, {
        currentGen: row.currentGen,
        wrappedDeks: row.wrappedDeks,
        summary: row.summary,
        knownGens: row.knownGens,
      });
    },
  };
  return w;
}

/** A segment of two generations written through `w.writer`. */
async function seed(w: ReturnType<typeof world>): Promise<void> {
  for (const [generation, ids] of [
    [0, [1, 2]],
    [1, [1, 2, 3]],
  ] as const) {
    await bulkLoadCrbmGeneration(w.storage, { ...REF, generation }, [...ids], {
      registry: w.registry,
      keystore: w.keystore,
    });
  }
  if (w.old) await w.makeOld();
}

const rowOf = async (w: ReturnType<typeof world>): Promise<RegistryRecord> =>
  (await w.registry.get(REF))!;

const refusesAsOld = async (call: () => Promise<unknown>): Promise<void> => {
  await expect(call()).rejects.toBeInstanceOf(UnsupportedError);
  await expect(call()).rejects.toThrow(/segment "seg".*earlier release/s);
  await expect(call()).rejects.toThrow(/new prefix/);
};

describe('the write that mints the wrappings sets sealVersion', () => {
  it('a first encrypted load, through the store loader and the bulk loader', async () => {
    const a = world();
    await loadSegment(REF, [1, 2], a.deps);
    expect((await rowOf(a)).sealVersion).toBe(1);
    const b = world();
    await seed(b);
    expect((await rowOf(b)).sealVersion).toBe(1);
  });

  it('a first encrypted load onto a row that exists with no generation yet (a policy recorded first)', async () => {
    const w = world();
    await setSegmentRetention(REF, w.deps, { expiresAt: NOW + 86_400_000 });
    expect((await rowOf(w)).sealVersion).toBeUndefined();
    await loadSegment(REF, [1, 2], w.deps);
    const row = await rowOf(w);
    expect(row.wrappedDeks).toBeDefined();
    expect(row.sealVersion).toBe(1);
  });

  it('a later load carries it, and never changes it', async () => {
    const w = world();
    await seed(w);
    await loadSegment(REF, [9], w.deps);
    expect((await rowOf(w)).sealVersion).toBe(1);
  });

  it('a cleartext load never sets it', async () => {
    const w = world();
    const clear = {
      storage: w.storage,
      registry: w.registry,
      entropy: testEntropy,
      codec: storeCodec,
    };
    await loadSegment(REF, [1, 2], clear);
    await loadSegment(REF, [1, 2, 3], clear);
    const row = await rowOf(w);
    expect(row.wrappedDeks).toBeUndefined();
    expect(row).not.toHaveProperty('sealVersion', 1);
    expect(row.sealVersion).toBeUndefined();
  });
});

describe('no other write adds sealVersion to an old encrypted row', () => {
  /** The row is still an old one, and this build still refuses to open its key with the clear error. */
  async function stillOld(w: ReturnType<typeof world>): Promise<void> {
    const row = await rowOf(w);
    expect(row.wrappedDeks).toBeDefined();
    expect(row.sealVersion).toBeUndefined();
    await refusesAsOld(() => judgeLoad(REF, 3, w.deps));
  }

  it('an old row is written without it by the old writer (the fixture is real)', async () => {
    const w = world({ old: true });
    await seed(w);
    await stillOld(w);
  });

  it('a retention write', async () => {
    const w = world({ old: true });
    await seed(w);
    await setSegmentRetention(REF, w.deps, { expiresAt: NOW + 86_400_000 });
    expect((await rowOf(w)).retention).toBeDefined();
    await stillOld(w);
  });

  it('a lease write', async () => {
    const w = world({ old: true });
    await seed(w);
    const taken = await takeLease(REF, w.deps, {
      holder: '0123456789abcdef',
      generation: 1,
      until: NOW + 60_000,
      row: await rowOf(w),
      current: true,
    });
    expect(taken).not.toBe('moved');
    expect((await rowOf(w)).leases).toHaveLength(1);
    await stillOld(w);
  });

  it('a plain compare-and-swap patch', async () => {
    const w = world({ old: true });
    await seed(w);
    const row = await rowOf(w);
    await w.registry.compareAndSwap(REF, row.token, { residency: { region: 'eu' } });
    expect((await rowOf(w)).residency).toEqual({ region: 'eu' });
    await stillOld(w);
  });

  it('a rollback with no key at hand is refused as an old row, and writes nothing', async () => {
    const w = world({ old: true });
    await seed(w);
    const before = await rowOf(w);
    await refusesAsOld(() =>
      rollbackSegment(REF, 0, { ...w.deps, keystore: undefined } as unknown as typeof w.deps),
    );
    await refusesAsOld(() => rollbackSegment(REF, 0, w.deps));
    expect(await rowOf(w)).toEqual(before);
    await stillOld(w);
  });

  it('the registry refuses a patch that adds it to a row that lacks it', async () => {
    const w = world({ old: true });
    await seed(w);
    const row = await rowOf(w);
    await expect(
      w.registry.compareAndSwap(REF, row.token, { sealVersion: 1 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(w.registry.compareAndSwap(REF, row.token, { sealVersion: 1 })).rejects.toThrow(
      /only with the wrappedDeks it marks/,
    );
    await stillOld(w);
  });

  it('the registry refuses a patch that changes wrappedDeks without minting', async () => {
    const w = world();
    await seed(w);
    const row = await rowOf(w);
    const other = [{ keyId: 'A', wrapped: Buffer.alloc(60, 7).toString('base64') }];
    await expect(
      w.registry.compareAndSwap(REF, row.token, { wrappedDeks: other }),
    ).rejects.toBeInstanceOf(ValidationError);
    // and a patch that does carry it still may not replace wrappings the row already holds
    await expect(
      w.registry.compareAndSwap(REF, row.token, { wrappedDeks: other, sealVersion: 1 }),
    ).rejects.toThrow(/may not replace/);
    expect((await rowOf(w)).wrappedDeks).toEqual(row.wrappedDeks);
  });

  it('a patch may carry the value the row has, and a crypto-shred clears the wrappings with no marker', async () => {
    const w = world();
    await seed(w);
    const row = await rowOf(w);
    await w.registry.compareAndSwap(REF, row.token, { sealVersion: 1, residency: { a: 1 } });
    await expect(
      w.registry.compareAndSwap(REF, (await rowOf(w)).token, { sealVersion: 2 as 1 }),
    ).rejects.toBeInstanceOf(ValidationError);
    const res = await destroySegment(REF, w.deps, { confirmSegment: 'seg' });
    expect(res).toMatchObject({ destroyed: true, cryptoShredded: true });
    const shredded = await rowOf(w);
    expect(shredded.wrappedDeks).toBeUndefined();
    expect(shredded.sealVersion).toBe(1);
  });
});

describe('an old encrypted row is refused where a key is unwrapped or an encrypted object is opened', () => {
  async function oldWorld() {
    const w = world({ old: true });
    await seed(w);
    w.keystore.opened = 0;
    return w;
  }
  const readerOf = (w: Awaited<ReturnType<typeof oldWorld>>) =>
    new CrbmStorageChunkSource(w.storage, { registry: w.registry, keystore: w.keystore });

  it('judging a load', async () => {
    const w = await oldWorld();
    await refusesAsOld(() => judgeLoad(REF, 3, w.deps));
    expect(w.keystore.opened).toBe(0);
  });

  it('a load', async () => {
    const w = await oldWorld();
    await refusesAsOld(() => loadSegment(REF, [1, 2, 3, 4], w.deps));
    expect(w.keystore.opened).toBe(0);
    expect((await rowOf(w)).currentGen).toBe(1);
  });

  it('a bulk load', async () => {
    const w = await oldWorld();
    const before = await rowOf(w);
    await refusesAsOld(() =>
      bulkLoadCrbmGeneration(w.storage, { ...REF, generation: 2 }, [5], {
        registry: w.registry,
        keystore: w.keystore,
      }),
    );
    expect(w.keystore.opened).toBe(0);
    expect(await rowOf(w)).toEqual(before);
  });

  it('a read of chunks, of one chunk, and of one chunk at a generation', async () => {
    const w = await oldWorld();
    await refusesAsOld(() => collect(readerOf(w).getChunks!(REF, [0], { concurrency: 1 })));
    await refusesAsOld(() => readerOf(w).getChunk({ ...REF, chunkKey: 0 }));
    await refusesAsOld(() => readerOf(w).getChunkAt({ ...REF, chunkKey: 0 }, 0));
    expect(w.keystore.opened).toBe(0);
  });

  it('a rollback', async () => {
    const w = await oldWorld();
    await refusesAsOld(() => rollbackSegment(REF, 0, w.deps));
    expect(w.keystore.opened).toBe(0);
  });

  it('a consistency check of the summaries reports the segment as an error naming the steps', async () => {
    const w = await oldWorld();
    const report = await runConsistencyCheck(
      { storage: w.storage, registry: w.registry, keystore: w.keystore },
      { summaries: true },
    );
    expect(JSON.stringify(report)).toMatch(/earlier release/);
    expect(w.keystore.opened).toBe(0);
  });

  it('an erasure of one id, with the two ways out', async () => {
    const w = await oldWorld();
    await expect(eraseIdFromSegment(REF, 1, w.deps)).rejects.toBeInstanceOf(UnsupportedError);
    await expect(eraseIdFromSegment(REF, 1, w.deps)).rejects.toThrow(
      /release that wrote the segment, or shred the whole segment/,
    );
    expect(w.keystore.opened).toBe(0);
  });

  it('with no keystore wired, every site gives the migration error, not a missing keystore', async () => {
    const w = await oldWorld();
    const keyless = { ...w.deps, keystore: undefined } as unknown as typeof w.deps;
    await refusesAsOld(() => judgeLoad(REF, 3, keyless));
    await refusesAsOld(() => loadSegment(REF, [1, 2, 3, 4], keyless));
    await refusesAsOld(() =>
      bulkLoadCrbmGeneration(w.storage, { ...REF, generation: 2 }, [5], { registry: w.registry }),
    );
    await refusesAsOld(() =>
      collect(
        new CrbmStorageChunkSource(w.storage, { registry: w.registry }).getChunks!(REF, [0], {
          concurrency: 1,
        }),
      ),
    );
    await refusesAsOld(() => rollbackSegment(REF, 0, keyless));
    await expect(eraseIdFromSegment(REF, 1, keyless)).rejects.toBeInstanceOf(UnsupportedError);
    await expect(eraseIdFromSegment(REF, 1, keyless)).rejects.toThrow(
      /release that wrote the segment, or shred the whole segment/,
    );
    const report = await runConsistencyCheck(
      { storage: w.storage, registry: w.registry },
      { summaries: true },
    );
    expect(JSON.stringify(report)).toMatch(/earlier release/);
    expect((await rowOf(w)).currentGen).toBe(1);
  });

  it('a listing of the generations opens no key and leaves the description out', async () => {
    const w = await oldWorld();
    const listed = await listGenerations(REF, w.deps);
    expect(listed.map((g) => g.generation)).toEqual([0, 1]);
    expect(listed.every((g) => g.cardinality === undefined)).toBe(true);
    expect(w.keystore.opened).toBe(0);
  });
});

describe('an old encrypted row still takes the operations that unwrap nothing', () => {
  async function oldWorld() {
    const w = world({ old: true });
    await seed(w);
    return w;
  }

  it('a crypto-shred', async () => {
    const w = await oldWorld();
    const res = await destroySegment(REF, w.deps, { confirmSegment: 'seg' });
    expect(res).toMatchObject({ destroyed: true, cryptoShredded: true });
    expect((await rowOf(w)).wrappedDeks).toBeUndefined();
    expect((await rowOf(w)).sealVersion).toBeUndefined();
  });

  it('a drop', async () => {
    const w = await oldWorld();
    const res = await dropSegment(REF, w.deps, { confirmSegment: 'seg' });
    expect(res.generationsRemaining).toEqual([]);
    expect((await rowOf(w)).status).toBe('destroyed');
    expect((await rowOf(w)).sealVersion).toBeUndefined();
  });

  it('a retention sweep, and the purge of the tombstone it leaves', async () => {
    const w = await oldWorld();
    const expiresAt = NOW + 86_400_000;
    await setSegmentRetention(REF, w.deps, { expiresAt });
    const swept = await retireExpired(w.deps, {
      now: expiresAt + 1,
      scan: 'fleet',
      purgeTombstones: true,
    });
    expect(swept.entries.map((e) => e.action)).toEqual(['retired']);
    expect((await rowOf(w)).status).toBe('destroyed');
    expect((await rowOf(w)).sealVersion).toBeUndefined();
    const purged = await retireExpired(w.deps, {
      now: expiresAt + 1 + 2 * 86_400_000,
      scan: 'fleet',
      purgeTombstones: true,
    });
    expect(purged.entries.map((e) => e.action)).toEqual(['purged-tombstone']);
    expect(await w.registry.get(REF)).toBeNull();
    await loadSegment(REF, [7], w.deps);
    const reborn = await rowOf(w);
    expect(reborn.sealVersion).toBe(1);
    expect(reborn.wrappedDeks).toHaveLength(1);
  });
});

describe('a wrapped key is bound to its store', () => {
  it('a segment copied, objects and row, from a store to another that shares its key-encryption key', async () => {
    const storage = new MemoryStorageDriver();
    const registryA = new MemoryRegistryDriver({ now: () => NOW });
    const registryB = new MemoryRegistryDriver({ now: () => NOW });
    const keystoreA = new SpyKeystore('store-a');
    const keystoreB = new SpyKeystore('store-b');
    await loadSegment(REF, [1, 2], {
      storage,
      registry: registryA,
      entropy: testEntropy,
      codec: storeCodec,
      keystore: keystoreA,
    });
    const row = (await registryA.get(REF))!;
    const copy: NewRegistryRecord = {
      currentGen: row.currentGen,
      wrappedDeks: row.wrappedDeks,
      sealVersion: row.sealVersion,
      summary: row.summary,
      knownGens: row.knownGens,
    };
    await registryB.create(REF, copy);
    const readIn = (registry: IRegistryDriver, keystore: IKeystore) =>
      collect(
        new CrbmStorageChunkSource(storage, { registry, keystore }).getChunks!(REF, [0], {
          concurrency: 1,
        }),
      );
    await expect(readIn(registryA, keystoreA)).resolves.toBeDefined();
    await expect(readIn(registryB, keystoreB)).rejects.toBeInstanceOf(IntegrityError);
    await expect(readIn(registryB, new SpyKeystore('store-a'))).resolves.toBeDefined();
  });
});
