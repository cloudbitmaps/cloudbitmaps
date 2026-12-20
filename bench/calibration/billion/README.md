# `bench/calibration/billion/` — the billion suite's runs on S3

The evidence of `CR_CALIBRATE_SUITE=billion bash bench/calibrate-cloudshell.sh` (`node bench/calibrate-aws.cjs --suite
billion`): one segment pair per shape at a billion ids a segment (`wide`, `dense` and `run`), loaded to a real object store
with `store.load({ sorted: true })` from a generator, then read cold: `intersect` and `intersectCount` of the two sides, 20 of
each per shape, and the point reads (`count`, `has`). Every read is held to the shape's exact result, and every stage to the
requests the engine is expected to make. [`bench/README.md`](../../README.md#the-billion-id-run) says what the suite
measures and does not, the shapes, and how each stage is bounded.

Each finished run has one file here, named by its run id, as in the [default suite's directory](../README.md):

- **`<runId>.json`, the evidence.** The results file: each stage's requests by class and by kind, the bytes, the timings,
  each shape's reads (the requests by kind, the bytes, and each sample's own requests and in-flight depth), the expected
  requests, the samples the stage discarded and why, the id-range checksums of each shape's exact intersection, and the code
  it ran. It is written once, under a new id. A run that does not finish writes `<runId>.partial.json` instead, which is
  not evidence and which git ignores.

This directory is separate from `bench/calibration/` on purpose: the default suite's figures, its report gates and the
site's single-bucket figures list that directory without descending into it, so a run of the billion suite is never their
latest run and cannot move them. The local run of the same shapes is
[`bench/billion-local-2026-12-06-eeaa7.json`](../../billion-local-2026-12-06-eeaa7.json), which `docs/benchmarks.md` also
publishes; the two are different runs of the same suite's shapes, one on local disk and one on S3, and neither moves the
other's figures.

## Runs

| evidence | when, and from where | what it established |
|---|---|---|
| [`2026-12-20-b21fc.json`](2026-12-20-b21fc.json) | 2026-12-20 (UTC), `us-east-1`, from AWS CloudShell in `us-east-1` (2 CPUs, 2,651 MiB of available memory; round-trip floor 5.21 ms, so in-region), against the published `1.0.0` packages, harness `e43ac16c`, Node v24.24.0 | The suite's first run on S3, the one [the benchmarks page](../../../docs/benchmarks.md) publishes: six objects loaded (182 PUT-class and 18 GET-class, as expected), then 20 cold `intersect` and 20 cold `intersectCount` of each shape, **all exact**, at the expected requests (**measured**). Two `intersect` samples of the `dense` shape were discarded for a transient S3 fault and run again, as the harness's design says, so the kept figures are the attempts that finished. The whole run made 186 PUT-class and 54,074 GET-class requests, $0.0225596, not partial, and its log reported the bucket removed (the evidence records the one metered `DeleteBucketCommand` and no incomplete upload listed or aborted). |

## This file was re-spelled

The harness at `e43ac16c` wrote the six id-range checksums of the workload (`hi` and `lo` of each shape's `expected`) as bare
JSON numbers, 13 or 14 digits each except one of exactly twelve (`workload.shapes[0].expected.lo`). A standalone twelve-digit
run is what the leak scan refuses as a possible AWS account id, so the file the run wrote could not be committed. The harness
now writes those six checksums grouped by `_` every three digits as strings (`"304_624_435_200"`), as it already did the
multi suite's `sum`; no harness code reads a billion checksum back, and the committed figures test reads them through `parseSum`.

The file committed here is the fixed writer's output from the run's own parsed values. Nothing was re-run. The file as the
run wrote it (downloaded from CloudShell, 77,883 bytes) has the SHA-256
`c48fa45c9e08685be688a8d784aaad87a67c05423646cd5caeb13b9d913a5f88`; the harness at `e43ac16c` rebuilds it byte for byte from
those values, so the spelling of those six checksums is the only difference between the two files. Every number in them is the
same, and a test (`tests/docs/billion-s3-figures.test.ts`) holds each to what the shape's own arithmetic gives at a billion
ids.

## A later run

A new run moves the published figures to it. In the same change:

- add its row to the table above, and keep the earlier rows;
- restate the figures of the [benchmarks page](../../../docs/benchmarks.md)'s S3 section from the new file and rename its
  anchor, and update every other page that quotes them;
- add an entry to `CHANGELOG.md` `[Unreleased]` that names the new run id with its figures.

`tests/docs/billion-s3-figures.test.ts` holds each published figure to the newest file here by `startedAt`.
