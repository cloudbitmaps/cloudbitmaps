import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';

/**
 * The pure parts of the live CRoaring check (`scripts/oracle/`): argument reading, the work-folder rule, the seeded
 * random cases, the byte and folder comparisons, the import hook and the cross-check's per-case judge. The install, the
 * download and the real CRoaring are not here (the live run is); the judge is fired against a stand-in library built
 * from the TypeScript codec, with a look-alike that must pass and mutants that must fail.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ORACLE = join(ROOT, 'scripts', 'oracle');
const require_ = createRequire(import.meta.url);

interface Spec {
  key: number;
  shape: { kind: string };
}
const lib = require_(join(ORACLE, 'live-check-lib.cjs')) as {
  ROARING_VERSION: string;
  CROARING_VERSION: string;
  UsageError: new (m: string) => Error;
  parseArgs: (argv: string[]) => Record<string, unknown>;
  isInside: (child: string, parent: string) => boolean;
  firstDifference: (a: Uint8Array, b: Uint8Array) => number;
  describeBytes: (label: string, a: Uint8Array, b: Uint8Array) => string | undefined;
  describeIds: (
    label: string,
    got: ArrayLike<number>,
    want: ArrayLike<number>,
  ) => string | undefined;
  randomSpec: (seed: number) => Spec[];
  compareTrees: (a: string, b: string, ignore?: string[]) => string[];
};
const { buildSet } = require_(join(ORACLE, 'corpus.cjs')) as {
  buildSet: (spec: Spec[]) => number[];
};
const { checkCase, run } = require_(join(ORACLE, 'cross-check.cjs')) as {
  checkCase: (ts: unknown, roaring: unknown, ids: number[]) => string[];
  run: (o: {
    ts: unknown;
    roaring: unknown;
    cases: number;
    seed: number;
    budgetMs: number;
    log: (m: string) => void;
  }) => { ran: number; failures: { case: number; problems: string[] }[] };
};

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'oracle-live-test-'));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe('the pinned versions', () => {
  it('are the ones the generator, the golden manifest and the checksum table name', () => {
    const generator = readFileSync(join(ORACLE, 'generate-goldens.cjs'), 'utf8');
    expect(generator).toContain(`const PINNED_ROARING = '${lib.ROARING_VERSION}';`);
    expect(generator).toContain(`const PINNED_CROARING = '${lib.CROARING_VERSION}';`);
    const table = JSON.parse(
      readFileSync(join(ORACLE, 'roaring-prebuilt-checksums.json'), 'utf8'),
    ) as Record<string, string>;
    const keys = Object.keys(table);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(key.startsWith(`${lib.ROARING_VERSION}/`)).toBe(true);
  });
});

describe('parseArgs', () => {
  it('has defaults that run every check', () => {
    expect(lib.parseArgs([])).toMatchObject({
      bench: true,
      goldens: true,
      crossCheck: true,
      keep: false,
      cases: 200,
      seed: 1,
      budgetSeconds: 120,
    });
  });

  it('reads each option', () => {
    expect(
      lib.parseArgs([
        '--work',
        '/w',
        '--keep',
        '--no-bench',
        '--cases',
        '5',
        '--seed',
        '0',
        '--budget-seconds',
        '9',
        '--bench-only',
        'has',
      ]),
    ).toMatchObject({
      work: '/w',
      keep: true,
      bench: false,
      goldens: true,
      cases: 5,
      seed: 0,
      budgetSeconds: 9,
      benchOnly: 'has',
    });
  });

  it.each([
    [['--nope'], 'unknown option --nope'],
    [['--cases'], '--cases needs a whole number'],
    [['--cases', '0'], '--cases needs a whole number of at least 1'],
    [['--cases', '1.5'], '--cases needs a whole number'],
    [['--seed', '-1'], '--seed needs a whole number of at least 0'],
    [['--budget-seconds', 'x'], '--budget-seconds needs a whole number'],
    [['--work'], '--work needs a value'],
    [['--work', '--keep'], '--work needs a value'],
    [['--no-bench', '--no-goldens', '--no-cross-check'], 'nothing would run'],
  ])('refuses %j', (argv, message) => {
    expect(() => lib.parseArgs(argv)).toThrow(message);
  });
});

describe('isInside', () => {
  it('is true for the folder itself and anything under it, however it is spelled', () => {
    expect(lib.isInside('/r', '/r')).toBe(true);
    expect(lib.isInside('/r/a/b', '/r')).toBe(true);
    expect(lib.isInside('/r/a/../b/', '/r')).toBe(true);
  });
  it('is false for siblings that share a prefix, parents and elsewhere', () => {
    expect(lib.isInside('/r2', '/r')).toBe(false);
    expect(lib.isInside('/r/../x', '/r')).toBe(false);
    expect(lib.isInside('/', '/r')).toBe(false);
    expect(lib.isInside('/tmp/x', '/r')).toBe(false);
  });
});

describe('the comparisons', () => {
  const b = (...n: number[]) => Uint8Array.from(n);
  it('find the first differing byte, a prefix and equality', () => {
    expect(lib.firstDifference(b(1, 2, 3), b(1, 2, 3))).toBe(-1);
    expect(lib.firstDifference(b(1, 2, 3), b(1, 9, 3))).toBe(1);
    expect(lib.firstDifference(b(1, 2), b(1, 2, 3))).toBe(2);
    expect(lib.describeBytes('x', b(1, 2), b(1, 2))).toBeUndefined();
    expect(lib.describeBytes('x', b(1, 2), b(1, 3))).toBe(
      'x: 2 bytes against 2, first difference at byte 1',
    );
  });
  it('name the first differing id and a length mismatch', () => {
    expect(lib.describeIds('r', [1, 2, 3], [1, 2, 3])).toBeUndefined();
    expect(lib.describeIds('r', [1, 2, 4], [1, 2, 3])).toBe('r: id 2 is 4, expected 3');
    expect(lib.describeIds('r', [1], [1, 2])).toBe('r: 1 ids against 2');
  });
});

describe('compareTrees', () => {
  function tree(name: string, files: Record<string, string>): string {
    const dir = join(scratch, name);
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    return dir;
  }
  it('accepts identical folders and an ignored difference', () => {
    const a = tree('a', { 'm.json': '{}', 'bytes/x.bin': 'abc', 'README.md': 'one' });
    const b = tree('b', { 'm.json': '{}', 'bytes/x.bin': 'abc', 'README.md': 'two' });
    expect(lib.compareTrees(a, b, ['README.md'])).toEqual([]);
  });
  it('reports a changed byte, a missing file and an extra one', () => {
    const a = tree('a', { 'm.json': '{}', 'bytes/x.bin': 'abc', 'only-a': 'x' });
    const b = tree('b', { 'm.json': '{}', 'bytes/x.bin': 'abd', 'only-b': 'x' });
    expect(lib.compareTrees(a, b)).toEqual([
      'bytes/x.bin: 3 bytes against 3, first difference at byte 2',
      'only-a: committed, not regenerated',
      'only-b: regenerated, not committed',
    ]);
  });
  it('does not ignore a file that merely has the ignored name in a folder', () => {
    const a = tree('a', { 'spec/README.md': 'one' });
    const b = tree('b', { 'spec/README.md': 'two' });
    expect(lib.compareTrees(a, b, ['README.md'])).toHaveLength(1);
  });
});

describe('randomSpec', () => {
  it('is the same for a seed and different across seeds', () => {
    expect(lib.randomSpec(7)).toEqual(lib.randomSpec(7));
    expect(JSON.stringify(lib.randomSpec(7))).not.toBe(JSON.stringify(lib.randomSpec(8)));
  });
  it('builds ascending distinct ids inside the 32-bit range, over many seeds', () => {
    const kinds = new Set<string>();
    for (let seed = 0; seed < 40; seed++) {
      const spec = lib.randomSpec(seed);
      for (const c of spec) kinds.add(c.shape.kind);
      const ids = buildSet(spec);
      expect(ids.length).toBeGreaterThan(0);
      let previous = -1;
      for (const id of ids) {
        expect(id).toBeGreaterThan(previous);
        previous = id;
      }
      expect(previous).toBeLessThanOrEqual(0xffffffff);
    }
    // Every shape of the golden corpus turns up.
    expect([...kinds].sort()).toEqual(
      ['band', 'boundary', 'cluster', 'dense', 'holes', 'runs', 'sparse', 'tie'].sort(),
    );
  }, 60_000);
});

describe('use-roaring-from', () => {
  function fakePackage(root: string, tag: string): void {
    const dir = join(root, 'node_modules', 'roaring');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'roaring', main: 'index.js' }));
    writeFileSync(join(dir, 'index.js'), `module.exports = { tag: ${JSON.stringify(tag)} };\n`);
  }
  const hook = join(ORACLE, 'use-roaring-from.cjs');
  const probe = "console.log(require('roaring').tag)";
  function node(env: Record<string, string>, cwd: string, code = probe) {
    return spawnSync(process.execPath, ['--require', hook, '-e', code], {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...env },
    });
  }

  it('makes require("roaring") resolve from the named folder, over one beside the caller', () => {
    const named = join(scratch, 'named');
    const beside = join(scratch, 'beside');
    fakePackage(named, 'named');
    fakePackage(beside, 'beside');
    expect(node({ ORACLE_ROARING_FROM: named }, beside).stdout.trim()).toBe('named');
  });

  it('does nothing with the variable unset', () => {
    const beside = join(scratch, 'beside');
    fakePackage(beside, 'beside');
    expect(node({}, beside).stdout.trim()).toBe('beside');
  });

  it('leaves every other request alone', () => {
    const named = join(scratch, 'named');
    fakePackage(named, 'named');
    const r = node(
      { ORACLE_ROARING_FROM: named },
      scratch,
      "console.log(require('node:path').sep, typeof require('node:os').tmpdir)",
    );
    expect(r.stdout.trim()).toBe('/ function');
  });
});

// A stand-in for the `roaring` package, built from the TypeScript codec, so the judge can be fired without CRoaring.
type Ids = readonly number[];
interface FakeOptions {
  /** Flip the last byte of every serialize. */
  corruptBytes?: boolean;
  /** Decode to the right ids but one fewer. */
  dropOneOnDecode?: boolean;
}
function fakeRoaring(options: FakeOptions = {}) {
  class Fake {
    ids: number[];
    optimized = false;
    constructor(ids: Ids = []) {
      this.ids = [...ids];
    }
    addRange(from: number, to: number) {
      for (let v = from; v < to; v++) this.ids.push(v);
      this.optimized = true;
    }
    removeRunCompression() {
      this.optimized = false;
    }
    runOptimize() {
      this.optimized = true;
    }
    serialize() {
      const bitmap = tsRoaringCodec.fromValues(this.ids);
      if (this.optimized) bitmap.optimize?.();
      const bytes = bitmap.serialize();
      if (options.corruptBytes) bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
      return Buffer.from(bytes);
    }
    toUint32Array() {
      const out = Uint32Array.from(this.ids);
      return options.dropOneOnDecode ? out.slice(1) : out;
    }
    static deserialize(bytes: Uint8Array) {
      const decoded = tsRoaringCodec.safeDeserialize(bytes, 1 << 28) as {
        toUint32Array(): Uint32Array;
      };
      return new Fake(Array.from(decoded.toUint32Array()));
    }
  }
  return {
    RoaringBitmap32: Fake,
    SerializationFormat: { portable: 'portable' },
    DeserializationFormat: { portable: 'portable' },
  };
}

describe('the cross-check judge', () => {
  const sets = [1, 2, 3, 4, 5, 6, 7, 8].map((seed) => buildSet(lib.randomSpec(seed)));

  it('passes a library that agrees (the look-alike)', () => {
    for (const ids of sets) expect(checkCase(tsRoaringCodec, fakeRoaring(), ids)).toEqual([]);
  });

  it('fails a library whose bytes differ, naming the byte comparison', () => {
    const problems = checkCase(tsRoaringCodec, fakeRoaring({ corruptBytes: true }), sets[0] ?? []);
    expect(problems.some((p) => p.startsWith('plain bytes, codec against CRoaring'))).toBe(true);
    expect(problems.some((p) => p.startsWith('optimized bytes, codec against CRoaring'))).toBe(
      true,
    );
  });

  it('fails a library that decodes the codec bytes to something else', () => {
    const problems = checkCase(
      tsRoaringCodec,
      fakeRoaring({ dropOneOnDecode: true }),
      sets[0] ?? [],
    );
    expect(problems.some((p) => p.startsWith("CRoaring reading the codec's plain bytes"))).toBe(
      true,
    );
  });

  it('fails a codec that reads wrongly (a mutant of the codec)', () => {
    const broken = {
      fromValues: tsRoaringCodec.fromValues,
      safeDeserialize: (bytes: Uint8Array, cap: number) => {
        const real = tsRoaringCodec.safeDeserialize(bytes, cap) as {
          toUint32Array(): Uint32Array;
          size: number;
        };
        return { size: real.size, toUint32Array: () => real.toUint32Array().slice(1) };
      },
    };
    const problems = checkCase(broken, fakeRoaring(), sets[0] ?? []);
    expect(problems.some((p) => p.startsWith("codec reading CRoaring's plain bytes"))).toBe(true);
  });

  it('run stops at the case limit and reports each failure with its seed', () => {
    const messages: string[] = [];
    const ok = run({
      ts: tsRoaringCodec,
      roaring: fakeRoaring(),
      cases: 4,
      seed: 3,
      budgetMs: 60_000,
      log: (m) => messages.push(m),
    });
    expect(ok).toEqual({ ran: 4, failures: [] });
    const bad = run({
      ts: tsRoaringCodec,
      roaring: fakeRoaring({ corruptBytes: true }),
      cases: 2,
      seed: 3,
      budgetMs: 60_000,
      log: (m) => messages.push(m),
    });
    expect(bad.ran).toBe(2);
    expect(bad.failures.map((f) => f.case)).toEqual([0, 1]);
    expect(messages.some((m) => m.startsWith('case 0 (seed 300000'))).toBe(true);
  });

  it('run stops at its time budget, having run at least nothing it was not asked to', () => {
    const r = run({
      ts: tsRoaringCodec,
      roaring: fakeRoaring(),
      cases: 1_000_000,
      seed: 1,
      budgetMs: 0,
      log: () => undefined,
    });
    expect(r.ran).toBe(0);
  });
});
