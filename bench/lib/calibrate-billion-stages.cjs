'use strict';
/*
 * The billion-id suite on S3: one segment of up to a billion ids, and what each stage is allowed to cost.
 *
 * It is a suite of its own (`--suite billion`), with its own stages, bound, expected counts and evidence directory, so the
 * other suites' projections and evidence are untouched. It keeps their design, the BOUND and the EXPECTED kept apart:
 *
 *   the EXPECTED  the requests the engine makes when nothing races it, from the shape's own arithmetic over the engine's
 *                 range rule (`billion-plan.cjs`; a test holds it to the engine's counts on the smoke shapes). The loads are a
 *                 first load's requests on S3's shape, from the object's parts.
 *   the BOUND     the expected requests of a read, and two more for each operand (an index longer than the tail, and one
 *                 more range than the arithmetic allows for a chunk that is not the size of its neighbours): what the
 *                 ceiling is checked against before anything is created.
 *
 * The shapes (`billion-shapes.cjs`) are three pairs of segments, each loaded `sorted: true` from a generator, never from an
 * id array, and each read held to the exact result of the intersection: its count and the sums of its chunk keys and of its
 * offsets. Rounds are cold: a store that has read nothing for each.
 */
const { SHAPE_NAMES } = require('./billion-shapes.cjs');
const { partsOf, loadBound } = require('./calibrate-large-stages.cjs');
const { firstLoadRequests } = require('./calibrate-stages.cjs');

/** Every stage of the billion suite, in the order the harness runs them. */
const BILLION_STAGES = Object.freeze([
  'billionLoad',
  'billionIntersect',
  'billionCount',
  'billionPoint',
]);

/** The release in which `store.load(ids, { sorted: true })` first exists. */
const SORTED_SINCE = '0.23.0';
const DEFAULT_BILLION_IDS = 1_000_000_000;
const DEFAULT_BILLION_READS = 20;
/** The most ids a rehearsal may load: it runs on this machine, so a rehearsal is a smoke size and never a billion. */
const REHEARSE_MAX_IDS = 10_000_000;

/** The settings only this suite reads: a run of another suite that sets one is refused, since it would ignore it. */
const BILLION_SUITE_KNOBS = Object.freeze([
  'CR_CALIBRATE_BILLION_IDS',
  'CR_CALIBRATE_BILLION_SHAPES',
  'CR_CALIBRATE_BILLION_READS',
  'CR_CALIBRATE_BILLION_WIDE_CHUNKS',
  'CR_CALIBRATE_BILLION_STOP_RULE',
]);

/**
 * The memory a run needs, from a measured local run (`bench/billion.cjs`, 10,000,000 ids, the wide shape at 512, 1,024,
 * 1,536 and 2,048 chunks, two repeats each, the process's high-water resident set, the cold intersect being the phase that
 * peaks):
 *
 *   load             a flat ~76 MiB at every size (the sorted load streams a chunk at a time)
 *   cold intersect   median peak 200 MiB at 1,024 chunks and 253 MiB at 2,048; the highest of the runs 232 and 298
 *                    (the figures wobble by tens of MiB from run to run: freed buffers are returned late)
 *   what grows       the number of chunks, not the ids in them: a chunk is one 8 KiB bitset a side whatever it holds
 *
 * Linear in the chunk count through the two medians: 0.052 MiB a chunk over a base of 147 MiB (253 - 0.052 * 2,048 = 147).
 * At the 65,536 chunks of a billion ids that is 147 + 0.052 * 65,536 = 3,555 MiB, and with a margin of 1.25 (a chosen
 * allowance for the wobble and the S3 driver's part buffers, which the local run does not have) 4,444 MiB. The live
 * ArrayBuffer bytes grew only from 82 to 92 MiB between 1,024 and 2,048 chunks, so the linear figure is an upper estimate
 * that a billion-id run could show to be far too high; no run under the 10,000,000-id limit can show it. The floor never
 * falls below the large suite's. For a rehearsal's smoke size the same arithmetic gives well under that floor.
 */
const BILLION_MEMORY_BASE_MB = 147;
const BILLION_MEMORY_PER_CHUNK_MB = 0.052;
const BILLION_MEMORY_MARGIN = 1.25;

/** The most chunks the settings put in a segment: the wide shape's (all 65,536 unless narrowed), the dense shape's, or a run's. */
function billionChunks(knobs) {
  const per = { wide: knobs.wideChunks ?? 65_536, dense: Math.ceil(knobs.ids / 54_613), run: 0 };
  return Math.max(...knobs.shapes.map((k) => per[k]));
}

/** MiB of memory available a run of these settings (`resolveBillionKnobs`'s answer) needs before it starts. */
function billionMemoryFloorMB(knobs) {
  return Math.ceil(
    BILLION_MEMORY_MARGIN *
      (BILLION_MEMORY_BASE_MB + BILLION_MEMORY_PER_CHUNK_MB * billionChunks(knobs)),
  );
}

const isSet = (v) => v !== undefined && String(v).trim() !== '';

/**
 * Parse the suite's settings: `CR_CALIBRATE_BILLION_IDS` (ids a segment, default 1,000,000,000), `_SHAPES` (a comma list of
 * wide, dense and run, default all three), `_READS` (cold reads of each verb per shape, default 20) and `_WIDE_CHUNKS`
 * (the wide shape's chunks, default all 65,536; a smaller count with fewer ids is a rehearsal's size).
 */
function resolveBillionKnobs(env) {
  const whole = (raw, fallback, label, min) => {
    if (!isSet(raw)) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min)
      throw new Error(`${label} is "${raw}"; expected an integer of at least ${min}`);
    return n;
  };
  const ids = whole(
    env.CR_CALIBRATE_BILLION_IDS,
    DEFAULT_BILLION_IDS,
    'CR_CALIBRATE_BILLION_IDS',
    1000,
  );
  const reads = whole(
    env.CR_CALIBRATE_BILLION_READS,
    DEFAULT_BILLION_READS,
    'CR_CALIBRATE_BILLION_READS',
    0,
  );
  const wideChunks = isSet(env.CR_CALIBRATE_BILLION_WIDE_CHUNKS)
    ? whole(env.CR_CALIBRATE_BILLION_WIDE_CHUNKS, undefined, 'CR_CALIBRATE_BILLION_WIDE_CHUNKS', 1)
    : undefined;
  let shapes = [...SHAPE_NAMES];
  if (isSet(env.CR_CALIBRATE_BILLION_SHAPES)) {
    shapes = String(env.CR_CALIBRATE_BILLION_SHAPES)
      .split(',')
      .map((s) => s.trim());
    for (const s of shapes) {
      if (!SHAPE_NAMES.includes(s)) {
        throw new Error(
          `CR_CALIBRATE_BILLION_SHAPES names "${s}"; the shapes are ${SHAPE_NAMES.join(', ')}`,
        );
      }
    }
    if (new Set(shapes).size !== shapes.length) {
      throw new Error('CR_CALIBRATE_BILLION_SHAPES names a shape twice');
    }
  }
  return { ids, reads, shapes, wideChunks };
}

/**
 * Refuse a rehearsal that does not state its size or states one above {@link REHEARSE_MAX_IDS}. A rehearsal is the suite's
 * real path against MinIO on this machine, with no spend ceiling and no confirmation, and the suite's default size is a
 * billion ids: left to the default it would load that here, so the size must be set, on purpose, and small.
 */
function checkRehearseSize(env, knobs) {
  if (!isSet(env.CR_CALIBRATE_BILLION_IDS)) {
    throw new Error(
      `a rehearsal of the billion suite runs on this machine, and the suite's default size is ${DEFAULT_BILLION_IDS} ids; ` +
        `set CR_CALIBRATE_BILLION_IDS to a smoke size of at most ${REHEARSE_MAX_IDS} (with CR_CALIBRATE_BILLION_WIDE_CHUNKS ` +
        'to match, for example 2048)',
    );
  }
  if (knobs.ids > REHEARSE_MAX_IDS) {
    throw new Error(
      `CR_CALIBRATE_BILLION_IDS is ${knobs.ids}; a rehearsal runs on this machine and loads at most ${REHEARSE_MAX_IDS} ids. ` +
        'The billion-id run is the CloudShell run (--run), or bench/billion.cjs with its stop rule',
    );
  }
}

/**
 * Parse `CR_CALIBRATE_BILLION_STOP_RULE`, a JSON object of local stop-rule thresholds (a rehearsal's own: it runs here),
 * `{}` when unset. A name that is not a threshold of the rule is refused.
 */
function resolveStopRuleKnob(env, known, rehearsing) {
  if (!isSet(env.CR_CALIBRATE_BILLION_STOP_RULE)) return {};
  if (!rehearsing) {
    throw new Error(
      'CR_CALIBRATE_BILLION_STOP_RULE tunes the local stop rule, which only a rehearsal (--rehearse) runs; unset it',
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(env.CR_CALIBRATE_BILLION_STOP_RULE);
  } catch {
    throw new Error('CR_CALIBRATE_BILLION_STOP_RULE is not JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('CR_CALIBRATE_BILLION_STOP_RULE must be a JSON object of thresholds');
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (!known.includes(k) || typeof v !== 'number') {
      throw new Error(
        `CR_CALIBRATE_BILLION_STOP_RULE: "${k}" is not a numeric threshold of the stop rule (${known.join(', ')})`,
      );
    }
  }
  return parsed;
}

/** Refuse a billion-suite setting made for a run of another suite. */
function refuseBillionKnobs(env, suite) {
  const set = BILLION_SUITE_KNOBS.filter((k) => isSet(env[k]));
  if (set.length > 0) {
    throw new Error(
      `${set.join(', ')} sizes the billion suite, which --suite ${suite} does not read; unset it, or run --suite billion`,
    );
  }
}

/** Refuse a setting of another suite under `--suite billion`, each one by name. */
function refuseOtherKnobsUnderBillion(env, others) {
  const set = others.filter((k) => isSet(env[k]));
  if (set.length > 0) {
    throw new Error(
      `${set.join(', ')} size another suite, which --suite billion does not read; unset ` +
        `${set.length === 1 ? 'it' : 'them'}, or set the billion suite's own knobs (${BILLION_SUITE_KNOBS.join(', ')})`,
    );
  }
}

/** Refuse an installed release that cannot load `sorted: true`, which the suite loads with (no id array is ever built). */
function checkSortedLoad(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(version));
  const since = SORTED_SINCE.split('.').map(Number);
  const have = m === null ? null : m.slice(1, 4).map(Number);
  const ok =
    have !== null &&
    (have[0] > since[0] ||
      (have[0] === since[0] &&
        (have[1] > since[1] || (have[1] === since[1] && have[2] >= since[2]))));
  if (!ok) {
    throw new Error(
      `the installed @cloudbitmaps/roaring is ${have === null ? `"${version}", which is not a version` : version}, and a release ` +
        `below ${SORTED_SINCE} has no sorted loads, which the billion suite loads with; ${SORTED_SINCE} is the first release that does. ` +
        `Nothing was created. Install it, or run from the ${SORTED_SINCE} release.`,
    );
  }
}

/** The most GET-class requests one cold `intersect` or `intersectCount` of a described shape can make. */
const readBound = (shape) => shape.intersect.gets + 4;

/**
 * The most each stage can request, and the total with the run's fixed requests.
 *
 *   w.reads       cold reads of each verb per shape
 *   w.shapes      [`describeShape`'s answer]
 *   w.discards    { perRun }: the samples a run may discard, each at the costliest sample's bound
 *   w.retryBound, w.fixedPuts, w.fixedGets
 */
function projectBillion(w) {
  const add = (a, b) => ({ put: a.put + b.put, get: a.get + b.get });
  const stages = Object.fromEntries(BILLION_STAGES.map((n) => [n, { put: 0, get: 0 }]));
  for (const s of w.shapes) {
    for (const side of s.sides) {
      stages.billionLoad = add(stages.billionLoad, loadBound(side.objectBytes, w.retryBound));
    }
    stages.billionIntersect.get += w.reads * readBound(s);
    stages.billionCount.get += w.reads * readBound(s);
    // A cold count of each side per read, and one cold has() per probe.
    stages.billionPoint.get += w.reads * 2 * s.count.gets + s.probeCount * (s.has.gets + 1);
  }
  const perRun = w.discards?.perRun;
  if (!Number.isInteger(perRun) || perRun < 0) {
    throw new Error(`discards.perRun must be a non-negative integer, got ${perRun}`);
  }
  const costliest = Math.max(0, ...w.shapes.map(readBound));
  const discards = { put: 0, get: w.reads > 0 ? perRun * costliest : 0 };
  const put = Object.values(stages).reduce((n, s) => n + s.put, 0) + w.fixedPuts;
  const getSum = Object.values(stages).reduce((n, s) => n + s.get, 0) + w.fixedGets + discards.get;
  return {
    stages,
    discards,
    costliestSample: costliest,
    total: { put, get: Math.max(getSum, put) },
  };
}

/** The exact requests each stage makes when nothing races it. */
function expectedBillion(w) {
  const stages = Object.fromEntries(BILLION_STAGES.map((n) => [n, { put: 0, get: 0 }]));
  for (const s of w.shapes) {
    for (const side of s.sides) {
      const r = firstLoadRequests(partsOf(side.objectBytes));
      stages.billionLoad.put += r.put;
      stages.billionLoad.get += r.get;
    }
    stages.billionIntersect.get += w.reads * s.intersect.gets;
    stages.billionCount.get += w.reads * s.intersect.gets;
    stages.billionPoint.get += w.reads * 2 * s.count.gets + s.probeCount * s.has.gets;
  }
  return stages;
}

module.exports = {
  BILLION_STAGES,
  SORTED_SINCE,
  DEFAULT_BILLION_IDS,
  DEFAULT_BILLION_READS,
  BILLION_SUITE_KNOBS,
  resolveBillionKnobs,
  REHEARSE_MAX_IDS,
  billionMemoryFloorMB,
  checkRehearseSize,
  resolveStopRuleKnob,
  refuseBillionKnobs,
  refuseOtherKnobsUnderBillion,
  checkSortedLoad,
  readBound,
  projectBillion,
  expectedBillion,
};
