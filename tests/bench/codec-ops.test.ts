import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodecBitmap, CodecInterface } from '@cloudbitmaps/core';
import { tsRoaringCodec } from '../../packages/roaring/src/ts-roaring/bitmap';
import { naiveDecode, portableBytes } from '../helpers/format-rule';

/**
 * The per-operation cells of the paired bench (`bench/lib/codec-ops.cjs`): the cells the design names exist, the cold
 * decode is a cell of its own, every cell gives the same answer on two instances of the TypeScript codec (which is
 * how a harness knows two subjects ran the same work, and says nothing of whether the answer is right), and the decode,
 * toUint32 and serialize cells give what the naive reader and the format rule give. Agreement with CRoaring is the golden files' and the live
 * check's: the repository installs no native package. Nothing here times a comparison.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(join(ROOT, 'bench', 'sizing.cjs'));

type Cell = {
  name: string;
  unit: number;
  cold: boolean;
  make: (codec: CodecInterface) => () => unknown;
};
const ops = require_('./lib/codec-ops.cjs') as {
  storedBytesOf: (native: CodecInterface) => Record<string, Uint8Array>;
  storedBytesToJson: (bytes: Record<string, Uint8Array>) => string;
  storedBytesFromJson: (text: string) => Record<string, Uint8Array>;
  opCells: (bytes: Record<string, Uint8Array>) => Cell[];
  digest: (value: unknown) => string;
  measureSteady: (
    fn: () => unknown,
    unit?: number,
    o?: { warmMs?: number; sampleMs?: number },
  ) => number;
  measureCold: (fn: () => unknown) => number;
  measureSteadyCpu: (
    fn: () => unknown,
    unit?: number,
    o?: { warmMs?: number; sampleMs?: number },
  ) => { ns: number; cpuNs: number };
  measureColdCpu: (fn: () => unknown) => { ns: number; cpuNs: number };
};

const bytes = ops.storedBytesOf(tsRoaringCodec);
const cells = ops.opCells(bytes);
const names = cells.map((c) => c.name);

describe('the per-operation cells', () => {
  it('name every operation the design lists, on every shape that has it', () => {
    const shapes = ['dense', 'sparse', 'run'];
    const want: string[] = [];
    for (const s of [...shapes, 'many']) {
      for (const op of ['has', 'decode', 'decode first', 'serialize', 'iterate', 'toUint32'])
        want.push(`${op} ${s}`);
    }
    for (const s of shapes) {
      for (const op of ['optimize', 'count', 'clone', 'build', 'addMany', 'removeMany'])
        want.push(`${op} ${s}`);
    }
    for (const pair of [
      'dense/dense',
      'sparse/sparse',
      'run/run',
      'sparse/dense',
      'run/dense',
      'skew 64/4000',
    ]) {
      for (const op of ['and', 'or', 'andNot']) want.push(`${op} ${pair}`);
      for (const op of ['and', 'or', 'xor', 'andNot']) want.push(`${op} new ${pair}`);
    }
    expect(names.slice().sort()).toEqual(want.sort());
    expect(new Set(names).size).toBe(names.length);
  });

  it('has the cold decode as a cell of its own for each shape, and no other cold cell', () => {
    const cold = cells.filter((c) => c.cold).map((c) => c.name);
    expect(cold.sort()).toEqual([
      'decode first dense',
      'decode first many',
      'decode first run',
      'decode first sparse',
    ]);
  });

  it('reports a probe loop per read: has and count stand for 256 reads', () => {
    for (const c of cells) {
      expect(c.unit, c.name).toBe(/^(has|count) /.test(c.name) ? 256 : 1);
    }
  });

  it('is deterministic: two instances of the TypeScript codec give the same answer for every cell', () => {
    const second: CodecInterface = { ...tsRoaringCodec };
    for (const c of cells) {
      const ts = ops.digest(c.make(tsRoaringCodec)());
      expect(ts, c.name).toBe(ops.digest(c.make(second)()));
    }
  });

  it('holds the stored bytes to the format rule, and the decode, toUint32 and serialize cells to the naive reader and the rule', () => {
    const cell = (name: string) => cells.find((c) => c.name === name)!;
    for (const shape of ['dense', 'sparse', 'run', 'many']) {
      const stored = bytes[shape]!;
      const ids = naiveDecode(stored);
      expect(Buffer.from(stored).equals(Buffer.from(portableBytes(ids, 'optimized'))), shape).toBe(
        true,
      );
      const want = ops.digest(Uint32Array.from(ids));
      expect(ops.digest(cell(`decode ${shape}`).make(tsRoaringCodec)()), `decode ${shape}`).toBe(
        want,
      );
      expect(
        ops.digest(cell(`toUint32 ${shape}`).make(tsRoaringCodec)()),
        `toUint32 ${shape}`,
      ).toBe(want);
      expect(
        ops.digest(cell(`serialize ${shape}`).make(tsRoaringCodec)()),
        `serialize ${shape}`,
      ).toBe(ops.digest(portableBytes(ids, 'optimized')));
    }
  });

  it('decodes the stored bytes the cold cell is timed on: the many-container bitmap is the one it should be', () => {
    const bitmap = cells
      .find((c) => c.name === 'decode first many')!
      .make(tsRoaringCodec)() as CodecBitmap;
    const direct = tsRoaringCodec.safeDeserialize(bytes.many!, 1 << 26) as CodecBitmap;
    expect(bitmap.size).toBe(direct.size);
    expect(bitmap.size).toBeGreaterThan(100_000);
  });

  it('answers differently for different work, so a disagreeing subject would be caught', () => {
    const dense = cells.find((c) => c.name === 'decode dense')!.make(tsRoaringCodec)();
    const sparse = cells.find((c) => c.name === 'decode sparse')!.make(tsRoaringCodec)();
    expect(ops.digest(dense)).not.toBe(ops.digest(sparse));
    expect(ops.digest(new Uint8Array([1, 2, 3]))).not.toBe(ops.digest(new Uint8Array([1, 2, 4])));
    expect(ops.digest(7)).toBe('7');
  });

  it('round-trips its stored bytes through the text a child process reads', () => {
    const back = ops.storedBytesFromJson(ops.storedBytesToJson(bytes));
    expect(Object.keys(back).sort()).toEqual(Object.keys(bytes).sort());
    for (const k of Object.keys(bytes))
      expect(Buffer.from(back[k]!).equals(Buffer.from(bytes[k]!)), k).toBe(true);
  });

  it('times a call: a figure per operation for a warmed one and a figure for a first call', () => {
    let calls = 0;
    const steady = ops.measureSteady(() => ++calls, 4, { warmMs: 0, sampleMs: 0 });
    expect(Number.isFinite(steady) && steady >= 0).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
    let first = 0;
    const cold = ops.measureCold(() => ++first);
    expect(first).toBe(1);
    expect(cold).toBeGreaterThanOrEqual(0);
  });

  describe('the CPU reads bracket the timed span', () => {
    afterEach(() => vi.restoreAllMocks());

    /** The order of the clock reads around one timed call: `cpu` is a CPU read, `wall` a wall read, `work` the call. */
    const trace = (run: (work: () => number) => unknown): string[] => {
      const seen: string[] = [];
      const cpu = process.cpuUsage.bind(process);
      const wall = process.hrtime.bigint.bind(process.hrtime);
      vi.spyOn(process, 'cpuUsage').mockImplementation((prev) => {
        seen.push('cpu');
        return cpu(prev);
      });
      vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => {
        seen.push('wall');
        return wall();
      });
      run(() => {
        seen.push('work');
        return 1;
      });
      vi.restoreAllMocks();
      return seen;
    };

    it('holds no CPU read between the two wall reads of a first call, and warms the CPU clock before them', () => {
      const seen = trace((work) => ops.measureColdCpu(work));
      const first = seen.indexOf('wall');
      const last = seen.lastIndexOf('wall');
      expect(seen.slice(first, last + 1)).toEqual(['wall', 'work', 'wall']);
      // A warm-up read, then the start read, before the wall span; the end read after it.
      expect(seen.slice(0, first).filter((x) => x === 'cpu').length).toBeGreaterThanOrEqual(2);
      expect(seen.slice(last + 1)).toEqual(['cpu']);
    });

    it('holds no CPU read between the two wall reads of the batch of a warmed call', () => {
      const seen = trace((work) => ops.measureSteadyCpu(work, 1, { warmMs: 0, sampleMs: 0 }));
      const last = seen.lastIndexOf('wall');
      // The timed batch is the last run: its wall reads are the last two, and the CPU reads sit outside them.
      const start = seen.lastIndexOf('wall', last - 1);
      expect(seen.slice(start, last + 1).every((x) => x !== 'cpu')).toBe(true);
      expect(seen[start - 1]).toBe('cpu');
      expect(seen.slice(last + 1)).toEqual(['cpu']);
    });
  });
});
