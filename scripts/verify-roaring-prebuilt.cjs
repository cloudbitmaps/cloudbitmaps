#!/usr/bin/env node
/*
 * Records the checksum of the native binary of `roaring`, per platform, and fails when it changes.
 *
 * WHY IT REMAINS. `@cloudbitmaps/roaring` has no native dependency: its Roaring codec is TypeScript. `roaring` is
 * still installed in CI as the root devDependency the oracle compares the codec against, and node-pre-gyp downloads its
 * prebuilt binary (compiling from source if no prebuilt matches) on every runner that installs, the release job's
 * install included. That binary runs there, so a changed upstream artifact would run unverified code on the runners,
 * the release runner among them. It is not in our tarball, so the signed publish never covers it. The check runs in
 * the cross-OS job, the one place a table row exists for every OS and Node ABI the runners use, and in the release
 * job right after its install, because that job's `pnpm test` loads the binary before anything is published.
 * WHEN IT GOES. When the oracle no longer installs `roaring`: delete this script, its checksum table, the CI and
 * release steps that run it and `tests/ci/prebuilt-checksums.test.ts` together.
 *
 * Modes:
 *   - key known in scripts/roaring-prebuilt-checksums.json → sha256 must match, else exit 1;
 *   - key unknown → print a RECORD line (copy it into the JSON) and exit 0; `--strict` turns that into exit 1.
 *   - `--retry-download` (CI passes it): when a binary is missing or its checksum differs, give the DOWNLOAD one more
 *     chance and verify again against the same table. Its only cause worth retrying is a failed prebuilt download
 *     (GitHub answering the release asset with an error such as `618 jwt:expired`), after which node-pre-gyp compiles
 *     from source and the compiled binary never matches. The retry deletes the failed `native/<key>/` folder and runs
 *     `pnpm rebuild roaring`, which downloads the prebuilt again. It is made at most once and never accepts
 *     anything new: only a checksum already in the table passes, so a download that succeeds with a different
 *     checksum (a real upstream change) fails on both attempts. An unknown key under `--strict` fails at once with
 *     no retry, because a second download cannot record its row. Each attempt prints what it saw and why it retried.
 * The key is the prebuilt's own directory name (version + node ABI + platform + arch + libc), so a from-source
 * build on some runner shows up as a mismatch there rather than being silently accepted.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const sha256Of = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * Reads `nativeDir` once and classifies every binary against the table.
 * Returns { missing, rows: [{ key, dir, file, sha256, status: 'ok' | 'mismatch' | 'unknown', expected }] }.
 */
function inspect({ nativeDir, version, known }) {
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
  return { missing: rows.length === 0, rows };
}

/**
 * The verdict for one inspection: 'pass', 'fail' (final) or 'retry' (a second download could change it).
 * Only a missing binary or a checksum mismatch is retryable. An unknown key under --strict is final even
 * beside a mismatch, because a retry cannot record its row.
 */
function classify(result, strict) {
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
  }
  return { ok: verdict === 'pass', attempts };
}

function report(result, strict, attempt, log, warn) {
  const tag = `verify-roaring-prebuilt: attempt ${attempt}:`;
  if (result.missing) {
    warn(`${tag} no roaring.node found`);
    return;
  }
  for (const row of result.rows) {
    if (row.status === 'ok') {
      log(`verify-roaring-prebuilt: OK ${row.key}`);
    } else if (row.status === 'unknown') {
      log(`RECORD ${row.key} ${row.sha256}`);
      if (strict) warn(`${tag} unknown key ${row.key} under --strict; a retry cannot record it`);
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
          `  FIRST check the install log above for "falling back to source compile": a failed prebuilt\n` +
          `  download means this binary was built here, and its hash will never match a recorded one.\n` +
          `  Only if a prebuilt really was downloaded is this an upstream artifact change; verify with the\n` +
          `  roaring maintainers before touching roaring-prebuilt-checksums.json.`,
      );
    }
  }
}

module.exports = { inspect, classify, verifyWithRetry };

if (require.main === module) {
  const strict = process.argv.includes('--strict');
  const retryDownload = process.argv.includes('--retry-download');
  const pkgJson = require.resolve('roaring/package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
  const nativeDir = path.join(path.dirname(pkgJson), 'native');
  const table = path.join(__dirname, 'roaring-prebuilt-checksums.json');
  const known = fs.existsSync(table) ? JSON.parse(fs.readFileSync(table, 'utf8')) : {};

  // Deletes each failed native/<key>/ folder (node-pre-gyp keeps an existing binary), then re-runs roaring's own
  // install script, which downloads the prebuilt again.
  const rebuild = (failedDirs) => {
    for (const dir of failedDirs)
      fs.rmSync(path.join(nativeDir, dir), { recursive: true, force: true });
    const r = spawnSync('pnpm', ['rebuild', 'roaring'], {
      cwd: path.join(__dirname, '..'),
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`pnpm rebuild roaring exited with status ${r.status}`);
  };

  const { ok } = verifyWithRetry({
    verify: () => inspect({ nativeDir, version: pkg.version, known }),
    rebuild,
    strict,
    retryDownload,
    log: (m) => console.log(m),
    warn: (m) => console.error(m),
  });
  process.exit(ok ? 0 : 1);
}
