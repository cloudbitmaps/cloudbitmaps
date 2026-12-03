import { publishGeneration } from '../helpers/publish';
vi.mock('@/core/crbm/reader', async (original) =>
  (await import('../helpers/chunks-not-kept')).withoutKeptChunks(await original()),
);

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudRoaring } from '@/index';
import { CrbmStorageChunkSource } from '@/core/crbm-storage-source';
import { storeCodec } from '../helpers/store-codec';
import type { SegmentRef } from '@/index';
import type { GenKey } from '@cloudbitmaps/core/driver-kit';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { LocalFsStorageDriver } from '@/drivers/localfs/storage';
import { MemoryRegistryDriver } from '@/drivers/memory';

const SEG: SegmentRef = { segment: 's' };

let root: string;
let n = 0;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'crbm-reg-storage-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
const freshStorage = (): LocalFsStorageDriver => new LocalFsStorageDriver(join(root, `d${n++}`));
const count = (source: CrbmStorageChunkSource): Promise<number> =>
  new CloudRoaring({ storage: source }).segment('s').count();

describe('registry-aware CrbmStorageChunkSource', () => {
  it('resolves currentGen via the registry (no list-scan) and bulk-load publishes it', async () => {
    const storage = freshStorage();
    const registry = new MemoryRegistryDriver();
    // bulk-load gen 0 AND publish it to the registry in one call.
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation: 0 }, [1, 2, 3], { registry });

    expect((await registry.get(SEG))!.currentGen).toBe(0);
    const source = new CrbmStorageChunkSource(storage, { registry });
    expect(await count(source)).toBe(3);
  });

  it('a registry-aware source returns empty when there is no registry row', async () => {
    const storage = freshStorage();
    // A generation exists on disk, but the registry has no row → registry-aware source reads it as empty
    // (the registry is authoritative; nothing has published a currentGen).
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation: 0 }, [1, 2, 3]); // no registry passed
    const source = new CrbmStorageChunkSource(storage, { registry: new MemoryRegistryDriver() });
    expect(await count(source)).toBe(0);
  });

  it('falls back to the list-scan when no registry is provided', async () => {
    const storage = freshStorage();
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation: 0 }, [1, 2, 3]);
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation: 1 }, [1, 2, 3, 4, 5]);
    const source = new CrbmStorageChunkSource(storage); // no registry → max-generation list-scan
    expect(await count(source)).toBe(5); // highest generation
  });

  it('serves the registry-pinned generation even if a higher one exists on disk', async () => {
    const storage = freshStorage();
    const registry = new MemoryRegistryDriver();
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation: 0 }, [1, 2, 3], { registry });
    // Write a newer generation on disk but DON'T publish it — registry-aware reads stay on gen 0.
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation: 1 }, [1, 2, 3, 4, 5]);
    expect(await count(new CrbmStorageChunkSource(storage, { registry }))).toBe(3); // reads published gen 0
    // Now publish gen 1; a FRESH source picks it up (no clock, so nothing refreshes an old one on a timer).
    await publishGeneration(registry, { ...SEG, generation: 1 }, { storage });
    expect(await count(new CrbmStorageChunkSource(storage, { registry }))).toBe(5);
  });

  it('publishGeneration is forward-only (a stale publish never regresses currentGen)', async () => {
    const registry = new MemoryRegistryDriver();
    const gen = (g: number): GenKey => ({ ...SEG, generation: g });
    await publishGeneration(registry, gen(2));
    expect((await registry.get(SEG))!.currentGen).toBe(2);
    await publishGeneration(registry, gen(1)); // older — must be a no-op
    expect((await registry.get(SEG))!.currentGen).toBe(2);

    // Equal re-publish is a TRUE no-op — no write occurs (token unchanged), guarding the `>=` boundary.
    const before = (await registry.get(SEG))!.token;
    await publishGeneration(registry, gen(2));
    expect((await registry.get(SEG))!.token).toBe(before);

    await publishGeneration(registry, gen(5)); // newer — advances
    expect((await registry.get(SEG))!.currentGen).toBe(5);
  });

  it('coalesces a concurrent burst at the TTL boundary into ONE registry re-resolve', async () => {
    // The in-flight refresh is installed **synchronously**, before any await, so every reader that arrives in
    // the window past the TTL shares the one re-resolve instead of each issuing its own registry read. On a cache
    // segment that difference is the whole cost of the refresh: N concurrent reads at the boundary become one
    // strong read, not N.
    //
    // The observable answers are identical either way, so a refactor that awaited before installing the promise
    // is visible only to a count of registry reads, and this test is that count.
    const storage = freshStorage();
    const base = new MemoryRegistryDriver();
    let gets = 0;
    const registry = {
      capabilities: () => base.capabilities(),
      get: (ref: SegmentRef) => {
        gets += 1;
        return base.get(ref);
      },
      create: base.create.bind(base),
      compareAndSwap: base.compareAndSwap.bind(base),
      list: base.list.bind(base),
      delete: base.delete.bind(base),
    };
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation: 0 }, [1, 2, 3], { registry: base });

    let t = 1_000;
    const source = new CrbmStorageChunkSource(storage, {
      registry,
      currentGenTtlMs: 10,
      clock: { now: () => t },
    });
    await source.currentGeneration(SEG); // prime the snapshot
    const primed = gets;

    t += 50; // past the TTL: the next read must refresh
    const burst = await Promise.all(Array.from({ length: 8 }, () => source.currentGeneration(SEG)));

    expect(burst).toEqual(Array.from({ length: 8 }, () => 0)); // every reader got the right answer…
    expect(gets - primed).toBe(1); // …from a single registry read, not eight
  });

  it('self-heals when GC sweeps the exact generation a live read resolved, mid-read (no torn read)', async () => {
    const storage = freshStorage();
    const registry = new MemoryRegistryDriver();
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation: 0 }, [1, 2], { registry });

    // A long-lived source keeps gen 0, resolved on its first read: with no clock it has no timed refresh.
    const source = new CrbmStorageChunkSource(storage, { registry });
    const first = await source.getChunk({ segment: 's', chunkKey: 0 });
    expect(storeCodec.safeDeserialize(first!, 1 << 20).toArray()).toEqual([1, 2]);

    // A load commits gen 1 and GC sweeps gen 0 — the exact object this source still points at.
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation: 1 }, [1, 2, 3], { registry });
    await storage.delete({ ...SEG, generation: 0 });

    // The next read against the (now-vanished) pinned gen 0 must NOT throw: it re-resolves to gen 1.
    const healed = await source.getChunk({ segment: 's', chunkKey: 0 });
    expect(storeCodec.safeDeserialize(healed!, 1 << 20).toArray()).toEqual([1, 2, 3]);
    expect((await source.listChunkKeys({ segment: 's' })).sort((a, b) => a - b)).toEqual([0]);
  });
});
