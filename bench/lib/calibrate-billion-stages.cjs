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
 * The memory a run needs before it starts, in MiB: the measured process peak, plus what the S3 driver holds that a local
 * run does not, plus the SDK's own overhead, times a 1.25 margin.
 *
 *   measured    589 MiB, the process's high-water resident set in the local one-billion-id run 2026-12-06-eeaa7 (darwin-arm64,
 *               Node v24.22.3, 11 CPUs, LocalFs on the local disk, 20 cold rounds of each read): 589 for the wide shape
 *               (65,536 chunks), 586 for the dense shape (18,311) and 298 for the run shape. The cold `intersect` is the
 *               phase that peaks.
 *   upload      16 MiB: the driver buffers one 8 MiB part as the codec writes (`S3_PART_BYTES`, `S3MultipartSink`'s
 *               `pending` list in packages/s3/src/storage.ts) and joins it into one body to send (`concatBytes`), a second copy.
 *   reads       128 MiB: a cold `intersect` of two operands keeps a window of 32 ranges open on each
 *               (`DEFAULT_INTERSECT_CONCURRENCY`, packages/core/src/core/engine.ts), a range spans at most 1 MiB
 *               (`MAX_COALESCED_READ_BYTES`, packages/core/src/core/crbm/plan-reads.ts), and the driver holds a body twice
 *               while it joins it (`readBounded`'s pieces and the joined array, packages/s3/src/bounded-body.ts):
 *               2 x 32 x 1 x 2. The local run holds each range once, so this counts the in-flight bytes a second time: it
 *               over-counts on purpose.
 *   SDK         100 MiB, an ASSUMPTION: the AWS SDK's client, its HTTP handler with up to 128 sockets and its retry state
 *               cannot be measured without a cloud account. It is a round figure that is large against a client's
 *               resident size and small against the peak; the first run on S3 records the real peak.
 *
 * The floor is 1.25 x (589 + 16 + 128 + 100) = 1.25 x 833 = 1,041.25, so 1,042 MiB. It does not depend on the chunk count:
 * the peaks do not follow it (586 MiB at 18,311 chunks and 589 at 65,536, and 337 at most at 2,048 chunks with 10,000,000
 * ids), so the dense and run shapes are held to the wide shape's. A run of at most {@link REHEARSE_MAX_IDS} ids (the
 * smoke size, where the peak was 337 MiB at most over 2,048 chunks, 20 rounds) has the same arithmetic, 1.25 x (337 + 244)
 * = 726.25, so 727 MiB, under the large suite's floor, which then governs: the floor never falls below it.
 *
 * A Linux resident set can differ from this Mac's (the allocator returns freed memory on its own schedule), which is what
 * the margin and the timer watch are for: `billion-watch.cjs`, under `--run` and `--rehearse`, stops a run that outgrows
 * its machine with a clean teardown, so a floor that proves low costs a stop and not an out-of-memory kill.
 */
const BILLION_PROCESS_PEAK_MB = 589;
const SMOKE_PROCESS_PEAK_MB = 337;
const BILLION_UPLOAD_BUFFER_MB = 2 * 8;
const BILLION_READ_BUFFER_MB = 2 * 32 * 1 * 2;
const BILLION_SDK_ALLOWANCE_MB = 100;
const BILLION_MEMORY_MARGIN = 1.25;

/** MiB of memory available a run of these settings (`resolveBillionKnobs`'s answer) needs before it starts. */
function billionMemoryFloorMB(knobs) {
  const peak = knobs.ids > REHEARSE_MAX_IDS ? BILLION_PROCESS_PEAK_MB : SMOKE_PROCESS_PEAK_MB;
  return Math.ceil(
    BILLION_MEMORY_MARGIN *
      (peak + BILLION_UPLOAD_BUFFER_MB + BILLION_READ_BUFFER_MB + BILLION_SDK_ALLOWANCE_MB),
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
