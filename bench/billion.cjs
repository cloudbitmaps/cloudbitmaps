/*
 * The local billion-id run: one segment of a billion ids, on `LocalFsStorage` through a counting storage wrapper.
 *
 *   node bench/billion.cjs --project                 print the projection (shapes, object sizes, requests, bytes) and stop
 *   node bench/billion.cjs --smoke                   the same suite at 10,000,000 ids a segment: seconds, for the tests and CI
 *   node bench/billion.cjs                           the three shapes at 1,000,000,000 ids a segment
 *   node bench/billion.cjs --shape wide,dense,run    which shapes (default: all three)
 *   node bench/billion.cjs --ids 50000000            ids a segment
 *   node bench/billion.cjs --rounds 5                rounds of the cold reads (default 5)
 *   node bench/billion.cjs --budget-min 60           the wall-time budget, in minutes (default 60)
 *   node bench/billion.cjs --unsorted-peak           also one unsorted load of the wide shape, to record its peak memory
 *   node bench/billion.cjs --check-every-ms 20000   how often a long load checks the stop rule (default 20 s)
 *   node bench/billion.cjs --thresholds '{"loadMax":1}'   override a stop-rule threshold (the tests do, to make each fire)
 *   node bench/billion.cjs --out file.json           where the record goes (default bench/billion-local-run.json, ignored by git)
 *
 * `bench/README.md` ("The billion-id run") says what each phase records and the stop rule. Each shape runs in a child process of
 * its own, so its peak resident set is its own; a child writes one `BILLION_RESULT:` line and the parent assembles the record.
 * Loads are `sorted: true` from a generator and never from an id array. Every read is held to the shape's exact result
 * (count, key sum and offset sum of the intersection), and each phase is preceded by the stop rule's check.
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const workFolder = require('./lib/work-folder.cjs');
const {
  planShape,
  SHAPE_NAMES,
  checksumOf,
  checkChecksum,
  segmentName,
} = require('./lib/billion-shapes.cjs');
const { calibrateObject, describeShape, projectionLines } = require('./lib/billion-plan.cjs');
const {
  DEFAULT_THRESHOLDS,
  StopRuleError,
  createStopRule,
  readSystem,
} = require('./lib/billion-stop-rule.cjs');

const ROOT = path.resolve(__dirname, '..');
const BILLION = 1_000_000_000;
const SMOKE_IDS = 10_000_000;
/** The wide shape's chunk count in a smoke run: few enough that a chunk holds more than 4,096 ids, so it is a bitset. */
const SMOKE_WIDE_CHUNKS = 2_048;
const RESULT_PREFIX = 'BILLION_RESULT:';
/** How often a long load checks the stop rule, in milliseconds, unless `--check-every-ms` says otherwise. */
const CHECK_EVERY_MS = 20_000;

function library() {
  return require('@cloudbitmaps/roaring');
}

function parseArgs(argv) {
  const opts = {
    project: false,
    smoke: false,
    shapes: [...SHAPE_NAMES],
    ids: undefined,
    rounds: 5,
    budgetMin: 60,
    unsortedPeak: false,
    out: undefined,
    child: undefined,
    thresholds: {},
    checkEveryMs: CHECK_EVERY_MS,
  };
  const value = (i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${argv[i]} needs a value`);
    return v;
  };
  const whole = (flag, v, min) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min)
      throw new Error(`${flag} must be an integer of at least ${min}, got "${v}"`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--project') opts.project = true;
    else if (a === '--smoke') opts.smoke = true;
    else if (a === '--unsorted-peak') opts.unsortedPeak = true;
    else if (a === '--shape') {
      opts.shapes = value(i).split(',');
      i += 1;
      for (const s of opts.shapes) {
        if (!SHAPE_NAMES.includes(s))
          throw new Error(`--shape: "${s}" is not one of ${SHAPE_NAMES.join(', ')}`);
      }
    } else if (a === '--ids') opts.ids = whole(a, argv[(i += 1)], 1000);
    else if (a === '--rounds') opts.rounds = whole(a, argv[(i += 1)], 0);
    else if (a === '--budget-min') opts.budgetMin = whole(a, argv[(i += 1)], 1);
    else if (a === '--out') {
      opts.out = value(i);
      i += 1;
    } else if (a === '--child') {
      opts.child = value(i);
      i += 1;
    } else if (a === '--check-every-ms') {
      opts.checkEveryMs = whole(a, value(i), 0);
      i += 1;
    } else if (a === '--thresholds') {
      opts.thresholds = JSON.parse(value(i));
      i += 1;
      for (const k of Object.keys(opts.thresholds)) {
        if (!(k in DEFAULT_THRESHOLDS))
          throw new Error(`--thresholds: "${k}" is not a threshold of the stop rule`);
      }
    } else throw new Error(`unknown argument ${a}`);
  }
  opts.ids ??= opts.smoke ? SMOKE_IDS : BILLION;
  return opts;
}

/** The wide shape's chunk option for a run: every chunk, or the smoke count. */
const shapeOptions = (kind, opts) =>
  kind === 'wide' && opts.smoke ? { chunks: SMOKE_WIDE_CHUNKS } : {};

const percentile = (sorted, p) =>
  sorted.length === 0
    ? null
    : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
const latency = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    runs: sorted.length,
    p50ms: percentile(sorted, 50),
    p95ms: percentile(sorted, 95),
    p99ms: percentile(sorted, 99),
    minMs: sorted[0] ?? null,
    maxMs: sorted[sorted.length - 1] ?? null,
  };
};
const mib = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;
const peakRssMiB = () => Math.ceil(process.resourceUsage().maxRSS / 1024);

/**
 * Count what the engine asks of the storage driver and the registry: pointer reads, tail reads, range reads and their
 * bytes, and puts. `calls` is reset by `zero()`.
 */
function countingBackend(backend) {
  const calls = {};
  const zero = () => {
    Object.assign(calls, {
      pointer: 0,
      tail: 0,
      tailBytes: 0,
      range: 0,
      rangeBytes: 0,
      put: 0,
      putBytes: 0,
      list: 0,
    });
  };
  zero();
  const { storage, registry } = backend;
  const getTail = storage.getTail.bind(storage);
  storage.getTail = async (...args) => {
    const read = await getTail(...args);
    calls.tail += 1;
    calls.tailBytes += read.bytes?.length ?? 0;
    return read;
  };
  const getRange = storage.getRange.bind(storage);
  storage.getRange = async (key, offset, length) => {
    const bytes = await getRange(key, offset, length);
    calls.range += 1;
    calls.rangeBytes += bytes.length;
    return bytes;
  };
  const putImmutable = storage.putImmutable.bind(storage);
  storage.putImmutable = async (...args) => {
    const written = await putImmutable(...args);
    calls.put += 1;
    calls.putBytes += written.size;
    return written;
  };
  const list = storage.list.bind(storage);
  storage.list = (...args) => {
    calls.list += 1;
    return list(...args);
  };
  const get = registry.get.bind(registry);
  registry.get = (...args) => {
    calls.pointer += 1;
    return get(...args);
  };
  return { calls, zero };
}

const gets = (c) => c.pointer + c.tail + c.range;

/** Run one shape in this process: load both sides, then the rounds. Returns the shape's record. */
async function measureShape(kind, opts) {
  const { CloudRoaring, LocalFsStorage, MemoryStorage } = library();
  const plan = planShape(kind, opts.ids, shapeOptions(kind, opts));
  const folder = workFolder.make(os.tmpdir(), `crbm-billion-${kind}-`);
  const started = Date.now();
  const rule = createStopRule({
    read: () => readSystem(folder),
    now: Date.now,
    thresholds: {
      budgetMs: Math.max(60_000, opts.budgetMs - (Date.now() - opts.startedAt)),
      ...opts.thresholds,
    },
  });
  const log = (m) => console.error(`billion[${kind}]: ${m}`);
  let heapPeak = 0;
  let lastCheck = Date.now();
  const sample = () => {
    heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
  };
  /** The stop rule, as often as a generator reaches a chunk and the check is due. */
  const onChunk = () => {
    sample();
    if (Date.now() - lastCheck >= opts.checkEveryMs) {
      lastCheck = Date.now();
      rule.check(`${kind} load`);
    }
  };
  const record = {
    shape: kind,
    letter: plan.letter,
    ids: plan.ids,
    chunks: plan.chunks,
    sharedChunks: plan.sharedChunks,
    expected: plan.expected,
    phases: {},
  };
  try {
    rule.check(`${kind}, before the loads`);
    // The projection for this shape, from the engine on a few chunks, so the record can be read against it.
    const engine = { CloudRoaring, MemoryStorage };
    const described = describeShape(plan, [
      await calibrateObject(engine, plan, 0),
      await calibrateObject(engine, plan, 1),
    ]);
    record.projected = described;

    const backend = new LocalFsStorage(folder, { now: () => Date.now() });
    const { calls, zero } = countingBackend(backend);
    const loader = new CloudRoaring({ storage: backend, cache: { genTtlMs: 0 } });
    const cold = () => new CloudRoaring({ storage: backend, cache: { genTtlMs: 0 } });

    // ---- the loads: `sorted: true` from a generator ---------------------------------------------------------------
    const loads = [];
    for (const side of [0, 1]) {
      rule.check(`${kind}, before the load of side ${side}`);
      zero();
      const t0 = process.hrtime.bigint();
      const written = await loader.load(
        { segment: segmentName(kind, side) },
        plan.idsOf(side, onChunk),
        { sorted: true },
      );
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (!written.published)
        throw new Error(`the load of side ${side} was refused: ${written.reason}`);
      sample();
      loads.push({
        side,
        ms,
        idsPerSec: plan.ids / (ms / 1000),
        objectBytes: written.size,
        puts: calls.put,
        peakRssMiB: peakRssMiB(),
        peakHeapMiB: mib(heapPeak),
      });
      log(
        `loaded side ${side}: ${plan.ids} ids in ${(ms / 1000).toFixed(1)} s, ${written.size} bytes`,
      );
    }
    record.phases.load = {
      via: 'store.load({ sorted: true }) from a generator',
      loads,
      objectBytes: loads.map((l) => l.objectBytes),
    };

    // ---- the point reads ------------------------------------------------------------------------------------------
    rule.check(`${kind}, before the point reads`);
    const counts = [];
    for (const side of [0, 1]) {
      const store = cold();
      zero();
      const t0 = process.hrtime.bigint();
      const n = await store.segment(segmentName(kind, side)).count();
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (n !== plan.ids)
        throw new Error(`count() of side ${side} returned ${n}; expected exactly ${plan.ids}`);
      counts.push({ side, ms, count: n, gets: gets(calls) });
    }
    const has = [];
    for (const side of [0, 1]) {
      for (const probe of plan.probes(side)) {
        const store = cold();
        zero();
        const t0 = process.hrtime.bigint();
        const got = await store.segment(segmentName(kind, side)).has(probe.id);
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        if (got !== probe.present) {
          throw new Error(
            `has(${probe.id}) on side ${side} returned ${got}; expected exactly ${probe.present}`,
          );
        }
        has.push({
          side,
          id: probe.id,
          present: probe.present,
          ms,
          gets: gets(calls),
          rangeBytes: calls.rangeBytes,
        });
      }
    }
    record.phases.pointReads = {
      count: counts,
      has,
      countLatency: latency(counts.map((c) => c.ms)),
      hasLatency: latency(has.map((h) => h.ms)),
    };

    // ---- the cold combines ----------------------------------------------------------------------------------------
    const names = [segmentName(kind, 0), segmentName(kind, 1)];
    const intersectRuns = [];
    const countRuns = [];
    for (let round = 0; round < opts.rounds; round += 1) {
      rule.check(`${kind}, round ${round} intersect`);
      let store = cold();
      zero();
      let t0 = process.hrtime.bigint();
      const got = await checksumOf(store.segment(names[0]).intersect([store.segment(names[1])]));
      let ms = Number(process.hrtime.bigint() - t0) / 1e6;
      sample();
      checkChecksum(`${kind}: intersect (round ${round})`, got, plan.expected);
      intersectRuns.push({ round, ms, result: got, ...readOf(calls), peakRssMiB: peakRssMiB() });

      rule.check(`${kind}, round ${round} intersectCount`);
      store = cold();
      zero();
      t0 = process.hrtime.bigint();
      const n = await store.segment(names[0]).intersectCount([store.segment(names[1])]);
      ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (n !== plan.expected.count) {
        throw new Error(
          `${kind}: intersectCount returned ${n}; expected exactly ${plan.expected.count}`,
        );
      }
      countRuns.push({ round, ms, result: n, ...readOf(calls), peakRssMiB: peakRssMiB() });
      log(
        `round ${round}: intersect ${intersectRuns.at(-1).ms.toFixed(0)} ms, intersectCount ${ms.toFixed(0)} ms`,
      );
    }
    record.phases.intersect = {
      rounds: opts.rounds,
      cold: true,
      exact: true,
      latency: latency(intersectRuns.map((r) => r.ms)),
      runs: intersectRuns,
    };
    record.phases.intersectCount = {
      rounds: opts.rounds,
      cold: true,
      exact: true,
      latency: latency(countRuns.map((r) => r.ms)),
      runs: countRuns,
    };
    sample();
    record.peak = { rssMiB: peakRssMiB(), heapMiB: mib(heapPeak) };
    record.wallMs = Date.now() - started;
    record.stopped = null;
    return record;
  } catch (err) {
    const stop =
      err instanceof StopRuleError ? err : err?.cause instanceof StopRuleError ? err.cause : null;
    if (stop === null) throw err;
    record.stopped = stop.reason;
    record.peak = { rssMiB: peakRssMiB(), heapMiB: mib(heapPeak) };
    record.wallMs = Date.now() - started;
    return record;
  } finally {
    try {
      fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      /* the work folder's sentinel removes it if this could not */
    }
  }
}

const readOf = (c) => ({
  pointerReads: c.pointer,
  tailReads: c.tail,
  tailBytes: c.tailBytes,
  rangeReads: c.range,
  rangeBytes: c.rangeBytes,
  gets: gets(c),
});

/** The unsorted load of the wide shape, in this process: its peak memory is what it records. */
async function measureUnsorted(opts) {
  const { CloudRoaring, LocalFsStorage } = library();
  const plan = planShape('wide', opts.ids, shapeOptions('wide', opts));
  const folder = workFolder.make(os.tmpdir(), 'crbm-billion-unsorted-');
  try {
    const rule = createStopRule({
      read: () => readSystem(folder),
      now: Date.now,
      thresholds: { budgetMs: opts.budgetMs, ...opts.thresholds },
    });
    rule.check('unsorted load, before it starts');
    const before = peakRssMiB();
    const backend = new LocalFsStorage(folder, { now: () => Date.now() });
    const store = new CloudRoaring({ storage: backend, cache: { genTtlMs: 0 } });
    let heapPeak = 0;
    let lastCheck = Date.now();
    const t0 = process.hrtime.bigint();
    const written = await store.load(
      { segment: 'unsorted' },
      plan.idsOf(0, () => {
        heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
        if (Date.now() - lastCheck >= opts.checkEveryMs) {
          lastCheck = Date.now();
          rule.check('unsorted load');
        }
      }),
    );
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return {
      shape: 'wide',
      ids: plan.ids,
      ms,
      objectBytes: written.size,
      peakRssMiB: peakRssMiB(),
      rssBeforeMiB: before,
      peakHeapMiB: mib(heapPeak),
      stopped: null,
    };
  } catch (err) {
    const stop =
      err instanceof StopRuleError ? err : err?.cause instanceof StopRuleError ? err.cause : null;
    if (stop === null) throw err;
    return { shape: 'wide', ids: plan.ids, stopped: stop.reason, peakRssMiB: peakRssMiB() };
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

/** Run a child of this script for one task; its one `BILLION_RESULT:` line is returned parsed. */
function runChild(task, opts, extra = []) {
  const args = [
    __filename,
    '--child',
    task,
    ...(opts.smoke ? ['--smoke'] : []),
    '--thresholds',
    JSON.stringify(opts.thresholds),
    '--check-every-ms',
    String(opts.checkEveryMs),
    '--ids',
    String(opts.ids),
    '--rounds',
    String(opts.rounds),
    '--budget-min',
    String(Math.max(1, Math.ceil((opts.budgetMs - (Date.now() - opts.startedAt)) / 60_000))),
    ...extra,
  ];
  const stdout = execFileSync(process.execPath, ['--expose-gc', ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const line = stdout.split('\n').find((l) => l.startsWith(RESULT_PREFIX));
  if (line === undefined) throw new Error(`the ${task} child produced no result`);
  return JSON.parse(line.slice(RESULT_PREFIX.length));
}

async function project(opts) {
  const { CloudRoaring, MemoryStorage } = library();
  const { AWS_US_EAST_1_ONDEMAND } = await import('@cloudbitmaps/tools');
  const shapes = [];
  for (const kind of opts.shapes) {
    const plan = planShape(kind, opts.ids, shapeOptions(kind, opts));
    shapes.push(
      describeShape(plan, [
        await calibrateObject({ CloudRoaring, MemoryStorage }, plan, 0),
        await calibrateObject({ CloudRoaring, MemoryStorage }, plan, 1),
      ]),
    );
  }
  const { lines } = projectionLines({
    shapes,
    rounds: opts.rounds,
    prices: AWS_US_EAST_1_ONDEMAND.storage,
  });
  console.log(
    `billion: projection (nothing runs): ${opts.shapes.join(', ')} at ${opts.ids} ids a segment`,
  );
  for (const line of lines) console.log(line);
  console.log(
    `  stop rule    load >= ${DEFAULT_THRESHOLDS.loadMax} for ${DEFAULT_THRESHOLDS.loadSeconds} s, memory free < ${DEFAULT_THRESHOLDS.memoryFreeMinPct} %, ` +
      `RSS > ${DEFAULT_THRESHOLDS.rssMaxBytes / 1024 ** 3} GiB, disk free < ${DEFAULT_THRESHOLDS.diskFreeMinBytes / 1024 ** 3} GiB, wall time > ${opts.budgetMin} min`,
  );
  return shapes;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  opts.budgetMs = opts.budgetMin * 60_000;
  opts.startedAt = Date.now();

  if (opts.child === 'shape') {
    const record = await measureShape(opts.shapes[0], opts);
    process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(record)}\n`);
    return;
  }
  if (opts.child === 'unsorted') {
    process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(await measureUnsorted(opts))}\n`);
    return;
  }
  if (opts.child !== undefined) throw new Error(`unknown child task ${opts.child}`);

  await project(opts);
  if (opts.project) return;

  const record = {
    kind: 'billion-local',
    startedAt: new Date(opts.startedAt).toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpus: os.cpus().length,
    idsPerSegment: opts.ids,
    smoke: opts.smoke,
    rounds: opts.rounds,
    thresholds: { ...DEFAULT_THRESHOLDS, ...opts.thresholds },
    machineAtStart: readSystem(os.tmpdir()),
    shapes: [],
  };
  for (const kind of opts.shapes) {
    if (Date.now() - opts.startedAt > opts.budgetMs) {
      record.stopped = `the wall time passed its budget of ${opts.budgetMin} minutes before ${kind}`;
      break;
    }
    const result = runChild('shape', opts, ['--shape', kind]);
    record.shapes.push(result);
    if (result.stopped !== null) {
      record.stopped = `${kind}: ${result.stopped}`;
      break;
    }
  }
  if (opts.unsortedPeak && record.stopped === undefined && opts.shapes.includes('wide')) {
    record.unsortedLoad = runChild('unsorted', opts);
  }
  record.machineAtEnd = readSystem(os.tmpdir());
  record.wallMs = Date.now() - opts.startedAt;
  const out = path.resolve(ROOT, opts.out ?? 'bench/billion-local-run.json');
  fs.writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`billion: record written to ${path.relative(ROOT, out)}`);
  if (record.stopped !== undefined) {
    console.error(`billion: STOPPED — ${record.stopped}`);
    process.exitCode = 3;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err?.stack ?? err);
    process.exit(1);
  });
}

module.exports = { parseArgs, countingBackend, measureShape, SMOKE_IDS, SMOKE_WIDE_CHUNKS };
