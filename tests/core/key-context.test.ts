import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CrbmStorageChunkSource } from '@/core/crbm-storage-source';
import { runConsistencyCheck } from '@/core/consistency';
import type { Aead, IKeystore, KeyContext, WrappedDek } from '@/core/crypto';
import { eraseIdFromSegment } from '@/core/erase-id';
import { judgeLoad, loadSegment } from '@/core/load';
import type { SegmentRef } from '@/core/ports';
import { listGenerations, rollbackSegment } from '@/core/rollback';
import { InProcessKeystore } from '@/drivers/crypto';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { collect } from '../helpers/chunk-stream';
import { testEntropy } from '../helpers/entropy';
import { storeCodec } from '../helpers/store-codec';

/**
 * Every call a keystore is asked for a key carries the context of the segment the key is for: its namespace and its
 * name, and nothing else (a generation is not part of what a key is for).
 */
class SpyKeystore implements IKeystore {
  readonly created: KeyContext[] = [];
  readonly opened: KeyContext[] = [];
  private readonly inner = new InProcessKeystore({
    keys: { A: randomBytes(32) },
    activeKeyId: 'A',
  });
  createDek(ctx: KeyContext): Promise<{ wrapped: WrappedDek[]; aead: Aead }> {
    this.created.push(ctx);
    return this.inner.createDek(ctx);
  }
  openDek(wrapped: readonly WrappedDek[], ctx: KeyContext): Promise<Aead> {
    this.opened.push(ctx);
    return this.inner.openDek(wrapped, ctx);
  }
  reset(): void {
    this.created.length = 0;
    this.opened.length = 0;
  }
}

function world() {
  const storage = new MemoryStorageDriver();
  const registry = new MemoryRegistryDriver();
  const keystore = new SpyKeystore();
  const deps = { storage, registry, entropy: testEntropy, codec: storeCodec, keystore };
  return { storage, registry, keystore, deps };
}

/** Every context asked for is `ref`'s segment, with no other key: no chunk key, and no namespace key when it has none. */
const only = (contexts: KeyContext[], ref: SegmentRef): void => {
  expect(contexts.length).toBeGreaterThan(0);
  for (const ctx of contexts) {
    expect(ctx).toEqual(ref);
    expect(Object.keys(ctx).sort()).toEqual(Object.keys(ref).sort());
  }
};

describe.each([
  ['in a namespace', { namespace: 'ns', segment: 'seg' }],
  ['with no namespace', { segment: 'seg' }],
] as const)('the keystore is asked with the segment it is for, %s', (_where, REF: SegmentRef) => {
  it('a first load creates the key for the segment', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps);
    only(w.keystore.created, REF);
  });

  it('a later load opens the key for the segment', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps);
    w.keystore.reset();
    await loadSegment(REF, [1, 2, 3], w.deps);
    only(w.keystore.opened, REF);
  });

  it('a bulk load into a new and then an existing segment', async () => {
    const w = world();
    await bulkLoadCrbmGeneration(w.storage, { ...REF, generation: 0 }, [1, 2], {
      registry: w.registry,
      keystore: w.keystore,
    });
    only(w.keystore.created, REF);
    w.keystore.reset();
    await bulkLoadCrbmGeneration(w.storage, { ...REF, generation: 1 }, [1, 2, 3], {
      registry: w.registry,
      keystore: w.keystore,
    });
    only(w.keystore.opened, REF);
  });

  it('a read opens the key for the segment', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps);
    w.keystore.reset();
    const source = new CrbmStorageChunkSource(w.storage, {
      registry: w.registry,
      keystore: w.keystore,
    });
    await collect(source.getChunks!(REF, [0], { concurrency: 1 }));
    only(w.keystore.opened, REF);
  });

  it('a rollback opens the key for the segment', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps, { keep: 5 });
    await loadSegment(REF, [1, 2, 3], w.deps, { keep: 5 });
    w.keystore.reset();
    await rollbackSegment(REF, 0, w.deps);
    only(w.keystore.opened, REF);
  });

  it('a consistency check opens the key for the segment', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps);
    w.keystore.reset();
    await runConsistencyCheck(
      { storage: w.storage, registry: w.registry, keystore: w.keystore },
      { summaries: true },
    );
    only(w.keystore.opened, REF);
  });

  it('an erasure opens the key for the segment', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps);
    w.keystore.reset();
    await eraseIdFromSegment(REF, 1, w.deps);
    only(w.keystore.opened, REF);
  });

  it('a judgement of a load opens the key for the segment', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps);
    w.keystore.reset();
    await judgeLoad(REF, 3, w.deps);
    only(w.keystore.opened, REF);
  });

  it('a listing of the generations opens the key for the segment', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps); // an encrypted load seals the row's summary
    w.keystore.reset();
    await listGenerations(REF, w.deps);
    only(w.keystore.opened, REF);
  });

  it('a read of one chunk opens the key for the segment alone, not the chunk ref it was given', async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps);
    w.keystore.reset();
    const source = new CrbmStorageChunkSource(w.storage, {
      registry: w.registry,
      keystore: w.keystore,
    });
    await source.getChunk({ ...REF, chunkKey: 0 });
    only(w.keystore.opened, REF);
  });

  it("a read of one chunk at a generation, a pin's read, opens the key for the segment alone", async () => {
    const w = world();
    await loadSegment(REF, [1, 2], w.deps);
    w.keystore.reset();
    const source = new CrbmStorageChunkSource(w.storage, {
      registry: w.registry,
      keystore: w.keystore,
    });
    await source.getChunkAt({ ...REF, chunkKey: 0 }, 0);
    only(w.keystore.opened, REF);
  });
});
