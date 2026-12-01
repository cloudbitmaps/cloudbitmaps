# `bench/calibration/multi/` — the multi suite's runs

The evidence of `node bench/calibrate-aws.cjs --suite multi`: an `intersect` and an `intersectCount` over three to ten
stored operands, in seven shapes (k = 3, 5 and 10 at 1,000,000 ids and a 20 % core; k = 5 at 5,000,000 ids; k = 5 at a
5 % and a 50 % core; and a near miss, where a band of chunks is held by every operand but one), measured against a real
object store. [`bench/README.md`](../../README.md#the-multi-operand-suite) says what the suite measures and does not,
how each stage is bounded and held to its exact counts, and how to rehearse and run it.

Each finished run has one file here, named by its run id and committed unedited, as in the
[default suite's directory](../README.md):

- **`<runId>.json`, the evidence.** The results file the harness wrote: each stage's requests by class, the bytes, the
  timings, each shape's reads (the requests by kind, the bytes read against the bytes of the k objects, and each sample's
  own requests and in-flight depth), the requests the engine was expected to make and the counts they were computed
  from, and the code it ran. It is written once, under a new id, and a run whose id has a file here is refused. A run
  that does not finish writes `<runId>.partial.json` instead, which is not evidence and which git ignores; a rehearsal
  writes `bench/calibrate-aws-rehearsal-multi.json`, ignored the same way.

`bench/lib/multi-evidence.cjs` is the check a committed file is held to (a test reads every file here through it): a
finished run of the multi suite with no count missed, the projection not exceeded, a bill, every stage's requests equal to
the expected ones in both classes, and every shape's reads exact, as many as asked, at the expected requests and under
the bound. Its workload's id-range checksums (each pool's expected `sum`, each shape's in-memory intersect `sum`) are
written as strings of digits grouped by `_` every three from the right (`"122_497_550_000"`), because a bare JSON number of
exactly twelve digits is a run the leak scan refuses as a possible account id; the gate reads them through `parseSum`,
which refuses a number or a malformed string, and holds each shape's to its pool's. No default-suite figure is derived from a multi run.

This directory is separate from `bench/calibration/` on purpose: the default suite's figures, its report gates and the
site's single-bucket figures list that directory without descending into it, so a run of the multi suite is never their
latest run and cannot move them.

## Runs

| report · evidence | when, and from where | what it established |
|---|---|---|
| no report file · [`2026-11-29-17b36.json`](2026-11-29-17b36.json) | 2026-11-29 (UTC), `us-east-1`, from AWS CloudShell in `us-east-1` (round-trip floor 5.09 ms, so in-region), against the published `0.27.0` packages, harness `c1beb4f3` | The suite's first committed run (an earlier run of 2026-11-19 was not committed, because two of its checksums were written as bare twelve-digit numbers, which the harness now writes grouped), the one [the benchmarks page](../../../docs/benchmarks.md#the-multi-operand-suite--run-2026-11-29-17b36) publishes: thirty operands loaded (25 single-part and 5 multipart: 75 PUT-class and 90 GET-class, as expected), then 20 cold `intersect` and 20 cold `intersectCount` reads of each of the seven shapes, **all exact** (**measured**). Both read stages made exactly the expected 0 PUT-class and 2,380 GET-class (**measured**); the whole run made 79 PUT-class and 4,861 GET-class, $0.002339 against a projected upper bound of $0.011360, no discarded sample, not partial. Median `intersect` 100.3 ms (`k5-core5`) to 187.0 ms (`k5-5M`), 99th percentile (the slowest of 20) 133.4 to 256.6 ms (**measured**). Each read's bytes against the k objects' bytes are in the benchmarks page's table. It measured an `intersect` and an `intersectCount`, not a `union` or `andNot` over k operands, run-encoded containers, unequal sizes, or a speed-up over a pairwise fold. |

## A later run

A new run moves the published figures to it. In the same change:

- add its row to the table above, and keep the earlier rows;
- rename the section of [`docs/benchmarks.md`](../../../docs/benchmarks.md) to ``## The multi-operand suite — run `<run id>` ``
  and restate its figures from the new file: the page carries one section, for the newest run, and an earlier run keeps
  only its row here;
- point both of [`docs/ROADMAP.md`](../../../docs/ROADMAP.md)'s links to the new section's anchor;
- add an entry to `CHANGELOG.md` `[Unreleased]` that names the new run id with its figures.

`tests/docs/multi-figures.test.ts` holds each of these to the newest file by `startedAt`, and its failure names the one that
is missing.
