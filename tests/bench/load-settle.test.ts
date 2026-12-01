import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// The wait the at-scale bench makes after its build: at least 3 minutes, and until the 1-minute load reads under the
// threshold at two readings a minute apart, giving up at the longest wait. The load reader, clock and sleep are fakes,
// so each case runs in milliseconds.
const { DEFAULTS, settleOptions, waitForSettledLoad } = createRequire(import.meta.url)(
  '../../bench/lib/load-settle.cjs',
) as {
  DEFAULTS: { threshold: number; minWaitMs: number; pollMs: number; maxWaitMs: number };
  settleOptions: (env: Record<string, string | undefined>) => typeof DEFAULTS;
  waitForSettledLoad: (deps: {
    readLoad: () => number;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    threshold?: number;
    minWaitMs?: number;
    pollMs?: number;
    maxWaitMs?: number;
  }) => Promise<{
    met: boolean;
    skipped: boolean;
    unreachable: boolean;
    waitedMs: number;
    readings: number;
    lastLoad: number;
  }>;
};

const MIN = 60_000;

/** A fake machine: `loadAt(minutes)` is the load, and sleeping moves the clock. */
function machine(loadAt: (minutes: number) => number) {
  let t = 0;
  return {
    readLoad: () => loadAt(t / MIN),
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

describe('waiting for the load to settle', () => {
  it('defaults to 2.5, at least 3 minutes, a reading a minute, and 30 minutes at most', () => {
    expect(DEFAULTS).toEqual({
      threshold: 2.5,
      minWaitMs: 3 * MIN,
      pollMs: MIN,
      maxWaitMs: 30 * MIN,
    });
    expect(settleOptions({})).toEqual(DEFAULTS);
  });

  it('reads the threshold and the longest wait from the environment, and ignores a value that is not a positive number', () => {
    expect(settleOptions({ SCALE_SETTLE_LOAD: '1.5', SCALE_SETTLE_MAX_MIN: '10' })).toEqual({
      ...DEFAULTS,
      threshold: 1.5,
      maxWaitMs: 10 * MIN,
    });
    expect(settleOptions({ SCALE_SETTLE_LOAD: 'x', SCALE_SETTLE_MAX_MIN: '-4' })).toEqual(DEFAULTS);
    expect(settleOptions({ SCALE_SETTLE_LOAD: '0', SCALE_SETTLE_MAX_MIN: '' })).toEqual(DEFAULTS);
  });

  it('a value of only whitespace is unset, so it never skips the wait; 0 still does', () => {
    for (const blank of [' ', '\t', '\n', ' \t\n ']) {
      expect(settleOptions({ SCALE_SETTLE_MAX_MIN: blank, SCALE_SETTLE_LOAD: blank })).toEqual(
        DEFAULTS,
      );
    }
    expect(settleOptions({ SCALE_SETTLE_MAX_MIN: '0' }).maxWaitMs).toBe(0);
  });

  it('a skipped run is not unreachable', async () => {
    const r = await waitForSettledLoad({ ...machine(() => 9), maxWaitMs: 0 });
    expect(r).toMatchObject({ skipped: true, unreachable: false });
  });

  it('a clock that steps back stretches the wait by the step, but the loop still ends once that clock reads the maximum', async () => {
    let t = 0;
    let slept = 0;
    let stepped = false;
    const r = await waitForSettledLoad({
      readLoad: () => 9,
      now: () => t,
      sleep: async (ms: number) => {
        slept += ms;
        t += ms;
        if (!stepped && t >= 2 * MIN) {
          stepped = true;
          t -= 5 * MIN;
        }
      },
      maxWaitMs: 10 * MIN,
    });
    expect(r.met).toBe(false);
    expect(r.waitedMs).toBeGreaterThanOrEqual(10 * MIN);
    // Slept time is the maximum plus the size of the step: why the bench passes a monotonic clock.
    expect(slept).toBe(10 * MIN + 5 * MIN);
    expect(r.readings).toBeLessThan(40);
  });

  it('SCALE_SETTLE_MAX_MIN=0 means do not wait', () => {
    expect(settleOptions({ SCALE_SETTLE_MAX_MIN: '0' }).maxWaitMs).toBe(0);
  });

  it('a longest wait of 0 skips the wait: one reading, no sleep, recorded as skipped', async () => {
    let slept = 0;
    const m = machine(() => 9);
    const r = await waitForSettledLoad({
      ...m,
      sleep: async (ms: number) => {
        slept += ms;
      },
      maxWaitMs: 0,
    });
    expect(slept).toBe(0);
    expect(r).toMatchObject({ met: false, skipped: true, waitedMs: 0, readings: 1, lastLoad: 9 });
  });

  it('a longest wait under the floor plus one reading gap cannot be met: it waits the maximum and says unreachable', async () => {
    const r = await waitForSettledLoad({ ...machine(() => 0.1), maxWaitMs: 2 * MIN });
    expect(r).toMatchObject({ met: false, skipped: false, unreachable: true, waitedMs: 2 * MIN });
    // The smallest maximum that can be met is the floor plus the gap.
    const ok = await waitForSettledLoad({ ...machine(() => 0.1), maxWaitMs: 4 * MIN });
    expect(ok).toMatchObject({ met: true, unreachable: false, waitedMs: 4 * MIN });
    const short = await waitForSettledLoad({ ...machine(() => 0.1), maxWaitMs: 4 * MIN - 1 });
    expect(short).toMatchObject({ met: false, unreachable: true });
  });

  it('on an idle machine still waits the 3 minutes, then takes two readings a minute apart: met at minute 4', async () => {
    const r = await waitForSettledLoad({ ...machine(() => 0.5) });
    expect(r.met).toBe(true);
    expect(r.waitedMs).toBe(4 * MIN);
    // Readings at minutes 0, 1 and 2 (before the floor, never counted), then 3 and 4.
    expect(r.readings).toBe(5);
  });

  it('does not count a reading taken before the 3-minute floor', async () => {
    // Quiet only until minute 2.5: the readings at minutes 0 to 2 are under the threshold and a pair of them must
    // not meet the wait. Busy from minute 3 on, so it can only time out.
    const quietBeforeFloor = (m: number) => (m < 3 ? 1 : 9);
    const r = await waitForSettledLoad({ ...machine(quietBeforeFloor), maxWaitMs: 8 * MIN });
    expect(r.met).toBe(false);
    expect(r.waitedMs).toBe(8 * MIN);
    // Under at minute 3 only, over at 4, under from 5: the pre-floor reading at 2 does not pair with the one at 3.
    const r2 = await waitForSettledLoad({
      ...machine((m) => (m === 3 || m >= 5 ? 1 : m < 3 ? 1 : 9)),
    });
    expect(r2.met).toBe(true);
    expect(r2.waitedMs).toBe(6 * MIN);
  });

  it('waits until two readings a minute apart are both under the threshold', async () => {
    // Under at minute 3, over at minute 4, then under from minute 5 on: met at minute 6, the second of two under.
    const load = (m: number) => (m === 3 || m >= 5 ? 1 : 9);
    const r = await waitForSettledLoad({ ...machine(load) });
    expect(r.met).toBe(true);
    expect(r.waitedMs).toBe(6 * MIN);
  });

  it('does not count a single reading under the threshold', async () => {
    const m = machine((min) => (min % 2 === 0 ? 1 : 9));
    const r = await waitForSettledLoad({ ...m, maxWaitMs: 10 * MIN });
    expect(r.met).toBe(false);
    expect(r.waitedMs).toBe(10 * MIN);
  });

  it('a reading at exactly the threshold is not under it', async () => {
    const r = await waitForSettledLoad({ ...machine(() => 2.5), maxWaitMs: 5 * MIN });
    expect(r.met).toBe(false);
  });

  it('gives up at the longest wait, returns rather than throws, and reports the last load', async () => {
    const r = await waitForSettledLoad({ ...machine(() => 8), maxWaitMs: 7 * MIN + 30_000 });
    expect(r.met).toBe(false);
    expect(r.waitedMs).toBe(7 * MIN + 30_000);
    expect(r.lastLoad).toBe(8);
  });
});
