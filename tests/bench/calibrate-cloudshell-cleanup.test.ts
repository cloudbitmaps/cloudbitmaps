import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The CloudShell script's cleanup mode: `CR_CALIBRATE_CLEANUP=<runId> bash bench/calibrate-cloudshell.sh`, which
 * installs what a run installs and runs the harness's `--cleanup` there, since a fresh clone has no packages. The whole
 * script runs here against stand-ins for `node` and `npm` that record what they were asked, so nothing is installed and
 * nothing reaches AWS; no test sets the spend phrase.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const guards = require_(join(ROOT, 'bench', 'lib', 'calibrate-guards.cjs')) as {
  checkCleanupId: (id: unknown) => string;
  cleanupCommand: (i: {
    rehearse: boolean;
    runId: string;
    suite?: string;
    cloudshell?: boolean;
  }) => string;
  leftoversHint: (i: {
    notOurs: boolean;
    rehearse: boolean;
    runId: string;
    suite?: string;
    cloudshell?: boolean;
  }) => string;
  batchBucketNote: (i: {
    suite: string;
    runId: string;
    maxVersions: number;
    cloudshell?: boolean;
  }) => string;
};
const script = readFileSync(join(ROOT, 'bench', 'calibrate-cloudshell.sh'), 'utf8');

const scratch = mkdtempSync(join(tmpdir(), 'calib-cleanup-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// A `node` and an `npm` that log each call and succeed: node's first line is its arguments, then the one setting the
// harness would read from the environment. The real script's own `node -e` checks therefore pass.
const bin = join(scratch, 'bin');
const log = join(scratch, 'calls.log');
const stand = (name: string): void => {
  const file = join(bin, name);
  writeFileSync(
    file,
    `#!/bin/sh\nprintf '${name}: %s\\n' "$*" >> "${log}"\nprintf 'account: %s\\n' "$CR_CALIBRATE_EXPECT_ACCOUNT" >> "${log}"\nprintf 'via: %s\\n' "$CR_CALIBRATE_VIA_CLOUDSHELL" >> "${log}"\nexit 0\n`,
    { mode: 0o755 },
  );
  chmodSync(file, 0o755);
};
{
  mkdirSync(bin);
  stand('node');
  stand('npm');
}

function runScript(env: Record<string, string>) {
  rmSync(log, { force: true });
  const home = mkdtempSync(join(scratch, 'home-'));
  const res = spawnSync('bash', [join(ROOT, 'bench', 'calibrate-cloudshell.sh')], {
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: home,
      AWS_REGION: 'us-east-1',
      ...env,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const calls = existsSync(log) ? readFileSync(log, 'utf8').split('\n') : [];
  return { res, calls };
}

const ID = '2026-12-09-abc12';

describe('calibrate-cloudshell.sh cleanup mode', () => {
  it('installs what a run installs, then runs the harness cleanup, with no spend phrase', () => {
    const { res, calls } = runScript({ CR_CALIBRATE_CLEANUP: ID });
    expect(res.status, res.stderr).toBe(0);
    expect(calls).toContain(`node: bench/calibrate-aws.cjs --cleanup ${ID}`);
    const install = calls.find((c) => c.startsWith('npm: i ')) ?? '';
    for (const pkg of [
      '@cloudbitmaps/roaring@',
      '@cloudbitmaps/s3@',
      '@cloudbitmaps/tools@',
      '@aws-sdk/client-s3',
      '@aws-sdk/client-sts',
    ])
      expect(install, pkg).toContain(pkg);
    // It is not a run: no run flag reaches the harness.
    expect(calls.filter((c) => c.startsWith('node: bench/')).join('\n')).not.toContain('--run');
    expect(res.stdout).toContain(`removing the bucket of run ${ID}`);
    expect(res.stdout).not.toContain('socket limit');
  });

  it('adds --suite before --cleanup when a suite is set, and tells the harness it runs from CloudShell', () => {
    for (const suite of ['batch', 'large', 'billion']) {
      const { res, calls } = runScript({ CR_CALIBRATE_CLEANUP: ID, CR_CALIBRATE_SUITE: suite });
      expect(res.status, res.stderr).toBe(0);
      expect(calls, suite).toContain(
        `node: bench/calibrate-aws.cjs --suite ${suite} --cleanup ${ID}`,
      );
    }
    const { calls } = runScript({ CR_CALIBRATE_CLEANUP: ID });
    expect(calls).toContain('via: 1');
  });

  it('leaves the account pin to the harness, which reads it from the environment it is given', () => {
    const { calls } = runScript({
      CR_CALIBRATE_CLEANUP: ID,
      CR_CALIBRATE_EXPECT_ACCOUNT: '123456789012',
    });
    expect(calls).toContain('account: 123456789012');
  });

  it('is still refused in a shell that is not CloudShell, and in another region than the one asked for', () => {
    const noRegion = runScript({ CR_CALIBRATE_CLEANUP: ID, AWS_REGION: '' });
    expect(noRegion.res.status).toBe(2);
    expect(noRegion.res.stderr).toMatch(/exports AWS_REGION/);
    const other = runScript({ CR_CALIBRATE_CLEANUP: ID, CR_CALIBRATE_REGION: 'eu-west-1' });
    expect(other.res.status).toBe(2);
    expect(other.res.stderr).toMatch(/open CloudShell in eu-west-1/);
    expect(other.calls.filter((c) => c.startsWith('npm:'))).toEqual([]);
  });

  // The ids the harness accepts and refuses, as the harness itself says, run through the script's own check: the two
  // rules are written twice, so this holds them equal.
  describe('refuses a malformed run id before anything is installed, by the harness’s own rule', () => {
    const fn = /^refuse_bad_cleanup\(\) \{[\s\S]*?^\}/m.exec(script)?.[0] ?? '';
    const ids = [
      ID,
      'v0.10.0-inregion',
      'a',
      '1',
      'a'.repeat(44),
      'a'.repeat(45),
      '',
      '-abc',
      'abc-',
      'abc.',
      '.abc',
      'ab..c',
      'ab.-c',
      'ABC',
      'ab_c',
      'ab c',
      ' 2026-12-09-a',
      '2026-12-09-a ',
      '2026-12-09-a\n',
      '../x',
      'x/y',
      '2026-12-09-a-s3alias',
      '2026-12-09-a--ol-s3',
      '2026-12-09-a.mrap',
      '2026-12-09-a--x-s3',
      '2026-12-09-a--table-s3',
      '2026-12-09-a-s3aliasx',
      '2026-12-09-amrap',
      'é-2026',
    ];
    const harnessAccepts = (id: string): boolean => {
      try {
        guards.checkCleanupId(id);
        return true;
      } catch {
        return false;
      }
    };
    it('agrees with checkCleanupId on every id in a table of look-alikes', () => {
      expect(fn, 'the script no longer defines refuse_bad_cleanup').not.toBe('');
      for (const id of ids) {
        if (id === '') continue; // an empty value means no cleanup was asked for
        const out = spawnSync(
          'bash',
          ['-c', `CLEANUP_ID="$ID"\n${fn}\nrefuse_bad_cleanup\necho ran`],
          { env: { PATH: process.env.PATH ?? '', ID: id }, encoding: 'utf8' },
        );
        const accepted = out.stdout.includes('ran');
        expect(accepted, JSON.stringify(id)).toBe(harnessAccepts(id));
        if (!accepted) {
          expect(out.status, JSON.stringify(id)).toBe(2);
          expect(out.stderr).toMatch(/cannot name a calibration bucket/);
        }
      }
    });

    it('stops the whole script before nvm, npm or a copy', () => {
      for (const bad of ['ABC', 'ab..c', '2026-12-09-a-s3alias', 'x/y']) {
        const { res, calls } = runScript({ CR_CALIBRATE_CLEANUP: bad });
        expect(res.status, bad).toBe(2);
        expect(res.stderr).toContain(`CR_CALIBRATE_CLEANUP is "${bad}"`);
        expect(calls, bad).toEqual([]);
      }
      const at = script.indexOf('\nrefuse_bad_cleanup\n');
      for (const later of ['nvm install', 'npm i ', 'WORK="$(mktemp -d)"'])
        expect(at, later).toBeLessThan(script.indexOf(later));
    });
  });

  it('refuses settings that belong to a run, or to a rehearsal, before installing anything', () => {
    const conflicts: Record<string, string>[] = [
      { CR_CALIBRATE_CODEC: 'native' },
      { CR_CALIBRATE_RUN_ID: '2026-12-09-zzzzz' },
      { CR_CALIBRATE_MAX_SOCKETS: '64' },
      { CR_CALIBRATE_REHEARSE: '1' },
    ];
    for (const extra of conflicts) {
      const { res, calls } = runScript({ CR_CALIBRATE_CLEANUP: ID, ...extra });
      const name = Object.keys(extra)[0] ?? '';
      expect(res.status, name).toBe(2);
      expect(res.stderr, name).toContain(name);
      expect(calls, name).toEqual([]);
    }
    // Settings that mean nothing to a cleanup, or mean the same, pass: the suite, the package version, a rehearse of 0.
    const { res } = runScript({
      CR_CALIBRATE_CLEANUP: ID,
      CR_CALIBRATE_REHEARSE: '0',
      CR_CALIBRATE_PACKAGE_VERSION: '1.0.0',
    });
    expect(res.status, res.stderr).toBe(0);
  });

  it('an empty cleanup id asks for no cleanup, so the script goes on to a run (whose spend phrase the harness checks)', () => {
    const { res, calls } = runScript({ CR_CALIBRATE_CLEANUP: '' });
    expect(res.status, res.stderr).toBe(0);
    expect(calls).toContain('node: bench/calibrate-aws.cjs --run');
    expect(calls.join('\n')).not.toContain('--cleanup');
  });

  it('runs the harness through the job and signal handling a run uses', () => {
    expect(script).toMatch(
      /^run_harness node bench\/calibrate-aws\.cjs "\$\{HARNESS_ARGS\[@\]\}" \|\| rc=\$\?$/m,
    );
  });
});

describe('the commands the harness prints for removing a bucket', () => {
  const rid = '2026-12-09-abc12';
  it('stay the harness’s own on a developer checkout', () => {
    expect(guards.cleanupCommand({ rehearse: false, runId: rid })).toBe(
      `node bench/calibrate-aws.cjs --cleanup ${rid}`,
    );
    expect(guards.cleanupCommand({ rehearse: true, runId: rid, suite: 'batch' })).toBe(
      `node bench/calibrate-aws.cjs --rehearse --suite batch --cleanup ${rid}`,
    );
  });

  it('name the script’s cleanup mode, with the suite, from CloudShell', () => {
    expect(guards.cleanupCommand({ rehearse: false, runId: rid, cloudshell: true })).toBe(
      `CR_CALIBRATE_CLEANUP=${rid} bash bench/calibrate-cloudshell.sh`,
    );
    expect(
      guards.cleanupCommand({ rehearse: false, runId: rid, suite: 'batch', cloudshell: true }),
    ).toBe(
      `CR_CALIBRATE_CLEANUP=${rid} CR_CALIBRATE_SUITE=batch bash bench/calibrate-cloudshell.sh`,
    );
    expect(
      guards.leftoversHint({ notOurs: false, rehearse: false, runId: rid, cloudshell: true }),
    ).toBe(`  remove them with: CR_CALIBRATE_CLEANUP=${rid} bash bench/calibrate-cloudshell.sh`);
    expect(
      guards.batchBucketNote({
        suite: 'default',
        runId: rid,
        maxVersions: 15_200,
        cloudshell: true,
      }),
    ).toContain(
      `CR_CALIBRATE_CLEANUP=${rid} CR_CALIBRATE_SUITE=batch bash bench/calibrate-cloudshell.sh`,
    );
  });

  it('keep the harness form for a rehearsal even from the script, which cannot clean MinIO', () => {
    expect(guards.cleanupCommand({ rehearse: true, runId: rid, cloudshell: true })).toBe(
      `node bench/calibrate-aws.cjs --rehearse --cleanup ${rid}`,
    );
  });

  it('are chosen by the environment the script sets, and by nothing else', () => {
    const harness = readFileSync(join(ROOT, 'bench', 'calibrate-aws.cjs'), 'utf8');
    expect(harness).toContain("process.env.CR_CALIBRATE_VIA_CLOUDSHELL === '1'");
    expect(harness).toContain('cloudshell: VIA_CLOUDSHELL');
    expect(script).toMatch(/^export CR_CALIBRATE_VIA_CLOUDSHELL=1$/m);
  });
});
