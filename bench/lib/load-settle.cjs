/*
 * Waits for the machine's 1-minute load average to settle before a bench measures, so the first minutes of a run are
 * not timed while the build that preceded it is still loading the machine. It waits at least `minWaitMs`, and until the
 * load reads under `threshold` at two readings `pollMs` apart, and gives up at `maxWaitMs`: a timeout is returned, not
 * thrown, because the run goes on and its record says it did not settle. The load reader, the clock and the sleep are
 * injected, so a test runs it in milliseconds; `settleOptions` reads the knobs from the environment.
 */
'use strict';

const DEFAULTS = Object.freeze({
  threshold: 2.5,
  minWaitMs: 3 * 60_000,
  pollMs: 60_000,
  maxWaitMs: 30 * 60_000,
});

function positive(v, dflt) {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? n : dflt;
}

/** The settle options from `SCALE_SETTLE_LOAD` (threshold, default 2.5) and `SCALE_SETTLE_MAX_MIN` (longest wait in minutes, default 30). */
function settleOptions(env) {
  return {
    threshold: positive(env.SCALE_SETTLE_LOAD, DEFAULTS.threshold),
    minWaitMs: DEFAULTS.minWaitMs,
    pollMs: DEFAULTS.pollMs,
    maxWaitMs: positive(env.SCALE_SETTLE_MAX_MIN, DEFAULTS.maxWaitMs / 60_000) * 60_000,
  };
}

/**
 * @param {{ readLoad: () => number, now: () => number, sleep: (ms: number) => Promise<void>, log?: (line: string) => void,
 *           threshold?: number, minWaitMs?: number, pollMs?: number, maxWaitMs?: number }} deps
 * @returns {Promise<{ met: boolean, waitedMs: number, readings: number, threshold: number, minWaitMs: number, maxWaitMs: number, lastLoad: number }>}
 */
async function waitForSettledLoad(deps) {
  const { readLoad, now, sleep, log = () => {} } = deps;
  const threshold = deps.threshold ?? DEFAULTS.threshold;
  const minWaitMs = deps.minWaitMs ?? DEFAULTS.minWaitMs;
  const pollMs = deps.pollMs ?? DEFAULTS.pollMs;
  const maxWaitMs = deps.maxWaitMs ?? DEFAULTS.maxWaitMs;
  const start = now();
  let previous = Infinity;
  let readings = 0;
  for (;;) {
    const load = readLoad();
    const waitedMs = now() - start;
    readings++;
    log(
      `  waiting for the load to settle: 1-minute load ${load.toFixed(2)} after ${Math.round(waitedMs / 1000)} s`,
    );
    const result = { waitedMs, readings, threshold, minWaitMs, maxWaitMs, lastLoad: load };
    if (waitedMs >= minWaitMs && previous < threshold && load < threshold)
      return { met: true, ...result };
    if (waitedMs >= maxWaitMs) return { met: false, ...result };
    previous = load;
    await sleep(Math.min(pollMs, Math.max(0, maxWaitMs - waitedMs)));
  }
}

module.exports = { DEFAULTS, settleOptions, waitForSettledLoad };
