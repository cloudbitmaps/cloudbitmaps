import { randomBytes } from 'node:crypto';
import fc from 'fast-check';
import { CloudRoaring, MemoryStorage } from '@/index';
import { InProcessKeystore } from '@/drivers/crypto';
import { KEPT_CHUNK_KEYS, KeptChunkKeys, chunkKeyUnder, segmentPrefix } from '@/core/keys';

afterEach(() => vi.restoreAllMocks());

/**
 * A warm `has` looks its chunk up under a cache key that names the chunk and the object it was read from. For an
 * encrypted object that name is long (it carries the object's write id), and spelling it again for every call cost a
 * tenth of a warm `has`. The engine keeps each spelling it has made, so a warm `has` spells nothing. What is kept is the
 * spelling and nothing else, so a kept key is the one a spelling would give now.
 */

async function collect(stream: AsyncIterable<number>): Promise<number[]> {
  const out: number[] = [];
  for await (const id of stream) out.push(id);
  return out;
}

/**
 * Every engine in the process keeps its keys in a {@link KeptChunkKeys}; this watches its `of`, and hands back the
 * instances the engine called it on, so a test reads what the engine actually holds (the stored entries, not a count).
 */
function watchKept() {
  const original = KeptChunkKeys.prototype.of;
  const calls: { chunk: number; version: string | number | undefined }[] = [];
  const spy = vi.spyOn(KeptChunkKeys.prototype, 'of').mockImplementation(function (
    this: KeptChunkKeys,
    prefix: string,
    chunk: number,
    version?: string | number,
  ) {
    calls.push({ chunk, version });
    return original.call(this, prefix, chunk, version);
  });
  return {
    calls,
    instances: () => [...new Set(spy.mock.contexts as KeptChunkKeys[])],
  };
}
const HI = 65_536;
const CHUNKS = 8;
const ids = Array.from({ length: CHUNKS }, (_, c) => c * HI + 7);

async function reader(encrypted: boolean) {
  const backend = new MemoryStorage();
  const options = {
    storage: backend,
    retry: false,
    ...(encrypted
      ? {
          encryption: {
            keystore: new InProcessKeystore({ keys: { k1: randomBytes(32) }, activeKeyId: 'k1' }),
          },
        }
      : {}),
  } as const;
  await new CloudRoaring(options).load({ segment: 's' }, ids);
  return new CloudRoaring(options).segment('s');
}

describe('KeptChunkKeys', () => {
  const prefix = segmentPrefix({ segment: 's' });

  it.each(['0:7#a.b.0123456789abcdef0123456789abcdef', 3, '4'])(
    'keeps each chunk once under a version (%s), and every key is the one chunkKeyUnder gives',
    (version) => {
      const kept = new KeptChunkKeys();
      for (let round = 0; round < 3; round++) {
        for (let chunk = 0; chunk < CHUNKS; chunk++) {
          expect(kept.of(prefix, chunk, version)).toBe(chunkKeyUnder(prefix, chunk, version));
        }
        expect(kept.size).toBe(CHUNKS);
        expect(kept.held).toBe(CHUNKS);
      }
    },
  );

  it('keeps nothing for no version, and a new version never answers an old version’s key', () => {
    const kept = new KeptChunkKeys();
    expect(kept.of(prefix, 1)).toBe(chunkKeyUnder(prefix, 1));
    expect(kept.size).toBe(0);
    const first = kept.of(prefix, 1, 'v1');
    const second = kept.of(prefix, 1, 'v2');
    expect(second).not.toBe(first);
    expect(second).toBe(chunkKeyUnder(prefix, 1, 'v2'));
    expect(kept.of(prefix, 1, 'v1')).toBe(first);
  });

  it('property: whatever the order of segments, chunks and versions, a kept key equals a freshly spelled one', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.array(
          fc.tuple(
            fc.constantFrom('p1/', 'p2/', 'p3/'),
            fc.integer({ min: 0, max: 20 }),
            fc.oneof(
              fc.constantFrom('a', 'b', '0:7#x.y.00ff'),
              fc.integer({ min: 0, max: 3 }),
              fc.constant(undefined),
            ),
          ),
          { maxLength: 200 },
        ),
        (max, calls) => {
          const kept = new KeptChunkKeys(max);
          for (const [p, chunk, version] of calls) {
            expect(kept.of(p, chunk, version)).toBe(chunkKeyUnder(p, chunk, version));
            expect(kept.size).toBeLessThanOrEqual(max);
            expect(kept.held).toBe(kept.size);
          }
        },
      ),
    );
  });

  it('serves a new load’s data after the reader moves to the new version', async () => {
    const backend = new MemoryStorage();
    const writer = new CloudRoaring({ storage: backend, retry: false });
    await writer.load({ segment: 's' }, [7]);
    const seg = new CloudRoaring({ storage: backend, retry: false }).segment('s');
    expect(await seg.has(7)).toBe(true);
    expect(await seg.has(9)).toBe(false);
    await writer.load({ segment: 's' }, [9]);
    const fresh = new CloudRoaring({ storage: backend, retry: false }).segment('s');
    expect(await fresh.has(9)).toBe(true);
    expect(await fresh.has(7)).toBe(false);
  });

  it('is bounded: at its bound it empties and fills again, and still answers each chunk’s own key', () => {
    const kept = new KeptChunkKeys(4);
    for (let chunk = 0; chunk < 40; chunk++) {
      expect(kept.of(prefix, chunk, 'v')).toBe(chunkKeyUnder(prefix, chunk, 'v'));
      expect(kept.size).toBeLessThanOrEqual(4);
      expect(kept.held).toBeLessThanOrEqual(4);
      expect(kept.held).toBe(kept.size);
    }
    expect(KEPT_CHUNK_KEYS).toBeGreaterThan(0);
  });

  it('a version switch takes the old version’s keys out of the count, so it fills to its bound before it empties', () => {
    const kept = new KeptChunkKeys(4);
    kept.of(prefix, 0, 'v1');
    kept.of(prefix, 1, 'v1');
    expect(kept.held).toBe(2);
    kept.of(prefix, 0, 'v2');
    expect([kept.size, kept.held]).toEqual([1, 1]);
    kept.of(prefix, 1, 'v2');
    kept.of(prefix, 2, 'v2');
    kept.of(prefix, 3, 'v2');
    // Four keys are held, none lost to a count that still included the two the version switch dropped.
    expect([kept.size, kept.held]).toEqual([4, 4]);
  });
});

describe.each([false, true])('a warm read (encrypted: %s)', (encrypted) => {
  it('has keeps one key per chunk in the engine, and asks for them again', async () => {
    const watch = watchKept();
    const seg = await reader(encrypted);
    for (let round = 0; round < 2; round++) {
      for (let c = 0; c < CHUNKS; c++) expect(await seg.has(c * HI + 7)).toBe(true);
    }
    const reads = watch.instances().filter((kept) => kept.held > 0);
    expect(reads).toHaveLength(1);
    const kept = reads[0]!;
    expect(kept.held).toBe(CHUNKS);
    for (let i = 0; i < 200; i++) expect(await seg.has((i % CHUNKS) * HI + 7)).toBe(true);
    expect(await seg.has(5)).toBe(false);
    // Still one key per chunk: none spelled afresh, and none kept under a version that changed between calls.
    expect(kept.held).toBe(CHUNKS);
    expect(kept.size).toBe(CHUNKS);
    const versions = new Set(
      watch.calls.map((call) => call.version).filter((v) => v !== undefined),
    );
    expect(versions.size).toBe(1);
  });

  it('an iterate over a cache that holds the later chunks keeps their keys, and a second pass asks for them again', async () => {
    const seg = await reader(encrypted);
    // Chunk 0 is not cached; every later chunk is, so the stream's first lookup finds them held.
    for (let c = 1; c < CHUNKS; c++) expect(await seg.has(c * HI + 7)).toBe(true);
    const watch = watchKept();
    const first = await collect(seg.iterate());
    expect(first).toHaveLength(CHUNKS);
    const kept = watch.instances().filter((k) => k.held > 0)[0]!;
    expect(kept.held).toBe(CHUNKS);
    // The stream's own lookup of each later chunk went through the kept keys, beside the per-chunk read after it.
    const later = watch.calls.filter(
      (call) => call.chunk !== ids[0]! >> 16 && call.version !== undefined,
    );
    expect(later.length).toBeGreaterThanOrEqual(2 * (CHUNKS - 1));
    const afterFirst = watch.calls.length;
    await collect(seg.iterate());
    expect(kept.held).toBe(CHUNKS);
    expect(watch.calls.slice(afterFirst).every((call) => call.version !== undefined)).toBe(true);
  });
});
