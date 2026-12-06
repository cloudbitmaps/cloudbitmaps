'use strict';
/*
 * The stop rule of the local billion-id run: what it checks before each phase and between rounds, and when it stops.
 *
 *   the 1-minute load average    at or above `loadMax` (6) for `loadSeconds` (120) in a row
 *   memory free                  under `memoryFreeMinPct` (25 percent of the machine's memory)
 *   the run's own resident set   over `rssMaxBytes` (6 GiB)
 *   disk free where it writes    under `diskFreeMinBytes` (4 GiB)
 *   the wall time                past `budgetMs` (a budget the run is given; 60 minutes by default)
 *
 * The rule is a pure function of a reading and the time (`createStopRule`), so a test drives each threshold with made-up
 * readings; `readSystem` takes the real ones: `os.loadavg()`, `memory_pressure` on macOS (its last line, the machine's
 * free percentage) or `/proc/meminfo` elsewhere, `process.memoryUsage().rss` and `fs.statfsSync` of the work folder. A
 * reading that cannot be taken stops the run too: a rule that cannot see its limit cannot hold it.
 */
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const GIB = 1024 ** 3;

const DEFAULT_THRESHOLDS = Object.freeze({
  loadMax: 6,
  loadSeconds: 120,
  memoryFreeMinPct: 25,
  rssMaxBytes: 6 * GIB,
  diskFreeMinBytes: 4 * GIB,
  budgetMs: 60 * 60_000,
});

/** What a stop was for: thrown by a check that finds a limit crossed. */
class StopRuleError extends Error {
  constructor(reason) {
    super(`stop rule: ${reason}`);
    this.name = 'StopRuleError';
    this.reason = reason;
  }
}

/** The free percentage on the last line of `memory_pressure`'s output (macOS); `null` if that line has none. */
function parseMemoryPressure(text) {
  const last = text.trim().split('\n').pop() ?? '';
  const found = /(\d+)%/.exec(last);
  return found === null ? null : Number(found[1]);
}

/** Available memory as a percentage of the total, from the text of `/proc/meminfo` (Linux); `null` if either is missing. */
function parseMeminfo(text) {
  const field = (name) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text)?.[1]);
  const total = field('MemTotal');
  const available = field('MemAvailable');
  return Number.isFinite(total) && Number.isFinite(available) && total > 0
    ? (100 * available) / total
    : null;
}

/** The machine's free memory as a percentage, from `memory_pressure` (macOS) or `/proc/meminfo`; `null` if neither answers. */
function memoryFreePct() {
  try {
    if (process.platform === 'darwin') {
      return parseMemoryPressure(execFileSync('memory_pressure', [], { encoding: 'utf8' }));
    }
    return parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'));
  } catch {
    return null;
  }
}

/** The real reading: `{ load1, memoryFreePct, rssBytes, diskFreeBytes }`, a field `null` when it could not be taken. */
function readSystem(folder) {
  const diskFree = () => {
    try {
      const stat = fs.statfsSync(folder);
      return stat.bavail * stat.bsize;
    } catch {
      return null;
    }
  };
  return {
    load1: os.loadavg()[0],
    memoryFreePct: memoryFreePct(),
    rssBytes: process.memoryUsage().rss,
    diskFreeBytes: diskFree(),
  };
}

/**
 * A stop rule over injected `read()` (the system reading) and `now()` (milliseconds, monotonic). `check(where)` reads, and
 * throws a {@link StopRuleError} naming the limit crossed and `where`; it returns the reading otherwise. The load limit is
 * crossed only after the load has stayed at or above `loadMax` for `loadSeconds` between checks; a reading under it
 * starts the count again.
 */
function createStopRule({ read, now, thresholds = {} }) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const started = now();
  let loadHighSince = null;
  const fail = (reason, where) => {
    throw new StopRuleError(`${reason} (${where})`);
  };
  return {
    thresholds: t,
    check(where) {
      const r = read();
      const elapsed = now() - started;
      if (elapsed > t.budgetMs) {
        fail(`the wall time passed its budget of ${Math.round(t.budgetMs / 1000)} s`, where);
      }
      for (const [name, v] of Object.entries(r)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${name} could not be read`, where);
      }
      if (r.load1 >= t.loadMax) {
        loadHighSince ??= now();
        if (now() - loadHighSince >= t.loadSeconds * 1000) {
          fail(
            `the 1-minute load has been ${r.load1.toFixed(1)}, at or above ${t.loadMax}, for ${t.loadSeconds} s`,
            where,
          );
        }
      } else {
        loadHighSince = null;
      }
      if (r.memoryFreePct < t.memoryFreeMinPct) {
        fail(`memory free is ${r.memoryFreePct}%, under ${t.memoryFreeMinPct}%`, where);
      }
      if (r.rssBytes > t.rssMaxBytes) {
        fail(`the run's resident set is ${r.rssBytes} bytes, over ${t.rssMaxBytes}`, where);
      }
      if (r.diskFreeBytes < t.diskFreeMinBytes) {
        fail(`disk free is ${r.diskFreeBytes} bytes, under ${t.diskFreeMinBytes}`, where);
      }
      return r;
    },
  };
}

module.exports = {
  DEFAULT_THRESHOLDS,
  StopRuleError,
  createStopRule,
  readSystem,
  memoryFreePct,
  parseMemoryPressure,
  parseMeminfo,
};
