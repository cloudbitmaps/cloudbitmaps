import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// The local billion-id run's stop rule: each limit fires at its threshold and not before, from made-up readings, and the
// real reading is a finite number for each limit (a control, since a rule that cannot see its limit stops the run).
const require_ = createRequire(import.meta.url);
const rule = require_('../../bench/lib/billion-stop-rule.cjs');

const GIB = 1024 ** 3;
const OK = { load1: 1, memoryFreePct: 60, rssBytes: GIB, diskFreeBytes: 50 * GIB };

function make(readings: () => object, thresholds: object = {}) {
  let t = 0;
  const r = rule.createStopRule({
    read: () => ({ ...OK, ...readings() }),
    now: () => t,
    thresholds,
  });
  return { r, at: (ms: number) => (t = ms) };
}

describe('the stop rule', () => {
  it('states its thresholds', () => {
    expect(rule.DEFAULT_THRESHOLDS).toMatchObject({
      loadMax: 6,
      loadSeconds: 120,
      memoryFreeMinPct: 25,
      rssMaxBytes: 6 * GIB,
      diskFreeMinBytes: 4 * GIB,
      budgetMs: 60 * 60_000,
    });
  });

  it('passes a healthy machine and returns what it read', () => {
    const { r } = make(() => ({}));
    expect(r.check('start')).toEqual(OK);
  });

  it('stops when the load has stayed at or above 6 for 2 minutes, and not before', () => {
    const load = 6;
    const { r, at } = make(() => ({ load1: load }));
    at(0);
    r.check('a');
    at(119_999);
    expect(() => r.check('b')).not.toThrow();
    at(120_000);
    expect(() => r.check('c')).toThrow(/load.*at or above 6.*120 s.*\(c\)/);
    expect(load).toBe(6);
  });

  it('starts the load count again after a reading under 6', () => {
    let load = 9;
    const { r, at } = make(() => ({ load1: load }));
    at(0);
    r.check('a');
    at(100_000);
    load = 5.99;
    r.check('dip');
    load = 9;
    at(110_000);
    r.check('again');
    at(229_999);
    expect(() => r.check('almost')).not.toThrow();
    at(230_000);
    expect(() => r.check('now')).toThrow(/load/);
  });

  it('stops under 25 percent of memory free, and at exactly 25 does not', () => {
    let free = 25;
    const { r } = make(() => ({ memoryFreePct: free }));
    expect(() => r.check('x')).not.toThrow();
    free = 24;
    expect(() => r.check('y')).toThrow(/memory free is 24%, under 25%/);
  });

  it('stops over 6 GiB resident, and at exactly 6 GiB does not', () => {
    let rss = 6 * GIB;
    const { r } = make(() => ({ rssBytes: rss }));
    expect(() => r.check('x')).not.toThrow();
    rss += 1;
    expect(() => r.check('y')).toThrow(/resident set/);
  });

  it('stops under 4 GiB of disk free, and at exactly 4 GiB does not', () => {
    let disk = 4 * GIB;
    const { r } = make(() => ({ diskFreeBytes: disk }));
    expect(() => r.check('x')).not.toThrow();
    disk -= 1;
    expect(() => r.check('y')).toThrow(/disk free/);
  });

  it('stops once the wall time passes its budget, and at exactly the budget does not', () => {
    const { r, at } = make(() => ({}), { budgetMs: 10_000 });
    at(10_000);
    expect(() => r.check('x')).not.toThrow();
    at(10_001);
    expect(() => r.check('y')).toThrow(/budget of 10 s/);
  });

  it('stops on a reading it could not take', () => {
    for (const field of ['load1', 'memoryFreePct', 'rssBytes', 'diskFreeBytes']) {
      const { r } = make(() => ({ [field]: null }));
      expect(() => r.check('x'), field).toThrow(new RegExp(`${field} could not be read`));
    }
  });

  it('throws a StopRuleError that names the limit', () => {
    const { r } = make(() => ({ memoryFreePct: 1 }));
    try {
      r.check('where');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(rule.StopRuleError);
      expect((err as { reason: string }).reason).toMatch(/memory free.*\(where\)/);
    }
  });

  it('reads the real machine: every limit has a finite number', () => {
    const folder = process.cwd();
    const now = rule.readSystem(folder);
    for (const [name, v] of Object.entries(now)) {
      expect(Number.isFinite(v), name).toBe(true);
    }
    expect(now.memoryFreePct).toBeGreaterThanOrEqual(0);
    expect(now.memoryFreePct).toBeLessThanOrEqual(100);
  });

  // Both branches of the free-memory reading, from the text each platform prints. The macOS text is the tail of a real
  // `memory_pressure` run; the Linux text is the head of a real `/proc/meminfo`.
  it('reads the free percentage from the last line of memory_pressure (macOS)', () => {
    const text = [
      'The system has 19327352832 (1179648 pages with a page size of 16384).',
      '',
      'Stats: ',
      'Pages free: 40021 ',
      'Pageouts: 440586 ',
      '',
      'System-wide memory free percentage: 39%',
      '',
    ].join('\n');
    expect(rule.parseMemoryPressure(text)).toBe(39);
    expect(rule.parseMemoryPressure('System-wide memory free percentage: 100%')).toBe(100);
    // A percentage on an earlier line is not the answer; a last line without one is none.
    expect(rule.parseMemoryPressure('free 5%\nno number here')).toBeNull();
    expect(rule.parseMemoryPressure('')).toBeNull();
  });

  it('reads available over total from /proc/meminfo text (Linux)', () => {
    const text = [
      'MemTotal:       16384000 kB',
      'MemFree:         1024000 kB',
      'MemAvailable:    4096000 kB',
      'Buffers:          102400 kB',
    ].join('\n');
    expect(rule.parseMeminfo(text)).toBe(25);
    // Either field missing, or a zero total, is no reading (and a stopped run).
    expect(rule.parseMeminfo('MemTotal: 100 kB')).toBeNull();
    expect(rule.parseMeminfo('MemAvailable: 100 kB')).toBeNull();
    expect(rule.parseMeminfo('MemTotal: 0 kB\nMemAvailable: 0 kB')).toBeNull();
    expect(rule.parseMeminfo('')).toBeNull();
  });
});
