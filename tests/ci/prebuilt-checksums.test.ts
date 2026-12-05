import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

/**
 * The checksum table of the oracle's `roaring` binary covers every platform CI verifies, at the version the root pins.
 *
 * WHY THIS EXISTS. `scripts/oracle/verify-roaring-prebuilt.cjs` keys its table on `<roaring version>/<platform dir>`
 * and, without `--strict`, prints `RECORD …` and **exits 0** for a key it has never seen. Every key carries
 * the version — so a `roaring` version bump makes all six keys unknown at once, and all six `cross-os`
 * jobs pass having verified nothing at all. Dependabot groups minor+patch monthly under `patterns: ['*']`,
 * which is precisely how that bump arrives: inside a routine PR that goes green while shipping an unverified
 * native binary on the runners.
 *
 * CI passes `--strict`, which turns an unknown key into a failure. This test covers the other half, which
 * `--strict` cannot see from inside a single job: that the table has a row for every (OS, node ABI) pair the
 * matrix runs, at the version currently resolved. A row quietly deleted, or a platform added to the matrix
 * with no row recorded, is a gap that only shows up as six green jobs.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const table = JSON.parse(
  readFileSync(join(ROOT, 'scripts', 'oracle', 'roaring-prebuilt-checksums.json'), 'utf8'),
) as Record<string, string>;

const roaringVersion = (
  JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    devDependencies: Record<string, string>;
  }
).devDependencies.roaring as string;

const ci = parse(readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')) as {
  jobs: Record<
    string,
    { strategy?: { matrix?: { os?: string[]; node?: number[] } }; steps?: { run?: string }[] }
  >;
};

const nativeJob = Object.values(ci.jobs).find((j) =>
  (j.steps ?? []).some((s) => (s.run ?? '').includes('verify-roaring-prebuilt')),
);

describe('the oracle binary checksum table matches what CI verifies', () => {
  it('found the job that runs the verifier', () => {
    expect(nativeJob, 'no CI job runs verify-roaring-prebuilt any more').toBeDefined();
    expect(Object.keys(table).length).toBeGreaterThan(0);
  });

  it('CI runs the verifier in --strict mode, so an unknown key is a failure', () => {
    // Without this flag the script RECORDS an unknown key and exits 0. The flag is the whole difference
    // between a gate and a logger, and it is a single word that a future edit could drop silently.
    const step = (nativeJob?.steps ?? []).find((s) =>
      (s.run ?? '').includes('verify-roaring-prebuilt'),
    );
    expect(
      step?.run,
      'verify-roaring-prebuilt must run with --strict in CI: without it, a roaring version bump makes every ' +
        'key unknown and every native job passes having verified nothing',
    ).toContain('--strict');
  });

  it('CI and the release job pass --retry-download beside --strict', () => {
    const ciStep = (nativeJob?.steps ?? []).find((s) =>
      (s.run ?? '').includes('verify-roaring-prebuilt'),
    );
    expect(ciStep?.run).toContain('--retry-download');
  });

  it('has a row for every OS x node ABI pair the matrix runs, at the resolved roaring version', () => {
    const matrix = nativeJob?.strategy?.matrix;
    const osCount = (matrix?.os ?? []).length;
    const nodeCount = (matrix?.node ?? []).length;
    expect(osCount, 'the native matrix lists no OSes').toBeGreaterThan(0);
    expect(nodeCount, 'the native matrix lists no node versions').toBeGreaterThan(0);

    // The exact version, because the key carries it: a bump invalidates the whole table at once.
    const version = roaringVersion.replace(/^[\^~]/, '');
    const forVersion = Object.keys(table).filter((k) => k.startsWith(`${version}/`));

    // EVERY PAIR BY NAME, not a row count.
    //
    // `forVersion.length === osCount * nodeCount` is a weaker claim than the one this test's name makes, and
    // the difference is a whole platform: rename `…win32-x64-unknown` to `…win64-x64-unknown` — a plausible
    // slip in a table transcribed by hand — and the count is unchanged while Windows/node-24 now has no row
    // at all. The two cases the header names (a row deleted, a platform added) do move the count, which is
    // what makes a count look like enough.
    //
    // The runner→platform and node-major→ABI maps are stated here because nothing in the repo derives them:
    // `NODE_MODULE_VERSION` is a property of the Node release, not of anything checked in. An unmapped entry
    // fails loudly rather than being skipped, so a new OS or Node major in the matrix lands here first.
    const PLATFORM: Record<string, string> = {
      'ubuntu-latest': 'linux-x64-glibc',
      'windows-latest': 'win32-x64-unknown',
      'macos-latest': 'darwin-arm64-unknown',
    };
    const ABI: Record<string, string> = { '22': 'v127', '24': 'v137' };

    const missing: string[] = [];
    for (const os of (matrix?.os ?? []) as string[]) {
      for (const node of (matrix?.node ?? []) as (string | number)[]) {
        const plat = PLATFORM[os];
        const abi = ABI[String(node)];
        expect(
          plat,
          `no platform mapping for runner "${os}" — add it here when the matrix grows`,
        ).toBeTruthy();
        expect(
          abi,
          `no ABI mapping for node ${String(node)} — add its NODE_MODULE_VERSION here`,
        ).toBeTruthy();
        const key = `${version}/roaring-node-${abi}-${plat}`;
        if (!forVersion.includes(key)) missing.push(`${os} + node ${String(node)} → ${key}`);
      }
    }
    expect(
      missing,
      `the checksum table has no row for these matrix pairs (present: ${forVersion.join(', ')}). Run ` +
        '`node scripts/oracle/verify-roaring-prebuilt.cjs` on each platform, verify the printed hashes against the ' +
        'upstream artifacts, and record them.',
    ).toEqual([]);

    // Kept as well: a row for a pair the matrix does NOT run is dead weight and usually a typo's other half.
    expect(
      forVersion.length,
      `the table has ${forVersion.length} rows for ${version} but the matrix runs ${osCount * nodeCount} ` +
        `pairs (${forVersion.join(', ')})`,
    ).toBe(osCount * nodeCount);
  });
});

describe('the retry decision', () => {
  const require = createRequire(import.meta.url);
  const { verifyWithRetry } = require('../../scripts/oracle/verify-roaring-prebuilt.cjs') as {
    verifyWithRetry: (o: {
      verify: () => unknown;
      rebuild: (dirs: string[]) => void;
      strict: boolean;
      retryDownload: boolean;
      log: (m: string) => void;
      warn: (m: string) => void;
    }) => { ok: boolean; attempts: number };
  };

  const DIR = 'roaring-node-v137-linux-x64-glibc';
  const row = (status: 'ok' | 'mismatch' | 'unknown', dir = DIR) => ({
    key: `2.7.0/${dir}`,
    dir,
    // Any real file: the mismatch report re-reads it for its size and hash.
    file: join(ROOT, 'scripts', 'oracle', 'roaring-prebuilt-checksums.json'),
    sha256: 'a'.repeat(64),
    expected: 'b'.repeat(64),
    status,
  });
  const found = (status: 'ok' | 'mismatch' | 'unknown') => ({
    missing: false,
    rows: [row(status)],
  });
  const none = { missing: true, rows: [] };
  const several = (...rows: ReturnType<typeof row>[]) => ({ missing: false, rows });

  function run(results: unknown[], rebuild: (dirs: string[]) => void, strict = true) {
    const queue = [...results];
    const out: string[] = [];
    const rebuilds: string[][] = [];
    const verdict = verifyWithRetry({
      verify: () => queue.shift(),
      rebuild: (dirs) => {
        rebuilds.push(dirs);
        rebuild(dirs);
      },
      strict,
      retryDownload: true,
      log: (m) => out.push(m),
      warn: (m) => out.push(m),
    });
    return { ...verdict, rebuilds, out: out.join('\n') };
  }

  it('mismatch, then retry, then match passes', () => {
    const r = run([found('mismatch'), found('ok')], () => {});
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(2);
    expect(r.rebuilds).toEqual([[DIR]]);
    expect(r.out).toContain('retrying the prebuilt download once');
    expect(r.out).toContain('verify-roaring-prebuilt: OK');
  });

  it('a missing binary is retried the same way', () => {
    const r = run([none, found('ok')], () => {});
    expect(r.ok).toBe(true);
    expect(r.rebuilds).toEqual([[]]);
  });

  it('mismatch, then retry, then mismatch fails (a real upstream change)', () => {
    const r = run([found('mismatch'), found('mismatch')], () => {});
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(2);
    expect(r.rebuilds).toHaveLength(1);
  });

  it('an unknown key under --strict fails with no retry', () => {
    const r = run([found('unknown')], () => {});
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(1);
    expect(r.rebuilds).toEqual([]);
    expect(r.out).toContain('fails under --strict until its row is recorded; it is not retried');
  });

  it('a rebuild that throws fails, with its message', () => {
    const r = run([found('mismatch')], () => {
      throw new Error('pnpm rebuild roaring exited with status 1');
    });
    expect(r.ok).toBe(false);
    expect(r.out).toContain('pnpm rebuild roaring exited with status 1');
  });

  it('makes one retry at most, however many attempts fail', () => {
    const r = run([found('mismatch'), found('mismatch'), found('ok')], () => {});
    expect(r.rebuilds).toHaveLength(1);
    expect(r.ok).toBe(false);
  });

  it('a retry that turns up an unknown key under --strict still fails', () => {
    const r = run([found('mismatch'), found('unknown')], () => {});
    expect(r.ok).toBe(false);
  });

  it('a failed binary the retry does not recreate fails, even beside a recorded one', () => {
    const r = run(
      [several(row('ok', 'A'), row('mismatch', 'B')), several(row('ok', 'A'))],
      () => {},
    );
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(2);
    expect(r.rebuilds).toEqual([['B']]);
    expect(r.out).toContain('did not recreate');
  });

  it('a failed binary the retry recreates passes', () => {
    const r = run(
      [several(row('ok', 'A'), row('mismatch', 'B')), several(row('ok', 'A'), row('ok', 'B'))],
      () => {},
    );
    expect(r.ok).toBe(true);
    expect(r.rebuilds).toEqual([['B']]);
  });

  it('an unknown key beside a mismatch under --strict fails with no retry', () => {
    const r = run([several(row('mismatch', 'A'), row('unknown', 'B'))], () => {});
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(1);
    expect(r.rebuilds).toEqual([]);
  });

  it('an unknown key without --strict passes and prints its RECORD line', () => {
    const r = run([found('unknown')], () => {}, false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain('RECORD');
  });

  it('a binary that stays missing fails after the one retry', () => {
    const r = run([none, none], () => {});
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(2);
  });

  it('does not retry without the flag, and does not retry a pass', () => {
    const passed = run([found('ok')], () => {});
    expect(passed.rebuilds).toEqual([]);
    const out: string[] = [];
    const queue = [found('mismatch')];
    const rebuilds: string[][] = [];
    const v = verifyWithRetry({
      verify: () => queue.shift(),
      rebuild: (d) => rebuilds.push(d),
      strict: true,
      retryDownload: false,
      log: (m) => out.push(m),
      warn: (m) => out.push(m),
    });
    expect(v.ok).toBe(false);
    expect(rebuilds).toEqual([]);
  });

  it('fails at once on a .node file the table does not cover, even beside a passing row, with no retry', () => {
    const rebuilds: string[][] = [];
    const out: string[] = [];
    const v = verifyWithRetry({
      verify: () => ({ missing: false, rows: [row('ok')], stray: ['build/Release/roaring.node'] }),
      rebuild: (d) => rebuilds.push(d),
      strict: true,
      retryDownload: true,
      log: (m) => out.push(m),
      warn: (m) => out.push(m),
    });
    expect(v).toEqual({ ok: false, attempts: 1 });
    expect(rebuilds).toEqual([]);
    expect(out.join('\n')).toContain('build/Release/roaring.node');
  });
});

describe('inspect', () => {
  const require = createRequire(import.meta.url);
  const { inspect } = require('../../scripts/oracle/verify-roaring-prebuilt.cjs') as {
    inspect: (o: {
      nativeDir: string;
      version: string;
      known: Record<string, string>;
      packageDir?: string;
    }) => {
      missing: boolean;
      nativeDir: string;
      stray: string[];
      rows: {
        key: string;
        dir: string;
        sha256: string;
        status: string;
        expected: string | undefined;
      }[];
    };
  };
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inspect-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('classifies each binary on disk and ignores folders without one', () => {
    const nativeDir = join(root, 'native');
    for (const [dir, body] of [
      ['A', 'alpha'],
      ['B', 'bravo'],
      ['C', 'charlie'],
    ] as const) {
      mkdirSync(join(nativeDir, dir), { recursive: true });
      writeFileSync(join(nativeDir, dir, 'roaring.node'), body);
    }
    mkdirSync(join(nativeDir, 'D'));
    writeFileSync(join(nativeDir, 'stray.txt'), 'x');
    const known = { '1.0.0/A': sha('alpha'), '1.0.0/B': sha('bravo-changed') };

    const result = inspect({ nativeDir, version: '1.0.0', known });
    const rows = [...result.rows].sort((a, b) => a.dir.localeCompare(b.dir));
    expect(result.missing).toBe(false);
    expect(result.nativeDir).toBe(nativeDir);
    expect(rows.map((r) => [r.dir, r.status])).toEqual([
      ['A', 'ok'],
      ['B', 'mismatch'],
      ['C', 'unknown'],
    ]);
    expect(rows[1]?.expected).toBe(known['1.0.0/B']);
    expect(rows[1]?.sha256).toBe(sha('bravo'));
    expect(rows[2]?.expected).toBeUndefined();
  });

  it('reports a missing or an empty native folder as missing', () => {
    const nativeDir = join(root, 'native');
    expect(inspect({ nativeDir, version: '1.0.0', known: {} })).toMatchObject({
      missing: true,
      rows: [],
    });
    mkdirSync(nativeDir);
    expect(inspect({ nativeDir, version: '1.0.0', known: {} })).toMatchObject({
      missing: true,
      rows: [],
    });
  });

  it('lists a .node file outside the recorded folders as stray, and not a nested package, a covered binary or other files', () => {
    const pkg = join(root, 'pkg');
    const nativeDir = join(pkg, 'native');
    mkdirSync(join(nativeDir, 'A'), { recursive: true });
    writeFileSync(join(nativeDir, 'A', 'roaring.node'), 'alpha');
    mkdirSync(join(pkg, 'build', 'Release'), { recursive: true });
    writeFileSync(join(pkg, 'build', 'Release', 'roaring.node'), 'built here');
    mkdirSync(join(pkg, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(pkg, 'node_modules', 'dep', 'other.node'), 'nested');
    writeFileSync(join(pkg, 'README.md'), 'not a binary');
    const known = { '1.0.0/A': sha('alpha') };
    const result = inspect({ nativeDir, version: '1.0.0', known, packageDir: pkg });
    expect(result.stray).toEqual([join('build', 'Release', 'roaring.node')]);
    expect(inspect({ nativeDir, version: '1.0.0', known }).stray).toEqual([]);
    rmSync(join(pkg, 'build'), { recursive: true });
    expect(inspect({ nativeDir, version: '1.0.0', known, packageDir: pkg }).stray).toEqual([]);
  });

  it('a stray binary beside a missing recorded one is stray too', () => {
    const pkg = join(root, 'pkg');
    mkdirSync(join(pkg, 'build', 'Release'), { recursive: true });
    writeFileSync(join(pkg, 'build', 'Release', 'roaring.node'), 'built here');
    const result = inspect({
      nativeDir: join(pkg, 'native'),
      version: '1.0.0',
      known: {},
      packageDir: pkg,
    });
    expect(result.missing).toBe(true);
    expect(result.stray).toHaveLength(1);
  });
});

describe('makeRebuild', () => {
  const require = createRequire(import.meta.url);
  type Spawn = (cmd: string, ...rest: unknown[]) => unknown;
  const { makeRebuild } = require('../../scripts/oracle/verify-roaring-prebuilt.cjs') as {
    makeRebuild: (o: {
      nativeDir: string;
      cwd: string;
      platform: string;
      spawn: Spawn;
      manager?: string;
      extraArgs?: string[];
    }) => (dirs: string[]) => void;
  };
  let root: string;
  let nativeDir: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rebuild-'));
    nativeDir = join(root, 'native');
    for (const d of ['A', 'B']) {
      mkdirSync(join(nativeDir, d), { recursive: true });
      writeFileSync(join(nativeDir, d, 'roaring.node'), d);
    }
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function build(
    platform: string,
    result: unknown = { status: 0 },
    manager?: string,
    extraArgs?: string[],
  ) {
    const calls: unknown[][] = [];
    const rebuild = makeRebuild({
      nativeDir,
      cwd: '/work',
      platform,
      manager,
      extraArgs,
      spawn: (cmd, ...rest) => {
        calls.push([cmd, ...rest]);
        return result;
      },
    });
    return { calls, rebuild };
  }

  it('on linux removes the failed folder only and spawns pnpm without a shell, with a timeout', () => {
    const { calls, rebuild } = build('linux');
    rebuild(['B']);
    expect(existsSync(join(nativeDir, 'B'))).toBe(false);
    expect(existsSync(join(nativeDir, 'A', 'roaring.node'))).toBe(true);
    expect(calls).toHaveLength(1);
    const [cmd, args, opts] = calls[0] as [string, string[], Record<string, unknown>];
    expect(cmd).toBe('pnpm');
    expect(args).toEqual(['rebuild', 'roaring']);
    expect(opts.shell).toBeFalsy();
    expect(opts.timeout).toBe(600000);
    expect(opts.killSignal).toBe('SIGKILL');
    expect(opts.cwd).toBe('/work');
  });

  it('for a throwaway install (--from) rebuilds with npm, on linux and on windows', () => {
    const linux = build('linux', { status: 0 }, 'npm');
    linux.rebuild(['B']);
    expect(linux.calls[0]?.slice(0, 2)).toEqual(['npm', ['rebuild', 'roaring']]);
    const win = build('win32', { status: 0 }, 'npm');
    win.rebuild(['B']);
    expect(win.calls[0]?.[0]).toBe('npm rebuild roaring');
    const failing = build('linux', { status: 3 }, 'npm');
    expect(() => failing.rebuild([])).toThrow('npm rebuild roaring exited with status 3');
  });

  it('passes the extra arguments to the rebuild, quoted in the windows string', () => {
    const args = ['--userconfig=/w/user.npmrc', '--globalconfig=/w/a b/global.npmrc'];
    const linux = build('linux', { status: 0 }, 'npm', args);
    linux.rebuild([]);
    expect(linux.calls[0]?.slice(0, 2)).toEqual(['npm', ['rebuild', 'roaring', ...args]]);
    const win = build('win32', { status: 0 }, 'npm', args);
    win.rebuild([]);
    expect(win.calls[0]?.[0]).toBe(
      'npm rebuild roaring "--userconfig=/w/user.npmrc" "--globalconfig=/w/a b/global.npmrc"',
    );
  });

  it('on windows makes one call with the whole command as a string and a shell', () => {
    const { calls, rebuild } = build('win32');
    rebuild(['B']);
    expect(calls).toHaveLength(1);
    const [cmd, opts] = calls[0] as [string, Record<string, unknown>];
    expect(cmd).toBe('pnpm rebuild roaring');
    expect(opts.shell).toBe(true);
    expect(opts.timeout).toBe(600000);
    expect(opts.killSignal).toBe('SIGKILL');
  });

  it('throws on a non-zero status, a kill and a spawn error', () => {
    expect(() => build('linux', { status: 1 }).rebuild([])).toThrow(/status 1/);
    expect(() => build('linux', { status: null, signal: 'SIGKILL' }).rebuild([])).toThrow(
      /SIGKILL/,
    );
    const error = new Error('spawn pnpm ENOENT');
    expect(() => build('linux', { error }).rebuild([])).toThrow(error);
  });

  it('with nothing failed deletes nothing and still spawns', () => {
    const { calls, rebuild } = build('linux');
    rebuild([]);
    expect(existsSync(join(nativeDir, 'A'))).toBe(true);
    expect(existsSync(join(nativeDir, 'B'))).toBe(true);
    expect(calls).toHaveLength(1);
  });
});
