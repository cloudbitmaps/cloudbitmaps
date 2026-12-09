#!/usr/bin/env node
'use strict';

// Leak-scan what actually SHIPS: the packed npm tarballs, not the source tree.
//
// `scripts/leak-scan.cjs` in its default mode enumerates **tracked** files, and its `--history` mode enumerates
// git blobs. Neither can see `dist/` — it is gitignored — yet `dist/` is the overwhelming majority of the
// published bytes, and the declaration build preserves JSDoc while the sourcemaps carry `sourcesContent`, i.e. every comment
// from `src` verbatim. So the one artifact a consumer actually downloads is the one artifact those modes
// structurally cannot inspect. leak-scan.cjs's header gives the scan-the-tarball recipe; this file is that
// recipe, executable and wired into CI and the release gate, because a recipe a human has to remember to run
// is not a gate.
//
// It also reads each packed `package.json` (`scripts/lib/family-manifest.cjs`): the family must be pinned at exact
// versions in what ships, which only a packed manifest shows, since pnpm writes the version at pack time.
//
// Why it must run BEFORE `pnpm publish`: an npm tarball is immutable outside the 72-hour unpublish window.
// There is no "fix it in the next patch" for a string that has already shipped — the old version stays
// downloadable. This is the last point at which a leak is still cheap.
//
// Needles. The employer-name class of needle lives in a gitignored `.leak-needles` (committing it would BE the
// leak) or in `LEAK_SCAN_EXTRA`. Neither exists on a CI runner unless a repo secret supplies it, and
// `--snapshot` deliberately REFUSES to certify without them. So the strictness is chosen from what is actually
// available: with needles → `--snapshot`, where the migration class is fatal too; without → the default mode,
// where the HARD class (credentials, private keys, real email addresses, absolute local paths) still fails the
// build. That is a real gate either way, and it degrades to "less strict", never to "silently off" — the
// chosen mode is printed on every run. The release run passes `--require-extra`, which refuses instead of
// degrading: a release that did not receive its needles does not scan, and so does not publish.
//
// The obvious worry, answered: the HARD class includes absolute local paths (`/Users/…`, `/home/…`), and a CI
// runner builds under a `/home/<user>/work/…` path — so would this step go permanently red on CI? (Written with
// a placeholder rather than the real runner path on purpose: spelled out, it trips the scanner's own rule.) No.
// esbuild writes sourcemap `sources` RELATIVE to the outfile and sets no `sourceRoot`, so no build-root path
// reaches the tarball. Verified rather than assumed: the same scan is clean locally, where the build root is an
// absolute `/Users/…` path that this very regex would catch. If it ever does fire, the finding is real.

const { execFileSync } = require('node:child_process');
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const ROOT = resolve(__dirname, '..');
const KEEP = process.argv.includes('--keep'); // leave the unpacked trees behind for eyeballing
// `--require-extra`: refuse when no needles are supplied (see below).
// `--from <dir>`: scan the tarballs already in <dir> instead of packing (see tarballsToScan).

/** Run a command, letting its output through, and throw with a useful message if it fails. */
function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
}

/**
 * Every publishable package manifest. A `private: true` package is skipped by `pnpm publish` and so ships
 * nothing — scanning it would be scanning bytes no consumer can obtain.
 */
function publishablePackages() {
  const dir = join(ROOT, 'packages');
  if (!existsSync(dir)) throw new Error(`no packages/ directory at ${dir}`);
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = join(dir, entry.name, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    if (pkg.private === true) continue;
    found.push({ name: pkg.name, dir: join(dir, entry.name) });
  }
  // A glob that matches nothing is the failure mode this guard exists for: an empty list would make every
  // downstream loop a no-op and the whole gate would report success having scanned zero bytes.
  if (found.length === 0)
    throw new Error('found no publishable package under packages/ — refusing to pass');
  return found;
}

// `LEAK_SCAN_NEEDLES_DIR` names the folder searched for `.leak-needles` (default: this checkout), so a test
// controls which mode this script chooses and whether `--require-extra` refuses. It chooses the mode only: the
// scan this script runs on each tarball reads its own needles (`scripts/leak-scan.cjs`).
const NEEDLES_DIR = process.env.LEAK_SCAN_NEEDLES_DIR
  ? resolve(process.env.LEAK_SCAN_NEEDLES_DIR)
  : ROOT;
const needles =
  (process.env.LEAK_SCAN_EXTRA ?? '').trim() !== '' ||
  existsSync(join(NEEDLES_DIR, '.leak-needles'));
const strict = needles ? ['--snapshot'] : [];

/**
 * The tarballs to scan, one per publishable package. By default each package is packed here. With `--from <dir>`
 * the tarballs already in that directory are the ones scanned (the release workflow packs them once, scans those
 * very files, and uploads them), so what is scanned is byte for byte what is published. In that mode the
 * directory must hold exactly one tarball per publishable package: a missing one, an extra one and a second
 * copy of one all fail, since the scan would otherwise pass over bytes nobody checked.
 */
function tarballsToScan(pkgs, work, from) {
  if (from === null) {
    return pkgs.map((pkg) => {
      const dest = join(work, pkg.name.replace(/[^a-z0-9]+/gi, '-'));
      // `pnpm pack` runs the package's own `prepack` (a build), so the tarball is the real, built artifact and
      // not whatever happened to be sitting in dist/.
      run('pnpm', ['pack', '--pack-destination', dest], pkg.dir);
      const tarballs = readdirSync(dest).filter((f) => f.endsWith('.tgz'));
      if (tarballs.length !== 1) {
        throw new Error(`expected exactly 1 tarball for ${pkg.name}, got ${tarballs.length}`);
      }
      return { name: pkg.name, file: join(dest, tarballs[0]), dest };
    });
  }
  const files = readdirSync(from).filter((f) => f.endsWith('.tgz'));
  const byName = new Map();
  for (const file of files) {
    const dest = join(work, file.replace(/[^a-z0-9]+/gi, '-'));
    mkdirSync(dest, { recursive: true });
    run('tar', ['-xzf', join(from, file), '-C', dest], ROOT);
    const manifestPath = join(dest, 'package', 'package.json');
    if (!existsSync(manifestPath)) throw new Error(`${file} has no package/package.json`);
    const { name } = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (byName.has(name))
      throw new Error(`two tarballs for ${name}: ${byName.get(name).file} and ${file}`);
    byName.set(name, { name, file: join(from, file), dest });
  }
  const want = new Set(pkgs.map((p) => p.name));
  const missing = [...want].filter((n) => !byName.has(n));
  const extra = [...byName.keys()].filter((n) => !want.has(n));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `the tarballs in ${from} are not the publishable packages: missing [${missing.join(', ')}], extra [${extra.join(', ')}]`,
    );
  }
  return pkgs.map((p) => byName.get(p.name));
}

const fromIndex = process.argv.indexOf('--from');
const from = fromIndex === -1 ? null : resolve(process.argv[fromIndex + 1] ?? '');
if (fromIndex !== -1 && (!process.argv[fromIndex + 1] || !existsSync(from))) {
  console.error('leak-scan-tarballs: --from needs an existing directory of .tgz files');
  process.exit(1);
}

// `--require-extra`: the release scan. With no needles supplied the run would fall back to the less strict mode
// and still go green, so a release that did not get its private needles (a missing secret) would publish having
// skipped the check for the strings only those needles name. This flag turns that fallback into a refusal. CI's
// pull-request scan does not pass it: a pull request from a fork has no secrets.
if (process.argv.includes('--require-extra') && !needles) {
  console.error(
    'leak-scan-tarballs: --require-extra, but no needles were supplied. Set LEAK_SCAN_EXTRA (one pattern per ' +
      'line; the release workflow reads it from the repository secret of that name) or put a `.leak-needles` file ' +
      'in the repository root. Refusing to scan in the less strict mode.',
  );
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'cbm-tarball-scan-'));
let failures = 0;
try {
  const pkgs = publishablePackages();
  console.log(
    `leak-scan-tarballs: ${pkgs.length} package(s) · ${
      needles
        ? 'SNAPSHOT mode (needles configured, migration findings fatal)'
        : 'default mode (no needles — HARD findings only)'
    }`,
  );

  for (const pkg of tarballsToScan(pkgs, work, from)) {
    const { dest } = pkg;
    if (from === null) {
      run('tar', ['-xzf', pkg.file, '-C', dest], ROOT);
    }
    // npm tarballs always root everything under `package/`.
    const tree = join(dest, 'package');
    if (!existsSync(tree)) throw new Error(`unpacked ${pkg.file} has no package/ directory`);

    console.log(`\n── ${pkg.name} (${pkg.file.split('/').pop()}) ──`);
    // The packed manifest is what a consumer installs from: it must name the rest of the family at exact
    // versions (pnpm turns `workspace:*` into one) and export its own package.json.
    const packed = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8'));
    const manifestProblems = require('./lib/family-manifest.cjs').manifestProblems(
      packed,
      pkgs.map((p) => p.name),
    );
    for (const problem of manifestProblems) console.error(`packed manifest: ${problem}`);
    if (manifestProblems.length > 0) failures++;
    try {
      run('node', [join(ROOT, 'scripts', 'leak-scan.cjs'), ...strict, '--dir', tree], ROOT);
    } catch {
      // leak-scan already printed the findings (redacted where the needle class requires it). Keep going so a
      // single run reports every package, rather than making the maintainer fix-and-rerun once per package.
      failures++;
    }
  }
} finally {
  if (KEEP) console.log(`\nleak-scan-tarballs: unpacked trees left at ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\nleak-scan-tarballs: FAILED — ${failures} package tarball(s) have findings`);
  process.exit(1);
}
console.log('\nleak-scan-tarballs: all package tarballs clean');
