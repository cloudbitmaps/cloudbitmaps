#!/usr/bin/env node
'use strict';
/**
 * The live CRoaring check: installs the pinned `roaring` in a throwaway folder outside the repository, verifies its
 * downloaded binary, and holds the repository to it, then deletes the folder. Nothing it installs is ever added to a
 * lockfile of the repository. `scripts/oracle/README.md` is the manual: what each step does, what it downloads and every
 * error it can raise.
 *
 *   node scripts/oracle/live-check.cjs [--work <dir>] [--keep] [--no-bench] [--no-goldens] [--no-cross-check]
 *                                      [--cases N] [--seed S] [--budget-seconds T] [--bench-only <text>]
 *
 * Steps, in order (a step that fails does not stop the later ones, so one run shows every problem):
 *   install      npm installs roaring@2.7.0 in the throwaway folder, from the public npm registry, with a clean npm config;
 *   verify       verify-roaring-prebuilt.cjs --strict --retry-download against the recorded checksum of the binary;
 *   goldens      generate-goldens.cjs writes the golden files there; they must equal tests/golden/roaring byte for byte
 *                (the committed README.md aside);
 *   cross-check  cross-check.cjs: seeded random sets, the codec's bytes and reads against the live library;
 *   bench        bench/ts-codec.cjs, the TypeScript codec against the native one, written to a results file in the
 *                throwaway folder and printed; the committed bench/ts-codec-results.json is never touched.
 * The last line is `RESULT live-check: pass` or `RESULT live-check: fail (<steps>)`. Exit 0 pass, 1 a check failed,
 * 2 it could not start (bad option, work folder inside the repository, install failed).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lib = require('./live-check-lib.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const COMMITTED_GOLDENS = path.join(ROOT, 'tests', 'golden', 'roaring');
const REGISTRY = 'https://registry.npmjs.org/';
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const STEP_TIMEOUT_MS = 30 * 60 * 1000;

const log = (m) => console.log(`live-check: ${m}`);

/** Runs a command, inheriting stdout and stderr; returns its exit status (a spawn failure or a timeout is -1). */
function run(command, args, options) {
  const r = spawnSync(command, args, {
    stdio: 'inherit',
    timeout: STEP_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    ...options,
  });
  if (r.error) {
    console.error(`live-check: could not run ${command}: ${r.error.message}`);
    return -1;
  }
  return r.status ?? -1;
}

function install(dir) {
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'oracle-live-throwaway', private: true, version: '0.0.0' }, null, 2)}\n`,
  );
  // An empty user and global npm config: the install uses the public registry and no credential of the machine's.
  const userconfig = path.join(dir, 'user.npmrc');
  const globalconfig = path.join(dir, 'global.npmrc');
  fs.writeFileSync(userconfig, `registry=${REGISTRY}\n`);
  fs.writeFileSync(globalconfig, '');
  return run(
    'npm',
    [
      'install',
      `roaring@${lib.ROARING_VERSION}`,
      '--save-exact',
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
      `--registry=${REGISTRY}`,
      `--userconfig=${userconfig}`,
      `--globalconfig=${globalconfig}`,
    ],
    { cwd: dir, timeout: INSTALL_TIMEOUT_MS },
  );
}

function main() {
  let opts;
  try {
    opts = lib.parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`live-check: ${err.message}`);
    return 2;
  }
  const parent = path.resolve(opts.work ?? os.tmpdir());
  if (lib.isInside(parent, ROOT)) {
    console.error(
      `live-check: the work folder ${parent} is inside the repository; the throwaway install must be outside it, so no lockfile of the repository can pick it up`,
    );
    return 2;
  }
  if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) {
    console.error(`live-check: the work folder ${parent} does not exist`);
    return 2;
  }
  const dir = fs.mkdtempSync(path.join(parent, 'cloudbitmaps-oracle-live-'));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned || opts.keep) return;
    cleaned = true;
    fs.rmSync(dir, { recursive: true, force: true });
  };
  process.on('exit', cleanup);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));
  log(`throwaway folder ${dir}${opts.keep ? ' (kept: --keep)' : ' (deleted at the end)'}`);

  log(`step install: roaring@${lib.ROARING_VERSION} from ${REGISTRY}`);
  if (install(dir) !== 0) {
    console.error('live-check: the install failed; nothing else can run');
    return 2;
  }

  const failed = [];
  const step = (name, fn) => {
    log(`step ${name}`);
    let ok;
    try {
      ok = fn();
    } catch (err) {
      console.error(`live-check: ${name}: ${err instanceof Error ? err.message : err}`);
      ok = false;
    }
    log(`step ${name}: ${ok ? 'ok' : 'FAILED'}`);
    if (!ok) failed.push(name);
  };

  step(
    'verify',
    () =>
      run(process.execPath, [
        path.join(__dirname, 'verify-roaring-prebuilt.cjs'),
        '--from',
        dir,
        '--strict',
        '--retry-download',
      ]) === 0,
  );

  if (opts.goldens)
    step('goldens', () => {
      const out = path.join(dir, 'goldens');
      const status = run(process.execPath, [
        path.join(__dirname, 'generate-goldens.cjs'),
        '--out',
        out,
        '--roaring-from',
        dir,
      ]);
      if (status !== 0) return false;
      const problems = lib.compareTrees(COMMITTED_GOLDENS, out, ['README.md']);
      for (const p of problems) console.error(`live-check: goldens: ${p}`);
      if (problems.length === 0)
        log('goldens: every regenerated file equals the committed one, byte for byte');
      return problems.length === 0;
    });

  if (opts.crossCheck)
    step(
      'cross-check',
      () =>
        run(process.execPath, [
          path.join(__dirname, 'cross-check.cjs'),
          '--roaring-from',
          dir,
          '--cases',
          String(opts.cases),
          '--seed',
          String(opts.seed),
          '--budget-seconds',
          String(opts.budgetSeconds),
        ]) === 0,
    );

  if (opts.bench)
    step('bench', () => {
      const results = path.join(dir, 'ts-codec-results.json');
      const preload = path.join(__dirname, 'use-roaring-from.cjs');
      const status = run(
        process.execPath,
        [
          '--expose-gc',
          path.join(ROOT, 'bench', 'ts-codec.cjs'),
          '--memory',
          ...(opts.benchOnly ? [`--only=${opts.benchOnly}`] : []),
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            ORACLE_ROARING_FROM: dir,
            NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${preload}`.trim(),
            TS_CODEC_RESULTS: results,
          },
        },
      );
      if (status === 2)
        console.error('live-check: bench: the bench refused to time (the machine is busy)');
      return status === 0;
    });

  const verdict = failed.length === 0 ? 'pass' : `fail (${failed.join(', ')})`;
  console.log(`RESULT live-check: ${verdict}`);
  return failed.length === 0 ? 0 : 1;
}

process.exitCode = main();
