/**
 * Fixtures for the batch combine's core tests: operands seeded chunk by chunk into a recording source, a request
 * that publishes each output's ids into a map, and a model that evaluates an expression on plain sets.
 */
import { compileCombineMany, runCombineMany } from '@/core/combine-many';
import type {
  Expr,
  CombineManyOperand,
  CombineManyOutput,
  CombineManyRequest,
  CombineManyRun,
} from '@/core/combine-many';
import { joinId } from '@/core/bit-route';
import { storeCodec } from './store-codec';
import { StreamChunkSource } from './stream-chunk-source';
import { seedSegment } from './loaded';
import { modelCombine, modelOf, modelUnion } from './set-model';

export interface OutputSpec {
  expr: Expr;
  exclude?: Expr[];
  keep?: number;
  beforePublish?: () => void;
}

/** What a test's publish returns: the ids written, ascending, and the chunk keys they came in. */
export interface Published {
  ids: number[];
  keys: number[];
}

/** The ids `expr` selects from `sets`, by the `Set` model: `and` intersects, `or` unites, `andNot` removes the rest from the first. */
export function evaluate(expr: Expr, sets: Record<string, number[]>): number[] {
  if (typeof expr === 'string') return modelOf(sets[expr]!);
  if ('and' in expr) {
    return expr.and
      .map((e) => evaluate(e, sets))
      .reduce((left, right) => modelCombine('and', left, right));
  }
  if ('or' in expr) return modelUnion(expr.or.map((e) => evaluate(e, sets)));
  return expr.andNot
    .map((e) => evaluate(e, sets))
    .reduce((left, right) => modelCombine('andNot', left, right));
}

/** The ids an output should publish: its expression, less every `exclude`. */
export function expectedOutput(spec: OutputSpec, sets: Record<string, number[]>): number[] {
  let base = evaluate(spec.expr, sets);
  for (const e of spec.exclude ?? []) base = modelCombine('andNot', base, evaluate(e, sets));
  return base;
}

/** The model of a set: its ids, ascending and distinct. */
export function toModel(ids: Iterable<number>): number[] {
  return modelOf(ids);
}

export interface Setup {
  source: StreamChunkSource;
  operands: CombineManyOperand[];
}

export function seed(sets: Record<string, number[]>, source = new StreamChunkSource()): Setup {
  for (const [name, ids] of Object.entries(sets)) seedSegment(source, name, ids);
  return {
    source,
    operands: Object.keys(sets).map((name) => ({ name, ref: { segment: name } })),
  };
}

/** Publish into a map: what an output wrote is its outcome. */
export function collecting(spec: OutputSpec): CombineManyOutput<Published> {
  return {
    expr: spec.expr,
    ...(spec.exclude === undefined ? {} : { exclude: spec.exclude }),
    ...(spec.keep === undefined ? {} : { keep: spec.keep }),
    ...(spec.beforePublish === undefined ? {} : { beforePublish: spec.beforePublish }),
    publish: async (chunks) => {
      const ids: number[] = [];
      const keys: number[] = [];
      for await (const { chunkKey, bitmap } of chunks) {
        keys.push(chunkKey);
        for (const r of bitmap) ids.push(joinId(chunkKey, r));
      }
      return { ids, keys };
    },
  };
}

export function request(
  setup: Setup,
  outputs: CombineManyOutput<Published>[],
  extra: Partial<CombineManyRequest<Published>> = {},
): CombineManyRequest<Published> {
  return {
    operands: setup.operands,
    outputs,
    keep: 1,
    maxBufferedBytes: 256 * 1024 * 1024,
    publishConcurrency: 8,
    concurrency: 1,
    ...extra,
  };
}

export async function runBatch(
  sets: Record<string, number[]>,
  specs: OutputSpec[],
  extra: Partial<CombineManyRequest<Published>> = {},
  source?: StreamChunkSource,
): Promise<{ run: CombineManyRun<Published>; setup: Setup }> {
  const setup = seed(sets, source);
  const run = await runCombineMany(
    compileCombineMany(request(setup, specs.map(collecting), extra)),
    { source: setup.source, codec: storeCodec, clock: { now: () => 0, sleep: async () => {} } },
  );
  return { run, setup };
}

/**
 * The deepest shapes the property arbitraries can draw, for pinning as fast-check examples so every run has them: each
 * operator at the twelfth level, over two real operands, wrapped in eleven levels that pass a value through unchanged (a
 * one-kid `and` or `or`, an `andNot` of `empty`), so the deepest node's value is what the output holds. They use the
 * property files' operands `mid`, `runs`, `sparse` and `empty`.
 */
const pass = (e: Expr, level: number): Expr =>
  (level % 3 === 0
    ? { and: [e] }
    : level % 3 === 1
      ? { or: [e] }
      : { andNot: [e, 'empty'] }) as Expr;

const deepest = (op: 'and' | 'or' | 'andNot', shift: number): Expr => {
  let e = { [op]: ['mid', 'runs'] } as unknown as Expr;
  for (let level = 0; level < 11; level++) e = pass(e, level + shift);
  return e;
};

/** `n` outputs, each the deepest shape of one operator, every second one with an exclude. */
export const widestOutputs = (n: number): OutputSpec[] =>
  Array.from({ length: n }, (_, i) => ({
    expr: deepest((['and', 'or', 'andNot'] as const)[i % 3]!, i),
    ...(i % 2 === 1 ? { exclude: ['sparse'] } : {}),
  }));
