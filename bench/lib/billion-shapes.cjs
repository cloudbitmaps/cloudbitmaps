'use strict';
/*
 * The billion-id suite's segments: three shapes of a segment of `ids` ids, each a pair of segments whose intersection is
 * known exactly, from a generator that never holds an id array.
 *
 *   wide      the ids spread over every chunk of the 32-bit space (65,536 chunks of about 15,259 ids at a billion), so every
 *             chunk is a bitset and an intersect can skip nothing.
 *   dense     the ids packed into an id space 1.2 times their number (about 18,311 chunks at a billion, each 83.3 % full).
 *   run       contiguous ids, which the codec stores as one run a chunk: a control that measures the engine, not the bytes.
 *
 * Every shape is two segments, side 0 and side 1, as an ascending generator of ids (what `store.load(..., { sorted: true })`
 * takes; `idsOf(side, onChunk)` calls `onChunk(key)` as it enters each chunk, which is where a long run checks its limits), and the exact intersection as `{ count, hi, lo }`: how many ids, the sum of their chunk keys (`id >>> 16`) and the
 * sum of their low 16 bits. The pair of sums is the checksum: each stays far below 2^53 at a billion ids, where the sum of
 * the ids themselves (about 10^18) does not, so a read is held to it exactly. `checksumOf` in this file turns a stream into
 * the same triple.
 *
 * The expected result is arithmetic, not a run of the generators: per chunk a closed form, and a bounded loop for the one
 * partly filled chunk. `tests/bench/billion-shapes.test.ts` holds each form to a brute-force merge of the two generators on
 * small sizes, and to the engine itself.
 */

const SPAN = 65_536;
/** A chunk holding more ids than this is stored as a bitset (an array container holds at most this many). */
const BITSET_MIN = 4_096;
const MAX_CHUNKS = 65_536;

/** The ids a dense chunk holds when full: the offsets whose remainder mod 6 is not the side's excluded residue. */
const DENSE_PERIOD = 6;
const DENSE_EXCLUDED = Object.freeze([0, 3]);
const DENSE_PER_CHUNK = SPAN - Math.ceil(SPAN / DENSE_PERIOD); // 54,613

/** The offsets 0 <= o < `limit` with o % 6 === `r`: how many, and the sum of them. */
function residueSeries(r, limit) {
  if (r >= limit) return { n: 0, sum: 0 };
  const n = Math.ceil((limit - r) / DENSE_PERIOD);
  return { n, sum: n * r + (DENSE_PERIOD * n * (n - 1)) / 2 };
}

/** The sums of the ids a to b - 1 (a contiguous range): how many, the sum of chunk keys, the sum of low 16 bits. */
function rangeSums(a, b) {
  let count = 0;
  let hi = 0;
  let lo = 0;
  if (b <= a) return { count, hi, lo };
  const first = Math.floor(a / SPAN);
  const last = Math.floor((b - 1) / SPAN);
  for (let c = first; c <= last; c += 1) {
    const l0 = c === first ? a - c * SPAN : 0;
    const l1 = c === last ? b - 1 - c * SPAN : SPAN - 1;
    const k = l1 - l0 + 1;
    count += k;
    hi += c * k;
    lo += ((l0 + l1) * k) / 2;
  }
  return { count, hi, lo };
}

function checkIds(ids) {
  if (!Number.isSafeInteger(ids) || ids < 1)
    throw new Error(`ids must be a positive integer, got ${ids}`);
}

/** Ids of chunk `c` of the wide shape: `floor(ids / chunks)`, one more in the first `ids % chunks` chunks. */
function wideCount(ids, chunks, c) {
  return Math.floor(ids / chunks) + (c < ids % chunks ? 1 : 0);
}

/**
 * The wide shape. Side 0 holds, in each chunk of `n` ids, the offsets 0, 4, 8 ... (`n` of them); side 1 holds the first
 * `m = floor(n / 10)` of those and `n - m` offsets of the form 4j + 1, so the two share exactly `m` ids a chunk (a tenth
 * of the ids), and neither is a run.
 */
function planWide(ids, chunks = MAX_CHUNKS) {
  if (!Number.isInteger(chunks) || chunks < 1 || chunks > MAX_CHUNKS) {
    throw new Error(`chunks must be an integer from 1 to ${MAX_CHUNKS}, got ${chunks}`);
  }
  if (ids < chunks * 10)
    throw new Error(`${ids} ids are too few to fill ${chunks} chunks of the wide shape`);
  // Side 0 steps by 4 from the chunk's base, so its widest chunk's last offset 4 * (n - 1) must stay inside the chunk; side 1's
  // offsets 4j + 1 for the first n - n/10 steps are then inside it too.
  const widest = wideCount(ids, chunks, 0);
  const narrowest = Math.floor(ids / chunks);
  if (widest * 4 > SPAN) {
    throw new Error(
      `${ids} ids over ${chunks} chunks puts ${widest} in a chunk; the wide shape holds at most ${(SPAN / 4).toLocaleString('en-US')}`,
    );
  }
  function* idsOf(side, onChunk) {
    for (let c = 0; c < chunks; c += 1) {
      onChunk?.(c);
      const base = c * SPAN;
      const n = wideCount(ids, chunks, c);
      if (side === 0) {
        for (let j = 0; j < n; j += 1) yield base + 4 * j;
      } else {
        const m = Math.floor(n / 10);
        for (let j = 0; j < n - m; j += 1) {
          if (j < m) yield base + 4 * j;
          yield base + 4 * j + 1;
        }
      }
    }
  }
  /** Ids a point read can ask for, each with whether the side holds it: the first, a middle and the last chunk. */
  const probes = (side) =>
    [0, Math.floor(chunks / 2), chunks - 1].flatMap((c) => {
      const base = c * SPAN;
      return side === 0
        ? [
            { id: base, present: true },
            { id: base + 1, present: false },
          ]
        : [
            { id: base + 1, present: true },
            { id: base + 2, present: false },
          ];
    });
  let count = 0;
  let hi = 0;
  let lo = 0;
  for (let c = 0; c < chunks; c += 1) {
    const m = Math.floor(wideCount(ids, chunks, c) / 10);
    count += m;
    hi += c * m;
    lo += 2 * m * (m - 1);
  }
  return {
    kind: 'wide',
    ids,
    chunks,
    sideChunks: [chunks, chunks],
    sharedChunks: chunks,
    idsPerChunk: Math.ceil(ids / chunks),
    // Both sides hold every id of a chunk's count, so the last chunk holds the same number on each.
    lastChunkIds: [wideCount(ids, chunks, chunks - 1), wideCount(ids, chunks, chunks - 1)],
    // Whether every chunk of both sides is a bitset (more than BITSET_MIN ids): below that the chunks are arrays, and the
    // shape is a smaller case of the wide one, not its worst case.
    bitsets: narrowest - Math.floor(narrowest / 10) > BITSET_MIN,
    idsOf,
    probes,
    expected: { count, hi, lo },
  };
}

/**
 * The dense shape: a full chunk holds the offsets whose remainder mod 6 is not 0 (side 0) or not 3 (side 1), 54,613 of
 * 65,536, so the sides share the four residues 1, 2, 4 and 5; the last chunk holds what is left of `ids`, taken from the
 * low end of each side.
 */
function planDense(ids) {
  const chunks = Math.ceil(ids / DENSE_PER_CHUNK);
  const lastCount = ids - (chunks - 1) * DENSE_PER_CHUNK;
  if (chunks > MAX_CHUNKS)
    throw new Error(`${ids} ids need ${chunks} dense chunks; the id space holds ${MAX_CHUNKS}`);
  function* idsOf(side, onChunk) {
    const skip = DENSE_EXCLUDED[side];
    for (let c = 0; c < chunks; c += 1) {
      onChunk?.(c);
      const base = c * SPAN;
      const want = c === chunks - 1 ? lastCount : DENSE_PER_CHUNK;
      let taken = 0;
      for (let o = 0; taken < want; o += 1) {
        if (o % DENSE_PERIOD === skip) continue;
        taken += 1;
        yield base + o;
      }
    }
  }
  const probes = (side) =>
    [0, Math.floor(chunks / 2)].flatMap((c) => {
      const base = c * SPAN;
      return side === 0
        ? [
            { id: base + 1, present: true },
            { id: base, present: false },
          ]
        : [
            { id: base, present: true },
            { id: base + 3, present: false },
          ];
    });
  let count = 0;
  let hi = 0;
  let lo = 0;
  const shared = [1, 2, 4, 5].map((r) => residueSeries(r, SPAN));
  const fullShared = shared.reduce((a, s) => ({ n: a.n + s.n, sum: a.sum + s.sum }), {
    n: 0,
    sum: 0,
  });
  for (let c = 0; c < chunks - 1; c += 1) {
    count += fullShared.n;
    hi += c * fullShared.n;
    lo += fullShared.sum;
  }
  // The partly filled chunk: each side's first `lastCount` members, intersected by a bounded loop.
  let taken0 = 0;
  let taken1 = 0;
  for (let o = 0; o < SPAN && (taken0 < lastCount || taken1 < lastCount); o += 1) {
    const in0 = o % DENSE_PERIOD !== DENSE_EXCLUDED[0] && taken0 < lastCount;
    const in1 = o % DENSE_PERIOD !== DENSE_EXCLUDED[1] && taken1 < lastCount;
    if (in0) taken0 += 1;
    if (in1) taken1 += 1;
    if (in0 && in1) {
      count += 1;
      hi += chunks - 1;
      lo += o;
    }
  }
  return {
    kind: 'dense',
    ids,
    chunks,
    sideChunks: [chunks, chunks],
    sharedChunks: chunks,
    idsPerChunk: DENSE_PER_CHUNK,
    lastChunkIds: [lastCount, lastCount],
    idsOf,
    probes,
    expected: { count, hi, lo },
  };
}

/** The run shape: side 0 is 0 to `ids` - 1, side 1 the same count starting half way along, so half of each is shared. */
function planRun(ids) {
  const shift = Math.floor(ids / 2);
  function* idsOf(side, onChunk) {
    const from = side === 0 ? 0 : shift;
    for (let id = from; id < from + ids; id += 1) {
      if ((id & 0xffff) === 0) onChunk?.(id >>> 16);
      yield id;
    }
  }
  const probes = (side) => {
    const from = side === 0 ? 0 : shift;
    return [
      { id: from, present: true },
      { id: from + ids - 1, present: true },
      { id: from + ids, present: false },
      ...(from > 0 ? [{ id: from - 1, present: false }] : []),
    ];
  };
  const chunks = Math.ceil((shift + ids) / SPAN);
  if (chunks > MAX_CHUNKS)
    throw new Error(`${ids} contiguous ids from ${shift} pass the 32-bit id space`);
  return {
    kind: 'run',
    ids,
    chunks,
    sideChunks: [Math.ceil(ids / SPAN), chunks - Math.floor(shift / SPAN)],
    sharedChunks: Math.floor((ids - 1) / SPAN) - Math.floor(shift / SPAN) + 1,
    idsPerChunk: SPAN,
    // Side 0's ids end at `ids` - 1 and side 1's at `shift + ids` - 1: each side's last chunk holds the ids up to its end.
    lastChunkIds: [
      ids - Math.floor((ids - 1) / SPAN) * SPAN,
      shift + ids - Math.floor((shift + ids - 1) / SPAN) * SPAN,
    ],
    idsOf,
    probes,
    expected: rangeSums(shift, ids),
  };
}

/**
 * The ids of the first `k` chunks of a side, ascending: what a calibration loads to learn the bytes of a chunk. Stops
 * pulling from the shape's generator once it enters chunk `k + 1`.
 */
function* firstChunksOf(plan, side, k) {
  let seen = 0;
  let current = -1;
  for (const id of plan.idsOf(side)) {
    const key = id >>> 16;
    if (key !== current) {
      current = key;
      seen += 1;
      if (seen > k) return;
    }
    yield id;
  }
}

/** The shapes of the suite, by name: each a planner of one pair of segments of `ids` ids. */
const SHAPES = Object.freeze({
  wide: planWide,
  dense: planDense,
  run: planRun,
});
const SHAPE_NAMES = Object.freeze(Object.keys(SHAPES));

/** The letters the suite's documents use for the shapes: A (wide), B (dense), C (run, the control). */
const SHAPE_LETTER = Object.freeze({ wide: 'A', dense: 'B', run: 'C' });

/**
 * Plan one shape. `options.chunks` narrows the wide shape to fewer chunks (a smoke run); the other shapes take none.
 * Returns `{ kind, letter, ids, chunks, idsPerChunk, idsOf(side), probes(side), expected }`.
 */
function planShape(kind, ids, options = {}) {
  checkIds(ids);
  const plan = SHAPES[kind];
  if (plan === undefined) {
    throw new Error(
      `"${String(kind)}" is not a shape of the billion-id suite (${SHAPE_NAMES.join(', ')})`,
    );
  }
  if (options.chunks !== undefined && kind !== 'wide') {
    throw new Error(`only the wide shape takes a chunk count, not ${kind}`);
  }
  const planned = kind === 'wide' ? plan(ids, options.chunks) : plan(ids);
  return { ...planned, letter: SHAPE_LETTER[kind] };
}

/** The segment a side of a shape is stored as. */
const segmentName = (kind, side) => `billion-${kind}-${side}`;

/**
 * Drain a stream of `Uint32Array` batches (`stream.batches()`), and return its exact checksum `{ count, hi, lo }`: the
 * count of ids, the sum of `id >>> 16` and the sum of `id & 0xffff`. The sums do not depend on order or on an id appearing
 * twice (two wrong ids can add up to the right ones), so the stream is also held to strictly ascending as it is drained, one
 * comparison an id, which makes it unique and ordered: an id that is not above the one before it throws.
 */
async function checksumOf(stream) {
  let count = 0;
  let hi = 0;
  let lo = 0;
  let last = -1;
  for await (const ids of stream.batches()) {
    count += ids.length;
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (id <= last) {
        throw new Error(
          `the stream is not strictly ascending: id ${id} came after ${last}, at id number ${count - ids.length + i}`,
        );
      }
      last = id;
      hi += id >>> 16;
      lo += id & 0xffff;
    }
  }
  return { count, hi, lo };
}

/** Throw unless `got` (`{ count, hi, lo }`) is exactly `want`; a read that is not exact makes no figure. */
function checkChecksum(what, got, want) {
  if (got.count !== want.count || got.hi !== want.hi || got.lo !== want.lo) {
    throw new Error(
      `${what} returned ${got.count} ids (key sum ${got.hi}, offset sum ${got.lo}); expected exactly ${want.count} ` +
        `(key sum ${want.hi}, offset sum ${want.lo}). A read that is not exact must not produce a figure.`,
    );
  }
}

/** The ids a segment holds in a smoke run: the most a rehearsal or a smoke run loads on this machine. */
const SMOKE_IDS = 10_000_000;
/** The wide shape's chunks in a smoke run: few enough that a chunk holds more than 4,096 ids, so it is a bitset. */
const SMOKE_WIDE_CHUNKS = 2_048;

module.exports = {
  SMOKE_IDS,
  SMOKE_WIDE_CHUNKS,
  SPAN,
  SHAPES,
  SHAPE_NAMES,
  SHAPE_LETTER,
  DENSE_PER_CHUNK,
  planShape,
  firstChunksOf,
  planWide,
  planDense,
  planRun,
  rangeSums,
  residueSeries,
  segmentName,
  checksumOf,
  checkChecksum,
};
