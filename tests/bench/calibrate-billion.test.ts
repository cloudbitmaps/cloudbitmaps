import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { CloudRoaring, MemoryStorage } from '@/index';

// The billion suite (`--suite billion`): one segment of up to a billion ids, measured on S3 by the calibration harness. It is
// a suite of its own, with its own stages, bound, expected counts and evidence directory. Each claim it makes is held here
// to the real engine or to plain arithmetic, at a smoke size; no billion-id segment is loaded.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const stages = require_(join(ROOT, 'bench/lib/calibrate-billion-stages.cjs'));
const runner = require_(join(ROOT, 'bench/lib/calibrate-billion.cjs'));
const shapes = require_(join(ROOT, 'bench/lib/billion-shapes.cjs'));
const planning = require_(join(ROOT, 'bench/lib/billion-plan.cjs'));
const { countedBackend } = require_(join(ROOT, 'bench/lib/large-counts.cjs'));
const largeStages = require_(join(ROOT, 'bench/lib/calibrate-large-stages.cjs'));
const guards = require_(join(ROOT, 'bench/lib/calibrate-guards.cjs'));
const processLib = require_(join(ROOT, 'bench/lib/calibrate-process.cjs'));
const stopRule = require_(join(ROOT, 'bench/lib/billion-stop-rule.cjs'));
const engine = { CloudRoaring, MemoryStorage };
// The smoke size and the wide shape's smoke chunk count, from the one place the harness takes them.
const SMOKE_IDS: number = shapes.SMOKE_IDS;
const SMOKE_CHUNKS: number = shapes.SMOKE_WIDE_CHUNKS;

type Env = Record<string, string | undefined>;
type Bound = { put: number; get: number };

const SMOKE: [string, number, object][] = [
  ['wide', 3_000_000, { chunks: 512 }],
  ['dense', 2_000_000, {}],
  ['run', 6_000_000, {}],
];

async function describeAll() {
  const sources = [];
  const described = [];
  for (const [kind, ids, options] of SMOKE) {
    const source = shapes.planShape(kind, ids, options);
    sources.push(source);
    described.push(
      planning.describeShape(source, [
        await planning.calibrateObject(engine, source, 0),
        await planning.calibrateObject(engine, source, 1),
      ]),
    );
  }
  return { sources, described };
}

describe('the suite is named and its evidence kept apart', () => {
  it('is one of the suites, with an evidence directory and rehearsal file of its own', () => {
    expect(largeStages.suiteFrom(['--suite', 'billion'], {})).toEqual({
      suite: 'billion',
      source: '--suite',
    });
    expect(largeStages.suiteFrom([], { CR_CALIBRATE_SUITE: 'billion' }).suite).toBe('billion');
    expect(guards.suiteEvidenceDir('billion')).toBe('bench/calibration/billion');
    expect(guards.resultsFile(true, 'x', { suite: 'billion' })).toBe(
      'bench/calibrate-aws-rehearsal-billion.json',
    );
    expect(guards.resultsFile(false, '2026-12-05-abcde', { suite: 'billion' })).toBe(
      'bench/calibration/billion/2026-12-05-abcde.json',
    );
    expect(guards.resultsFile(false, '2026-12-05-abcde', { suite: 'billion', partial: true })).toBe(
      'bench/calibration/billion/2026-12-05-abcde.partial.json',
    );
  });

  it('names its files in the harness reference, which the evidence records', () => {
    for (const f of [
      'bench/lib/billion-plan.cjs',
      'bench/lib/billion-shapes.cjs',
      'bench/lib/calibrate-billion-stages.cjs',
      'bench/lib/calibrate-billion.cjs',
    ]) {
      expect(processLib.HARNESS_FILES, f).toContain(f);
    }
  });
});

describe('the suite’s settings', () => {
  it('defaults to a billion ids, all three shapes and 20 cold reads', () => {
    expect(stages.resolveBillionKnobs({})).toEqual({
      ids: 1_000_000_000,
      reads: 20,
      shapes: ['wide', 'dense', 'run'],
      wideChunks: undefined,
    });
  });

  it('takes each setting and refuses what it cannot read', () => {
    expect(
      stages.resolveBillionKnobs({
        CR_CALIBRATE_BILLION_IDS: String(SMOKE_IDS),
        CR_CALIBRATE_BILLION_READS: '0',
        CR_CALIBRATE_BILLION_SHAPES: 'dense, run',
        CR_CALIBRATE_BILLION_WIDE_CHUNKS: String(SMOKE_CHUNKS),
      }),
    ).toEqual({ ids: SMOKE_IDS, reads: 0, shapes: ['dense', 'run'], wideChunks: SMOKE_CHUNKS });
    for (const [knob, value, message] of [
      ['CR_CALIBRATE_BILLION_IDS', 'lots', /expected an integer of at least 1000/],
      ['CR_CALIBRATE_BILLION_IDS', '10', /expected an integer of at least 1000/],
      ['CR_CALIBRATE_BILLION_READS', '-1', /expected an integer of at least 0/],
      ['CR_CALIBRATE_BILLION_SHAPES', 'wide,tall', /names "tall"/],
      ['CR_CALIBRATE_BILLION_SHAPES', 'wide,wide', /names a shape twice/],
      ['CR_CALIBRATE_BILLION_WIDE_CHUNKS', '0', /expected an integer of at least 1/],
    ] as const) {
      expect(() => stages.resolveBillionKnobs({ [knob]: value }), knob).toThrow(message);
    }
  });

  it('refuses a billion setting under another suite, and another suite’s under the billion one', () => {
    for (const suite of ['default', 'large', 'batch', 'multi']) {
      for (const knob of stages.BILLION_SUITE_KNOBS) {
        expect(() => stages.refuseBillionKnobs({ [knob]: '1' }, suite), `${suite} ${knob}`).toThrow(
          new RegExp(`${knob} sizes the billion suite`),
        );
      }
    }
    expect(() =>
      stages.refuseBillionKnobs({ CR_CALIBRATE_BILLION_READS: ' ' }, 'large'),
    ).not.toThrow();
    expect(() =>
      stages.refuseOtherKnobsUnderBillion({ CR_CALIBRATE_SEGMENTS: '2' }, [
        'CR_CALIBRATE_SEGMENTS',
      ]),
    ).toThrow(/CR_CALIBRATE_SEGMENTS size another suite/);
    expect(() => stages.refuseOtherKnobsUnderBillion({}, ['CR_CALIBRATE_SEGMENTS'])).not.toThrow();
  });

  it('refuses a release with no sorted load, and takes 0.23.0 and above', () => {
    for (const bad of ['0.22.9', '0.22.0', 'next', '']) {
      expect(() => stages.checkSortedLoad(bad), bad).toThrow(/no sorted loads/);
    }
    for (const ok of ['0.23.0', '0.27.0', '1.0.0', '0.24.1-rc.1']) {
      expect(() => stages.checkSortedLoad(ok), ok).not.toThrow();
    }
  });
});

describe('the bound and the expected requests', { timeout: 15_000 }, () => {
  it('bound every stage at or above its expected requests, and read none of it as PUT-class', async () => {
    const { described } = await describeAll();
    const w = {
      reads: 3,
      shapes: described,
      discards: { perRun: 5 },
      retryBound: 4,
      fixedPuts: 10,
      fixedGets: 11,
    };
    const bound = stages.projectBillion(w);
    const expected = stages.expectedBillion(w) as Record<string, Bound>;
    expect(Object.keys(bound.stages)).toEqual(stages.BILLION_STAGES);
    expect(Object.keys(expected)).toEqual(stages.BILLION_STAGES);
    for (const name of stages.BILLION_STAGES) {
      expect(bound.stages[name].put, name).toBeGreaterThanOrEqual(expected[name]!.put);
      expect(bound.stages[name].get, name).toBeGreaterThanOrEqual(expected[name]!.get);
    }
    expect(expected.billionIntersect!.put).toBe(0);
    expect(bound.total.get).toBeGreaterThan(Object.values(expected).reduce((n, e) => n + e.get, 0));
    expect(() => stages.projectBillion({ ...w, discards: {} })).toThrow(/discards.perRun/);
  });

  it('bounds a cold read at or above what the engine makes of each smoke shape', async () => {
    const { sources, described } = await describeAll();
    const { loader, cold, calls, zero } = await countedBackend(engine);
    for (const [i, shape] of described.entries()) {
      const source = sources[i];
      for (const side of [0, 1]) {
        await loader.load({ segment: shapes.segmentName(shape.kind, side) }, source.idsOf(side), {
          sorted: true,
        });
      }
      zero();
      const store = cold();
      const [a, b] = [0, 1].map((s) => store.segment(shapes.segmentName(shape.kind, s)));
      await a.intersectCount([b]);
      const made = calls.pointer + calls.tail + calls.range;
      expect(made).toBeLessThanOrEqual(stages.readBound(shape));
      expect(made).toBe(shape.intersect.gets);
    }
  });
});

describe(
  'the stages, run over an in-memory store with the harness’s pieces faked',
  { timeout: 15_000 },
  () => {
    it('load each side sorted, read every round exact, and record the expected requests', async () => {
      const { sources, described } = await describeAll();
      const { loader, cold, calls } = await countedBackend(engine);
      const record: Record<string, Record<string, unknown>> = {};
      const loadsMade: { segment: string; ids: number }[] = [];
      const sortedSeen: boolean[] = [];
      const median = (xs: number[]) =>
        [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
      const ctx = {
        stage: async (name: string, { run }: { run: () => Promise<Record<string, unknown>> }) => {
          record[name] = await run();
        },
        sample: async (_of: string, _i: number, fn: () => Promise<unknown>) => fn(),
        load: async (
          segment: string,
          ids: Iterable<number>,
          count: number,
          into: unknown[],
          options: { sorted?: boolean } = {},
        ) => {
          sortedSeen.push(options.sorted === true);
          const written = await loader.load({ segment }, ids as never, { sorted: true });
          loadsMade.push({ segment, ids: count });
          into.push({ segment, ids: count, objectBytes: written.size, multipart: false, parts: 0 });
        },
        perLoad: (xs: unknown[]) => xs,
        summarise: (xs: unknown[]) => ({ runs: xs.length }),
        snap: () => ({
          get: calls.pointer + calls.tail + calls.range,
          rangeN: calls.range,
          rangeBytes: calls.rangeBytes,
          suffixN: calls.tail,
          suffixBytes: 0,
          wholeN: calls.pointer,
          wholeBytes: 0,
          noObject: 0,
        }),
        startDepth: () => undefined,
        depthOf: () => ({ peakInFlight: 1, meanInFlight: 1, rounds: 1, requestMs: 0 }),
        checkCeiling: () => undefined,
        msSince: (t0: bigint) => Number(process.hrtime.bigint() - t0) / 1e6,
        median,
        spreadOf: (xs: number[]) => ({ p50ms: median(xs), p95ms: median(xs), p99ms: median(xs) }),
        timedStore: () => cold(),
        log: () => undefined,
        plan: { reads: 2, ids: 0, shapes: described, sources },
      };
      await runner.runBillionSuite(ctx);

      expect(loadsMade.map((l) => l.segment)).toEqual(
        described.flatMap((s: { kind: string }) =>
          [0, 1].map((side) => shapes.segmentName(s.kind, side)),
        ),
      );
      expect(sortedSeen.every(Boolean)).toBe(true);
      expect(Object.keys(record)).toEqual(stages.BILLION_STAGES);
      for (const name of ['billionIntersect', 'billionCount']) {
        const perShape = record[name]!.shapes as {
          shape: string;
          runs: number;
          exact: boolean;
          offExpected: number;
          medianGets: number;
        }[];
        expect(perShape.map((s) => s.shape)).toEqual(['wide', 'dense', 'run']);
        for (const [i, s] of perShape.entries()) {
          expect(s.runs).toBe(2);
          expect(s.exact).toBe(true);
          expect(s.offExpected, `${name} ${s.shape}`).toBe(0);
          expect(s.medianGets).toBe(described[i].intersect.gets);
        }
      }
      const points = record.billionPoint!.shapes as {
        count: { runs: number; offExpected: number };
        has: { runs: number; offExpected: number };
      }[];
      for (const [i, p] of points.entries()) {
        expect(p.count.runs).toBe(4);
        expect(p.count.offExpected).toBe(0);
        expect(p.has.runs).toBe(described[i].probeCount);
        expect(p.has.offExpected).toBe(0);
      }
      expect(record.billionLoad!.peakRssMB).toBeGreaterThan(0);
    });

    it('refuse a read that is not exact, naming the shape', async () => {
      const { sources, described } = await describeAll();
      const wrong = {
        ...described[0],
        expected: { ...described[0].expected, count: described[0].expected.count + 1 },
      };
      const { loader, cold } = await countedBackend(engine);
      for (const side of [0, 1]) {
        await loader.load({ segment: shapes.segmentName('wide', side) }, sources[0].idsOf(side), {
          sorted: true,
        });
      }
      const ctx = {
        stage: async (_n: string, { run }: { run: () => Promise<unknown> }) => {
          await run();
        },
        sample: async (_of: string, _i: number, fn: () => Promise<unknown>) => fn(),
        load: async (_s: string, _i: unknown, _c: number, into: unknown[]) => {
          into.push({ objectBytes: 1, multipart: false, parts: 0 });
        },
        perLoad: () => [],
        summarise: () => ({}),
        snap: () => ({
          get: 0,
          rangeN: 0,
          rangeBytes: 0,
          suffixN: 0,
          suffixBytes: 0,
          wholeN: 0,
          wholeBytes: 0,
          noObject: 0,
        }),
        startDepth: () => undefined,
        depthOf: () => ({}),
        checkCeiling: () => undefined,
        msSince: () => 0,
        median: () => 0,
        spreadOf: () => ({}),
        timedStore: () => cold(),
        log: () => undefined,
        plan: { reads: 1, ids: 0, shapes: [wrong], sources: [sources[0]] },
      };
      await expect(runner.runBillionSuite(ctx)).rejects.toThrow(
        /wide: intersect returned .* expected exactly/,
      );
    });
  },
);

describe('the run path is guarded like a rehearsal', { timeout: 15_000 }, () => {
  // A faked harness context whose load never finishes on its own: it waits, as a long phase does, so the timer is what ends it.
  const waitingContext = (torn: string[]) => {
    const ctx = {
      stage: async (name: string, { run }: { run: () => Promise<unknown> }) => {
        torn.push(`stage ${name}`);
        await run();
      },
      sample: async (_o: string, _i: number, fn: () => Promise<unknown>) => fn(),
      load: async () => {
        await new Promise((done) => setTimeout(done, 5_000));
      },
      perLoad: (xs: unknown[]) => xs,
      summarise: (xs: unknown[]) => ({ runs: xs.length }),
      log: () => undefined,
      checkCeiling: () => undefined,
      plan: {
        reads: 0,
        shapes: [{ kind: 'wide', ids: 1, chunks: 1, objectBytes: 1 }],
        sources: [{ idsOf: () => [] }],
      },
    };
    return ctx;
  };
  // A machine that is healthy at the check before a phase and has a resident set over the cap by the first tick.
  const growing = (capBytes: number) => {
    let reads = 0;
    return () => {
      reads += 1;
      return {
        load1: 0,
        memoryFreePct: 90,
        rssBytes: reads === 1 ? 1 : capBytes + 1,
        diskFreeBytes: 1e12,
      };
    };
  };

  for (const mode of ['run', 'rehearse'] as const) {
    it(`stops a ${mode} in the middle of a phase when the resident set crosses its cap, and exits 3`, async () => {
      const seen: string[] = [];
      const started = Date.now();
      const failure = await runner
        .runGuardedBillionSuite(waitingContext(seen), {
          mode,
          thresholds: stages.stopThresholdsFor(mode, { rssMaxBytes: 1_000_000 }),
          read: growing(1_000_000),
          checkEveryMs: 10,
        })
        .then(
          () => null,
          (err: Error) => err,
        );
      expect(failure?.name).toBe('StopRuleError');
      expect(failure?.message).toMatch(/resident set.*on the timer/);
      expect(Date.now() - started, 'the timer, not the 5 s load, ended it').toBeLessThan(3_000);
      expect(seen).toEqual(['stage billionLoad']);
      expect(runner.stopExitCode(failure)).toBe(3);
      expect(runner.stopExitCode(new Error('a read failed'))).toBeNull();
    });
  }

  it('stops a run on the memory floor and on the wall budget, and has no load or disk limit', async () => {
    const stopped = (thresholds: object, read: () => object) =>
      runner
        .runGuardedBillionSuite(waitingContext([]), {
          mode: 'run',
          thresholds: stages.stopThresholdsFor('run', thresholds),
          read,
          checkEveryMs: 10,
        })
        .then(
          () => null,
          (err: Error) => err,
        );
    let n = 0;
    const lowMemory = () => ({
      load1: 0,
      memoryFreePct: n++ === 0 ? 90 : 3,
      rssBytes: 1,
      diskFreeBytes: 1e12,
    });
    expect((await stopped({}, lowMemory))?.message).toMatch(/memory free is 3%/);
    let clock = 0;
    const base = { load1: 0, memoryFreePct: 90, rssBytes: 1, diskFreeBytes: 1e12 };
    const late = await runner
      .runGuardedBillionSuite(waitingContext([]), {
        mode: 'run',
        thresholds: stages.stopThresholdsFor('run', { budgetMs: 100 }),
        read: () => base,
        now: () => (clock += 60),
        checkEveryMs: 10,
      })
      .then(
        () => null,
        (err: Error) => err,
      );
    expect(late?.message).toMatch(/wall time passed its budget/);
    // A run applies neither the load limit nor the disk one.
    const busy = stopRule.createStopRule({
      read: () => ({ load1: 99, memoryFreePct: 90, rssBytes: 1, diskFreeBytes: 0 }),
      now: () => 0,
      thresholds: stages.stopThresholdsFor('run', {}),
    });
    expect(() => busy.check('x')).not.toThrow();
  });

  it('takes the stop-rule setting under --run for its three limits only, each a finite number', () => {
    const known = Object.keys(stopRule.DEFAULT_THRESHOLDS);
    const env = (v: string) => ({ CR_CALIBRATE_BILLION_STOP_RULE: v });
    expect(stages.RUN_STOP_KEYS).toEqual(['rssMaxBytes', 'memoryFreeMinPct', 'budgetMs']);
    expect(
      stages.resolveStopRuleKnob(env('{"rssMaxBytes":5e9,"memoryFreeMinPct":10}'), known, 'run'),
    ).toEqual({ rssMaxBytes: 5e9, memoryFreeMinPct: 10 });
    expect(stages.resolveStopRuleKnob(env('{"loadMax":9}'), known, 'rehearse')).toEqual({
      loadMax: 9,
    });
    for (const bad of ['{"loadMax":9}', '{"diskFreeMinBytes":1}', '{"rssMaxBytes":1e999}']) {
      expect(() => stages.resolveStopRuleKnob(env(bad), known, 'run'), bad).toThrow(
        /finite numeric threshold.*under --run/,
      );
    }
    expect(() =>
      stages.resolveStopRuleKnob(env('{"rssMaxBytes":1e999}'), known, 'rehearse'),
    ).toThrow(/finite numeric threshold/);
    expect(() => stages.resolveStopRuleKnob(env('{"rssMaxBytes":1}'), known, 'project')).toThrow(
      /only a rehearsal \(--rehearse\) or a run \(--run\) applies/,
    );
    expect(stages.resolveStopRuleKnob({}, known, 'run')).toEqual({});
  });
});

const BUILT = existsSync(join(ROOT, 'packages/roaring/dist/index.js'));
describe('the rehearsal guard and the memory floor', () => {
  const knobs = (env: Env) => stages.resolveBillionKnobs(env);

  it('accepts a stated smoke size and refuses an unstated or large one', () => {
    const ok = { CR_CALIBRATE_BILLION_IDS: String(SMOKE_IDS) };
    expect(() => stages.checkRehearseSize(ok, knobs(ok))).not.toThrow();
    expect(() => stages.checkRehearseSize({}, knobs({}))).toThrow(/set CR_CALIBRATE_BILLION_IDS/);
    expect(() => stages.checkRehearseSize({ CR_CALIBRATE_BILLION_IDS: '  ' }, knobs({}))).toThrow(
      /set CR_CALIBRATE_BILLION_IDS/,
    );
    const over = { CR_CALIBRATE_BILLION_IDS: String(SMOKE_IDS + 1) };
    expect(() => stages.checkRehearseSize(over, knobs(over))).toThrow(
      new RegExp(`at most ${SMOKE_IDS}`),
    );
    expect(stages.REHEARSE_MAX_IDS).toBe(SMOKE_IDS);
    expect(SMOKE_IDS).toBe(10_000_000);
  });

  it('sets the memory floor from the measured peak, the driver’s bounded buffers and the SDK allowance, at 1,042 MiB for a billion ids', () => {
    // 1.25 x (589 measured + 16 upload + 128 reads + 100 SDK) = 1,041.25.
    expect(Math.ceil(1.25 * (589 + 2 * 8 + 2 * 32 * 1 * 2 + 100))).toBe(1_042);
    expect(stages.billionMemoryFloorMB(knobs({}))).toBe(1_042);
    // It does not follow the chunk count or the shapes: every shape, and a narrowed wide shape, is held to the same floor.
    for (const shapes of ['wide', 'dense', 'run', 'dense,run']) {
      expect(
        stages.billionMemoryFloorMB(knobs({ CR_CALIBRATE_BILLION_SHAPES: shapes })),
        shapes,
      ).toBe(1_042);
    }
    expect(stages.billionMemoryFloorMB(knobs({ CR_CALIBRATE_BILLION_WIDE_CHUNKS: '2048' }))).toBe(
      1_042,
    );
    // One floor for every size: a smoke size is held to it too, never below the large suite's 768 MiB.
    const smoke = knobs({
      CR_CALIBRATE_BILLION_IDS: String(SMOKE_IDS),
      CR_CALIBRATE_BILLION_WIDE_CHUNKS: String(SMOKE_CHUNKS),
    });
    expect(stages.billionMemoryFloorMB(smoke)).toBe(1_042);
    expect(stages.billionMemoryFloorMB(smoke)).toBeGreaterThanOrEqual(
      largeStages.LARGE_MIN_MEMORY_MB,
    );
    // One id more than the smoke size is a billion-size run's floor.
    expect(
      stages.billionMemoryFloorMB(knobs({ CR_CALIBRATE_BILLION_IDS: String(SMOKE_IDS + 1) })),
    ).toBe(1_042);
  });
});

describe('the billion suite never starts below the large suite’s floor', () => {
  const knobs = (env: Env) => stages.resolveBillionKnobs(env);
  const have = (memoryMB: number) => ({ memoryMB, diskMB: 100_000 });
  const sizes = [
    ['a billion ids', knobs({})],
    ['the smoke size', knobs({ CR_CALIBRATE_BILLION_IDS: String(SMOKE_IDS) })],
    [
      'a tiny size',
      knobs({ CR_CALIBRATE_BILLION_IDS: '1000', CR_CALIBRATE_BILLION_WIDE_CHUNKS: '1' }),
    ],
  ] as const;

  it('has a floor of at least 768 MiB at every size', () => {
    for (const [name, k] of sizes) {
      expect(stages.billionMemoryFloorMB(k), name).toBeGreaterThanOrEqual(768);
    }
  });

  it('refuses 1,030 MiB for the billion suite at every size, and accepts the floor', () => {
    for (const [name, k] of sizes) {
      const floor = stages.billionMemoryFloorMB(k);
      const suite = { suite: 'billion', memoryMB: floor };
      expect(() => largeStages.checkResources(have(1_030), {}, suite), name).toThrow(
        /the billion suite needs 1042 MiB/,
      );
      expect(() => largeStages.checkResources(have(floor), {}, suite), name).not.toThrow();
    }
  });

  it('keeps the large suite’s floor under a suite that names a lower one', () => {
    expect(() =>
      largeStages.checkResources(have(700), {}, { suite: 'billion', memoryMB: 500 }),
    ).toThrow(/needs 768 MiB/);
  });
});

describe('the buffers the memory floor counts', () => {
  const source = (file: string) => readFileSync(join(ROOT, file), 'utf8');

  it('are the constants the driver and the engine have', () => {
    expect(source('packages/s3/src/storage.ts')).toMatch(
      /const S3_PART_BYTES = 8 \* 1024 \* 1024;/,
    );
    expect(source('packages/core/src/core/engine.ts')).toMatch(
      /export const DEFAULT_INTERSECT_CONCURRENCY = 32;/,
    );
    expect(source('packages/core/src/core/crbm/format.ts')).toMatch(
      /export const DEFAULT_MAX_BITMAP_BYTES = 1 << 20;/,
    );
    expect(source('packages/core/src/core/crbm/plan-reads.ts')).toMatch(
      /export const MAX_COALESCED_READ_BYTES: number = DEFAULT_MAX_BITMAP_BYTES;/,
    );
  });
});

describe('the smoke size the README names', () => {
  it('states the smoke size and chunk count the code takes them from, and the floor as measured', () => {
    const readme = readFileSync(join(ROOT, 'bench/README.md'), 'utf8');
    expect(readme).toContain(SMOKE_IDS.toLocaleString('en-US'));
    expect(readme).toContain(`${SMOKE_CHUNKS.toLocaleString('en-US')} chunks`);
    expect(readme).toContain('1,042 MiB');
    expect(readme).not.toMatch(/provisional/i);
  });
});

describe('the harness, run', () => {
  const home = mkdtempSync(join(tmpdir(), 'calib-billion-no-aws-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const harness = (args: string[], env: Env = {}) =>
    spawnSync(process.execPath, [join(ROOT, 'bench', 'calibrate-aws.cjs'), ...args], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        AWS_CONFIG_FILE: join(home, 'no-config'),
        AWS_SHARED_CREDENTIALS_FILE: join(home, 'no-credentials'),
        AWS_EC2_METADATA_DISABLED: 'true',
        ...(env as Record<string, string>),
      },
      encoding: 'utf8',
      timeout: 120_000,
    });

  it('refuses the other suites’ settings under --suite billion, and its own elsewhere, with exit code 2', () => {
    for (const [knob, value] of [
      ['CR_CALIBRATE_SEGMENTS', '5'],
      ['CR_CALIBRATE_LARGE_READS', '5'],
      ['CR_CALIBRATE_MULTI_READS', '5'],
    ] as const) {
      const out = harness(['--suite', 'billion'], { [knob]: value });
      expect(out.status, knob).toBe(2);
      expect(out.stderr, knob).toContain(knob);
    }
    for (const args of [[], ['--suite', 'large'], ['--suite', 'batch'], ['--suite', 'multi']]) {
      const out = harness(args, { CR_CALIBRATE_BILLION_READS: '1' });
      expect(out.status, args.join(' ')).toBe(2);
      expect(out.stderr).toMatch(/CR_CALIBRATE_BILLION_READS sizes the billion suite/);
    }
    const bad = harness(['--suite', 'billion'], { CR_CALIBRATE_BILLION_IDS: 'many' });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toMatch(/expected an integer of at least 1000/);
  });

  it('says which suite runs first, and refuses a rehearsal below the floor before it creates anything', () => {
    const out = harness(['--rehearse', '--suite', 'billion'], {
      CR_CALIBRATE_BILLION_IDS: String(SMOKE_IDS),
      CR_CALIBRATE_BILLION_WIDE_CHUNKS: String(SMOKE_CHUNKS),
      CR_CALIBRATE_LARGE_MIN_MEMORY_MB: '999999999',
    });
    expect(out.status).toBe(2);
    expect(out.stdout).toMatch(/calibrate: suite: billion \(named by --suite\)/);
    expect(out.stderr).toMatch(/the billion suite needs 999999999 MiB/);
    expect(out.stderr).toMatch(/Nothing was created/);
  });

  it('refuses a rehearsal that does not state its size, or states a billion, before it creates anything', () => {
    // The default size is a billion ids, and a rehearsal runs on this machine with no money guards.
    const unset = harness(['--rehearse', '--suite', 'billion']);
    expect(unset.status).toBe(2);
    expect(unset.stderr).toMatch(
      new RegExp(`runs on this machine.*set CR_CALIBRATE_BILLION_IDS.*at most ${SMOKE_IDS}`),
    );
    for (const ids of ['1000000000', String(SMOKE_IDS + 1)]) {
      const out = harness(['--rehearse', '--suite', 'billion'], { CR_CALIBRATE_BILLION_IDS: ids });
      expect(out.status, ids).toBe(2);
      expect(out.stderr, ids).toMatch(new RegExp(`loads at most ${SMOKE_IDS} ids`));
      expect(out.stderr, ids).not.toMatch(/resources:/);
    }
    // The size limit is for a rehearsal: the projection of a billion ids is still printed, and a smoke size is accepted.
    const projected = harness(['--suite', 'billion'], { CR_CALIBRATE_BILLION_IDS: '1000000000' });
    expect(projected.stderr).not.toMatch(/loads at most/);
  });

  it('keeps the stop-rule setting to a rehearsal, and to the rule’s own thresholds', () => {
    const smoke = {
      CR_CALIBRATE_BILLION_IDS: String(SMOKE_IDS),
      CR_CALIBRATE_BILLION_WIDE_CHUNKS: String(SMOKE_CHUNKS),
    };
    for (const args of [['--suite', 'billion'], ['--suite', 'large'], []]) {
      const out = harness(args, { ...smoke, CR_CALIBRATE_BILLION_STOP_RULE: '{"loadMax":1}' });
      expect(out.status, args.join(' ')).toBe(2);
      expect(out.stderr, args.join(' ')).toMatch(/CR_CALIBRATE_BILLION_STOP_RULE/);
    }
    for (const bad of ['{"nope":1}', '[1]', 'not json', '{"loadMax":"six"}']) {
      const out = harness(['--rehearse', '--suite', 'billion'], {
        ...smoke,
        CR_CALIBRATE_BILLION_STOP_RULE: bad,
      });
      expect(out.status, bad).toBe(2);
      expect(out.stderr, bad).toMatch(/CR_CALIBRATE_BILLION_STOP_RULE/);
    }
  });

  it.skipIf(!BUILT)('prints the projection at a billion ids and touches nothing', () => {
    const out = harness(['--suite', 'billion']);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain('PROJECTION ONLY');
    expect(out.stdout).toMatch(/wide\s+1000000000\s+65536\s+538574960\s+65\s+68\s+1038/);
    expect(out.stdout).toMatch(/dense\s+1000000000\s+18311\s+150498221\s+18\s+21\s+294/);
    expect(out.stdout).toMatch(/projected \$\s+0\.02/);
  });

  it.skipIf(!BUILT)('refuses to run above the ceiling, before anything is created', () => {
    const out = harness(['--suite', 'billion', '--run'], {
      CR_CALIBRATE_REGION: 'us-east-1',
      CR_CALIBRATE_MAX_USD: '0.001',
      CR_CALIBRATE_CONFIRM: 'yes-spend-money',
    });
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/projected \$0\.02\d* meets or exceeds the \$0\.001 ceiling/);
    expect(out.stderr).toMatch(/nothing was created/);
  });
});
