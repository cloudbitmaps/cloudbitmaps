/*
 * Waits for the machine's 1-minute load average to settle before a bench measures, so the first minutes of a run are
 * not timed while the build that preceded it is still loading the machine. It waits at least `minWaitMs`, and until the
 * load reads under `threshold` at two readings at least `pollMs` apart (a sleep cut short by the maximum does not make a pair), both taken at or after `minWaitMs` (a reading before it
 * never counts), and gives up at `maxWaitMs`: a timeout is returned, not thrown, because the run goes on and its record
 * says it did not settle. A `maxWaitMs` of 0 skips the wait: one reading, no sleep, `skipped: true`. A `maxWaitMs` under
 * `minWaitMs + pollMs` (and above 0) leaves no room for the two readings, so it can only time out: the wait still runs to the maximum
 * and the result says `unreachable: true`; a skipped run is never `unreachable`. A value that is unset, empty or only whitespace is
 * ignored by `settleOptions`. The elapsed time is read from the injected clock, which a caller should make monotonic. The load reader, the clock and the sleep are injected, so a test runs it in
 * milliseconds; `settleOptions` reads the knobs from the environment.
 */
'use strict';

const DEFAULTS = Object.freeze({
  threshold: 2.5,
  minWaitMs: 3 * 60_000,
  pollMs: 60_000,
  maxWaitMs: 30 * 60_000,
});

// A value that is unset, empty or only whitespace is not a number (`Number(' ')` is 0, which would skip the wait).
function isUnset(v) {
  return v === undefined || String(v).trim() === '';
}

function positive(v, dflt) {
  const n = Number(v);
  return !isUnset(v) && Number.isFinite(n) && n > 0 ? n : dflt;
}

function nonNegative(v, dflt) {
  const n = Number(v);
  return !isUnset(v) && Number.isFinite(n) && n >= 0 ? n : dflt;
}

/**
 * The settle options from `SCALE_SETTLE_LOAD` (threshold, default 2.5) and `SCALE_SETTLE_MAX_MIN` (longest wait in
 * minutes, default 30; 0 skips the wait). A value that is empty, only whitespace or not a positive number (a non-negative one for
 * the maximum) is ignored.
 */
function settleOptions(env) {
  return {
    threshold: positive(env.SCALE_SETTLE_LOAD, DEFAULTS.threshold),
    minWaitMs: DEFAULTS.minWaitMs,
    pollMs: DEFAULTS.pollMs,
    maxWaitMs: nonNegative(env.SCALE_SETTLE_MAX_MIN, DEFAULTS.maxWaitMs / 60_000) * 60_000,
  };
}

/**
 * @param {{ readLoad: () => number, now: () => number, sleep: (ms: number) => Promise<void>, log?: (line: string) => void,
 *           threshold?: number, minWaitMs?: number, pollMs?: number, maxWaitMs?: number }} deps
 * @returns {Promise<{ met: boolean, skipped: boolean, unreachable: boolean, waitedMs: number, readings: number, threshold: number, minWaitMs: number, maxWaitMs: number, lastLoad: number }>}
 */
async function waitForSettledLoad(deps) {
  const { readLoad, now, sleep, log = () => {} } = deps;
  const threshold = deps.threshold ?? DEFAULTS.threshold;
  const minWaitMs = deps.minWaitMs ?? DEFAULTS.minWaitMs;
  const pollMs = deps.pollMs ?? DEFAULTS.pollMs;
  const maxWaitMs = deps.maxWaitMs ?? DEFAULTS.maxWaitMs;
  const unreachable = maxWaitMs > 0 && maxWaitMs < minWaitMs + pollMs;
  const start = now();
  let previous = Infinity;
  let previousAt = 0;
  let readings = 0;
  for (;;) {
    const load = readLoad();
    const waitedMs = now() - start;
    readings++;
    log(
      `  waiting for the load to settle: 1-minute load ${load.toFixed(2)} after ${Math.round(waitedMs / 1000)} s`,
    );
    const result = {
      skipped: maxWaitMs <= 0,
      unreachable,
      waitedMs,
      readings,
      threshold,
      minWaitMs,
      maxWaitMs,
      lastLoad: load,
    };
    if (maxWaitMs <= 0) return { met: false, ...result };
    const counts = waitedMs >= minWaitMs;
    if (counts && previous < threshold && load < threshold && waitedMs - previousAt >= pollMs)
      return { met: true, ...result };
    if (waitedMs >= maxWaitMs) return { met: false, ...result };
    previous = counts ? load : Infinity;
    previousAt = waitedMs;
    await sleep(Math.min(pollMs, Math.max(0, maxWaitMs - waitedMs)));
  }
}

module.exports = { DEFAULTS, settleOptions, waitForSettledLoad };
