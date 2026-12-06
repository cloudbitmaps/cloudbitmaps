import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
const engine = { CloudRoaring, MemoryStorage };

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
        CR_CALIBRATE_BILLION_IDS: '10000000',
        CR_CALIBRATE_BILLION_READS: '0',
        CR_CALIBRATE_BILLION_SHAPES: 'dense, run',
        CR_CALIBRATE_BILLION_WIDE_CHUNKS: '2048',
      }),
    ).toEqual({ ids: 10_000_000, reads: 0, shapes: ['dense', 'run'], wideChunks: 2048 });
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

const BUILT = existsSync(join(ROOT, 'packages/roaring/dist/index.js'));
describe('the rehearsal guard and the memory floor', () => {
  const knobs = (env: Env) => stages.resolveBillionKnobs(env);

  it('accepts a stated smoke size and refuses an unstated or large one', () => {
    const ok = { CR_CALIBRATE_BILLION_IDS: '10000000' };
    expect(() => stages.checkRehearseSize(ok, knobs(ok))).not.toThrow();
    expect(() => stages.checkRehearseSize({}, knobs({}))).toThrow(/set CR_CALIBRATE_BILLION_IDS/);
    expect(() => stages.checkRehearseSize({ CR_CALIBRATE_BILLION_IDS: '  ' }, knobs({}))).toThrow(
      /set CR_CALIBRATE_BILLION_IDS/,
    );
    const over = { CR_CALIBRATE_BILLION_IDS: '10000001' };
    expect(() => stages.checkRehearseSize(over, knobs(over))).toThrow(/at most 10000000/);
    expect(stages.REHEARSE_MAX_IDS).toBe(10_000_000);
  });

  it('sets the memory floor from the measured chunk count, 4,444 MiB at a billion ids', () => {
    expect(stages.billionMemoryFloorMB(knobs({}))).toBe(4_444);
    // The same arithmetic: 1.25 * (147 + 0.052 * 65,536) = 4,443.2.
    expect(Math.ceil(1.25 * (147 + 0.052 * 65_536))).toBe(4_444);
    // A smoke size's floor is far under the large suite's 768 MiB, which then governs.
    const smoke = knobs({
      CR_CALIBRATE_BILLION_IDS: '10000000',
      CR_CALIBRATE_BILLION_WIDE_CHUNKS: '2048',
    });
    expect(stages.billionMemoryFloorMB(smoke)).toBeLessThan(768);
    // The dense shape alone has far fewer chunks than the wide one.
    expect(
      stages.billionMemoryFloorMB(knobs({ CR_CALIBRATE_BILLION_SHAPES: 'dense' })),
    ).toBeLessThan(stages.billionMemoryFloorMB(knobs({})));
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
      CR_CALIBRATE_BILLION_IDS: '10000000',
      CR_CALIBRATE_BILLION_WIDE_CHUNKS: '2048',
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
      /runs on this machine.*set CR_CALIBRATE_BILLION_IDS.*at most 10000000/,
    );
    for (const ids of ['1000000000', '10000001']) {
      const out = harness(['--rehearse', '--suite', 'billion'], { CR_CALIBRATE_BILLION_IDS: ids });
      expect(out.status, ids).toBe(2);
      expect(out.stderr, ids).toMatch(/loads at most 10000000 ids/);
      expect(out.stderr, ids).not.toMatch(/resources:/);
    }
    // The size limit is for a rehearsal: the projection of a billion ids is still printed, and a smoke size is accepted.
    const projected = harness(['--suite', 'billion'], { CR_CALIBRATE_BILLION_IDS: '1000000000' });
    expect(projected.stderr).not.toMatch(/loads at most/);
  });

  it('keeps the stop-rule setting to a rehearsal, and to the rule’s own thresholds', () => {
    const smoke = {
      CR_CALIBRATE_BILLION_IDS: '10000000',
      CR_CALIBRATE_BILLION_WIDE_CHUNKS: '2048',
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
