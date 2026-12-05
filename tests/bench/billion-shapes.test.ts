import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { CloudRoaring, MemoryStorage } from '@/index';

// The billion-id suite's shapes: three pairs of segments whose intersection is known exactly. Each closed form is held
// here to a brute-force merge of the two generators on small sizes, and to the engine itself; the billion-id figures are
// pinned, since they are arithmetic (the checks that nothing is iterated at a billion are the run times of these tests).
const require_ = createRequire(import.meta.url);
const shapes = require_('../../bench/lib/billion-shapes.cjs');

type Sums = { count: number; hi: number; lo: number };
type Plan = {
  kind: string;
  ids: number;
  chunks: number;
  sideChunks: [number, number];
  sharedChunks: number;
  expected: Sums;
  idsOf: (side: number, onChunk?: (key: number) => void) => Generator<number>;
  probes: (side: number) => { id: number; present: boolean }[];
};
const plan = (kind: string, ids: number, options: object = {}): Plan =>
  shapes.planShape(kind, ids, options);

/** The intersection of the two sides by a merge of the two ascending generators. */
function brute(p: Plan): {
  sums: Sums;
  sideCount: [number, number];
  chunkKeys: [Set<number>, Set<number>];
} {
  const a = p.idsOf(0);
  const b = p.idsOf(1);
  let x = a.next();
  let y = b.next();
  const sums = { count: 0, hi: 0, lo: 0 };
  const sideCount: [number, number] = [0, 0];
  const chunkKeys: [Set<number>, Set<number>] = [new Set(), new Set()];
  let lastA = -1;
  let lastB = -1;
  while (!x.done || !y.done) {
    if (!x.done && x.value <= lastA) throw new Error('side 0 does not ascend');
    if (!y.done && y.value <= lastB) throw new Error('side 1 does not ascend');
    if (!x.done && (y.done || x.value < y.value)) {
      lastA = x.value;
      sideCount[0] += 1;
      chunkKeys[0].add(x.value >>> 16);
      x = a.next();
    } else if (!y.done && (x.done || y.value < x.value)) {
      lastB = y.value;
      sideCount[1] += 1;
      chunkKeys[1].add(y.value >>> 16);
      y = b.next();
    } else {
      const id = x.value as number;
      lastA = id;
      lastB = id;
      sideCount[0] += 1;
      sideCount[1] += 1;
      chunkKeys[0].add(id >>> 16);
      chunkKeys[1].add(id >>> 16);
      sums.count += 1;
      sums.hi += id >>> 16;
      sums.lo += id & 0xffff;
      x = a.next();
      y = b.next();
    }
  }
  return { sums, sideCount, chunkKeys };
}

const CASES: [string, number, object][] = [
  ['wide', 100_000, { chunks: 20 }],
  ['wide', 1_000_000, {}],
  ['wide', 650_000, { chunks: 65 }],
  ['dense', 300_000, {}],
  ['dense', 54_613 * 4, {}],
  ['dense', 54_613 * 4 + 1, {}],
  ['dense', 54_613 * 4 - 1, {}],
  ['run', 200_000, {}],
  ['run', 65_536 * 2, {}],
  ['run', 65_537, {}],
];

describe('each shape is two ascending segments with an exactly known intersection', () => {
  it.each(CASES)('%s of %d ids %j', (kind, ids, options) => {
    const p = plan(kind, ids, options);
    const got = brute(p);
    expect(got.sideCount).toEqual([ids, ids]);
    expect(got.sums).toEqual(p.expected);
    expect([got.chunkKeys[0].size, got.chunkKeys[1].size]).toEqual(p.sideChunks);
    const shared = [...got.chunkKeys[0]].filter((k) => got.chunkKeys[1].has(k)).length;
    // The chunks both sides hold, which bound what an intersect reads.
    expect(shared).toBe(p.sharedChunks);
    expect(p.chunks).toBe(new Set([...got.chunkKeys[0], ...got.chunkKeys[1]]).size);
  });

  it.each(CASES)('%s of %d ids %j: every probe is right', (kind, ids, options) => {
    const p = plan(kind, ids, options);
    for (const side of [0, 1]) {
      const members = new Set(p.idsOf(side));
      const probes = p.probes(side);
      expect(probes.some((q) => q.present)).toBe(true);
      expect(probes.some((q) => !q.present)).toBe(true);
      for (const q of probes) expect(members.has(q.id), `side ${side} id ${q.id}`).toBe(q.present);
    }
  });

  it('calls the chunk hook as each chunk is entered', () => {
    for (const [kind, ids, options] of CASES) {
      const p = plan(kind, ids, options);
      const seen: number[] = [];
      for (const _ of p.idsOf(0, (key) => seen.push(key))) void _;
      expect(seen.length, `${kind} ${ids}`).toBeGreaterThanOrEqual(p.sideChunks[0]);
      expect(new Set(seen).size, `${kind} ${ids}`).toBe(p.sideChunks[0]);
    }
  });
});

describe('the engine holds each shape to its exact result', () => {
  it.each([
    ['wide', 400_000, { chunks: 64 }],
    ['dense', 250_000, {}],
    ['run', 250_000, {}],
  ] as [string, number, object][])('%s of %d ids', async (kind, ids, options) => {
    const p = plan(kind, ids, options);
    const store = new CloudRoaring({ storage: new MemoryStorage(), cache: { genTtlMs: 0 } });
    for (const side of [0, 1]) {
      const written = await store.load({ segment: shapes.segmentName(kind, side) }, p.idsOf(side), {
        sorted: true,
      });
      expect(written.published).toBe(true);
      expect(written.cardinality).toBe(ids);
    }
    const a = store.segment(shapes.segmentName(kind, 0));
    const b = store.segment(shapes.segmentName(kind, 1));
    shapes.checkChecksum(
      `${kind} intersect`,
      await shapes.checksumOf(a.intersect([b])),
      p.expected,
    );
    expect(await a.intersectCount([b])).toBe(p.expected.count);
    expect(await a.count()).toBe(ids);
    for (const side of [0, 1]) {
      const seg = store.segment(shapes.segmentName(kind, side));
      for (const q of p.probes(side)) expect(await seg.has(q.id)).toBe(q.present);
    }
  });
});

describe('a billion ids a segment', () => {
  it('pins the derived layout of each shape', () => {
    const wide = plan('wide', 1_000_000_000);
    expect(wide.chunks).toBe(65_536);
    expect(wide.expected.count).toBe(99_942_400);
    const dense = plan('dense', 1_000_000_000);
    expect(dense.chunks).toBe(18_311);
    expect(dense.expected.count).toBe(799_992_676);
    const run = plan('run', 1_000_000_000);
    expect(run.expected.count).toBe(500_000_000);
    for (const p of [wide, dense, run]) {
      expect(Number.isSafeInteger(p.expected.hi)).toBe(true);
      expect(Number.isSafeInteger(p.expected.lo)).toBe(true);
    }
  });

  it('keeps every id inside the 32-bit id space', () => {
    for (const kind of ['wide', 'dense', 'run']) {
      const p = plan(kind, 1_000_000_000);
      expect(p.chunks).toBeLessThanOrEqual(65_536);
    }
  });
});

describe('the checksum', () => {
  it('sums chunk keys and offsets of a stream of batches, exactly', async () => {
    const stream = {
      async *batches() {
        yield new Uint32Array([0, 65_535, 65_536, 4_294_967_295]);
        yield new Uint32Array([7]);
      },
    };
    expect(await shapes.checksumOf(stream)).toEqual({
      count: 5,
      hi: 0 + 0 + 1 + 65_535 + 0,
      lo: 0 + 65_535 + 0 + 65_535 + 7,
    });
  });

  it('refuses a read that is not exact, in each field', () => {
    const want = { count: 3, hi: 4, lo: 5 };
    shapes.checkChecksum('x', { ...want }, want);
    for (const bad of [
      { ...want, count: 4 },
      { ...want, hi: 5 },
      { ...want, lo: 6 },
    ]) {
      expect(() => shapes.checkChecksum('x', bad, want)).toThrow(/expected exactly 3/);
    }
  });
});

describe('what a shape refuses', () => {
  it('refuses a name that is not a shape, a chunk count on another shape, and ids it cannot place', () => {
    expect(() => plan('narrow', 1_000)).toThrow(/not a shape/);
    expect(() => plan('dense', 1_000_000, { chunks: 4 })).toThrow(/only the wide shape/);
    expect(() => plan('wide', 0)).toThrow(/positive integer/);
    expect(() => plan('wide', 1_000_000_000, { chunks: 4_096 })).toThrow(/at most/);
    expect(() => plan('wide', 100, { chunks: 20 })).toThrow(/too few/);
    expect(() => plan('dense', 4_000_000_000)).toThrow(/dense chunks/);
    expect(() => plan('run', 4_000_000_000)).toThrow(/32-bit/);
  });
});
