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
  }) => Promise<{ met: boolean; waitedMs: number; readings: number; lastLoad: number }>;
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
  });

  it('on an idle machine still waits the 3 minutes, then is met at the next reading pair', async () => {
    const r = await waitForSettledLoad({ ...machine(() => 0.5) });
    expect(r.met).toBe(true);
    expect(r.waitedMs).toBe(3 * MIN);
    expect(r.readings).toBe(4);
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
