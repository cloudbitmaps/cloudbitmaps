'use strict';
/*
 * The watcher of a local billion-id run: a timer that samples the process while a phase is awaited, so the stop rule and
 * the measurements do not wait for a phase to end.
 *
 *   phase('load')  ends the previous phase, runs the stop rule's check once (a limit already crossed throws before the
 *                  phase starts), and starts timing the new one
 *   guard(p)       resolves as `p` does, or rejects with the stop rule's error the moment a timer tick finds a limit
 *                  crossed (the work behind `p` is not cancelled: the caller stops the process, which ends it)
 *   end()          the phases so far, each with its sampled peaks
 *
 * One timer ticks every `sampleMs` (25 ms). Each tick samples the resident set and the heap, so a phase's peaks are the
 * highest of those samples (a peak that rises and falls between two ticks is missed; `peakSoFarMiB` is the process's own
 * high-water mark, which never misses but covers every phase before it), and every `checkEveryMs` it runs the stop rule. The
 * longest event-loop block of a phase comes from `monitorEventLoopDelay` (10 ms resolution): a block is time the timer
 * could not fire, so a synchronous stretch longer than `checkEveryMs` delays a stop by that much, and a signal handler by
 * the same.
 *
 * A caller whose process must not outlive another (a child of a run) passes `orphaned()` and `onOrphaned()`: each tick asks
 * `orphaned()`, and the first time it is true calls `onOrphaned()` once, which is to clean up and end the process.
 *
 * Phases that share a name are merged, each figure the highest seen, so every round of a read counts toward one entry.
 */
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { setInterval, clearInterval } = require('node:timers');

const MIB = 1024 * 1024;
const SAMPLE_MS = 25;
const mib = (bytes) => Math.round((bytes / MIB) * 10) / 10;

/**
 * `rule` is a stop rule (`check(where)`); `checkEveryMs` how often a tick runs it (0 or less: only between phases); `label` a
 * prefix for where a timer's stop was found (for example `wide, `);
 * `now`, `rss`, `heap` and `loopBlockMs` are injectable for a test (the last is read and reset at each phase's end).
 */
function createWatch({
  rule,
  checkEveryMs,
  label = '',
  sampleMs = SAMPLE_MS,
  now = Date.now,
  rss = () => process.memoryUsage().rss,
  heap = () => process.memoryUsage().heapUsed,
  peakSoFarBytes = () => process.resourceUsage().maxRSS * 1024,
  loopBlockMs,
  orphaned,
  onOrphaned,
}) {
  let delay = null;
  let readLoopBlock = loopBlockMs;
  if (readLoopBlock === undefined) {
    delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    readLoopBlock = () => {
      const max = delay.max / 1e6;
      delay.reset();
      return max;
    };
  }
  const merged = new Map();
  let current = null;
  let tripped = null;
  let rejectTrip;
  const trip = new Promise((_, reject) => {
    rejectTrip = reject;
  });
  trip.catch(() => {});
  let lastCheck = now();

  const close = () => {
    if (current === null) return;
    const loop = readLoopBlock();
    const phase = {
      name: current.name,
      ms: now() - current.startedAt,
      rssPeakMiB: mib(current.rssPeak),
      heapPeakMiB: mib(current.heapPeak),
      loopBlockMaxMs: Math.round(loop * 10) / 10,
      peakSoFarMiB: Math.ceil(peakSoFarBytes() / MIB),
    };
    const seen = merged.get(phase.name);
    merged.set(
      phase.name,
      seen === undefined
        ? { ...phase, runs: 1 }
        : {
            name: phase.name,
            runs: seen.runs + 1,
            ms: seen.ms + phase.ms,
            rssPeakMiB: Math.max(seen.rssPeakMiB, phase.rssPeakMiB),
            heapPeakMiB: Math.max(seen.heapPeakMiB, phase.heapPeakMiB),
            loopBlockMaxMs: Math.max(seen.loopBlockMaxMs, phase.loopBlockMaxMs),
            peakSoFarMiB: Math.max(seen.peakSoFarMiB, phase.peakSoFarMiB),
          },
    );
    current = null;
  };

  let orphanHandled = false;
  const tick = () => {
    if (orphaned !== undefined && !orphanHandled && orphaned()) {
      orphanHandled = true;
      onOrphaned();
    }
    if (current !== null) {
      current.rssPeak = Math.max(current.rssPeak, rss());
      current.heapPeak = Math.max(current.heapPeak, heap());
    }
    if (tripped === null && checkEveryMs > 0 && now() - lastCheck >= checkEveryMs) {
      lastCheck = now();
      try {
        rule.check(`${label}${current?.name ?? 'between phases'}, on the timer`);
      } catch (err) {
        tripped = err;
        rejectTrip(err);
      }
    }
  };
  const timer = setInterval(tick, sampleMs);
  timer.unref();

  return {
    /** End the previous phase, check the stop rule at `where` (throwing if a limit is crossed), start `name`. */
    phase(name, where = name) {
      close();
      if (tripped !== null) throw tripped;
      rule.check(where);
      lastCheck = now();
      current = { name, startedAt: now(), rssPeak: rss(), heapPeak: heap() };
    },
    /** `promise`, or the stop rule's error as soon as a tick finds a limit crossed. */
    guard: (promise) =>
      tripped === null ? Promise.race([promise, trip]) : Promise.reject(tripped),
    /** The phases so far, merged by name, in the order each first ran. */
    end() {
      close();
      return [...merged.values()];
    },
    stop() {
      clearInterval(timer);
      delay?.disable();
    },
  };
}

module.exports = { createWatch, SAMPLE_MS };
