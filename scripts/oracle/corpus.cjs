'use strict';
/**
 * Seeded sets and the recipe language the golden files are described in.
 *
 * A recipe is a small JSON value that rebuilds a set of ids (ascending, distinct, each 0 to 2^32 - 1), so a golden file
 * stores how to build its input and never a dump of ids. The generator and the tests both build sets through
 * `buildRecipe` here, so a recipe means one thing in both. Plain CommonJS with no dependency, so the generator runs in
 * a throwaway folder that holds only `roaring`.
 *
 * Recipe kinds:
 *   { k: 'ids', ids }                              the listed ids
 *   { k: 'range', from, count }                    `count` consecutive ids from `from`
 *   { k: 'spaced', count, step, from }             `count` ids, `step` apart, from `from`
 *   { k: 'runs', lengths | (length, times), pitch, from }   runs of those lengths, `pitch` apart, so none touches the next
 *   { k: 'clustered', count, from, every }         `count` ids from `from`, one extra gap after every `every`
 *   { k: 'scatter', chunks, stride, offsets }      chunk `i * stride` (in ids) holding each of `offsets`
 *   { k: 'spec', spec: [{ key, shape }] }          seeded chunk shapes, one per chunk key (see `buildChunk`)
 *   { k: 'union', parts }                          the union of the parts
 *   { k: 'multiples', from, to, step, scale }      `scale * k` for k from `from` below `to`, `step` apart
 */

/** A small deterministic generator, so a generated shape is a few numbers that shrink, not a long array. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function distinct(seed, card, lo, hi) {
  const next = prng(seed);
  const span = hi - lo + 1;
  const want = Math.min(card, span);
  const seen = new Set();
  while (seen.size < want) seen.add(lo + Math.floor(next() * span));
  return [...seen].sort((a, b) => a - b);
}

/** Runs of the given lengths, one per slot of an even pitch, so they never touch and always fit. */
function placeRuns(seed, lengths) {
  const next = prng(seed);
  const pitch = Math.floor(65_536 / lengths.length);
  const out = [];
  lengths.forEach((raw, i) => {
    const len = Math.min(raw, pitch - 2);
    const start = i * pitch + Math.floor(next() * (pitch - len - 1));
    for (let k = 0; k < len; k++) out.push(start + k);
  });
  return out;
}

function shuffled(seed, items) {
  const next = prng(seed);
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

/**
 * The ascending distinct values (0 to 65,535) of a chunk shape: `sparse`, `boundary` and `dense` (`card` random
 * values), `cluster` (`card` values inside a window), `runs` (`runs` runs of random length up to `maxLen`), `tie`
 * (cardinality `2 * runs + delta`), `band` (about 2,040 to 2,060 runs, more than 4,096 values) and `holes` (a full
 * chunk with `removed` values gone).
 */
function buildChunk(shape) {
  switch (shape.kind) {
    case 'sparse':
    case 'boundary':
    case 'dense':
      return distinct(shape.seed, shape.card, 0, 65_535);
    case 'cluster': {
      const lo = Math.min(shape.centre, 65_535 - shape.width);
      return distinct(shape.seed, shape.card, lo, lo + shape.width);
    }
    case 'runs': {
      const next = prng(shape.seed);
      const lengths = Array.from(
        { length: shape.runs },
        () => 1 + Math.floor(next() * shape.maxLen),
      );
      return placeRuns(shape.seed + 1, lengths);
    }
    case 'tie': {
      const lengths = Array.from({ length: shape.runs }, () => 2);
      let left = shape.delta;
      for (let i = 0; left !== 0 && i < lengths.length; i++, left -= Math.sign(left)) {
        lengths[i] += Math.sign(left);
      }
      return placeRuns(shape.seed, shuffled(shape.seed, lengths));
    }
    case 'band': {
      const lengths = Array.from({ length: shape.runs }, () => 2);
      for (let i = 0; i < Math.max(0, 4_097 - 2 * shape.runs); i++) lengths[i] = 3;
      return placeRuns(shape.seed, shuffled(shape.seed, lengths));
    }
    case 'holes': {
      const gone = new Set(distinct(shape.seed, shape.removed, 0, 65_535));
      return Array.from({ length: 65_536 }, (_, i) => i).filter((v) => !gone.has(v));
    }
    default:
      throw new Error(`unknown chunk shape ${shape.kind}`);
  }
}

/** The ascending distinct ids of a set spec (`[{ key, shape }]`). Specs that repeat a key are merged. */
function buildSet(spec) {
  const byKey = new Map();
  for (const { key, shape } of spec) {
    const values = byKey.get(key) ?? new Set();
    for (const v of buildChunk(shape)) values.add(v);
    byKey.set(key, values);
  }
  const out = [];
  for (const key of [...byKey.keys()].sort((a, b) => a - b)) {
    for (const v of [...byKey.get(key)].sort((a, b) => a - b)) out.push(key * 65_536 + v);
  }
  return out;
}

const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);

/** The ascending distinct ids a recipe describes. */
function buildRecipe(recipe) {
  switch (recipe.k) {
    case 'ids':
      return [...recipe.ids];
    case 'range':
      return range(recipe.from, recipe.count);
    case 'spaced':
      return Array.from({ length: recipe.count }, (_, i) => recipe.from + i * recipe.step);
    case 'runs': {
      const lengths = recipe.lengths ?? Array(recipe.times).fill(recipe.length);
      return lengths.flatMap((len, i) => range(recipe.from + i * recipe.pitch, len));
    }
    case 'clustered':
      return range(recipe.from, recipe.count).map(
        (v) => v + Math.floor((v - recipe.from) / recipe.every),
      );
    case 'scatter':
      return Array.from({ length: recipe.chunks }, (_, i) =>
        recipe.offsets.map((o) => i * recipe.stride + o),
      ).flat();
    case 'spec':
      return buildSet(recipe.spec);
    case 'multiples': {
      const out = [];
      for (let k = recipe.from; k < recipe.to; k += recipe.step) out.push(recipe.scale * k);
      return out;
    }
    case 'union':
      return [...new Set(recipe.parts.flatMap(buildRecipe))].sort((a, b) => a - b);
    default:
      throw new Error(`unknown recipe kind ${recipe.k}`);
  }
}

module.exports = { prng, shuffled, buildChunk, buildSet, buildRecipe };
