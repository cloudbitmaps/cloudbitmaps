import fc from 'fast-check';
import { CloudRoaring, MemoryStorage } from '@/index';
import type { LoadInput, LoadResult } from '@/index';
import { counterEntropy } from '../helpers/entropy';
import { ForeignBitmap, portableOf } from '../helpers/portable-fixtures';
import { modelCombine, modelOf } from '../helpers/set-model';

// Many random cases, and a shrink after a failure, can outrun the default 5 s limit on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

/**
 * Property: the same set loaded as ids, as `{ bitmap }`, as `{ serialized }` and as a bare bitmap of another library
 * writes byte-identical `.crbm` objects and returns equal results.
 *
 * The shapes are the ones where a bitmap's containers can disagree with the ones a load from ids builds: sparse
 * sets over the whole id space, dense chunks either side of the 4,096 array/bitset line, runs, the run/array tie
 * (a chunk of `2 × runs + 1` values, built from ranges so it starts as a run), chunk keys and values at the
 * boundaries, results of `and` / `or` / `andNot` / `xor` of two such sets, each written plain, run-optimized and with
 * every container a run (the rule's three forms), and with every second container a run (a bitmap some of whose containers were run-compressed).
 */
const CHUNK = 65_536;

const sparse = fc.uniqueArray(fc.nat({ max: 2 ** 32 - 1 }), { maxLength: 300 }).map(modelOf);

const dense = fc
  .record({
    chunk: fc.integer({ min: 0, max: 3 }),
    lows: fc.uniqueArray(fc.integer({ min: 0, max: CHUNK - 1 }), {
      minLength: 4_000,
      maxLength: 4_200,
    }),
  })
  .map(({ chunk, lows }) => modelOf(lows.map((l) => chunk * CHUNK + l)));

const span = (start: number, length: number): number[] =>
  Array.from({ length }, (_, i) => start + i);

const runs = fc
  .array(fc.tuple(fc.nat({ max: 2 ** 32 - 1 - 500 }), fc.integer({ min: 1, max: 400 })), {
    maxLength: 30,
  })
  .map((rs) => modelOf(rs.flatMap(([start, length]) => span(start, length))));

/** A chunk of `2r + 1` values in `r` runs: run and array encodings the same size. */
const ties = fc
  .array(fc.tuple(fc.integer({ min: 0, max: CHUNK - 1 }), fc.integer({ min: 1, max: 12 })), {
    minLength: 1,
    maxLength: 6,
  })
  .map((chunks) => {
    const ids: number[] = [];
    for (const [chunk, r] of chunks) {
      let start = chunk * CHUNK + 3;
      // r - 1 runs of 2 and one of 3: 2r + 1 values, each run 2 apart from the next.
      for (let i = 0; i < r; i++) {
        const length = i === r - 1 ? 3 : 2;
        ids.push(...span(start, length));
        start += length + 2;
      }
    }
    return modelOf(ids);
  });

const boundary = fc
  .array(
    fc.record({
      chunk: fc.constantFrom(0, 1, CHUNK - 1),
      cardinality: fc.constantFrom(1, 2, 4_096, 4_097, CHUNK - 1, CHUNK),
      from: fc.constantFrom('bottom', 'top', 'spread'),
    }),
    { minLength: 1, maxLength: 3 },
  )
  .map((parts) => {
    const ids: number[] = [];
    for (const { chunk, cardinality, from } of parts) {
      const base = chunk * CHUNK;
      if (from === 'bottom') ids.push(...span(base, cardinality));
      else if (from === 'top') ids.push(...span(base + CHUNK - cardinality, cardinality));
      else {
        const step = Math.max(1, Math.floor(CHUNK / cardinality));
        const lows = Array.from({ length: cardinality }, (_, i) => (i * step) % CHUNK);
        ids.push(...lows.map((l) => base + l));
      }
    }
    return modelOf(ids);
  });

const leaf = fc.oneof(sparse, dense, runs, ties, boundary);

const op = fc
  .record({
    a: leaf,
    b: leaf,
    how: fc.constantFrom('and', 'or', 'andNot', 'xor'),
  })
  .map(({ a, b, how }) => modelCombine(how as 'and' | 'or' | 'andNot' | 'xor', a, b));

/** A set, and the container form the bitmap that holds it writes: as built, run-optimized, every container a run, or some containers runs and some not. */
const anySet = fc.record({
  ids: fc.oneof(leaf, op),
  form: fc.constantFrom(
    'plain' as const,
    'optimized' as const,
    'ranges' as const,
    'mixed' as const,
  ),
});

async function load(input: LoadInput): Promise<{ result: LoadResult; bytes: string }> {
  const backend = new MemoryStorage();
  const store = new CloudRoaring({ storage: backend, seams: { entropy: counterEntropy() } });
  const ref = { segment: 'p' };
  // `allowEmpty`, so an empty set is written rather than refused: the property is about the bytes.
  const result = await store.load(ref, input, { allowEmpty: true });
  const tail = await backend.storage.getTail({ ...ref, generation: result.generation }, 1 << 30);
  return { result, bytes: Buffer.from(tail.bytes).toString('hex') };
}

describe('a set loaded from any input writes the bytes its ids write', () => {
  it('ids, { bitmap }, { serialized } (as given and run-optimized) and a bare bitmap agree', async () => {
    await fc.assert(
      fc.asyncProperty(anySet, async ({ ids: members, form }) => {
        const bitmap = new ForeignBitmap(members, form);
        const ids = await load(members);
        expect(ids.result.cardinality).toBe(members.length);
        for (const input of [
          { bitmap },
          { serialized: portableOf(members, form) },
          { serialized: portableOf(members, 'optimized') },
          bitmap,
        ] as LoadInput[]) {
          const other = await load(input);
          expect(other.result).toEqual(ids.result);
          expect(other.bytes).toBe(ids.bytes);
        }
      }),
      { numRuns: 60 },
    );
  });
});
