'use strict';
/*
 * The billion suite's stages, run by `bench/calibrate-aws.cjs --suite billion`.
 *
 * As the multi suite's, the harness hands this module what a stage is built from (its meter, its discard ledger, its loader,
 * its ceiling check), so a billion stage is held to what every other one is: every request metered, every timed sample run
 * through the ledger, the ceiling checked after each send. What a stage may cost, and is expected to cost, is in
 * `calibrate-billion-stages.cjs`; the shapes and their exact results are in `billion-shapes.cjs`.
 *
 * Each shape is two segments loaded `sorted: true` from a generator. Every read is a cold call on a store that has read
 * nothing, and its result is held to the shape's exact intersection (the count and the sums of its chunk keys and offsets),
 * so a read that is not exact makes no figure. Each stage records the process's peak resident set, since a read of a
 * billion-id segment is where memory could grow. That figure, `peakRssMB`, is the process's high-water mark so far: it
 * includes every earlier stage, so a later stage's figure is never lower than an earlier one's and is not the stage's own.
 * A rehearsal passes `ctx.watch` (`billion-watch.cjs`), which samples the process on a timer while a stage runs and applies the
 * local stop rule; a run on S3 passes none.
 */
const os = require('node:os');
const { firstLoadRequests } = require('./calibrate-stages.cjs');
const { readHelpers } = require('./calibrate-reads.cjs');
const { checksumOf, checkChecksum, segmentName } = require('./billion-shapes.cjs');
const { createWatch } = require('./billion-watch.cjs');
const { createStopRule, readSystem, StopRuleError } = require('./billion-stop-rule.cjs');

const peakRssMB = () => Math.ceil(process.resourceUsage().maxRSS / 1024);

/**
 * Run the billion suite's stages in order. `ctx` is the harness's (`stage`, `sample`, `load`, `perLoad`, `summarise`, `snap`,
 * `startDepth`, `depthOf`, `checkCeiling`, `msSince`, `median`, `spreadOf`, `timedStore`, `log`) and the `plan`: `reads`,
 * `shapes` (described), `sources` (each shape's generators, by the same order).
 */
async function runBillionSuite(ctx) {
  const { stage, load, perLoad, summarise, checkCeiling, median, log, plan, watch } = ctx;
  const { coldRead, describe } = readHelpers(ctx);

  await stage('billionLoad', {
    run: async () => {
      watch?.phase('billionLoad');
      const loads = [];
      for (const [i, shape] of plan.shapes.entries()) {
        const source = plan.sources[i];
        for (const side of [0, 1]) {
          await load(segmentName(shape.kind, side), source.idsOf(side), shape.ids, loads, {
            sorted: true,
          });
          log(`  loaded ${segmentName(shape.kind, side)}: ${loads.at(-1).objectBytes} bytes`);
        }
      }
      const expected = loads.reduce(
        (acc, l) => {
          const r = firstLoadRequests(l.multipart ? l.parts : 0);
          return { put: acc.put + r.put, get: acc.get + r.get };
        },
        { put: 0, get: 0 },
      );
      return {
        via: 'store.load({ sorted: true }) from a generator',
        singlePart: summarise(loads.filter((l) => !l.multipart)),
        multipart: summarise(loads.filter((l) => l.multipart)),
        perLoad: perLoad(loads),
        expected,
        peakRssMB: peakRssMB(),
      };
    },
  });

  const verbs = {
    billionIntersect: {
      method: 'intersect',
      run: (shape, store) => {
        const [a, b] = [0, 1].map((s) => store.segment(segmentName(shape.kind, s)));
        return checksumOf(a.intersect([b]));
      },
      check: (shape, got) => checkChecksum(`${shape.kind}: intersect`, got, shape.expected),
    },
    billionCount: {
      method: 'intersectCount',
      run: (shape, store) => {
        const [a, b] = [0, 1].map((s) => store.segment(segmentName(shape.kind, s)));
        return a.intersectCount([b]);
      },
      check: (shape, got) => {
        if (got !== shape.expected.count) {
          throw new Error(
            `${shape.kind}: intersectCount returned ${got}; expected exactly ${shape.expected.count}. ` +
              'A count that is not exact must not produce a latency figure.',
          );
        }
      },
    },
  };

  for (const stageName of ['billionIntersect', 'billionCount']) {
    const verb = verbs[stageName];
    await stage(stageName, {
      run: async () => {
        watch?.phase(stageName);
        const perShape = [];
        for (const shape of plan.shapes) {
          const reads = [];
          for (let i = 0; i < plan.reads; i += 1) {
            reads.push(
              await coldRead(
                `${verb.method} of ${shape.kind}`,
                i,
                (store) => verb.run(shape, store),
                (got) => verb.check(shape, got),
              ),
            );
            checkCeiling();
          }
          const head = {
            shape: shape.kind,
            ids: shape.ids,
            chunks: shape.chunks,
            objectBytes: shape.objectBytes,
          };
          if (reads.length === 0) {
            perShape.push({ ...head, runs: 0 });
            continue;
          }
          const d = {
            ...describe(reads, shape.intersect.gets),
            tailBytesPerCall: median(reads.map((r) => r.tailBytes)),
            pointerBytesPerCall: median(reads.map((r) => r.pointerBytes)),
            bytesReadPerCall: median(reads.map((r) => r.chunkBytes + r.tailBytes + r.pointerBytes)),
            expectedRangeReads: shape.intersect.range,
            expectedRangeBytes: shape.intersect.rangeBytes,
            perSample: reads.map((r, i) => ({
              sample: i,
              ms: r.ms,
              get: r.gets,
              rangeReads: r.chunkReads,
              rangeBytes: r.chunkBytes,
              tailReads: r.tailReads,
              tailBytes: r.tailBytes,
              pointerReads: r.pointerReads,
              pointerBytes: r.pointerBytes,
              noObjectReads: r.noObjectReads,
              peakInFlight: r.peakInFlight,
              meanInFlight: r.meanInFlight,
            })),
          };
          log(
            `  ${shape.kind}: ${d.runs} cold ${verb.method}, all exact — p50 ${d.p50ms.toFixed(1)} ms, p99 ${d.p99ms.toFixed(1)} ms; ` +
              `median ${d.medianGets} GETs`,
          );
          perShape.push({ ...head, ...d });
        }
        return { shapes: perShape, peakRssMB: peakRssMB() };
      },
    });
  }

  await stage('billionPoint', {
    run: async () => {
      watch?.phase('billionPoint');
      const perShape = [];
      for (const [i, shape] of plan.shapes.entries()) {
        const source = plan.sources[i];
        const counts = [];
        for (let round = 0; round < plan.reads; round += 1) {
          for (const side of [0, 1]) {
            counts.push(
              await coldRead(
                `count of ${segmentName(shape.kind, side)}`,
                round * 2 + side,
                (store) => store.segment(segmentName(shape.kind, side)).count(),
                (got) => {
                  if (got !== shape.ids) {
                    throw new Error(
                      `count() of ${segmentName(shape.kind, side)} returned ${got}; expected exactly ${shape.ids}`,
                    );
                  }
                },
              ),
            );
            checkCeiling();
          }
        }
        const has = [];
        for (const side of [0, 1]) {
          for (const probe of source.probes(side)) {
            has.push({
              side,
              id: probe.id,
              present: probe.present,
              ...(await coldRead(
                `has(${probe.id}) of ${segmentName(shape.kind, side)}`,
                has.length,
                (store) => store.segment(segmentName(shape.kind, side)).has(probe.id),
                (got) => {
                  if (got !== probe.present) {
                    throw new Error(
                      `has(${probe.id}) of ${segmentName(shape.kind, side)} returned ${got}; expected exactly ${probe.present}`,
                    );
                  }
                },
              )),
            });
            checkCeiling();
          }
        }
        const head = { shape: shape.kind, ids: shape.ids };
        perShape.push({
          ...head,
          count: counts.length === 0 ? { runs: 0 } : describe(counts, shape.count.gets),
          has: has.length === 0 ? { runs: 0 } : describe(has, shape.has.gets),
          probes: has.map((h) => ({
            side: h.side,
            id: h.id,
            present: h.present,
            ms: h.ms,
            get: h.gets,
          })),
        });
      }
      return { shapes: perShape, peakRssMB: peakRssMB() };
    },
  });
}

/** How often the timer runs the stop rule while a stage is awaited. */
const CHECK_EVERY_MS = 5_000;

/**
 * Run the suite under the stop rule on a timer, in a rehearsal (`mode` 'rehearse') or a real run ('run'): a limit crossed
 * while any stage is awaited rejects with a {@link StopRuleError}, and the caller's teardown then removes what the run made.
 * `thresholds` are the stop rule's (see `stopThresholdsFor`); `read`, `now` and `checkEveryMs` can be injected for a test.
 */
async function runGuardedBillionSuite(
  ctx,
  {
    mode,
    thresholds,
    read = () => readSystem(os.homedir()),
    now = Date.now,
    checkEveryMs = CHECK_EVERY_MS,
  },
) {
  const watch = createWatch({
    rule: createStopRule({ read, now, thresholds }),
    checkEveryMs,
    now,
    label: `billion ${mode === 'run' ? 'run' : 'rehearsal'}, `,
  });
  try {
    await watch.guard(runBillionSuite({ ...ctx, watch }));
  } finally {
    watch.stop();
  }
}

/** The exit code of a run a stop rule ended (3), else `null`. */
const stopExitCode = (err) => (err instanceof StopRuleError ? 3 : null);

module.exports = { runBillionSuite, runGuardedBillionSuite, stopExitCode };
