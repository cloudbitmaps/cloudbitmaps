import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// The watcher of the local billion-id run: a timer that samples a phase while it is awaited and runs the stop rule on it,
// so a limit crossed inside one long call stops the run at the next tick, not when the call ends.
const require_ = createRequire(import.meta.url);
const { createWatch } = require_('../../bench/lib/billion-watch.cjs');
const { createStopRule, StopRuleError } = require_('../../bench/lib/billion-stop-rule.cjs');

const GIB = 1024 ** 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const healthy = { load1: 1, memoryFreePct: 60, rssBytes: GIB, diskFreeBytes: 50 * GIB };

function watched(readings: () => object, extra: object = {}) {
  const rule = createStopRule({ read: () => ({ ...healthy, ...readings() }), now: Date.now });
  return createWatch({
    rule,
    checkEveryMs: 20,
    sampleMs: 5,
    peakSoFarBytes: () => 300 * 1024 * 1024,
    loopBlockMs: () => 7,
    ...extra,
  });
}

describe('the watcher', () => {
  it('stops a phase that is still being awaited when a tick finds a limit crossed', async () => {
    let free = 60;
    const watch = watched(() => ({ memoryFreePct: free }), { label: 'wide, ' });
    watch.phase('load');
    const phaseEnds = sleep(2_000).then(() => 'finished');
    setTimeout(() => {
      free = 10;
    }, 30);
    const started = Date.now();
    await expect(watch.guard(phaseEnds)).rejects.toThrow(
      /memory free is 10%.*\(wide, load, on the timer\)/,
    );
    expect(Date.now() - started).toBeLessThan(1_500);
    await expect(watch.guard(Promise.resolve(1))).rejects.toBeInstanceOf(StopRuleError);
    // A later phase starts with the limit already known to be crossed.
    expect(() => watch.phase('next')).toThrow(StopRuleError);
    watch.stop();
  });

  it('stops on the resident set over its limit, sampled on the timer', async () => {
    let rss = GIB;
    const watch = watched(() => ({ rssBytes: rss }));
    watch.phase('intersect');
    setTimeout(() => {
      rss = 7 * GIB;
    }, 30);
    await expect(watch.guard(sleep(2_000))).rejects.toThrow(/resident set/);
    watch.stop();
  });

  it('lets a phase that stays inside every limit finish, and records its peaks', async () => {
    let rss = 100 * 1024 * 1024;
    const watch = watched(() => ({}), { rss: () => rss });
    watch.phase('load');
    setTimeout(() => {
      rss = 250 * 1024 * 1024;
    }, 15);
    setTimeout(() => {
      rss = 120 * 1024 * 1024;
    }, 60);
    await expect(watch.guard(sleep(100).then(() => 'done'))).resolves.toBe('done');
    const [load] = watch.end();
    expect(load).toMatchObject({ name: 'load', runs: 1, loopBlockMaxMs: 7, peakSoFarMiB: 300 });
    expect(load.rssPeakMiB).toBe(250);
    expect(load.ms).toBeGreaterThanOrEqual(90);
    watch.stop();
  });

  it('merges phases of one name, each figure the highest, in the order first run', () => {
    let rss = 10 * 1024 * 1024;
    let block = 3;
    const watch = watched(() => ({}), { rss: () => rss, loopBlockMs: () => block });
    watch.phase('a');
    rss = 50 * 1024 * 1024;
    watch.phase('b');
    rss = 20 * 1024 * 1024;
    block = 9;
    watch.phase('a');
    rss = 30 * 1024 * 1024;
    const phases = watch.end();
    expect(phases.map((p: { name: string }) => p.name)).toEqual(['a', 'b']);
    expect(phases[0]).toMatchObject({ runs: 2, loopBlockMaxMs: 9 });
    expect(phases[0].rssPeakMiB).toBe(20);
    watch.stop();
  });

  it('checks the stop rule between phases even with no timer checks', () => {
    const watch = watched(() => ({ diskFreeBytes: 1 }), { checkEveryMs: 0 });
    expect(() => watch.phase('load', 'wide, before the load')).toThrow(
      /disk free.*\(wide, before the load\)/,
    );
    watch.stop();
  });

  it('calls onOrphaned once, on the first tick that finds its parent gone', async () => {
    let gone = false;
    const calls: number[] = [];
    const watch = watched(() => ({}), {
      orphaned: () => gone,
      onOrphaned: () => calls.push(Date.now()),
    });
    await sleep(40);
    expect(calls).toEqual([]);
    gone = true;
    await sleep(60);
    expect(calls).toHaveLength(1);
    watch.stop();
  });

  it('measures a real event-loop block', async () => {
    const rule = createStopRule({ read: () => healthy, now: Date.now });
    const watch = createWatch({ rule, checkEveryMs: 0, sampleMs: 5 });
    watch.phase('blocked');
    await sleep(20);
    const until = Date.now() + 120;
    while (Date.now() < until) {
      /* hold the loop */
    }
    await sleep(30);
    const [phase] = watch.end();
    watch.stop();
    expect(phase.loopBlockMaxMs).toBeGreaterThanOrEqual(80);
  });
});
