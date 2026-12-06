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
const { SHAPE_NAMES, SMOKE_IDS, SMOKE_WIDE_CHUNKS } = require('./billion-shapes.cjs');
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
const REHEARSE_MAX_IDS = SMOKE_IDS;

/** The settings only this suite reads: a run of another suite that sets one is refused, since it would ignore it. */
const BILLION_SUITE_KNOBS = Object.freeze([
  'CR_CALIBRATE_BILLION_IDS',
  'CR_CALIBRATE_BILLION_SHAPES',
  'CR_CALIBRATE_BILLION_READS',
  'CR_CALIBRATE_BILLION_WIDE_CHUNKS',
  'CR_CALIBRATE_BILLION_STOP_RULE',
]);

/**
 * The memory a run needs before it starts: PROVISIONAL until the local one-billion-id run measures the peak at 65,536 chunks.
 *
 * The floor is 1.25 x (147 + 0.052 x chunks) MiB, which is 4,444 MiB at a billion ids' 65,536 chunks. The constants were set from earlier,
 * shorter local runs and are kept; the runs below do not support them as a measurement and the floor is neither raised nor
 * lowered from them. `bench/billion.cjs`, 10,000,000 ids, the wide shape, 20 rounds of the cold reads (the S3 default), the
 * process's high-water resident set, the cold intersect being the phase that peaks, two runs at each chunk count:
 *
 *   1,024 chunks   216 and 234 MiB, median 225
 *   2,048 chunks   328 and 337 MiB, median 332.5
 *   load           a flat ~76 MiB at every size (the sorted load streams a chunk at a time)
 *
 * The line through the two medians is 0.105 MiB a chunk over a base of 117.5 MiB (332.5 - 0.105 x 2,048); at 65,536 chunks that
 * is about 7,000 MiB, and 8,750 MiB with the margin: 1.6 times the floor in force (2.0 times with the margin). Against that, the
 * live ArrayBuffer bytes grew only from 82 to 92 MiB between 1,024 and 2,048 chunks in earlier runs, which suggests a plateau.
 * The two readings of a 10,000,000-id run disagree, so the local one-billion-id run (the same engine at the same chunk count)
 * sets the floor next: its peak plus the S3 driver's bounded buffers (an 8 MiB part, about eight 1 MiB reads in flight, the
 * SDK), times the margin. What stops a run that outgrows its machine is the timer watch (`billion-watch.cjs`), under `--run`
 * and `--rehearse`, not this floor. The floor never falls below the large suite's.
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
        `to match, for example ${SMOKE_WIDE_CHUNKS})`,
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
 * The thresholds of the stop rule a real run (`--run`) applies: the resident set, the machine's free memory and the wall
 * time. A run on S3 writes nothing locally and shares its machine with nobody it could starve, so the load average and
 * the free disk are a rehearsal's alone.
 */
const RUN_STOP_KEYS = Object.freeze(['rssMaxBytes', 'memoryFreeMinPct', 'budgetMs']);

/**
 * Parse `CR_CALIBRATE_BILLION_STOP_RULE`, a JSON object of local stop-rule thresholds, `{}` when unset. A rehearsal takes
 * every threshold of the rule (`known`); `--run` takes {@link RUN_STOP_KEYS}; a projection runs no rule and refuses the
 * setting. A name that is not a threshold of the mode, or a value that is not a finite number, is refused.
 */
function resolveStopRuleKnob(env, known, mode) {
  if (!isSet(env.CR_CALIBRATE_BILLION_STOP_RULE)) return {};
  if (mode !== 'rehearse' && mode !== 'run') {
    throw new Error(
      'CR_CALIBRATE_BILLION_STOP_RULE tunes the local stop rule, which only a rehearsal (--rehearse) or a run (--run) applies; unset it',
    );
  }
  const allowed = mode === 'run' ? known.filter((k) => RUN_STOP_KEYS.includes(k)) : known;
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
    if (!allowed.includes(k) || typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(
        `CR_CALIBRATE_BILLION_STOP_RULE: "${k}" is not a finite numeric threshold of the stop rule under --${mode} (${allowed.join(', ')})`,
      );
    }
  }
  return parsed;
}

/** The thresholds a mode's stop rule runs with: the defaults, the settings' overrides, and under `--run` no load or disk limit. */
function stopThresholdsFor(mode, overrides) {
  return mode === 'run'
    ? { loadMax: Infinity, diskFreeMinBytes: 0, ...overrides }
    : { ...overrides };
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
  stopThresholdsFor,
  RUN_STOP_KEYS,
  refuseBillionKnobs,
  refuseOtherKnobsUnderBillion,
  checkSortedLoad,
  readBound,
  projectBillion,
  expectedBillion,
};
