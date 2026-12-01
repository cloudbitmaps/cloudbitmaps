import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

/**
 * The checksum table of the oracle's `roaring` binary covers every platform CI verifies, at the version the root pins.
 *
 * WHY THIS EXISTS. `scripts/verify-roaring-prebuilt.cjs` keys its table on `<roaring version>/<platform dir>`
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
  readFileSync(join(ROOT, 'scripts', 'roaring-prebuilt-checksums.json'), 'utf8'),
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
    const release = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    const ciStep = (nativeJob?.steps ?? []).find((s) =>
      (s.run ?? '').includes('verify-roaring-prebuilt'),
    );
    expect(ciStep?.run).toContain('--retry-download');
    expect(release).toMatch(/verify-roaring-prebuilt\.cjs --strict --retry-download/);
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
        '`node scripts/verify-roaring-prebuilt.cjs` on each platform, verify the printed hashes against the ' +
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
  const { verifyWithRetry } = require('../../scripts/verify-roaring-prebuilt.cjs') as {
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
  const row = (status: 'ok' | 'mismatch' | 'unknown') => ({
    key: `2.7.0/${DIR}`,
    dir: DIR,
    // Any real file: the mismatch report re-reads it for its size and hash.
    file: join(ROOT, 'scripts', 'roaring-prebuilt-checksums.json'),
    sha256: 'a'.repeat(64),
    expected: 'b'.repeat(64),
    status,
  });
  const found = (status: 'ok' | 'mismatch' | 'unknown') => ({
    missing: false,
    rows: [row(status)],
  });
  const none = { missing: true, rows: [] };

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
    expect(r.out).toContain('a retry cannot record it');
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
});
