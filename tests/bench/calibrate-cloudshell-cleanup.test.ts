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
  checkCleanupArg: (arg: unknown) => string;
  secondSignalNote: (i: { rehearse: boolean; suite?: string; cloudshell?: boolean }) => string;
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
const harness = readFileSync(join(ROOT, 'bench', 'calibrate-aws.cjs'), 'utf8');
const readme = readFileSync(join(ROOT, 'bench', 'README.md'), 'utf8');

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
    const account = '7'.repeat(12);
    const { calls } = runScript({ CR_CALIBRATE_CLEANUP: ID, CR_CALIBRATE_EXPECT_ACCOUNT: account });
    expect(calls).toContain(`account: ${account}`);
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

  // The ids the harness accepts and refuses, as the harness itself says (its argument check, then checkCleanupId, the
  // path `--cleanup <id>` takes), run through the script's own check: the two rules are written twice, so this holds them
  // equal. A missing argument has no shell counterpart: the script gives the harness an id or nothing.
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
      'ab\ncd',
      '\nab',
      '--run',
      '--',
      '--cleanup',
      '--abc',
      '-',
      '-a',
      'a--',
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
        guards.checkCleanupArg(id);
        return true;
      } catch {
        return false;
      }
    };
    it('agrees with checkCleanupId on every id in a table of look-alikes', () => {
      expect(fn, 'the script no longer defines refuse_bad_cleanup').not.toBe('');
      let compared = 0;
      for (const bash of ['/bin/bash', 'bash']) {
        for (const id of ids) {
          // The script reads the variable itself and keeps its own copy in CLEANUP_ID; the id is set even when empty.
          const out = spawnSync(
            bash,
            ['-c', `CLEANUP_ID="\${CR_CALIBRATE_CLEANUP:-}"\n${fn}\nrefuse_bad_cleanup\necho ran`],
            {
              env: {
                PATH: process.env.PATH ?? '',
                CR_CALIBRATE_CLEANUP: id,
                LC_ALL: 'en_US.UTF-8',
              },
              encoding: 'utf8',
            },
          );
          const accepted = out.stdout.includes('ran');
          expect(accepted, `${bash} ${JSON.stringify(id)}`).toBe(harnessAccepts(id));
          if (!accepted) {
            expect(out.status, JSON.stringify(id)).toBe(2);
            expect(out.stderr).toMatch(/cannot name a calibration bucket/);
          }
          compared += 1;
        }
      }
      expect(compared).toBe(ids.length * 2);
    });

    it('is not fooled by a locale: letters are the ASCII ones', () => {
      // A shell in a UTF-8 locale counts an accented letter as one character; the rule's range must not admit it.
      for (const id of ['é-2026', 'aé', 'ä', 'éa']) {
        const out = spawnSync(
          '/bin/bash',
          ['-c', `CLEANUP_ID="\${CR_CALIBRATE_CLEANUP:-}"\n${fn}\nrefuse_bad_cleanup\necho ran`],
          {
            env: { PATH: process.env.PATH ?? '', CR_CALIBRATE_CLEANUP: id, LC_ALL: 'en_US.UTF-8' },
            encoding: 'utf8',
          },
        );
        expect(out.stdout, id).not.toContain('ran');
        expect(out.status, id).toBe(2);
      }
      expect(fn).toContain('local LC_ALL=C');
    });

    it('has no counterpart for a missing argument, which the harness refuses on its own', () => {
      expect(() => guards.checkCleanupArg(undefined)).toThrow(/--cleanup needs a run id/);
      expect(() => guards.checkCleanupArg('--run')).toThrow(/--cleanup needs a run id/);
    });

    it('stops the whole script before nvm, npm or a copy', () => {
      for (const bad of [
        'ABC',
        'ab..c',
        '2026-12-09-a-s3alias',
        'x/y',
        '--run',
        '--cleanup',
        'ab\ncd',
      ]) {
        const { res, calls } = runScript({ CR_CALIBRATE_CLEANUP: bad });
        expect(res.status, bad).toBe(2);
        expect(res.stderr).toContain(`CR_CALIBRATE_CLEANUP is "${bad}"`);
        expect(calls, bad).toEqual([]);
      }
      // Set but empty, as a variable that came out empty after a dead session is: refused, never read as a run.
      const empty = runScript({ CR_CALIBRATE_CLEANUP: '' });
      expect(empty.res.status).toBe(2);
      expect(empty.res.stderr).toContain('CR_CALIBRATE_CLEANUP is ""');
      expect(empty.calls).toEqual([]);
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

  it('leaves a run, and a rehearsal, as they were: the harness is asked for exactly what it was', () => {
    const harnessCalls = (calls: string[]) => calls.filter((c) => c.startsWith('node: bench/'));
    const run = runScript({});
    expect(run.res.status, run.res.stderr).toBe(0);
    expect(harnessCalls(run.calls)).toEqual(['node: bench/calibrate-aws.cjs --run']);
    const rehearse = runScript({ CR_CALIBRATE_REHEARSE: '1' });
    expect(rehearse.res.status, rehearse.res.stderr).toBe(0);
    expect(harnessCalls(rehearse.calls)).toEqual(['node: bench/calibrate-aws.cjs --rehearse']);
    // The harness reads the suite of a run from the environment, so none is put on its command line.
    const batch = runScript({ CR_CALIBRATE_SUITE: 'batch' });
    expect(batch.res.status, batch.res.stderr).toBe(0);
    expect(harnessCalls(batch.calls)).toEqual(['node: bench/calibrate-aws.cjs --run']);
  });

  // The README's table of refusals, held to what the script says: each row's quoted message, or its stable prefix, is in
  // the README and is what stderr shows for the setting the row names.
  describe('the README’s refusals are the script’s own messages', () => {
    const section = (() => {
      const from = readme.indexOf('### Cleaning up after a dead session');
      const to = readme.indexOf('\n### ', from + 1);
      return readme.slice(from, to);
    })();
    const rows: { what: string; env: Record<string, string>; shown: string; readme: string }[] = [
      {
        what: 'a bad id',
        env: { CR_CALIBRATE_CLEANUP: 'ABC' },
        shown: 'cloudshell: CR_CALIBRATE_CLEANUP is "ABC", which cannot name a calibration bucket:',
        readme:
          'cloudshell: CR_CALIBRATE_CLEANUP is "<id>", which cannot name a calibration bucket:',
      },
      {
        what: 'an empty id',
        env: { CR_CALIBRATE_CLEANUP: '' },
        shown: 'cloudshell: CR_CALIBRATE_CLEANUP is "", which cannot name a calibration bucket:',
        readme:
          'cloudshell: CR_CALIBRATE_CLEANUP is "<id>", which cannot name a calibration bucket:',
      },
      {
        what: 'an id that is a flag',
        env: { CR_CALIBRATE_CLEANUP: '--run' },
        shown:
          'cloudshell: CR_CALIBRATE_CLEANUP is "--run", which cannot name a calibration bucket:',
        readme:
          'cloudshell: CR_CALIBRATE_CLEANUP is "<id>", which cannot name a calibration bucket:',
      },
      ...['CR_CALIBRATE_CODEC', 'CR_CALIBRATE_RUN_ID', 'CR_CALIBRATE_MAX_SOCKETS'].map((name) => ({
        what: name,
        env: { CR_CALIBRATE_CLEANUP: ID, [name]: name === 'CR_CALIBRATE_CODEC' ? 'native' : '64' },
        shown: `cloudshell: ${name} is set, but CR_CALIBRATE_CLEANUP removes a bucket and runs nothing; unset ${name}, or unset CR_CALIBRATE_CLEANUP to run`,
        readme:
          'cloudshell: <name> is set, but CR_CALIBRATE_CLEANUP removes a bucket and runs nothing; unset <name>, or unset CR_CALIBRATE_CLEANUP to run',
      })),
      {
        what: 'a rehearsal',
        env: { CR_CALIBRATE_CLEANUP: ID, CR_CALIBRATE_REHEARSE: '1' },
        shown:
          'cloudshell: CR_CALIBRATE_REHEARSE=1 targets local MinIO, and CR_CALIBRATE_CLEANUP removes a bucket in this region;',
        readme:
          'cloudshell: CR_CALIBRATE_REHEARSE=1 targets local MinIO, and CR_CALIBRATE_CLEANUP removes a bucket in this region;',
      },
      {
        what: 'an invalid codec',
        env: { CR_CALIBRATE_CLEANUP: ID, CR_CALIBRATE_CODEC: 'foo' },
        shown: 'cloudshell: CR_CALIBRATE_CODEC must be native or typescript, or unset, not "foo"',
        readme:
          'cloudshell: CR_CALIBRATE_CODEC must be native or typescript, or unset, not "<value>"',
      },
      {
        what: 'an invalid suite',
        env: { CR_CALIBRATE_CLEANUP: ID, CR_CALIBRATE_SUITE: 'foo' },
        shown:
          'cloudshell: CR_CALIBRATE_SUITE must be default, large, batch, multi or billion, not "foo"',
        readme:
          'cloudshell: CR_CALIBRATE_SUITE must be default, large, batch, multi or billion, not "<value>"',
      },
      {
        what: 'an invalid rehearse',
        env: { CR_CALIBRATE_CLEANUP: ID, CR_CALIBRATE_REHEARSE: 'yes' },
        shown: 'cloudshell: CR_CALIBRATE_REHEARSE must be 1 or unset, not "yes"',
        readme: 'cloudshell: CR_CALIBRATE_REHEARSE must be 1 or unset, not "<value>"',
      },
      {
        what: 'no region',
        env: { CR_CALIBRATE_CLEANUP: ID, AWS_REGION: '' },
        shown: 'cloudshell: this script is for CloudShell, which exports AWS_REGION',
        readme: 'cloudshell: this script is for CloudShell, which exports AWS_REGION',
      },
      {
        what: 'another region',
        env: { CR_CALIBRATE_CLEANUP: ID, CR_CALIBRATE_REGION: 'eu-west-1' },
        shown: 'cloudshell: this shell runs in us-east-1; open CloudShell in eu-west-1',
        readme: 'cloudshell: this shell runs in <region>; open CloudShell in <region>',
      },
    ];
    it.each(rows)('$what: stderr shows what the README quotes, with nothing installed', (row) => {
      expect(section, row.what).toContain(row.readme);
      const { res, calls } = runScript(row.env);
      expect(res.status, row.what).toBe(2);
      expect(res.stderr, row.what).toContain(row.shown);
      expect(calls, row.what).toEqual([]);
    });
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

  // Each of the three places the harness prints one is its own test, so reverting one fails by name: the helper behind
  // it for each setting, and the call that hands it the environment's choice.
  it('are each built through the shared command: the leftovers line', () => {
    const base = { notOurs: false, runId: rid };
    expect(guards.leftoversHint({ ...base, rehearse: false })).toBe(
      `  remove them with: node bench/calibrate-aws.cjs --cleanup ${rid}`,
    );
    expect(guards.leftoversHint({ ...base, rehearse: false, cloudshell: true })).toBe(
      `  remove them with: CR_CALIBRATE_CLEANUP=${rid} bash bench/calibrate-cloudshell.sh`,
    );
    expect(guards.leftoversHint({ ...base, rehearse: true, cloudshell: true })).toBe(
      `  remove them with: node bench/calibrate-aws.cjs --rehearse --cleanup ${rid}`,
    );
    expect(harness).toMatch(
      /leftoversHint\(\{\s*notOurs,\s*rehearse: REHEARSE,\s*runId,\s*suite: SUITE,\s*cloudshell: VIA_CLOUDSHELL,\s*\}\)/,
    );
  });

  it('are each built through the shared command: the batch-bucket note', () => {
    const note = (cloudshell: boolean) =>
      guards.batchBucketNote({ suite: 'default', runId: rid, maxVersions: 15_200, cloudshell });
    expect(note(false)).toContain(
      `run node bench/calibrate-aws.cjs --suite batch --cleanup ${rid})`,
    );
    expect(note(true)).toContain(
      `run CR_CALIBRATE_CLEANUP=${rid} CR_CALIBRATE_SUITE=batch bash bench/calibrate-cloudshell.sh)`,
    );
    expect(harness).toMatch(
      /batchBucketNote\(\{\s*suite: SUITE,\s*runId,\s*maxVersions: BATCH_MAX_VERSIONS,\s*cloudshell: VIA_CLOUDSHELL,\s*\}\)/,
    );
  });

  it('are each built through the shared command: the warning on a second interrupt', () => {
    expect(guards.secondSignalNote({ rehearse: false })).toBe(
      'calibrate: already tearing down — if anything is left, use node bench/calibrate-aws.cjs --cleanup <runId>',
    );
    expect(guards.secondSignalNote({ rehearse: false, cloudshell: true })).toBe(
      'calibrate: already tearing down — if anything is left, use CR_CALIBRATE_CLEANUP=<runId> bash bench/calibrate-cloudshell.sh',
    );
    expect(
      guards.secondSignalNote({ rehearse: false, suite: 'batch', cloudshell: true }),
    ).toContain('CR_CALIBRATE_CLEANUP=<runId> CR_CALIBRATE_SUITE=batch bash');
    // A rehearsal's bucket is on MinIO, which the script's cleanup mode refuses: its warning keeps the harness form.
    expect(guards.secondSignalNote({ rehearse: true, cloudshell: true })).toBe(
      'calibrate: already tearing down — if anything is left, use node bench/calibrate-aws.cjs --rehearse --cleanup <runId>',
    );
    expect(harness).toMatch(
      /secondSignalNote\(\{\s*rehearse: REHEARSE,\s*suite: SUITE,\s*cloudshell: VIA_CLOUDSHELL\s*\}\)/,
    );
  });

  it('keep the harness form for a rehearsal even from the script, which cannot clean MinIO', () => {
    expect(guards.cleanupCommand({ rehearse: true, runId: rid, cloudshell: true })).toBe(
      `node bench/calibrate-aws.cjs --rehearse --cleanup ${rid}`,
    );
  });

  it('are chosen by the environment the script sets, and by nothing else', () => {
    expect(harness).toContain("process.env.CR_CALIBRATE_VIA_CLOUDSHELL === '1'");
    expect(script).toMatch(/^export CR_CALIBRATE_VIA_CLOUDSHELL=1$/m);
  });
});
