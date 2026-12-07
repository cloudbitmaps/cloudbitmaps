import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// The local billion-id run end to end at smoke size, on the built packages (it is skipped on a checkout that has not been
// built; CI runs `pnpm bench:billion:smoke` after its build). Every read it makes is held to the shape's exact result, so a
// run that finishes has been exact; a stop-rule threshold made to fire stops it cleanly and deletes what it wrote.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BUILT = existsSync(join(ROOT, 'packages/roaring/dist/index.js'));
const work = mkdtempSync(join(tmpdir(), 'billion-run-test-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const run = (args: string[]) =>
  spawnSync(process.execPath, ['--expose-gc', join(ROOT, 'bench/billion.cjs'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 240_000,
  });
const leftover = () => readdirSync(tmpdir()).filter((n) => n.startsWith('crbm-billion-'));

describe.skipIf(!BUILT)('the local billion-id run at smoke size', { timeout: 180_000 }, () => {
  it('prints the projection and stops, with --project', () => {
    const r = run(['--project', '--smoke']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('projection (nothing runs)');
    expect(r.stdout).toMatch(/wide\s+10000000\s+2048/);
    expect(r.stdout).toContain('stop rule');
  });

  it('runs the three shapes, exact, and leaves nothing behind', () => {
    const before = leftover();
    const out = join(work, 'run.json');
    const r = run(['--smoke', '--rounds', '2', '--unsorted-peak', '--out', out]);
    expect(r.status, r.stderr).toBe(0);
    const rec = JSON.parse(readFileSync(out, 'utf8'));
    expect(rec.stopped).toBeUndefined();
    expect(rec.shapes.map((s: { shape: string }) => s.shape)).toEqual(['wide', 'dense', 'run']);
    for (const s of rec.shapes) {
      expect(s.stopped).toBeNull();
      expect(s.phases.intersect.runs).toHaveLength(2);
      expect(s.phases.intersect.runs[0].result).toEqual(s.expected);
      expect(s.phases.intersectCount.runs[0].result).toBe(s.expected.count);
      expect(s.phases.intersect.runs[0].localGets).toBe(s.projected.intersect.gets);
      expect(s.peak.processPeakMiB).toBeGreaterThan(0);
      expect(s.measured.map((m: { name: string }) => m.name)).toEqual([
        'setup',
        'load',
        'pointReads',
        'intersect',
        'intersectCount',
      ]);
      for (const m of s.measured) {
        expect(m.rssPeakMiB).toBeGreaterThan(0);
        expect(m.loopBlockMaxMs).toBeGreaterThanOrEqual(0);
      }
      expect(s.phases.load.loads).toHaveLength(2);
    }
    expect(rec.unsortedLoad.peakRssMiB).toBeGreaterThan(0);
    expect(leftover()).toEqual(before);
  });

  it('writes a record with no run of twelve or more digits, large integers grouped', () => {
    const out = join(work, 'digits.json');
    const r = run(['--smoke', '--rounds', '1', '--shape', 'run', '--out', out]);
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).not.toMatch(/\d{12,}/);
    const big: string[] = [];
    JSON.parse(text, (k, v) => {
      if (typeof v === 'number' && v >= 1e11) big.push(k);
      return v;
    });
    expect(big).toEqual([]);
  });

  it('records the wall-time budget the run was given, and the default when it was given none', () => {
    const budgetOf = (extra: string[]) => {
      const out = join(work, `budget-${extra.join('-') || 'default'}.json`);
      const r = run(['--smoke', '--rounds', '0', '--shape', 'run', '--out', out, ...extra]);
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(readFileSync(out, 'utf8')).thresholds.budgetMs;
    };
    expect(budgetOf(['--budget-min', '150'])).toBe(150 * 60_000);
    expect(budgetOf([])).toBe(60 * 60_000);
  });

  it('stops cleanly when a threshold is crossed, writes the record and deletes what it wrote', () => {
    const before = leftover();
    const out = join(work, 'stopped.json');
    const r = run([
      '--smoke',
      '--rounds',
      '1',
      '--shape',
      'wide',
      '--thresholds',
      '{"rssMaxBytes":1}',
      '--out',
      out,
    ]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('STOPPED');
    const rec = JSON.parse(readFileSync(out, 'utf8'));
    expect(rec.stopped).toMatch(/wide: .*resident set/);
    expect(leftover()).toEqual(before);
  });

  it('stops in the middle of a load when the rule is crossed there', () => {
    const before = leftover();
    const out = join(work, 'mid.json');
    // The load must have stayed at or above 0 for 50 ms: the check before the load sets the count, a timer tick in it crosses it.
    const r = run([
      '--smoke',
      '--rounds',
      '1',
      '--shape',
      'wide',
      '--check-every-ms',
      '100',
      '--thresholds',
      '{"loadMax":0,"loadSeconds":0.05}',
      '--out',
      out,
    ]);
    expect(r.status, r.stderr).toBe(3);
    const rec = JSON.parse(readFileSync(out, 'utf8'));
    expect(rec.stopped).toMatch(/wide: the 1-minute load .* \(wide, load, on the timer\)/);
    expect(leftover()).toEqual(before);
  });

  it('refuses an argument it does not know, and a threshold that is not one, with exit 2', () => {
    for (const args of [
      ['--nonsense'],
      ['--thresholds', '{"nope":1}', '--project'],
      ['--shape', 'tall', '--project'],
    ]) {
      expect(run(args).status, args.join(' ')).toBe(2);
    }
  });

  it('refuses a threshold that is not a finite number, naming it', () => {
    for (const value of ['"6GiB"', 'null', 'true', '1e999']) {
      const r = run(['--project', '--thresholds', `{"rssMaxBytes":${value}}`]);
      expect(r.status, value).toBe(2);
      expect(r.stderr, value).toMatch(/--thresholds: "rssMaxBytes" must be a finite number/);
    }
    expect(run(['--project', '--thresholds', '{"rssMaxBytes":6000000000}']).status).toBe(0);
  });

  it('does not start a billion-id job unless --ids is given', () => {
    const before = leftover();
    for (const args of [[], ['--rounds', '1'], ['--shape', 'wide'], ['--unsorted-peak']]) {
      const r = run(args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toMatch(/a run needs --ids/);
      expect(r.stdout, 'nothing was projected or run').toBe('');
    }
    expect(leftover()).toEqual(before);
    // The projection is not a job, and --smoke names its own size.
    expect(run(['--project']).status).toBe(0);
    expect(run(['--project', '--ids', '1000000000']).stdout).toMatch(/at 1000000000 ids a segment/);
  });

  it('exits 3 with the STOPPED line when the unsorted load is what a threshold stops', () => {
    const before = leftover();
    const out = join(work, 'unsorted-stopped.json');
    // The wide shape fits under the cap; its unsorted load, which holds every id, does not.
    const r = run([
      '--smoke',
      '--rounds',
      '0',
      '--shape',
      'wide',
      '--unsorted-peak',
      '--thresholds',
      '{"rssMaxBytes":150000000}',
      '--check-every-ms',
      '20',
      '--out',
      out,
    ]);
    expect(r.stderr).toMatch(/billion: STOPPED — unsorted load: /);
    expect(r.status).toBe(3);
    const rec = JSON.parse(readFileSync(out, 'utf8'));
    expect(rec.unsortedLoad.stopped).toMatch(/resident set/);
    expect(rec.stopped).toBe(`unsorted load: ${rec.unsortedLoad.stopped}`);
    expect(leftover()).toEqual(before);
  });
});

// A signal sent to the run's own pid, and not to its process group, must not leave its child running. The child is found by
// its parent pid, the folder by the temp directory this run's children are given.
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const childrenOf = (pid: number): number[] => {
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
};

describe.skipIf(!BUILT)('a run whose parent is killed', { timeout: 90_000 }, () => {
  for (const signal of ['SIGINT', 'SIGKILL'] as const) {
    it(`stops its child within a moment and leaves no work folder, after ${signal} to the parent alone`, async () => {
      const scratch = mkdtempSync(join(tmpdir(), 'billion-orphan-test-'));
      const parent = spawn(
        process.execPath,
        [
          '--expose-gc',
          join(ROOT, 'bench/billion.cjs'),
          '--ids',
          '3000000',
          '--wide-chunks',
          '512',
          '--shape',
          'wide',
          '--rounds',
          '2000',
          '--out',
          join(scratch, 'o.json'),
        ],
        { cwd: ROOT, env: { ...process.env, TMPDIR: scratch }, stdio: 'ignore' },
      );
      const parentPid = parent.pid as number;
      let child: number | undefined;
      try {
        for (let i = 0; i < 400 && child === undefined; i += 1) {
          await sleep(50);
          child = childrenOf(parentPid)[0];
        }
        expect(child, 'the run started a child').toBeDefined();
        const folders = () => readdirSync(scratch).filter((n) => n.startsWith('crbm-billion-'));
        for (let i = 0; i < 200 && folders().length === 0; i += 1) await sleep(25);
        expect(folders().length, 'the child made its work folder').toBe(1);

        process.kill(parentPid, signal);
        const killedAt = Date.now();
        for (let i = 0; i < 200 && alive(child as number); i += 1) await sleep(25);
        expect(alive(child as number), 'the child is gone').toBe(false);
        expect(Date.now() - killedAt, 'within a moment of the parent going').toBeLessThan(3_000);
        for (let i = 0; i < 100 && folders().length > 0; i += 1) await sleep(25);
        expect(folders(), 'no work folder is left').toEqual([]);
      } finally {
        if (child !== undefined && alive(child)) process.kill(child, 'SIGKILL');
        if (alive(parentPid)) process.kill(parentPid, 'SIGKILL');
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  }
});
