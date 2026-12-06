import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/**
 * No test, bench or script file (the `.js`, `.cjs`, `.mjs`, `.ts`, `.cts` and `.mts` files under `tests/`, `bench/` and
 * `scripts/`) loads the native `roaring` package, and no manifest or lockfile names it; the manifest and lockfile half
 * is what closes every other file type (a shell script, a workflow, a config, the packages' sources): nothing resolves
 * `roaring` without a declared dependency on it. The TypeScript
 * codec is held to CRoaring by committed golden files, the written format rule, a naive reader and a model; the one
 * place that still runs CRoaring is the live check (`scripts/oracle/`), which installs `roaring` in a throwaway folder
 * on purpose and is the only directory not scanned.
 *
 * The detector (`scripts/roaring-imports.cjs`) is fired here at planted inputs both ways: it must see every way to
 * load the package, and it must stay quiet for `@cloudbitmaps/roaring`, the workspace package's short name, a relative
 * `./roaring/` path, prose, and a string that holds code. Its known limit is written in its header: a loader under an
 * unknown alias is covered by the manifest half, since nothing can load the package without a dependency on it.
 */
const { findRoaringImports, manifestRoaringUses, lockfileRoaringLines } = createRequire(
  import.meta.url,
)('../../scripts/roaring-imports.cjs') as {
  findRoaringImports: (source: string, fileName?: string) => string[];
  manifestRoaringUses: (text: string) => string[];
  lockfileRoaringLines: (text: string) => string[];
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Tracked and untracked-but-not-ignored files, relative to the root: what a commit could carry. */
function repoFiles(): string[] {
  const out = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    {
      cwd: ROOT,
      maxBuffer: 1 << 28,
    },
  ).toString('utf8');
  return out.split('\0').filter(Boolean);
}

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const scanned = (file: string): boolean =>
  /^(?:tests|bench|scripts)\//.test(file) &&
  !file.startsWith('scripts/oracle/') &&
  SOURCE.test(file) &&
  !file.includes('/node_modules/');

describe('no test, bench or script file loads the native roaring package, and no manifest or lockfile names it', () => {
  const files = repoFiles().filter((f) => {
    try {
      readFileSync(resolve(ROOT, f));
      return true;
    } catch {
      return false;
    }
  });

  it('scans the folders it exists for (a control that must hit)', () => {
    const scannedFiles = files.filter(scanned);
    expect(scannedFiles.length).toBeGreaterThan(200);
    expect(scannedFiles).toContain('tests/arch/no-roaring-import.test.ts');
    expect(scannedFiles.some((f) => f.startsWith('bench/'))).toBe(true);
    expect(scannedFiles.some((f) => f.startsWith('scripts/'))).toBe(true);
    expect(files.filter((f) => /(?:^|\/)package\.json$/.test(f)).length).toBeGreaterThan(5);
    expect(files.filter((f) => /(?:^|\/)pnpm-lock\.yaml$/.test(f))).toContain('pnpm-lock.yaml');
  });

  // Budget 9 s, derived: the scan reads and checks every tracked file under three folders, and its time grows with the
  // file count and the runner's load. The slowest time seen in CI was 2.9 s (node 22, 59 % of the 5 s default; 2.2 s on
  // node 24), so the budget is that time x 3, rounded up. It must read every file: filtering by the word "roaring" first
  // would hide the loader shapes this gate exists to catch.
  it('FILES: no file under tests/, bench/ or scripts/ (outside scripts/oracle/) imports or requires it', () => {
    const stray = files
      .filter(scanned)
      .filter((f) => findRoaringImports(readFileSync(resolve(ROOT, f), 'utf8'), f).length > 0);
    expect(stray).toEqual([]);
  }, 9_000);

  it("no file under tests/ names the live check's native helpers, which only a bench or the live check may use", () => {
    // The needle is built in two pieces, so this file does not name what it forbids.
    const needle = 'scripts/oracle/' + 'native-';
    const naming = files
      .filter((f) => f.startsWith('tests/'))
      .filter((f) => readFileSync(resolve(ROOT, f)).includes(needle));
    expect(naming).toEqual([]);
  });

  it('MANIFESTS: no package.json names it, and no lockfile holds it', () => {
    const named = files.flatMap((f) => {
      if (/(?:^|\/)package\.json$/.test(f)) {
        return manifestRoaringUses(readFileSync(resolve(ROOT, f), 'utf8')).map((u) => `${f}: ${u}`);
      }
      if (/(?:^|\/)pnpm-lock\.yaml$/.test(f)) {
        return lockfileRoaringLines(readFileSync(resolve(ROOT, f), 'utf8')).map(
          (l) => `${f}: ${l}`,
        );
      }
      if (/(?:^|\/)pnpm-workspace\.yaml$/.test(f)) {
        const text = readFileSync(resolve(ROOT, f), 'utf8');
        return /^\s*-\s*'?"?roaring'?"?\s*$/m.test(text) ? [`${f}: a roaring list entry`] : [];
      }
      return [];
    });
    expect(named).toEqual([]);
  });
});

describe('the roaring-import detector fires at planted inputs, and stays quiet for look-alikes', () => {
  it.each([
    ['a named import', "import { RoaringBitmap32 } from 'roaring';"],
    ['a default import', 'import roaring from "roaring";'],
    ['a type import', "import type { RoaringBitmap32 } from 'roaring';"],
    ['a side-effect import', "import 'roaring';"],
    ['a re-export', "export { RoaringBitmap32 } from 'roaring';"],
    ['a star re-export', "export * from 'roaring';"],
    ['a dynamic import', "const m = await import('roaring');"],
    ['a require', "const { RoaringBitmap32 } = require('roaring');"],
    ['an import-equals require', "import roaring = require('roaring');"],
    ['a type-position import', "type T = import('roaring').RoaringBitmap32;"],
    ['a subpath import', "import X from 'roaring/RoaringBitmap32';"],
    ['require.resolve', "const p = require.resolve('roaring');"],
    ['a renamed require helper', "const native = require_('roaring');"],
    ['createRequire(...).resolve', "createRequire(import.meta.url).resolve('roaring');"],
    ['createRequire, called at once', "createRequire(import.meta.url)('roaring');"],
    ['createRequire through a path', "createRequire(path.join(ROOT, 'package.json'))('roaring')"],
    ['a template specifier', 'require(`roaring`);'],
    ['vi.importActual', "const m = await vi.importActual('roaring');"],
    ['jest.requireActual', "const m = jest.requireActual('roaring');"],
    ['import.meta.resolve', "const p = import.meta.resolve('roaring');"],
    ['import.meta.resolve of a subpath', "const p = import.meta.resolve('roaring/package.json');"],
    ['an import after a regex literal holding a quote', "const r = /'/g; require('roaring');"],
  ])('finds %s', (_label, source) => {
    expect(findRoaringImports(source, 'planted.ts').length).toBeGreaterThan(0);
  });

  it('finds a require in a plain script, as a .cjs file reads', () => {
    expect(findRoaringImports("const r = require('roaring');", 'planted.cjs')).toEqual(['roaring']);
  });

  it.each([
    ['the scoped package', "import { CloudRoaring } from '@cloudbitmaps/roaring';"],
    ['the scoped package, required', "require('@cloudbitmaps/roaring');"],
    ['a scoped subpath', "import x from '@cloudbitmaps/roaring/internal';"],
    ['a relative path', "import x from './roaring/layout';"],
    ['a parent path', "import x from '../roaring/layout';"],
    ['an alias for the flavor source', "import { x } from '@/roaring-codec';"],
    ['a longer package name', "require('roaring-wasm');"],
    ['the workspace short name', "const engine = await packageOf('roaring');"],
    ['a comparison with the short name', "if (short === 'roaring') pick();"],
    ['a list holding the short name', "const NAMES = ['core', 'roaring', 's3'];"],
    ['a join of the short name', "join(modules, 'roaring')"],
    ['prose in a string', "const msg = 'install roaring to run this';"],
    ['code held in a string', 'const planted = "import x from \'roaring\';";'],
    ['a comment', "// const r = require('roaring');\n/* import 'roaring'; */ const x = 1;"],
    ['a method of a call result', "list(x).includes('roaring') || (a ?? []).includes('roaring');"],
    [
      'a method named in the join of a path',
      "path.join(ROOT, 'node_modules').startsWith('roaring');",
    ],
    ['importActual of the scoped package', "await vi.importActual('@cloudbitmaps/roaring');"],
    ['importActual of a relative path', "await vi.importActual('./roaring/layout');"],
    ['import.meta.resolve of a relative path', "import.meta.resolve('./roaring/layout');"],
    ['import.meta.resolve of the scoped package', "import.meta.resolve('@cloudbitmaps/roaring');"],
    ['a template that holds code', "const s = `require('roaring')`;"],
  ])('stays quiet for %s', (_label, source) => {
    expect(findRoaringImports(source, 'planted.ts')).toEqual([]);
  });

  it('reads manifests: a dependency, an override, a build allowance; and not the workspace package', () => {
    const dev = JSON.stringify({ devDependencies: { roaring: '2.7.0' } });
    expect(manifestRoaringUses(dev)).toEqual(['devDependencies']);
    expect(manifestRoaringUses(JSON.stringify({ dependencies: { roaring: '^2' } }))).toEqual([
      'dependencies',
    ]);
    expect(
      manifestRoaringUses(JSON.stringify({ pnpm: { onlyBuiltDependencies: ['roaring'] } })),
    ).toEqual(['onlyBuiltDependencies']);
    expect(
      manifestRoaringUses(JSON.stringify({ pnpm: { overrides: { 'roaring>node-gyp': '^11' } } })),
    ).toEqual(['override roaring>node-gyp']);
    expect(
      manifestRoaringUses(
        JSON.stringify({
          name: '@cloudbitmaps/roaring',
          keywords: ['roaring', 'bitmap'],
          dependencies: { '@cloudbitmaps/core': 'workspace:*' },
          devDependencies: { '@cloudbitmaps/roaring': 'workspace:*', 'roaring-wasm': '1.0.0' },
          pnpm: { onlyBuiltDependencies: ['esbuild'], overrides: { undici: '>=6' } },
        }),
      ),
    ).toEqual([]);
  });

  it('reads lockfiles: an importer, a package and a snapshot; and not the workspace importer', () => {
    const held = [
      'importers:',
      '  .:',
      '    devDependencies:',
      '      roaring:',
      '        specifier: 2.7.0',
      'packages:',
      '  roaring@2.7.0:',
      'snapshots:',
      '  roaring@2.7.0:',
      "  'roaring@2.7.0':",
    ].join('\n');
    expect(lockfileRoaringLines(held)).toHaveLength(4);
    const clean = [
      'importers:',
      '  packages/roaring:',
      '    dependencies:',
      "      '@cloudbitmaps/core':",
      '        specifier: workspace:*',
      '      "@cloudbitmaps/roaring":',
      '  roaring-wasm@1.0.0:',
      '      roaring-wasm:',
      '        version: roaring@2.7.0 is only prose here',
    ].join('\n');
    expect(lockfileRoaringLines(clean)).toEqual([]);
  });
});
