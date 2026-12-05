#!/usr/bin/env node
/*
 * Records the checksum of the native binary of `roaring`, per platform, and fails when it changes.
 *
 * WHY IT REMAINS. `@cloudbitmaps/roaring` has no native dependency: its Roaring codec is TypeScript. `roaring` is
 * installed in two places only, and node-pre-gyp downloads its prebuilt binary (compiling from source if no prebuilt
 * matches) in both: the repository's own install while the test oracle still imports it (the cross-OS job, the
 * release job's install), and the throwaway folder of the live check (`live-check.cjs`, which passes `--from`). That
 * binary runs on the machine that installed it, so a changed upstream artifact would run unverified code there. It
 * is not in our tarball, so the signed publish never covers it. In the repository the check runs in the cross-OS
 * job, the one place a table row exists for every OS and Node ABI the runners use, and in the release job right
 * after its install, because that job's `pnpm test` loads the binary before anything is published.
 * WHEN IT GOES. The repository's own use goes with `roaring` in the root install; the live check keeps the script
 * and the table.
 *
 * Modes:
 *   - key known in scripts/oracle/roaring-prebuilt-checksums.json → sha256 must match, else exit 1;
 *   - key unknown → print a RECORD line (copy it into the JSON) and exit 0; `--strict` turns that into exit 1.
 *   - `--retry-download` (CI passes it): when a binary is missing or its checksum differs, give the DOWNLOAD one more
 *     chance and verify again against the same table. Its only cause worth retrying is a failed prebuilt download
 *     (GitHub answering the release asset with an error such as `618 jwt:expired`), after which node-pre-gyp compiles
 *     from source and the compiled binary never matches. The retry deletes the `native/<key>/` folder of each
 *     mismatched binary (none when nothing was found) and runs `<manager> rebuild roaring` (ten minutes at most), which
 *     downloads the prebuilt again. It is made at most once and never accepts anything new: under `--strict` only a
 *     recorded checksum passes, so a download that succeeds with a different checksum (a real upstream change)
 *     fails on both attempts, and so does a retry that does not recreate a binary that failed. An unknown key under
 *     `--strict` fails at once with no retry, because a second download cannot record its row. Each attempt prints
 *     what it saw and why it retried.
 * - A `.node` file anywhere else under the package is a failure: Node loads `native/<key>/roaring.node` when it exists
 *   and falls back to a `build/Release` or `build/Debug` binary otherwise, so a from-source build, or any binary the
 *   table does not cover, could be the one that runs. It is not retried (the retry only removes `native/<key>/`).
 * `--from <dir>` inspects the `roaring` that Node resolves from `<dir>` (a folder with its own `node_modules`, installed
 * with npm) instead of the repository's, and the retry's rebuild then runs `npm rebuild roaring` in `<dir>`.
 * The key is the prebuilt's own directory name (version + node ABI + platform + arch + libc), so a from-source
 * build on some runner shows up as a mismatch there rather than being silently accepted.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

const sha256Of = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * Reads `nativeDir` once and classifies every binary against the table.
 * `packageDir`, when given, is searched for every other `.node` file (nested `node_modules` aside): they come back as
 * `stray`, a list of paths relative to it.
 * Returns { missing, nativeDir, stray, rows: [{ key, dir, file, sha256, status: 'ok' | 'mismatch' | 'unknown', expected }] }.
 */
function inspect({ nativeDir, version, known, packageDir }) {
  const dirs = fs.existsSync(nativeDir)
    ? fs
        .readdirSync(nativeDir)
        .filter((d) => fs.existsSync(path.join(nativeDir, d, 'roaring.node')))
    : [];
  const rows = dirs.map((dir) => {
    const file = path.join(nativeDir, dir, 'roaring.node');
    const sha256 = sha256Of(file);
    const key = `${version}/${dir}`;
    const expected = known[key];
    const status = expected === undefined ? 'unknown' : expected === sha256 ? 'ok' : 'mismatch';
    return { key, dir, file, sha256, status, expected };
  });
  const covered = new Set(rows.map((r) => r.file));
  const stray = packageDir
    ? findNodeFiles(packageDir)
        .filter((f) => !covered.has(f))
        .map((f) => path.relative(packageDir, f))
    : [];
  return { missing: rows.length === 0, rows, nativeDir, stray };
}

/** Every `*.node` file under `dir`, not entering a nested `node_modules` folder; sorted. */
function findNodeFiles(dir) {
  const found = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full);
      } else if (entry.name.endsWith('.node')) found.push(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return found.sort();
}

/**
 * The verdict for one inspection: 'pass', 'fail' (final) or 'retry' (a second download could change it).
 * Only a missing binary or a checksum mismatch is retryable. An unknown key under --strict is final even
 * beside a mismatch, because a retry cannot record its row, and so is a `.node` file the table does not cover.
 */
function classify(result, strict) {
  if (result.stray && result.stray.length > 0) return 'fail';
  if (strict && result.rows.some((r) => r.status === 'unknown')) return 'fail';
  if (result.missing || result.rows.some((r) => r.status === 'mismatch')) return 'retry';
  return 'pass';
}

/**
 * Runs verify(), and when the verdict is 'retry' and `retryDownload` is set, calls rebuild(failedDirs) once and
 * verifies again with the same table. Returns { ok, attempts }. `verify` returns an inspection, `rebuild` redoes
 * the download (it throws on failure), `log` and `warn` print.
 */
function verifyWithRetry({ verify, rebuild, strict, retryDownload, log, warn }) {
  let attempts = 1;
  let result = verify();
  let verdict = classify(result, strict);
  report(result, strict, attempts, log, warn);
  if (verdict === 'retry' && retryDownload) {
    const failedDirs = result.rows.filter((r) => r.status === 'mismatch').map((r) => r.dir);
    warn(
      `verify-roaring-prebuilt: attempt 1 ${result.missing ? 'found no roaring.node' : `saw a checksum mismatch for ${failedDirs.join(', ')}`}; ` +
        'retrying the prebuilt download once (the same table decides the result)',
    );
    try {
      rebuild(failedDirs);
    } catch (err) {
      warn(
        `verify-roaring-prebuilt: the retry could not redo the download: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { ok: false, attempts };
    }
    attempts = 2;
    result = verify();
    verdict = classify(result, strict);
    report(result, strict, attempts, log, warn);
    // A mismatched binary that is absent from the second inspection was not downloaded again, so a pass beside
    // it would verify only the other binaries.
    const lost = failedDirs.filter(
      (d) => !result.rows.some((r) => r.dir === d && r.status === 'ok'),
    );
    if (lost.length)
      warn(
        'verify-roaring-prebuilt: attempt 2: the retry did not recreate a recorded binary for ' +
          lost.join(', '),
      );
    return { ok: verdict === 'pass' && lost.length === 0, attempts };
  }
  return { ok: verdict === 'pass', attempts };
}

function report(result, strict, attempt, log, warn) {
  const tag = `verify-roaring-prebuilt: attempt ${attempt}:`;
  if (result.stray && result.stray.length > 0)
    warn(
      `${tag} a .node file the table does not cover is in the package: ${result.stray.join(', ')}. ` +
        'Node can load it instead of the verified binary; it is not retried',
    );
  if (result.missing) {
    warn(`${tag} no roaring.node found under ${result.nativeDir}`);
    return;
  }
  for (const row of result.rows) {
    if (row.status === 'ok') {
      log(`verify-roaring-prebuilt: OK ${row.key}`);
    } else if (row.status === 'unknown') {
      log(`RECORD ${row.key} ${row.sha256}`);
      if (strict)
        warn(
          `${tag} unknown key ${row.key} fails under --strict until its row is recorded; it is not retried`,
        );
    } else {
      // A mismatch has one overwhelmingly likely cause, and it is not a changed upstream artifact: the
      // prebuilt DOWNLOAD failed and node-pre-gyp fell back to compiling from source. The install log says so
      // ("Pre-built binaries not installable ... falling back to source compile with node-gyp") and the
      // locally compiled binary naturally hashes differently. The directory key is identical either way, so
      // the file alone cannot tell the two apart. The size is reported because it is the cheap tell: a source
      // build and a prebuilt differ in size.
      const again = sha256Of(row.file);
      const bytes = fs.statSync(row.file).size;
      warn(
        `${tag} MISMATCH for ${row.key}\n  expected ${row.expected}\n  got      ${row.sha256}\n` +
          `  re-read  ${again === row.sha256 ? 'identical (stable on disk)' : `DIFFERENT (${again}) — the file is changing under us`}\n` +
          `  size     ${bytes} bytes\n` +
          `  FIRST check the "rebuild roaring" output above for "falling back to source compile": a failed prebuilt\n` +
          `  download means this binary was built here, and its hash will never match a recorded one.\n` +
          `  Only if a prebuilt really was downloaded is this an upstream artifact change; verify with the\n` +
          `  roaring maintainers before touching roaring-prebuilt-checksums.json.`,
      );
    }
  }
}

/**
 * Builds the retry's download step. The returned function deletes the `native/<dir>/` folder of each failed binary
 * (node-pre-gyp keeps an existing binary and skips the download), then re-runs roaring's own install script with
 * `<manager> rebuild roaring [extraArgs]` (`pnpm`, or `npm` for a `--from` folder), killed after ten minutes. On Windows pnpm is a `.cmd` file, which Node refuses to spawn
 * without a shell, so the command goes through one as a single string (Node 24 warns about an argument array
 * beside a shell). It throws when the spawn fails, times out or exits non-zero.
 */
function makeRebuild({ nativeDir, cwd, platform, spawn, manager = 'pnpm', extraArgs = [] }) {
  return (failedDirs) => {
    for (const d of failedDirs)
      fs.rmSync(path.join(nativeDir, d), { recursive: true, force: true });
    const opts = { cwd, stdio: 'inherit', timeout: 600000, killSignal: 'SIGKILL' };
    const r =
      platform === 'win32'
        ? spawn(
            `${[manager, 'rebuild', 'roaring', ...extraArgs.map((a) => JSON.stringify(a))].join(' ')}`,
            {
              ...opts,
              shell: true,
            },
          )
        : spawn(manager, ['rebuild', 'roaring', ...extraArgs], opts);
    if (r.error) throw r.error;
    if (r.status !== 0)
      throw new Error(
        `${manager} rebuild roaring exited with status ${r.status}${r.signal ? ` (signal ${r.signal})` : ''}`,
      );
  };
}

module.exports = { inspect, classify, verifyWithRetry, makeRebuild };

function argValue(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

if (require.main === module) {
  const strict = process.argv.includes('--strict');
  const retryDownload = process.argv.includes('--retry-download');
  const from = argValue('--from');
  const repoRoot = path.join(__dirname, '..', '..');
  const base = from ? path.resolve(from) : repoRoot;
  const pkgJson = createRequire(path.join(base, 'noop.js')).resolve('roaring/package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
  const nativeDir = path.join(path.dirname(pkgJson), 'native');
  const table = path.join(__dirname, 'roaring-prebuilt-checksums.json');
  const known = fs.existsSync(table) ? JSON.parse(fs.readFileSync(table, 'utf8')) : {};
  // The throwaway folder's own npm config (live-check.cjs writes it), so the rebuild reads the same registry and no
  // other configuration of the machine, as the install did.
  const extraArgs = [];
  if (from) {
    for (const [flag, file] of [
      ['--userconfig', 'user.npmrc'],
      ['--globalconfig', 'global.npmrc'],
    ]) {
      const full = path.join(base, file);
      if (fs.existsSync(full)) extraArgs.push(`${flag}=${full}`);
    }
  }

  const { ok } = verifyWithRetry({
    verify: () =>
      inspect({ nativeDir, version: pkg.version, known, packageDir: path.dirname(pkgJson) }),
    rebuild: makeRebuild({
      nativeDir,
      cwd: base,
      platform: process.platform,
      spawn: spawnSync,
      manager: from ? 'npm' : 'pnpm',
      extraArgs,
    }),
    strict,
    retryDownload,
    log: (m) => console.log(m),
    warn: (m) => console.error(m),
  });
  process.exit(ok ? 0 : 1);
}
