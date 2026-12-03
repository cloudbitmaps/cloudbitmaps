import { CrbmStorageChunkSource } from '@/core/crbm-storage-source';
import type { IStorageDriver } from '@cloudbitmaps/core/driver-kit';
import { RETAINED_BYTES_PER_INDEX_ENTRY } from '@/core/crbm/reader';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';
import { OPEN_READER_BYTES } from '@/core/crbm-storage-source';
import { publishGeneration } from '../helpers/publish';
import { writeCrbm } from '../helpers/crbm-extension';

/**
 * Bounded storage-reader cache. `CrbmStorageChunkSource` keeps its opened readers (each carrying a fully-parsed
 * `.crbm` index) in a `BoundedLru` capped by `maxOpenSegments`: past the ceiling the least-recently-used segment's
 * reader is evicted, and the next read of it re-opens (one cheap tail GET, since generations are immutable). An
 * unbounded `Map` of readers would grow a long-running server's footprint with every distinct segment ever read
 * → OOM at 100K+ segments.
 */

/** Wrap a storage driver to count reader opens — `CrbmReader.open` issues exactly one `getTail` per open. */
function countingStorage(base: IStorageDriver): { storage: IStorageDriver; opens: () => number } {
  let opens = 0;
  const storage: IStorageDriver = {
    capabilities: () => base.capabilities(),
    putImmutable: (k, w) => base.putImmutable(k, w),
    getRange: (k, o, l) => base.getRange(k, o, l),
    getTail: (k, m) => {
      opens += 1;
      return base.getTail(k, m);
    },
    delete: (k, o) => base.delete(k, o),
    list: (r) => base.list(r),
  };
  return { storage, opens: () => opens };
}

async function seed(
  storage: IStorageDriver,
  registry: MemoryRegistryDriver,
  segments: string[],
): Promise<void> {
  for (const segment of segments) {
    await bulkLoadCrbmGeneration(storage, { segment, generation: 0 }, [1, 2], { registry });
  }
}

const SEGS = ['s0', 's1', 's2'];
/** What the reader cache counts for one open reader of a one-chunk segment with no metadata. */
const ONE_READER = OPEN_READER_BYTES + RETAINED_BYTES_PER_INDEX_ENTRY;

describe('CrbmStorageChunkSource — bounded reader cache', () => {
  it('evicts the LRU segment past maxOpenSegments and re-opens it on the next read', async () => {
    const registry = new MemoryRegistryDriver({ now: () => 0 });
    const { storage, opens } = countingStorage(new MemoryStorageDriver());
    await seed(storage, registry, SEGS); // bulk-load writes (putImmutable) — no reader opens yet
    expect(opens()).toBe(0);

    const source = new CrbmStorageChunkSource(storage, { registry, maxOpenSegments: 2 });
    // Read each segment once: 3 opens, but the ceiling is 2 → s0 (LRU) is evicted, cache holds {s1, s2}.
    for (const segment of SEGS) await source.listChunkKeys({ segment });
    expect(opens()).toBe(3);

    // s0 was evicted → this read re-opens it (4th open), proving the bound is enforced.
    await source.listChunkKeys({ segment: 's0' });
    expect(opens()).toBe(4);

    // s2 is still cached → no new open.
    await source.listChunkKeys({ segment: 's2' });
    expect(opens()).toBe(4);
  });

  it("with a timed refresh, the reopen after an eviction reads no row: the segment's resolution was kept", async () => {
    const base = new MemoryRegistryDriver({ now: () => 0 });
    const { storage, opens } = countingStorage(new MemoryStorageDriver());
    await seed(storage, base, SEGS);
    let rows = 0;
    const registry = new Proxy(base, {
      get(t, p, rx) {
        const value: unknown = Reflect.get(t, p, rx);
        if (p !== 'get') return typeof value === 'function' ? value.bind(t) : value;
        return (...args: Parameters<MemoryRegistryDriver['get']>) => {
          rows += 1;
          return t.get(...args);
        };
      },
    });
    const source = new CrbmStorageChunkSource(storage, {
      registry,
      clock: { now: () => 0 },
      currentGenTtlMs: 2_000,
      maxOpenSegments: 2,
    });
    for (const segment of SEGS) await source.listChunkKeys({ segment });
    expect({ opens: opens(), rows }).toEqual({ opens: 3, rows: 3 });
    // s0 was evicted: the read opens it again, from the resolution kept for it, and reads no row.
    await source.listChunkKeys({ segment: 's0' });
    expect({ opens: opens(), rows }).toEqual({ opens: 4, rows: 3 });
  });

  it('bounds the resident reader set across a large fleet — memory cannot accumulate with fleet size', async () => {
    // The memory gate for the bounded-memory pillar, enforced STRUCTURALLY (deterministic,
    // no flaky RSS sampling): read a fleet FAR larger than the cache cap TWICE. Pass 1 opens each once (N opens).
    // With the cap ≪ N, every segment is evicted before we loop back, so pass 2 re-opens all N (2N total). An
    // unbounded cache (the failure this cap prevents) would keep all N readers resident → pass 2 is 0 re-opens
    // (total N) → this assertion fails. That's the catch: reader memory is bounded by the cap, not the fleet.
    const N = 200;
    const CAP = 20;
    const registry = new MemoryRegistryDriver({ now: () => 0 });
    const { storage, opens } = countingStorage(new MemoryStorageDriver());
    const fleet = Array.from({ length: N }, (_, i) => `seg${i}`);
    for (const segment of fleet) {
      await bulkLoadCrbmGeneration(storage, { segment, generation: 0 }, [1, 2], { registry });
    }
    const source = new CrbmStorageChunkSource(storage, { registry, maxOpenSegments: CAP });

    for (const segment of fleet) await source.listChunkKeys({ segment }); // pass 1: first touch of each
    expect(opens()).toBe(N);
    for (const segment of fleet) await source.listChunkKeys({ segment }); // pass 2: all evicted → all re-open
    expect(opens()).toBe(2 * N); // unbounded cache ⇒ N (0 re-opens); bounded ⇒ 2N
  });

  it('keeps all readers cached when maxOpenSegments covers the working set (no eviction, no re-open)', async () => {
    const registry = new MemoryRegistryDriver({ now: () => 0 });
    const { storage, opens } = countingStorage(new MemoryStorageDriver());
    await seed(storage, registry, SEGS);

    const source = new CrbmStorageChunkSource(storage, { registry, maxOpenSegments: 10 });
    for (const segment of SEGS) await source.listChunkKeys({ segment });
    expect(opens()).toBe(3);

    // Re-reading any segment is a cache hit — the reader (and its index) is still resident.
    await source.listChunkKeys({ segment: 's0' });
    expect(opens()).toBe(3);
  });
});

describe('CrbmStorageChunkSource — byte-bounded reader cache (second half of the bound)', () => {
  // Each seeded segment carries [1,2] → one chunk → one parsed index entry (ONE_READER counted). The COUNT bound (`maxOpenSegments`) is set generously so the BYTE bound
  // (`maxOpenIndexBytes`) is the one doing the work: this is what a count-only cache misses (1024 wide indices
  // at several MB each can pin ~GBs, blowing a small heap, while the count is nominally "in bounds"). Two
  // readers = 2 × ONE_READER.
  it('evicts the LRU reader when the parsed-index byte budget binds before the count budget', async () => {
    const registry = new MemoryRegistryDriver({ now: () => 0 });
    const { storage, opens } = countingStorage(new MemoryStorageDriver());
    await seed(storage, registry, SEGS);

    // count cap 100 (never binds); the byte cap holds exactly two one-entry indices.
    const source = new CrbmStorageChunkSource(storage, {
      registry,
      maxOpenSegments: 100,
      maxOpenIndexBytes: 2 * ONE_READER,
    });
    await source.listChunkKeys({ segment: 's0' });
    await source.listChunkKeys({ segment: 's1' }); // total = the cap — both resident
    expect(opens()).toBe(2);

    // s2 pushes the total past the cap → the LRU (s0) is evicted on byte pressure alone.
    await source.listChunkKeys({ segment: 's2' });
    expect(opens()).toBe(3);
    await source.listChunkKeys({ segment: 's0' }); // evicted → re-opens (proves the byte bound fired)
    expect(opens()).toBe(4);
    await source.listChunkKeys({ segment: 's2' }); // still resident → no new open
    expect(opens()).toBe(4);
  });

  it('counts the fixed reader weight for a pinned reader against the byte budget', async () => {
    const registry = new MemoryRegistryDriver({ now: () => 0 });
    const { storage, opens } = countingStorage(new MemoryStorageDriver());
    await seed(storage, registry, SEGS);
    const source = new CrbmStorageChunkSource(storage, {
      registry,
      maxOpenSegments: 100,
      maxOpenIndexBytes: 2 * ONE_READER,
    });
    const pins = [];
    for (const segment of SEGS) pins.push(await source.pinGeneration({ segment }));
    const before = opens();
    // Three pinned readers do not fit a budget of two: the first pin's reader was evicted and re-opens.
    await source.listChunkKeysAt({ segment: 's0' }, pins[0]!.generation, pins[0]!);
    expect(opens()).toBe(before + 1);
  });

  it('counts the metadata a reader holds against the same byte budget', async () => {
    // Two segments whose one-entry indices together fill the cap exactly, each with an extension block of metadata. A
    // reader holds its decoded metadata too, so the two cannot both stay resident: reading s0 again re-opens it.
    const registry = new MemoryRegistryDriver({ now: () => 0 });
    const memory = new MemoryStorageDriver();
    const { storage, opens } = countingStorage(memory);
    for (const segment of ['m0', 'm1']) {
      const bytes = await writeCrbm([{ chunkKey: 0, payload: Uint8Array.of(1), cardinality: 1 }], {
        generation: 0,
        metadata: { def: 'x'.repeat(100) },
      });
      const key = { segment, generation: 0 };
      await storage.putImmutable(key, async (out) => out.write(bytes));
      await publishGeneration(registry, key, { storage: memory });
    }
    const source = new CrbmStorageChunkSource(storage, {
      registry,
      maxOpenSegments: 100,
      maxOpenIndexBytes: 2 * ONE_READER,
    });
    await source.listChunkKeys({ segment: 'm0' });
    await source.listChunkKeys({ segment: 'm1' });
    await source.listChunkKeys({ segment: 'm0' });
    expect(opens()).toBe(3);
  });

  it('bounds resident index bytes across a large fleet — memory cannot accumulate with fleet size', async () => {
    // The byte-bound analogue of the count-bound scale gate: read a fleet whose aggregate index footprint far
    // exceeds the byte budget, TWICE. With the budget ≪ fleet footprint, every segment is byte-evicted before
    // we loop back, so pass 2 re-opens all N (2N total). A byte-unbounded cache keeps them resident ⇒ N.
    const N = 200;
    const CAP_BYTES = 20 * ONE_READER; // ~20 one-chunk readers resident
    const registry = new MemoryRegistryDriver({ now: () => 0 });
    const { storage, opens } = countingStorage(new MemoryStorageDriver());
    const fleet = Array.from({ length: N }, (_, i) => `seg${i}`);
    for (const segment of fleet) {
      await bulkLoadCrbmGeneration(storage, { segment, generation: 0 }, [1, 2], { registry });
    }
    const source = new CrbmStorageChunkSource(storage, {
      registry,
      maxOpenSegments: 100_000, // count never binds; bytes do
      maxOpenIndexBytes: CAP_BYTES,
    });

    for (const segment of fleet) await source.listChunkKeys({ segment });
    expect(opens()).toBe(N);
    for (const segment of fleet) await source.listChunkKeys({ segment });
    expect(opens()).toBe(2 * N); // byte-unbounded ⇒ N (0 re-opens); byte-bounded ⇒ 2N
  });
});
