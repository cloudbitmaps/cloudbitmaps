import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { CloudRoaring, MemoryStorage } from '@/index';

// What the billion-id suite projects before it runs: object bytes from the engine on a few chunks, and the requests of a
// cold read as arithmetic over the engine's range rule. Each is held here to the engine's own counts on the smoke shapes
// (the same shapes at a smaller size), and the billion-id figures are pinned against the layout's own arithmetic.
const require_ = createRequire(import.meta.url);
const shapes = require_('../../bench/lib/billion-shapes.cjs');
const planning = require_('../../bench/lib/billion-plan.cjs');
const { countedBackend } = require_('../../bench/lib/large-counts.cjs');
const engine = { CloudRoaring, MemoryStorage };

type Calibration = { fixedBytes: number; chunkBytes: number };
type Described = {
  sides: { objectBytes: number; parts: number; ranges: number; rangeBytes: number }[];
  objectBytes: number;
  loadPuts: number;
  intersect: { gets: number; range: number; pointer: number; tail: number; rangeBytes: number };
  count: { gets: number };
  has: { gets: number };
};

async function describe_(kind: string, ids: number, options: object = {}) {
  const plan = shapes.planShape(kind, ids, options);
  const calibrations: Calibration[] = [
    await planning.calibrateObject(engine, plan, 0),
    await planning.calibrateObject(engine, plan, 1),
  ];
  return { plan, described: planning.describeShape(plan, calibrations) as Described };
}

const SMOKE: [string, number, object][] = [
  ['wide', 3_000_000, { chunks: 512 }],
  ['dense', 2_000_000, {}],
  ['run', 6_000_000, {}],
];

describe('the projection of a shape is what the engine does at a smoke size', () => {
  it.each(SMOKE)('%s of %d ids', async (kind, ids, options) => {
    const { plan, described } = await describe_(kind, ids, options);
    const { loader, cold, calls, zero } = await countedBackend(engine);
    const objectBytes: number[] = [];
    for (const side of [0, 1]) {
      zero();
      await loader.load({ segment: shapes.segmentName(kind, side) }, plan.idsOf(side), {
        sorted: true,
      });
      objectBytes.push(calls.putBytes);
    }
    // Object bytes: exact for full chunks, within the bytes of one chunk where the last is partly filled.
    for (const side of [0, 1]) {
      expect(Math.abs(described.sides[side]!.objectBytes - objectBytes[side]!)).toBeLessThanOrEqual(
        8_300,
      );
    }
    const names = [shapes.segmentName(kind, 0), shapes.segmentName(kind, 1)];
    for (const verb of ['intersect', 'intersectCount'] as const) {
      const store = cold();
      const a = store.segment(names[0]);
      const b = store.segment(names[1]);
      if (verb === 'intersect') await shapes.checksumOf(a.intersect([b]));
      else await a.intersectCount([b]);
      expect(calls.pointer, `${kind} ${verb} pointers`).toBe(described.intersect.pointer);
      expect(calls.tail, `${kind} ${verb} tails`).toBe(described.intersect.tail);
      expect(calls.range, `${kind} ${verb} ranges`).toBe(described.intersect.range);
      expect(calls.pointer + calls.tail + calls.range).toBe(described.intersect.gets);
    }
    {
      const store = cold();
      await store.segment(names[0]).count();
      expect(calls.pointer + calls.tail + calls.range).toBe(described.count.gets);
    }
    for (const q of plan.probes(0)) {
      const store = cold();
      await store.segment(names[0]).has(q.id);
      expect(calls.pointer + calls.tail + calls.range).toBe(described.has.gets);
    }
  });
});

describe('a billion ids a segment, derived', () => {
  it('weighs the wide shape as the layout says and reads it in 1,038 requests', async () => {
    const { described } = await describe_('wide', 1_000_000_000);
    // 8 B preamble + 65,536 chunks of 8,208 B + 10 B an index entry + 104 B footer, as the format's arithmetic gives.
    expect(described.sides[0]!.objectBytes).toBe(538_574_960);
    expect(described.sides[0]!.parts).toBe(65);
    expect(described.loadPuts).toBe(2 * 68);
    // A pointer and a tail for each operand, and 517 ranges of 127 chunks over 65,536.
    expect(described.sides[0]!.ranges).toBe(517);
    expect(described.intersect.gets).toBe(1_038);
  });

  it('weighs the dense shape and reads it in 294 requests', async () => {
    const { described } = await describe_('dense', 1_000_000_000);
    expect(described.sides[0]!.objectBytes).toBe(150_498_221);
    expect(described.sides[0]!.parts).toBe(18);
    expect(described.intersect.gets).toBe(294);
  });

  it('weighs the run shape as under a megabyte and reads it in a handful of requests', async () => {
    const { described } = await describe_('run', 1_000_000_000);
    expect(described.sides[0]!.objectBytes).toBeLessThan(1_000_000);
    expect(described.sides[0]!.parts).toBe(0);
    expect(described.intersect.gets).toBeLessThanOrEqual(8);
  });

  it('prices the three shapes at the list prices, under a tenth of a dollar at 20 rounds', async () => {
    const all = [];
    for (const kind of ['wide', 'dense', 'run'])
      all.push((await describe_(kind, 1_000_000_000)).described);
    const prices = { putPerMillion: 5, getPerMillion: 0.4, storagePerGiBMonth: 0.023 };
    const out = planning.projectionLines({ shapes: all, rounds: 20, prices, ceiling: 0.1 });
    expect(out.price).toBeGreaterThan(0.02);
    expect(out.price).toBeLessThan(0.03);
    expect(out.lines.join('\n')).toContain('against a ceiling of $0.1');
    expect(out.bytes).toBeGreaterThan(1.3e9);
  });
});

// The plan's byte figures are held to what the billion suite recorded: the local run's stored sizes, and the S3 run's stored
// sizes and the bytes its cold reads took, the same at every sample. Committed evidence is read here and never edited.
const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const s3 = read('../../bench/calibration/billion/2026-12-20-b21fc.json');
const local = read('../../bench/billion-local-2026-12-06-eeaa7.json');

describe('the plan equals the bytes the billion runs recorded', () => {
  it.each([
    ['wide', 0],
    ['dense', 1],
    ['run', 2],
  ] as const)('%s: stored sizes and range bytes', async (kind, at) => {
    const { described } = await describe_(kind, 1_000_000_000);
    const stored = local.shapes[at].phases.load.objectBytes as number[];
    expect(described.sides.map((x) => x.objectBytes)).toEqual(stored);
    const perLoad = s3.phases.billionLoad.perLoad.slice(at * 2, at * 2 + 2) as {
      objectBytes: number;
    }[];
    expect(perLoad.map((x) => x.objectBytes)).toEqual(stored);
    if (kind === 'run') return; // the run shape's cold reads are not sampled
    const samples = s3.phases.billionIntersect.shapes[at].perSample as { rangeBytes: number }[];
    expect(samples).toHaveLength(20);
    for (const sample of samples) expect(described.intersect.rangeBytes).toBe(sample.rangeBytes);
    expect(described.sides[0]!.rangeBytes + described.sides[1]!.rangeBytes).toBe(
      described.intersect.rangeBytes,
    );
  });

  it('sizes an index entry from the format: a chunk of 15,260 ids is 10 bytes, of 54,613 is 11, of 65,536 is 10', () => {
    // keyDelta 1, gap 0, then the varints of the payload length and the cardinality, then the 4-byte CRC.
    expect(planning.indexEntryBytes(8_218, 15_260)).toBe(10);
    expect(planning.indexEntryBytes(8_219, 54_613)).toBe(11);
    expect(planning.indexEntryBytes(25, 65_536)).toBe(10);
  });

  it('counts a last chunk whose cardinality varint is shorter: the run shape second segment is a byte under 381,613', async () => {
    const { described } = await describe_('run', 1_000_000_000);
    expect(described.sides.map((x) => x.objectBytes)).toEqual([381_587, 381_612]);
    expect(described.objectBytes).toBe(763_199);
  });
});

describe('the arithmetic', () => {
  it('turns requests into dollars and bytes into a monthly bill', () => {
    const prices = { putPerMillion: 5, getPerMillion: 0.4, storagePerGiBMonth: 0.023 };
    expect(planning.dollars({ put: 1_000_000, get: 1_000_000 }, prices)).toBeCloseTo(5.4, 12);
    expect(planning.storageMonth(1024 ** 3, 0.023)).toBeCloseTo(0.023, 12);
    expect(planning.rangesFor(65_536, 8_208)).toBe(517);
    expect(planning.rangesFor(0, 8_208)).toBe(0);
  });
});
