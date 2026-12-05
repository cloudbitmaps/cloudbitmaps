import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RoaringBitmap } from '@/index';
import { TsBitmap, tsRoaringCodec } from '@/ts-roaring/bitmap';
import { naiveDecode, portableBytes } from '../helpers/format-rule';
import { ModelBitmap, modelAnswer, modelCombine, modelUnion } from '../helpers/set-model';

/**
 * The cells of the public bitmap class's bench (`bench/lib/bitmap-api-cells.cjs`) on the three subjects it compares, at
 * the tiny scale of `--check`, the first of them a plain-`Set` model: every cell that a subject runs gives the same
 * answer on every subject, the cells are the
 * ones the design lists, and each is on the subjects it should be. The class is the one in this tree's source, and the
 * bench itself imports the built package. Nothing here times anything a bound reads.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(join(ROOT, 'bench', 'sizing.cjs'));

type Api = {
  name: string;
  deserialize: (b: Uint8Array) => unknown;
  combine: (op: string, a: unknown, b: unknown) => unknown;
  toUint32: (b: unknown) => Uint32Array;
  intersects: (a: unknown, b: unknown) => boolean;
};
type Cell = { name: string; method: string; group: string; who: string[] };
const lib = require_('./lib/bitmap-api-cells.cjs') as {
  DATASETS: string[];
  nativeApi: (m: unknown) => Api;
  oursApi: (c: unknown) => Api;
  internalApi: (c: unknown) => Api;
  storedBytesWith: (api: Api, small: boolean) => Record<string, Uint8Array>;
  dataOf: (dataset: string, small: boolean, bytes: Record<string, Uint8Array>) => unknown;
  cellsOf: (data: unknown) => Cell[];
  coldCellsOf: (data: unknown) => Cell[];
  runsOn: (cell: Cell, api: Api) => boolean;
  timeCell: (
    cell: Cell,
    api: Api,
    o: { warmMs: number; sampleMs: number },
  ) => { ns: number; answer: string };
  timeCold: (cell: Cell, api: Api) => { ns: number; answer: string };
  coldProcessesOf: (small: boolean) => number;
  oneColdSample: (outputs: Array<{ ns: number; cpuNs: number; answer: string }>) => {
    ns: number;
    cpuNs: number;
    answer: string;
  };
  sleptProcesses: (outputs: Array<{ ns: number; cpuNs: number }>) => boolean[];
  takeColdSample: (
    spawn: () => { ns: number; cpuNs: number; answer: string },
    processes: number,
  ) => { sample: { ns: number; cpuNs: number; answer: string }; slept: number };
  bytesToJson: (b: Record<string, Uint8Array>) => string;
  bytesFromJson: (t: string) => Record<string, Uint8Array>;
  digest: (api: Api, value: unknown) => string;
  inventory: () => {
    datasets: string[];
    steady: Array<{ op: string; internal: boolean }>;
    cold: Array<{ op: string }>;
    load: string[];
  };
};

/**
 * The independent subject, in the slot the bench keeps for the native library (the cells' `who` lists name it `native`):
 * every answer comes from the plain-`Set` model and the format rule's bytes, and the bytes it reads from the naive
 * reader, so a disagreement between it and the class is the class's. Agreement with CRoaring itself is the golden files'
 * and the live check's.
 */
const modelApi = (): Api => {
  const ids = (b: unknown): number[] => (b as ModelBitmap).toArray();
  const api = {
    name: 'native',
    from: (list: Iterable<number>) => new ModelBitmap(list),
    empty: () => new ModelBitmap(),
    add: (b: ModelBitmap, id: number) => b.add(id),
    addMany: (b: ModelBitmap, list: Iterable<number>) => b.addMany(list),
    has: (b: ModelBitmap, id: number) => b.has(id),
    clone: (b: ModelBitmap) => new ModelBitmap(ids(b)),
    combine: (op: 'and' | 'or' | 'xor' | 'andNot', a: ModelBitmap, b: ModelBitmap) =>
      new ModelBitmap(modelCombine(op, ids(a), ids(b))),
    inPlace: (op: string, a: ModelBitmap, b: ModelBitmap) =>
      (a as unknown as Record<string, (o: ModelBitmap) => unknown>)[`${op}InPlace`]!(b),
    optimize: () => undefined,
    serialize: (b: ModelBitmap) => portableBytes(ids(b), 'optimized'),
    deserialize: (bytes: Uint8Array) => new ModelBitmap(naiveDecode(bytes)),
    iterate: (b: ModelBitmap) => {
      let sum = 0;
      for (const v of ids(b)) sum = (sum + v) >>> 0;
      return sum;
    },
    toUint32: (b: ModelBitmap) => b.toUint32Array(),
    toArray: (b: ModelBitmap) => b.toArray(),
    orMany: (list: ModelBitmap[]) => new ModelBitmap(modelUnion(list.map(ids))),
    count: (op: 'and' | 'or', a: ModelBitmap, b: ModelBitmap) =>
      modelAnswer(`${op}Cardinality`, ids(a), ids(b)),
    subset: (a: ModelBitmap, b: ModelBitmap) => modelAnswer('isSubset', ids(a), ids(b)),
    equal: (a: ModelBitmap, b: ModelBitmap) => modelAnswer('isEqual', ids(a), ids(b)),
    intersects: (a: ModelBitmap, b: ModelBitmap) => modelAnswer('intersects', ids(a), ids(b)),
  };
  return api as unknown as Api;
};
const apis = () => [modelApi(), lib.oursApi(RoaringBitmap), lib.internalApi(tsRoaringCodec)];
const bytes = lib.storedBytesWith(modelApi(), true);

describe('the stored bytes', () => {
  it('round-trip through the text a child reads, for every data set and both operands', () => {
    const back = lib.bytesFromJson(lib.bytesToJson(bytes));
    expect(Object.keys(back).sort()).toEqual(Object.keys(bytes).sort());
    expect(Object.keys(bytes)).toHaveLength(lib.DATASETS.length * 2);
    for (const k of Object.keys(bytes)) expect([...back[k]!]).toEqual([...bytes[k]!]);
  });
});

describe('the cells', () => {
  const names = lib.cellsOf({ some: [], small: true }).map((c) => c.name);

  it('are the ones the design lists, count cells included', () => {
    for (const want of [
      'build array',
      'build Uint32Array',
      'build addMany',
      'build add per id',
      'has',
      'and returning',
      'or returning',
      'xor returning',
      'andNot returning',
      'and in place',
      'or in place',
      'xor in place',
      'andNot in place',
      'write after or',
      'write after xor',
      'write after andNot',
      'serialize',
      'deserialize',
      'runOptimize',
      'iterate',
      'toUint32Array',
      'toArray',
      'orMany 8',
      'orMany 64',
      'clone',
      'clone then write',
      'andCardinality',
      'orCardinality',
      'isSubset',
      'isEqual',
      'intersects overlapping',
      'intersects disjoint',
    ]) {
      expect(names, want).toContain(want);
    }
    expect(new Set(names).size).toBe(names.length);
  });

  it('run on the subjects that have a counterpart: no codec figure for xorInPlace or orMany', () => {
    const [native, ours, internal] = apis() as [Api, Api, Api];
    const cells = lib.cellsOf({ some: [], small: true });
    const at = (n: string) => cells.find((c) => c.name === n)!;
    expect(lib.runsOn(at('xor in place'), native)).toBe(true);
    expect(lib.runsOn(at('xor in place'), ours)).toBe(true);
    expect(lib.runsOn(at('xor in place'), internal)).toBe(false);
    expect(lib.runsOn(at('orMany 8'), internal)).toBe(false);
    expect(lib.runsOn(at('orMany 8'), ours)).toBe(true);
    expect(lib.runsOn(at('has'), internal)).toBe(true);
    // The codec runs the two counts as build-then-count, and has no counterpart for the rest.
    expect(lib.runsOn(at('andCardinality'), internal)).toBe(true);
    expect(lib.runsOn(at('orCardinality'), internal)).toBe(true);
    for (const n of ['isSubset', 'isEqual', 'intersects overlapping', 'intersects disjoint']) {
      expect(lib.runsOn(at(n), native), n).toBe(true);
      expect(lib.runsOn(at(n), ours), n).toBe(true);
      expect(lib.runsOn(at(n), internal), n).toBe(false);
    }
  });

  for (const dataset of lib.DATASETS) {
    // Budget 26 s per dataset. Measured: 8.4 s (dense) on the CI runner in a single full run, with the plain-`Set`
    // model as one of the three subjects. Rule: the slowest measured time (release runner or developer machine) times
    // three, rounded up to the next whole second.
    it(`give one answer on every subject, on ${dataset}`, () => {
      const data = lib.dataOf(dataset, true, bytes);
      const answers = new Map<string, Map<string, string>>();
      for (const api of apis()) {
        for (const cell of lib.cellsOf(data)) {
          if (!lib.runsOn(cell, api)) continue;
          const got = lib.timeCell(cell, api, { warmMs: 0, sampleMs: 0 });
          expect(got.ns, `${api.name} ${cell.name}`).toBeGreaterThan(0);
          const per = answers.get(cell.name) ?? new Map<string, string>();
          per.set(api.name, got.answer);
          answers.set(cell.name, per);
        }
      }
      expect(answers.size).toBe(names.length);
      // The two comparisons are the full-scan case: both answer true, so neither can end at its first element.
      for (const n of ['isSubset', 'isEqual'])
        expect([...answers.get(n)!.values()], n).toEqual(['true', 'true']);
      // `intersects` has both cases: the stored pair meets at its first shared container, the disjoint pair never.
      expect([...answers.get('intersects overlapping')!.values()]).toEqual(['true', 'true']);
      expect([...answers.get('intersects disjoint')!.values()]).toEqual(['false', 'false']);
      for (const [cell, per] of answers) {
        expect(new Set(per.values()).size, `${dataset} ${cell}: ${JSON.stringify([...per])}`).toBe(
          1,
        );
      }
    }, 26_000);
  }

  it('compare a serialization as bytes: every subject writes the same bytes, and a different byte is a different answer', () => {
    const [native, ours, internal] = apis() as [Api, Api, Api];
    for (const dataset of lib.DATASETS) {
      const data = lib.dataOf(dataset, true, bytes);
      const cell = lib.cellsOf(data).find((c) => c.name === 'serialize')!;
      const answers = [native, ours, internal].map(
        (api) => lib.timeCell(cell, api, { warmMs: 0, sampleMs: 0 }).answer,
      );
      expect(new Set(answers).size, dataset).toBe(1);
    }
    const one = new Uint8Array([1, 2, 3, 4]);
    const other = new Uint8Array([1, 2, 3, 5]);
    expect(lib.digest(native, one)).toBe(lib.digest(ours, new Uint8Array([1, 2, 3, 4])));
    expect(lib.digest(native, one)).not.toBe(lib.digest(native, other));
    expect(lib.digest(native, one)).not.toBe(lib.digest(native, new Uint8Array([1, 2, 3])));
  });

  it('hold a disjoint pair that is not trivial: the second without the first is non-empty and shares its container keys', () => {
    const [native] = apis() as [Api];
    for (const dataset of lib.DATASETS) {
      const a = native.deserialize(bytes[`${dataset} a`]!);
      const b = native.deserialize(bytes[`${dataset} b`]!);
      const apart = native.combine('andNot', b, a);
      expect(native.toUint32(apart).length, dataset).toBeGreaterThan(0);
      expect(native.intersects(a, apart), dataset).toBe(false);
      expect(native.intersects(a, b), dataset).toBe(true);
      const keys = (x: unknown) => new Set([...native.toUint32(x)].map((v) => v >>> 16));
      const shared = [...keys(apart)].filter((k) => keys(a).has(k));
      expect(shared.length, dataset).toBeGreaterThan(0);
    }
  });

  it('list every cell of the full run once, with the codec figure where the codec has a counterpart', () => {
    const inv = lib.inventory();
    expect(inv.steady.map((c) => c.op)).toEqual(names);
    expect(inv.steady.find((c) => c.op === 'xor in place')!.internal).toBe(false);
    expect(inv.steady.find((c) => c.op === 'andCardinality')!.internal).toBe(true);
    expect(inv.steady.find((c) => c.op === 'isSubset')!.internal).toBe(false);
    expect(inv.cold.map((c) => c.op)).toEqual(['first deserialize', 'first build', 'first and']);
    expect(inv.datasets).toEqual(lib.DATASETS);
    expect(inv.load).toEqual(lib.DATASETS);
  });

  it('give one answer for the cold cells on every subject', () => {
    const data = lib.dataOf('mixed', true, bytes);
    for (const cell of lib.coldCellsOf(data)) {
      const answers = apis().map((api) => lib.timeCold(cell, api).answer);
      expect(new Set(answers).size, cell.name).toBe(1);
    }
  });
});

/** The `roaring`-shaped module the bench's native subject drives, with the model and the rule behind it. */
const PORTABLE = Symbol('portable');
class FakeRoaring {
  readonly model: ModelBitmap;
  constructor(list: Iterable<number> = []) {
    this.model = new ModelBitmap(list);
  }
  static and = (a: FakeRoaring, b: FakeRoaring) => FakeRoaring.combined('and', a, b);
  static or = (a: FakeRoaring, b: FakeRoaring) => FakeRoaring.combined('or', a, b);
  static xor = (a: FakeRoaring, b: FakeRoaring) => FakeRoaring.combined('xor', a, b);
  static andNot = (a: FakeRoaring, b: FakeRoaring) => FakeRoaring.combined('andNot', a, b);
  static orMany = (list: FakeRoaring[]) =>
    new FakeRoaring(modelUnion(list.map((b) => b.model.toArray())));
  static deserialize = (buffer: Uint8Array, format: unknown) => {
    if (format !== PORTABLE)
      throw new Error('a deserialize asked for a format but the portable one');
    return new FakeRoaring(naiveDecode(buffer));
  };
  private static combined(op: 'and' | 'or' | 'xor' | 'andNot', a: FakeRoaring, b: FakeRoaring) {
    return new FakeRoaring(modelCombine(op, a.model.toArray(), b.model.toArray()));
  }
  add = (id: number) => this.model.add(id);
  addMany = (list: Iterable<number>) => this.model.addMany(list);
  has = (id: number) => this.model.has(id);
  clone = () => new FakeRoaring(this.model.toArray());
  andInPlace = (o: FakeRoaring) => this.model.andInPlace(o.model);
  orInPlace = (o: FakeRoaring) => this.model.orInPlace(o.model);
  xorInPlace = (o: FakeRoaring) => this.model.xorInPlace(o.model);
  andNotInPlace = (o: FakeRoaring) => this.model.andNotInPlace(o.model);
  runOptimize = () => true;
  serialize = (format: unknown) => {
    if (format !== PORTABLE) throw new Error('a serialize asked for a format but the portable one');
    return Buffer.from(portableBytes(this.model.toArray(), 'optimized'));
  };
  [Symbol.iterator] = () => this.model.toArray()[Symbol.iterator]();
  toUint32Array = () => this.model.toUint32Array();
  toArray = () => this.model.toArray();
  andCardinality = (o: FakeRoaring) =>
    modelAnswer('andCardinality', this.model.toArray(), o.model.toArray());
  orCardinality = (o: FakeRoaring) =>
    modelAnswer('orCardinality', this.model.toArray(), o.model.toArray());
  isSubset = (o: FakeRoaring) => modelAnswer('isSubset', this.model.toArray(), o.model.toArray());
  isEqual = (o: FakeRoaring) => modelAnswer('isEqual', this.model.toArray(), o.model.toArray());
  intersects = (o: FakeRoaring) =>
    modelAnswer('intersects', this.model.toArray(), o.model.toArray());
}

describe('the native subject, driven by a roaring-shaped class', () => {
  const roaringShaped = () =>
    lib.nativeApi({
      RoaringBitmap32: FakeRoaring,
      SerializationFormat: { portable: PORTABLE },
      DeserializationFormat: { portable: PORTABLE },
    });

  it('is the subject the bench names native', () => {
    expect(roaringShaped().name).toBe('native');
  });

  for (const dataset of lib.DATASETS) {
    // The model's own cells are the slow half of each pair: a plain `Set` at the tiny scale, run twice per cell.
    it(`runs every cell it is listed on, asks only for the portable format, and gives the model's answers, on ${dataset}`, () => {
      const api = roaringShaped();
      const model = modelApi();
      const data = lib.dataOf(dataset, true, bytes);
      for (const cell of lib.cellsOf(data)) {
        if (!lib.runsOn(cell, api)) continue;
        const got = lib.timeCell(cell, api, { warmMs: 0, sampleMs: 0 }).answer;
        const want = lib.timeCell(cell, model, { warmMs: 0, sampleMs: 0 }).answer;
        expect(got, `${dataset} ${cell.name}`).toBe(want);
      }
    }, 60_000);
  }
});

describe('the codec subject decodes detached', () => {
  it('asks the codec for a detached decode, as the public class does, and still decodes the bytes', () => {
    const asked: unknown[] = [];
    const api = lib.internalApi({
      safeDeserialize: (input: Uint8Array, cap: number, options: unknown) => {
        asked.push(options);
        return TsBitmap.safeDeserialize(input, cap, options as { detached: boolean });
      },
    } as never);
    const input = bytes['mixed a'] as Uint8Array;
    const decoded = api.deserialize(input) as { size: number };
    expect(asked).toEqual([{ detached: true }]);
    expect(decoded.size).toBe(TsBitmap.safeDeserialize(input, 1 << 27).size);
  });
});

describe('the cold cells in several fresh processes', () => {
  it('take one process in a tiny-scale run and five at full scale', () => {
    expect(lib.coldProcessesOf(true)).toBe(1);
    expect(lib.coldProcessesOf(false)).toBe(5);
  });

  it('one sample is the median of the processes, with an even count averaged, and one process is itself', () => {
    const o = (ns: number, cpuNs: number, answer = 'x') => ({ ns, cpuNs, answer });
    expect(lib.oneColdSample([o(7, 3)])).toEqual(o(7, 3));
    expect(lib.oneColdSample([o(9, 1), o(1, 9), o(5, 5), o(100, 2), o(2, 4)])).toEqual(o(5, 4));
    expect(lib.oneColdSample([o(4, 8), o(2, 2)])).toEqual(o(3, 5));
    expect(() => lib.oneColdSample([])).toThrow(RangeError);
  });

  it('keeps a disagreement between processes visible in the answer', () => {
    const o = (answer: string) => ({ ns: 1, cpuNs: 1, answer });
    expect(lib.oneColdSample([o('a'), o('a')]).answer).toBe('a');
    expect(lib.oneColdSample([o('a'), o('b'), o('a')]).answer).toBe('a|b|a');
  });
});

describe('the sleep rule on each process of a cold sample', () => {
  const o = (ns: number, cpuNs: number, answer = 'x') => ({ ns, cpuNs, answer });
  const awake = o(1_000, 900);

  it('calls a process slept only when it is over 100 times the sample median and under half on CPU', () => {
    const five = (slow: { ns: number; cpuNs: number }) => [awake, awake, awake, awake, slow];
    expect(lib.sleptProcesses(five(o(100_001, 40_000)))).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    // Exactly 100 times, or half on CPU or more: awake. A slow process that burned CPU is slow, not asleep.
    expect(lib.sleptProcesses(five(o(100_000, 40_000)))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(lib.sleptProcesses(five(o(100_001, 50_001)))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(lib.sleptProcesses(five(o(100_001, 99_999)))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('has no median to judge one or two processes by', () => {
    expect(lib.sleptProcesses([o(1e9, 1)])).toEqual([false]);
    expect(lib.sleptProcesses([awake, o(1e9, 1)])).toEqual([false, false]);
  });

  it('sets a slept process aside before the median and runs another in its place', () => {
    const queue = [awake, awake, awake, awake, o(5e8, 10), o(1_200, 1_000)];
    let spawned = 0;
    const taken = lib.takeColdSample(() => queue[spawned++]!, 5);
    expect(spawned).toBe(6);
    expect(taken.slept).toBe(1);
    // The slept figure is in no median: four of 1,000 and one of 1,200 give 1,000, not the 5e8 or a mean with it.
    expect(taken.sample.ns).toBe(1_000);
  });

  it('takes five processes and no more when none slept', () => {
    let spawned = 0;
    const taken = lib.takeColdSample(() => (spawned++, awake), 5);
    expect(spawned).toBe(5);
    expect(taken.slept).toBe(0);
  });

  it('takes one process in a tiny-scale run and judges none of it', () => {
    let spawned = 0;
    const taken = lib.takeColdSample(() => (spawned++, o(1e9, 1)), 1);
    expect(spawned).toBe(1);
    expect(taken.slept).toBe(0);
  });

  it('stops the run when more processes slept than one sample holds', () => {
    let spawned = 0;
    const spawn = () => (spawned++ < 3 ? awake : o(5e8, 10));
    expect(() => lib.takeColdSample(spawn, 5)).toThrow(RangeError);
  });
});
