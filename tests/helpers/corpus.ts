/**
 * The seeded corpus the oracle and golden suites draw from, and the helpers that compare what they produce.
 *
 * The generators (`prng`, the chunk shapes, `buildSet`) are plain JavaScript in `scripts/oracle/corpus.cjs`, because the
 * golden-file generator runs where only `roaring` is installed; this module types them and adds what only the tests
 * need: the fast-check arbitraries that pick a shape and a boundary first and then fill it (a uniform random set almost
 * never lands on a container boundary or a run tie), and the comparison helpers that name the first difference instead
 * of printing megabytes. Nothing here imports CRoaring.
 */
import { createRequire } from 'node:module';
import fc from 'fast-check';

/** The shape of one chunk's values (0 to 65,535). */
export type ChunkShape =
  | { readonly kind: 'sparse'; readonly seed: number; readonly card: number }
  | { readonly kind: 'boundary'; readonly seed: number; readonly card: number }
  | { readonly kind: 'dense'; readonly seed: number; readonly card: number }
  | { readonly kind: 'runs'; readonly seed: number; readonly runs: number; readonly maxLen: number }
  | { readonly kind: 'tie'; readonly seed: number; readonly runs: number; readonly delta: number }
  | { readonly kind: 'band'; readonly seed: number; readonly runs: number }
  | { readonly kind: 'holes'; readonly seed: number; readonly removed: number }
  | {
      readonly kind: 'cluster';
      readonly seed: number;
      readonly centre: number;
      readonly width: number;
      readonly card: number;
    };

interface CorpusModule {
  prng(seed: number): () => number;
  shuffled<T>(seed: number, items: T[]): T[];
  buildChunk(shape: ChunkShape): number[];
  buildSet(spec: SetSpec): number[];
  buildRecipe(recipe: Recipe): number[];
}

const corpus = createRequire(import.meta.url)('../../scripts/oracle/corpus.cjs') as CorpusModule;

/** A small deterministic generator, so a generated shape is a few numbers that shrink, not a long array. */
export const prng = corpus.prng;

const shuffled = corpus.shuffled;

/** The ascending distinct values of a shape. */
export const buildChunk = corpus.buildChunk;

/** The ascending distinct ids of a set spec. Specs that repeat a key are merged. */
export const buildSet = corpus.buildSet;

/**
 * A recipe, the JSON a golden file stores in place of its ids: `{ k: 'range', from, count }`, `spaced`, `runs`,
 * `clustered`, `scatter`, `multiples`, `ids`, `spec` and `union` (see `scripts/oracle/corpus.cjs` for each field).
 */
export type Recipe = { readonly k: string; readonly [field: string]: unknown };

/** The ascending distinct ids a recipe describes. */
export const buildRecipe = corpus.buildRecipe;

/** One chunk of a set: the high 16 bits every id shares, and the shape of the low 16. */
export interface ChunkSpec {
  readonly key: number;
  readonly shape: ChunkShape;
}

/** A set as a few chunk specs: what a generator draws and a failure prints. */
export type SetSpec = readonly ChunkSpec[];

const seed = fc.integer({ min: 0, max: 0x7fffffff });

/** A chunk shape biased to a container kind and to the boundary that kind has. */
export const chunkShape: fc.Arbitrary<ChunkShape> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('sparse' as const),
      seed,
      card: fc.integer({ min: 1, max: 4_096 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('boundary' as const),
      seed,
      card: fc.integer({ min: 4_094, max: 4_098 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('dense' as const),
      seed,
      card: fc.integer({ min: 4_097, max: 65_536 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('runs' as const),
      seed,
      runs: fc.integer({ min: 1, max: 3_000 }),
      maxLen: fc.integer({ min: 1, max: 40 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('tie' as const),
      seed,
      runs: fc.oneof(fc.integer({ min: 1, max: 6 }), fc.integer({ min: 1, max: 1_500 })),
      delta: fc.integer({ min: -1, max: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('band' as const),
      seed,
      runs: fc.integer({ min: 2_040, max: 2_060 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('holes' as const),
      seed,
      removed: fc.oneof(fc.integer({ min: 0, max: 8 }), fc.integer({ min: 0, max: 3_000 })),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('cluster' as const),
      seed,
      centre: fc.integer({ min: 0, max: 65_535 }),
      width: fc.integer({ min: 8, max: 6_000 }),
      card: fc.integer({ min: 1, max: 4_200 }),
    }),
  },
);

/** A chunk key biased to the ends and the 2^31 boundary (ids at and above 2^31 are chunk keys of 32,768 and more). */
export const chunkKey: fc.Arbitrary<number> = fc.oneof(
  fc.constantFrom(0, 1, 2, 32_767, 32_768, 65_534, 65_535),
  fc.integer({ min: 0, max: 65_535 }),
);

/** A set of one to `max` chunks. */
export function setSpec(max: number): fc.Arbitrary<SetSpec> {
  return fc.array(fc.record({ key: chunkKey, shape: chunkShape }), {
    minLength: 1,
    maxLength: max,
  });
}

/** A set of one chunk (key 0), so every id is a remainder and its payload is exactly the rule's. */
export const oneChunk: fc.Arbitrary<SetSpec> = fc.array(
  fc.record({ key: fc.constant(0), shape: chunkShape }),
  { minLength: 1, maxLength: 2 },
);

/** A second set related to a first, so a combine has something to find: a subset, a superset, a shift, a copy or a stranger. */
export function relatedTo(
  ids: readonly number[],
  mode: string,
  salt: number,
  stranger: readonly number[],
): number[] {
  const next = prng(salt);
  switch (mode) {
    case 'subset':
      return ids.filter(() => next() < 0.5);
    case 'superset':
      return [...new Set([...ids, ...stranger])].sort((a, b) => a - b);
    case 'shift':
      return ids.map((v) => v + 1).filter((v) => v <= 0xffffffff);
    case 'copy':
      return [...ids];
    default:
      return [...stranger];
  }
}

/** The ids in a deterministic shuffled order with some repeated, as a caller's iterable may arrive. */
export function scrambled(salt: number, ids: readonly number[]): number[] {
  const next = prng(salt);
  const copy = [...ids, ...ids.filter(() => next() < 0.05)];
  return shuffled(salt + 1, copy);
}

// --- Comparison ---------------------------------------------------------------------------------------------------

/** The index of the first difference between two sequences, or -1 when they are equal (a length difference counts). */
export function firstDifference(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

/** What to print for a difference: where, and the lengths, never the sequences. */
export function describeDifference(
  label: string,
  a: ArrayLike<number>,
  b: ArrayLike<number>,
): string {
  const at = firstDifference(a, b);
  return at === -1
    ? label
    : `${label}: first difference at ${at} (lengths ${a.length} and ${b.length})`;
}
