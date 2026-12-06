import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

  it('refuses an argument it does not know, and a threshold that is not one', () => {
    expect(run(['--nonsense']).status).not.toBe(0);
    expect(run(['--thresholds', '{"nope":1}', '--project']).status).not.toBe(0);
    expect(run(['--shape', 'tall', '--project']).status).not.toBe(0);
  });
});
