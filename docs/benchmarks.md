# CloudBitmaps — benchmarks & the Redis crossover

> **Generated, not hand-written.** The chart and table below are produced by `pnpm bench` from the shipped
> `estimateCost()` in `@cloudbitmaps/tools` at the default `aws-us-east-1-ondemand` rates: the line against one three-node Redis-HA cluster,
> `ONE_REDIS_HA_CLUSTER`, whatever the data size, and the table's last row against the Redis the default profile
> sizes for the reference set. `pnpm bench:check` fails CI when either drifts from the estimator's own numbers. The
> polished, shareable version lives on the [site](../site/benchmarks.html).

> **Which figures are on which codec.** The soak ([at scale](#at-scale--measured-1k--10k--100k-segments)) and the hard RSS
> ceiling were measured on the TypeScript codec, the one the store uses, on 2026-10-21; the file CI's gate wrote that day
> is the ceiling's record. The in-region run and the large-operand run of 2026-11-03 (and the earlier pair of 2026-10-30) were measured on the TypeScript codec,
> through the published packages (each run's evidence names the release, as `packageVersion`). The at-scale figures were measured on the TypeScript codec on 2026-11-18. The cost model and the
> crossover do not depend on the codec. [The TypeScript codec against native](#the-typescript-codec-against-native)
> has the comparison, and [the public bitmap class against native, in memory](#the-public-bitmap-class-against-native-in-memory)
> is a third body of figures, taken in a loop with no store.

CloudBitmaps bills per request and per byte; a Redis-HA cluster bills a flat monthly rate. Below a certain
sustained read rate, pay-per-use is far cheaper; above it, the cluster wins. This is that crossover.

There is **one** crossover, not two, because a loaded store has no per-id write to plot: data enters as a whole
generation — one object PUT, a few when multipart, then the pointer — which the estimator prices as `loadsPerMonth`
rather than as a rate. Reads are the axis where a flat, always-on cluster competes.

## The crossover chart

<!-- BENCH:CHART:START -->
![CloudBitmaps against one Redis-HA cluster: where the cost crosses](../bench/crossover.svg)
<!-- BENCH:CHART:END -->

<!-- BENCH:STATS:START -->
| Scenario | Value | Basis | Verdict |
| --- | --- | --- | --- |
| At-rest (1.2 GiB, no traffic) | **$0.03/mo** | 0.008% of the $346 cluster | win-big |
| Read crossover | **329.15 reads/s** | object GETs, cache off | past here the cluster is cheaper |
| Redis-HA baseline | **$346/mo** | one cluster, whatever the data size | the comparison line |
| The Redis the default prices for the 1.2 GiB set | **$142.35/mo** | 3 × cache.t4g.medium, the cheapest cluster in the catalogue that holds it | the line would sit at 135.42 reads/s |
<!-- BENCH:STATS:END -->

The comparison line is **$346/mo**, standing, whether or not you send it traffic: an ElastiCache HA cluster of
**1 primary + 2 replicas on `cache.m7g.large`** (~$115/mo single-node). The spec is stated because the number is
otherwise unauditable — a reader cannot judge a baseline without knowing whether it is sized for the reference
dataset or several times larger than it. Look up the instance class and check us.

The prices are the `aws-us-east-1-ondemand` list prices the estimator quotes (`packages/tools/src/cost.ts`): $0.40
per million S3 GETs, $5.00 per million PUTs and $0.023 per GiB-month. A PUT therefore bills at 12.5 times a GET
($5.00 ÷ $0.40), so an ingest-heavy workload priced without its PUTs is understated; the library's metrics sink cannot
see a PUT at all (it emits no `storage.put` event) and reports only chunk reads as `storage.get`, so request counts
come from the AWS SDK layer.

How the comparison figures are derived (**derived**, by the cost estimator in
[`packages/tools/src/cost.ts`](../packages/tools/src/cost.ts)): a month is 730 hours, AWS's own convention,
which is 2,628,000 seconds. The cluster is the three nodes of `ONE_REDIS_HA_CLUSTER`, priced by the estimator at $346 a month. The reference set at rest is $0.0276 a month, the `atRest.monthlyUSD` of
[`bench/results.json`](../bench/results.json), shown as $0.03: $0.0276 ÷ $346 is 0.008%. The read crossover divides the
cluster by the metered cost of a second of reads: $346 ÷ ($0.40 per million GETs × 2,628,000 seconds a month) is
329.15 cache-miss GETs a second. For a cold intersect of two segments that make 6 GETs ($2.40 per million
intersects) the same division gives 54.9 /s, cold intersects a second. An `andNot` of eleven operands makes 33 GETs, $13.20 per million at the same GET price (the calibration run below measures its requests).

"Redis" is the legible example of the axis, not the opponent: the axis is **reserved capacity vs metered
requests**, and any always-on node crosses any per-request meter somewhere.

## How these stay honest

Every number above is turned into a **deterministic, build-breaking CI assertion** in
[`tests/bench/anchors.test.ts`](../tests/bench/anchors.test.ts), and the estimator's request counts in
[`tests/tools/cost.test.ts`](../tests/tools/cost.test.ts); `pnpm bench:check` holds the chart, the table and
`bench/results.json` to the same estimator — a regression or an overclaim fails the build:

- **The one-billion-id S3 figures are the committed evidence's** — [`tests/docs/billion-s3-figures.test.ts`](../tests/docs/billion-s3-figures.test.ts) reads
  `bench/calibration/billion/2026-12-20-b21fc.json` and fails when a figure of [that section](#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc) differs from it, or when the section
  states a number the test does not claim; when a figure the FAQ, the roadmap, the billion README or the changelog quotes differs from it; when the production
  guide or a playbook stops linking the section; and when the production guide quotes one of its distinctive figures, or the bench README quotes one other than the process high-water mark after the last stage.
- **The one-billion-id figures are the committed record's** — [`tests/docs/billion-figures.test.ts`](../tests/docs/billion-figures.test.ts) reads
  `bench/billion-local-2026-12-06-eeaa7.json` and fails when a table cell of [that section](#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7), the
  S3 suite's memory floor and its process peak, the roadmap's figure or the production guide's row differs from it.
- **Counting is free** — `count()` on a loaded segment performs **0 payload reads**, and a cold one is **one pointer
  read** and no read of the object: the registry row records the generation's id count. The index sum answers only
  when the row has no summary it can use.
- **Chunk-skipping works** — the chunks a 5%-overlap intersection fetches come to ≤ 10% of the bytes of a full
  two-segment download (measured through the metrics sink, which counts chunk reads).
- **Cheap at rest** — the reference ~1.2 GiB set with no traffic costs ≤ 10% of the $346 cluster.
- **The published crossover is the modelled one** — the estimator's read crossover, at the pessimal cache
  posture, is asserted against the rate this page prints, over the same $346 baseline.
- **The estimator never quotes fewer chunk reads than the engine makes** — priced against the chunk GETs a metrics
  sink observed for a point-read workload on an in-memory store, the prediction must land on or above the measured
  cost. That covers point reads' chunk GETs.
- **The estimator counts what the engine sends** — a cold intersect's pointer and index reads for each operand before
  its chunks, what `store.load()` adds to a load's object write, the registry reads and writes of a retirement and of a purge in
  the retention sweep, and at most one pointer read per hot segment per `cache.genTtlMs`. A test drives the real engine over the single-bucket registry protocol and holds each count to
  the requests it makes, on S3's request shape, which GCS shares. Azure Blob shares it for a pointer read and makes
  two requests for a tail read, which the pricing profile's `requestsPerSizedRead` carries; `requestsPerPointerRead`
  carries a pointer read's. A fleet of readers pays the refresh once per reader,
  which `readerProcesses` carries. And it still quotes low where it cannot see: more hot segments than a reader
  keeps open (1,024 by default), which re-opens them as it reads them; the index every reader opens again after
  each load; an intersect slow enough to outlive `cache.genTtlMs`, which re-reads its pointers; an encrypted operand, or one whose row has no summary the store can use, whose
  index outgrows the tail read, one more GET; and a load that loses a publish race, which reads the pointer again.

## Real-cloud calibration — AWS

One run of the loaded store against real S3 in `us-east-1` is published here, driven from AWS CloudShell inside the
region. It measured the published packages on the topology that ships, with the pointer in the same bucket as
the data: what a cold intersect, an `andNot` and a load cost, and how long they take.

### The in-region run — run `2026-11-03-56b81`

> **Codec:** the TypeScript codec, the one the store uses in the release the run installed (named by the evidence's `packageVersion`).
>
> **Measured** against real S3 in `us-east-1` on 2026-11-03 (UTC), from AWS CloudShell in the same region, with the
> packages then published (the evidence names the version, as `packageVersion`) and a client of 128 sockets, the number this release's own client allows: a round-trip
> floor of 5.62 ms. The run's report explains every figure:
> [`bench/calibration/2026-11-03-56b81.md`](../bench/calibration/2026-11-03-56b81.md). The evidence beside it is the
> harness's own results file. [`tests/docs/calibration-reports.test.ts`](../tests/docs/calibration-reports.test.ts)
> holds this section and the report to it in both directions: every dollar amount, percentage, duration, byte size
> and ratio, every number written before the request, chunk, id or load it counts, and the bill below, row by row.

A combine or `iterate` reads each operand's needed chunks as ranges: chunks within 256 KiB of each other are one request,
up to 1 MiB, and each chunk is checked exactly as when it is read alone. So a request count follows how the shared
chunks lie in the object, not how many there are.

**What it establishes:**

- **Chunk-skipping works on real S3.** 40 of 40 cold intersects of two 500,000-id segments returned the planned ids,
  checked by count and by sum. Each fetched 100 of 1,999 chunks per segment, the 100 the two share, and skipped the
  other 95.0%.
- **A cold intersect of that shape took 103.85 ms at the median** (p95 136.05 ms, p99 172.63 ms) and made 6 GETs: one
  pointer read and one 256 KiB tail read per operand, and one range read each for the shared chunks, which lie together.
  Each GET round took about 26 to 29 ms (**derived**), more than the round-trip floor.
- **The same intersect with the 100 shared chunks spread across each segment** took 99.93 ms at the median and also made
  6 GETs. Each range returned 1,022,196 bytes of an operand, against the 51,600 bytes the packed layout's range returned:
  the bytes between the chunks come with them (**derived**).
- **Latency grows with the overlap, the requests do not.** At 1,000 shared chunks the median was 142.49 ms, and at
  2,000 it was 200.89 ms, 1.41 times as long for twice the chunks, with 6 GETs both times: each range carried more bytes.
- **A warm intersect took 3.73 ms** at the median and made no request.
- **Point reads.** A cold `count()` is one request, 25.43 ms at the median. `has()` on an open segment is one
  request, 27.37 ms, and microseconds once the chunk is cached.
- **Load throughput.** A single-part `store.load()` of a 1.05 MB segment ran at 3.03 million ids a second, 6,382,544
  bytes a second; a multipart load of a 12.6 MB segment at 10.92 million ids a second, 10,958,768 bytes a second.
  Every load was a segment's first, and made 2 PUT + 3 GET single-part and, for a multipart load, 5 PUT-class + 3 GET.
- **`andNot`** of a 1,999-chunk segment against ten excludes took 230.61 ms at the median and made 33 GETs: for each
  of the eleven operands, a pointer read, a tail read and one range read.
- **`andNotCount`, measured on S3 for the first time.** The same call as the `andNot`, returning the size of the result and not the ids, over the same operands: 3 calls, each returned 475,000, the `andNot`'s size, and each made the same 33 GETs. Its median was 124.62 ms (p95 155.73 ms), against the stream's 230.61 ms: 3 calls against 10, the stream drained by the harness one id at a time and the count not, so this sets the count method against stream-and-count, the recipe it replaces, on the same operands in the same run, and does not say how much of the gap is the bytes. It read 3,455,937 bytes a call (567,600 of chunks, 2,883,584 of tails, 4,753 of pointers), against the stream's 4,436,321: the same tails and pointers, and only the shared chunks. The measured bytes are 4,753 above the in-memory count of the same call: the pointer reads that count leaves out (**derived**). The run's [report](../bench/calibration/2026-11-03-56b81.md#the-count-stage) sets the two side by side.
- **A steady `store.load()` at `keep: 12` is measured**, on the same run. One segment was loaded in 18 loads, and each
  load made the requests of its kind (the table below). A segment's first load made 2 PUT + 3 GET. A reload made
  2 PUT + 2 GET. A load that deleted by name made 2 PUT + 5 GET and a delete. Each load that collects, by name or by listing, reads the registry once more after its last delete, a GET a load that
  collects makes to see a rollback that landed during the collection
  ([the loading guide](guide/loading.md#a-rollback-that-races-a-collection)). The table has what each made.
- **Every stage the previous in-region run timed made its requests, and the count stage is new.** The
  requests by class and the counts per stage did not move, so the figures above that count requests (6 GETs a cold
  intersect, 33 an `andNot`, the cost of each kind of load) are unchanged. The bill is $0.0027964, the earlier bill and the count stage's 99 GETs. The medians, the load rates and the rounds are
  this session's, and latencies of runs from different CloudShell sessions are not comparable, so no difference between the two is
  called a speed-up or a slowdown.
- **The rounds sit above the rounds model.** A cold intersect took 3.7 rounds against the model's 3, and the sweeps
  5.6 and 7.6. The client had 128 sockets and no stage held more than 11 requests in flight, so a socket limit did not
  bind. The run does not say why the rounds are above the model.

| Operation | Requests | One | Per million | Label |
| --- | --- | --- | --- | --- |
| Cold intersect, two 500,000-id segments sharing 100 of 1,999 chunks, the median measured | 6 GET | $0.0000024 | **$2.40** | derived |
| The same, with each pointer read once, as inside the region | 6 GET | $0.0000024 | $2.40 | expected |
| A segment's first single-part `store.load()` in the calibration run, a 1.05 MB segment, pointer included | 2 PUT + 3 GET | $0.0000112 | **$11.20** | derived |
| A segment's first multipart `store.load()` in the calibration run, a 12.6 MB segment | 5 PUT-class + 3 GET | $0.0000262 | **$26.20** | derived |

A steady load, by kind of load, at `keep: 12` on the same run: the requests are measured, and
the price is the list price.

| Kind of load | Loads | Requests | One | Per million | Median time |
| --- | --- | --- | --- | --- | --- |
| First | 1 | 2 PUT + 3 GET | $0.0000112 | **$11.20** | 128.55 ms |
| Reload | 12 | 2 PUT + 2 GET | $0.0000108 | **$10.80** | 122.01 ms |
| By name | 4 | 2 PUT + 5 GET + 1 delete | $0.0000120 | **$12.00** | 237.44 ms |
| Listing | 1 | 3 PUT-class + 6 GET + 1 delete | $0.0000174 | **$17.40** | 268.63 ms |

A cycle is 16 loads, of which 15 delete by name and one lists. Averaged over a cycle, the run's price was $12.34 per
million single-part loads (**derived**, from the two kinds it is made of; the run listed once). The first load and the listing are one load each,
so their medians are single loads. The run measured `keep: 12` only: it does not establish the requests at another
`keep`, and the delete is free.

**Derived** rows are measured request counts times the `aws-us-east-1-ondemand` list prices: the GETs and PUT-class requests are
measured, and the price is the list price. The second row is the code's prediction, which the run met exactly. The two
load rows are a segment's first load; a reload and a steady load are in the table above. PUT-class requests are the ones S3 bills at the PUT rate, listings
included. The whole run was 138 PUT-class and 5,266 GET-class requests, teardown included, and its requests cost
$0.0027964, against a projected upper bound of $0.0492546. Inside the region there is no data-transfer charge to add.

**Against the $346-a-month Redis-HA line**, that is 144.2 million cold intersects of this shape a month, 54.9 every
second, or 30.9 million single-part loads at the run's price for one. Below those rates this design costs less; above them, the standing
node does. Every intersect in the run was cold on purpose. A long-lived reader answers a repeat from memory, and pays
instead for the pointer refresh: at most one GET per segment every 2 s while the segment is being read.

**What it does not establish:**

- **Lambda.** A function's cold start and initialisation need a run from inside one.
- **Other shapes**: more operands, other combine shapes, the `*Into` verbs. The count stage ran `andNotCount` alone, 3 calls at one layout; `intersectCount` and `unionCount` are measured on larger operands in the large suite below.
- **Chunks that lie far apart.** Shared chunks with more than 256 KiB between them, or spread over more than 1 MiB, make
  more than one range request; the run's layouts, packed and spread, were one range.
- **Bytes outside the region.** Inside the region S3 Standard does not bill the bytes read. Across regions and to the
  internet it does, and the transfer can cost more than the requests saved
  ([production](guide/production.md#reading-ranges-the-bytes-between-chunks)). The spread layout's ranges read
  1,022,196 bytes a range, against the packed layout's 51,600; what that costs outside the region is not measured.
- **Other clouds.** GCS and Azure Blob have no in-region run.
- **One client on one day.** The 26 to 29 ms GET round is this run's, not a guarantee. Latencies of runs from different CloudShell sessions are not comparable; the request counts are what repeats.
- **A steady load at other `keep` values.** The run measured `keep: 12`, one first load and one load that lists.

**`estimateCost()` counts what this run's bill counted**: each cold operand's pointer and tail read, and a request for
each range read, which prices this run's intersect at 6 GETs; what `store.load()` adds to its object's write; and the
pointer refresh, for the segments a long-lived reader keeps reading. The
[guide](guide/cost.md#what-each-term-counts) says what each term counts.

### Expected, not measured

> **Expected**, not measured. The counts are what the engine makes, taken by running it over the in-memory backend on the
> calibration's layouts ([`bench/range-counts.json`](../bench/range-counts.json), written by
> [`bench/range-counts.cjs`](../bench/range-counts.cjs) and held to the engine in CI); each dollar figure is a count at the
> `aws-us-east-1-ondemand` list prices.

| Operation | Requests | One | Per million | Label |
| --- | --- | --- | --- | --- |
| `iterate` over a 1,999-chunk segment | 3 GETs: a pointer and a tail read, and one range | $0.0000012 | $1.20 | expected |

The run did not time `iterate`. Its count follows the same rule as the combines the run measured. A segment's first
and reload loads are measured by the run above, and so are its steady loads. For the sizing
guide's medium and large deployments, whose chunks are larger, the requests are [counted for each overlap and
layout](guide/sizing.md#how-much-the-overlap-matters). The layouts are the calibration's, of about 500-byte chunks;
real ids are often denser, and the guide counts larger chunks.

## Large operands — run `2026-11-03-fbbb8`

> **Codec:** the TypeScript codec, the one the store uses in the release the run installed (named by the evidence's `packageVersion`).
>
> **Measured** against real S3 in `us-east-1` on 2026-11-03 (UTC), from AWS CloudShell in the same region (2 CPUs, a
> round-trip floor of 5.60 ms to the region, so in-region), through the published packages (the evidence names their release, as `packageVersion`). This is the third run of
> the harness's [large suite](../bench/README.md#the-large-suite), after [`2026-10-07-88cd3`](../bench/calibration/large/2026-10-07-88cd3.json) and [`2026-10-30-5a2f4`](../bench/calibration/large/2026-10-30-5a2f4.json): combines on operands of about a million, five million
> and ten million ids, about 1,500 chunks each, 20 % of their ids shared. It is the first run with the count stage, `largeCount`. The evidence is
> [`bench/calibration/large/2026-11-03-fbbb8.json`](../bench/calibration/large/2026-11-03-fbbb8.json). It has no report
> file; this section and the evidence's own gate (`tests/bench/calibrate-large.test.ts`) are its record.

**Cold combines.** Each row is 40 uncached reads on a fresh store. Every read returned exactly the ids the layout says,
and every median GET count is the one the engine was expected to make (**measured**).

| Ids an operand | Combine | Median | 95th percentile | 99th percentile | Median GETs | As expected |
| --- | --- | --- | --- | --- | --- | --- |
| 1,000,000 | `intersect` | 98.7 ms | 128.7 ms | 146.3 ms | 6 | yes, exact |
| 1,000,000 | `union` | 134.5 ms | 174.1 ms | 185.4 ms | 8 | yes, exact |
| 1,000,000 | `andNot` | 115.6 ms | 177.0 ms | 436.0 ms | 7 | yes, exact |
| 5,000,000 | `intersect` | 115.5 ms | 149.2 ms | 161.7 ms | 8 | yes, exact |
| 5,000,000 | `union` | 303.8 ms | 366.0 ms | 421.1 ms | 24 | yes, exact |
| 5,000,000 | `andNot` | 275.4 ms | 443.7 ms | 449.8 ms | 16 | yes, exact |
| 10,000,000 | `intersect` | 122.4 ms | 176.8 ms | 246.3 ms | 10 | yes, exact |
| 10,000,000 | `union` | 395.1 ms | 690.4 ms | 800.9 ms | 26 | yes, exact |
| 10,000,000 | `andNot` | 234.3 ms | 376.6 ms | 439.6 ms | 18 | yes, exact |

**The count verbs, measured on S3 for the first time.** `intersectCount`, `unionCount` and `andNotCount` ran on the same operand
pairs as the three combines above, 40 uncached calls each on a fresh store, and each returned the size of the combine the
matching stream had read (200,000, 1,800,000 and 800,000 at a million ids an operand; 1,000,000, 9,000,000 and 4,000,000 at five million;
2,000,000, 18,000,000 and 8,000,000 at ten million). A count verb reads each operand's pointer and tail, and only the chunks
both operands share; it does not read the chunks only one of them holds, which a stream of a union or an `andNot` reads to return their ids. Medians, with the GETs a call, against the
stream of the same combine in this run (**measured**):

| Ids an operand | Verb | Count: median, GETs | Stream: median, GETs |
| --- | --- | --- | --- |
| 1,000,000 | `intersectCount` | 103.4 ms, 6 | 98.7 ms, 6 |
| 1,000,000 | `unionCount` | 97.9 ms, 6 | 134.5 ms, 8 |
| 1,000,000 | `andNotCount` | 96.1 ms, 6 | 115.6 ms, 7 |
| 5,000,000 | `intersectCount` | 113.3 ms, 8 | 115.5 ms, 8 |
| 5,000,000 | `unionCount` | 114.4 ms, 8 | 303.8 ms, 24 |
| 5,000,000 | `andNotCount` | 115.2 ms, 8 | 275.4 ms, 16 |
| 10,000,000 | `intersectCount` | 108.6 ms, 10 | 122.4 ms, 10 |
| 10,000,000 | `unionCount` | 111.8 ms, 10 | 395.1 ms, 26 |
| 10,000,000 | `andNotCount` | 113.7 ms, 10 | 234.3 ms, 18 |

- **The count's cost does not follow the combine.** The three count verbs read the same chunks, the shared ones, so at each size they made the same GETs (6, 8 and 10) and read the same chunk bytes, 809,600, 4,009,280 and 4,514,400 a call, the bytes the `intersect` stream read too. The `union` stream read 4,047,904, 20,046,400 and 22,555,584 chunk bytes a call, and made 8, 24 and 26 GETs.
- **An `intersectCount` reads an `intersect`'s requests and bytes.** At every size it made the `intersect` stream's GETs and chunk bytes, and its medians, 103.4, 113.3 and 108.6 ms, sit beside the stream's 98.7, 115.5 and 122.4 ms with no consistent difference: two sets of 40 calls from one session.
- **Bytes a call** (**measured**): a count read, beside its chunks, 524,288 bytes of tails and 884, 888 and 892 bytes of pointers: 1,334,772 bytes a call at a million ids, 4,534,456 at five million and 5,039,580 at ten million.
- The latencies are this session's, from one run of 40 calls a verb and size, and latencies of runs from different CloudShell sessions are not comparable. The medians are of one session (the whole run took about two and a half minutes), and the streams are drained a chunk at a time with `.batches()` while the count returns a number, so a gap between a count and its stream compares the count method with stream-and-count and is not all bytes, and a difference of a few milliseconds is not a finding.

**The `*Into` verbs.** Each verb ran 5 calls a size onto a destination segment of its own, on a fresh store, and each
published exactly the cardinality the layout says. An output of more than one part is written as a multipart
upload. The median is of the 5 calls; the first call makes one GET more than the repeats (**measured**).

| Ids an operand | Verb | Median | Output | Written as | PUT-class a call | GETs a call (first, repeat) |
| --- | --- | --- | --- | --- | --- | --- |
| 1,000,000 | `intersectInto` | 234.8 ms | 0.41 MB | one PUT | 2 | 9, 8 |
| 1,000,000 | `unionInto` | 348.0 ms | 3.67 MB | one PUT | 2 | 11, 10 |
| 1,000,000 | `andNotInto` | 247.1 ms | 1.63 MB | one PUT | 2 | 10, 9 |
| 5,000,000 | `intersectInto` | 247.5 ms | 2.01 MB | one PUT | 2 | 11, 10 |
| 5,000,000 | `unionInto` | 983.8 ms | 18.07 MB | 3 parts | 6 | 27, 26 |
| 5,000,000 | `andNotInto` | 485.5 ms | 8.03 MB | one PUT | 2 | 19, 18 |
| 10,000,000 | `intersectInto` | 281.2 ms | 2.26 MB | one PUT | 2 | 13, 12 |
| 10,000,000 | `unionInto` | 1,016.3 ms | 20.32 MB | 3 parts | 6 | 29, 28 |
| 10,000,000 | `andNotInto` | 688.7 ms | 9.03 MB | 2 parts | 5 | 21, 20 |

**Loads.** The six operands went through `store.load()`: a single-part load (the 1,000,000-id operands, 2 loads) at a
median of 3.20 million ids a second, and a multipart load (the 5,000,000 and 10,000,000-id operands, 4 loads) at 9.67
million ids a second (**measured**).

**The run's requests.** Each stage made exactly the requests it was expected to, and none more, with no discarded
sample (**measured**):

| Stage | PUT-class | GET-class |
| --- | --- | --- |
| loads | 24 | 18 |
| intersects | 0 | 960 |
| unions | 0 | 2,320 |
| `andNot`s | 0 | 1,640 |
| count verbs | 0 | 2,880 |
| `*Into` calls | 145 | 714 |
| the whole run, the bucket's own requests included | 173 | 8,543 |

The evidence records the run's bill, by request class, at the `aws-us-east-1-ondemand` list prices (`cost` in the file).

**Against the earlier runs** (**measured**): every stage the second run, [`2026-10-30-5a2f4`](../bench/calibration/large/2026-10-30-5a2f4.json), had made the same requests, by class, here, and the count stage is new: its 2,880 GET-class requests are the whole of the difference between the second run's 173 PUT-class and 5,663 GET-class requests and this run's 173 and 8,543. The medians and percentiles are this session's, and latencies of runs from different CloudShell sessions are not
comparable, so no difference between the runs is called a speed-up or a slowdown.

**What these figures are not.** The large suite drains each read a chunk at a time with `.batches()`; the default suite
drains one id at a time, so the latencies above are **not comparable** with the in-region run's. Latencies of runs from
different CloudShell sessions are not comparable either, and this is one session. It is one client, with 128 sockets and
2 CPUs, one storage class in one region, cold reads on fresh stores, and operands of array and bitset containers, none of
them run-encoded. The count verbs were each called 40 times a size and not drained, so their latencies are those of a
call that returns a number.

## Many outputs from one call — run `2026-11-19-cb5aa`

> **Codec:** the TypeScript codec, the one the store uses in the release the run installed (named by the evidence's `packageVersion`).
>
> **Measured** against real S3 in `us-east-1` on 2026-11-19 (UTC), from AWS CloudShell in the same region (2 CPUs, a
> round-trip floor of 6.56 ms to the region, so in-region), through the published `0.27.0` packages. This is the third run
> of the harness's [batch suite](../bench/README.md#the-batch-suite) at the defaults, after
> [`2026-11-03-78516`](../bench/calibration/batch/2026-11-03-78516.json) and
> [`2026-11-08-b12e6`](../bench/calibration/batch/2026-11-08-b12e6.json), whose kept samples made the same requests, and the first of two
> made in one CloudShell session: the run at another value, [`2026-11-19-86991`](#many-outputs-from-one-call--run-2026-11-19-86991-publishconcurrency-64), followed it straight after. The evidence is
> [`bench/calibration/batch/2026-11-19-cb5aa.json`](../bench/calibration/batch/2026-11-19-cb5aa.json). It has no report
> file; this section and the gate over it (`tests/docs/batch-figures.test.ts`), with the evidence's own gate (`bench/lib/batch-evidence.cjs`), are its record.

**What was called.** One `store.materializeMany` call on a cold store, three times: the refresh shape's 1,000 outputs
(trees of one or two levels of `and`, `or` and `andNot`, each with the same opt-out operand excluded) over 100 stored
operands of 200,000 ids, each sample onto destinations nothing had written. **It is a first materialization, not the
guide's refresh call**, whose every destination already holds a generation: the [refresh figures](guide/loading.md#many-outputs-from-one-pass-materializemany)
(3,913 GET-class, 1,768 PUT-class, 8 groups) are counted in memory and are **not measured**, and these runs neither
measure nor confirm the 3,913, 1,768 and 8 the guide publishes. The call was `materializeMany({ operands, outputs, keep: 12, budget: false })`, so the request budget was lifted and `keep` set to 12; the rest, among it `maxBufferedBytes` (which, with `publishConcurrency`, sets the 8 groups), ran at its defaults,
`publishConcurrency` 8 and `concurrency` 1. The evidence records the call's settings (`publishConcurrency`,
`concurrency` and `maxBufferedBytes`, each null when not passed): all three are null, so this run is at the library's defaults.

**One discarded sample.** The discarded attempt, the first at the first sample, failed: `materializeMany output 188 failed: transient S3 fault`, a connection
reset (the recorded transport code is `ECONNRESET`, 1 attempt), after about 45 seconds and after 1,916 PUT-class and 4,294
GET-class requests. A transient fault discards the sample, so the harness ran it again on a fresh store (the run allows 3 such
discards and a stage 2; this run had 1). The discarded attempt is in no latency figure below (the 45 seconds or so it ran before failing is not among the three calls), and the re-run of that sample, 51,368 ms, was the run's slowest kept call. The three samples below are the kept ones. The discarded attempt's requests were made
and billed, so the stage's total and the run's bill include them, and the stage table says so (**measured**: the evidence's
`discarded` record).

**Requests.** Every kept sample published 1,000 outputs in 8 groups with exactly 2,000 PUT-class and 4,449 GET-class requests,
and reading the outputs back (one pointer read each, untimed) took 1,000 more GET-class (**measured**, each equal to the
count the engine was expected to make):

| Stage | PUT-class | GET-class |
| --- | --- | --- |
| each sample's call | 2,000 | 4,449 |
| each sample's read-back | 0 | 1,000 |
| the 100 operands' loads | 200 | 300 |
| the three kept calls and their read-backs, as expected | 6,000 | 16,347 |
| of which the discarded attempt made | 1,916 | 4,294 |
| the discarded attempt, then the three calls and their read-backs | 7,916 | 20,641 |
| the whole run, the bucket's own requests included | 8,136 | 20,952 |

Of each call's 4,449 GET-class, 722 were range reads (156,515,808 bytes), 100 tail reads (13,232,140 bytes) and 627 pointer reads
that returned an object, 170,019,670 bytes in all (**measured**); the call wrote about 292.4 MB (**measured**). The other 3,000 found
nothing: the 1,000 new destinations were each read before their publish (two row reads and a size check), and the meter files such
reads under no kind (**derived**: the 3,000 is the GET-class less the three kinds, and the engine's own count in the evidence,
1,100 tail reads and 2,627 pointer reads, agrees with that split, and each sample's recorded `noObjectReads` is 3,000, **measured**). The evidence records the run's bill, by request class, at the
`aws-us-east-1-ondemand` list prices (`cost` in the file); it covers 8,136 PUT-class and 20,952 GET-class requests, the discarded attempt's included.

**Time and memory.** The three calls took 51,368 ms, 46,971 ms and 42,063 ms: a median of 46,971 ms and, of 3 calls, a
95th percentile of 51,368 ms, at a median of 21.29 outputs a second (**measured**; with 3 calls, the percentile is the
slowest). The process's resident-set high-water mark (`peakRssMB`) was 726, 726 and 728 MiB across the samples, with 2,687 MiB
available (the figure includes the in-memory count made earlier in the same process, so it is not the call's own peak).

**In flight.** The median of the three calls' peaks in flight was 49 and of their means 4.92 (summed request time over wall time,
**measured**; the calls' peaks were 49, 49 and 49 and their means 4.80, 4.92 and 5.06, the median-time call's own 49 and 4.92, and the evidence records each call's peak and the run's maximum, 49), against the client's 128 sockets. That fits a call that publishes 8 outputs at a time; that reading is an
**inference** from the defaults and the measured figure, and the run did not vary the setting. The run at 64 made in the same session is weak evidence against it: at the same median time it peaked at about twice the requests in flight (105 against 49) and averaged about 4.8 times as many (23.85 against 4.92), from one run of three calls each in one session, so the inference is not supported by it, and no default is recommended. The same session's run at another
value, made straight after this one, has a section of its own, [`2026-11-19-86991`](#many-outputs-from-one-call--run-2026-11-19-86991-publishconcurrency-64), and is compared with this one there, never in this section's figures.

**Against the earlier runs** (**measured**): [`2026-11-08-b12e6`](../bench/calibration/batch/2026-11-08-b12e6.json), whose own section this one replaced (its full figures are in its evidence file and in the [calibration README's "Runs" table](../bench/calibration/batch/README.md)), made the same
requests in every kept sample, with no discarded sample, and its median was 53,192 ms (95th percentile 61,032 ms, 18.80 outputs a second,
`peakRssMB` 724 to 754). [`2026-11-03-78516`](../bench/calibration/batch/2026-11-03-78516.json) made the same requests and had a median of 64,034 ms
(95th percentile 68,668 ms, 15.62 outputs a second, `peakRssMB` 740 to 751). Latencies of runs from different CloudShell sessions are not comparable,
so no difference between these runs is called a speed-up or a slowdown.

**What these figures are not.** A first materialization onto new destinations: not a dry run, not the refresh call onto destinations that
already hold a generation, not another `publishConcurrency`, not the `target` shape (operands of 3,000,000 ids) and not the `*Into`
side. It is one client with 128 sockets and 2 CPUs, one storage class in one region, three calls on cold stores.

## Many outputs from one call — run `2026-11-19-86991` (`publishConcurrency` 64)

> **Codec:** the TypeScript codec, the one the store uses in the release the run installed (named by the evidence's `packageVersion`).
>
> **Measured** against real S3 in `us-east-1` on 2026-11-19 (UTC), from AWS CloudShell in the same region (2 CPUs, a
> round-trip floor of 5.81 ms to the region, so in-region), through the published `0.27.0` packages. This is the first run of the
> batch suite at another value: the call passed `publishConcurrency` 64, and `concurrency` and `maxBufferedBytes` ran at their
> defaults (all three are recorded in the evidence's `workload`). It ran in the same CloudShell session as the defaults run
> [`2026-11-19-cb5aa`](#many-outputs-from-one-call--run-2026-11-19-cb5aa), straight after it, which is the section's comparison
> below. The evidence is [`bench/calibration/batch/2026-11-19-86991.json`](../bench/calibration/batch/2026-11-19-86991.json).
> It has no report file; this section and the gate over it (`tests/docs/batch-figures.test.ts`), with the evidence's own gate
> (`bench/lib/batch-evidence.cjs`), are its record.

**What was called.** The same call as the defaults section's: one `store.materializeMany` call on a cold store, three times, of the
refresh shape's 1,000 outputs over 100 stored operands of 200,000 ids, each sample onto destinations nothing had written, with `keep: 12`
and the request budget lifted, and `publishConcurrency` 64 where the defaults section's ran at 8. It is a first materialization, not
the guide's refresh call, and it neither measures nor confirms that call's counted figures. No sample was discarded.

**Requests.** Every sample published 1,000 outputs in 9 groups with exactly 2,000 PUT-class and 4,617 GET-class requests, and
reading the outputs back took 1,000 more GET-class (**measured**, each equal to the count the engine was expected to make at this setting):

| Stage | PUT-class | GET-class |
| --- | --- | --- |
| each sample's call | 2,000 | 4,617 |
| each sample's read-back | 0 | 1,000 |
| the 100 operands' loads | 200 | 300 |
| the three calls and their read-backs | 6,000 | 16,851 |
| the whole run, the bucket's own requests included | 6,216 | 17,162 |

Of each call's 4,617 GET-class, 840 were range reads (183,587,908 bytes), 100 tail reads (13,232,140 bytes) and 677 pointer reads
that returned an object, 197,113,449 bytes in all (**measured**); the call wrote about 292.4 MB (**measured**). The other 3,000 found
nothing (**derived**: the GET-class less the three kinds; the engine's own count in the evidence, 1,100 tail reads and 2,677 pointer
reads, is the same split's; each sample's `noObjectReads`, 3,000, is **measured**). The evidence records its bill (`cost` in the file), over 6,216 PUT-class and 17,162 GET-class requests.

**Time and memory.** The three calls took 47,208 ms, 45,961 ms and 47,866 ms: a median of 47,208 ms and, of 3 calls, a
95th percentile of 47,866 ms, at a median of 21.18 outputs a second (**measured**; with 3 calls, the percentile is the
slowest). `peakRssMB` was 720, 723 and 724 MiB across the samples, with 2,609 MiB available.

**In flight.** The median of the three calls' peaks in flight was 106 and of their means 22.60 (summed request time over wall
time, **measured**; the calls' peaks were 105, 106 and 106 and their means 23.85, 22.60 and 22.31, the median-time call's own,
the 47,208 ms one, 105 and 23.85, and the evidence records each call's peak and the run's maximum, 106), against the client's 128 sockets.

**Against the defaults run of the same session** (**measured**: one run of three calls each, from one CloudShell session, the
defaults first at 02:09 UTC and this run at 02:13 UTC; nothing here is more than two runs show):

| | `2026-11-19-cb5aa` (defaults) | `2026-11-19-86991` (`publishConcurrency` 64) |
| --- | --- | --- |
| median call | 46,971 ms | 47,208 ms |
| the three calls, in order | 51,368, 46,971 and 42,063 ms | 47,208, 45,961 and 47,866 ms |
| outputs a second, at the median | 21.29 | 21.18 |
| groups a call | 8 | 9 |
| a call's requests | 2,000 PUT-class, 4,449 GET-class | 2,000 PUT-class, 4,617 GET-class |
| of the GET-class: range reads, pointer reads | 722, 627 | 840, 677 |
| the median-time call's peak and mean in flight | 49 and 4.92 | 105 and 23.85 |
| the stage, as expected | 6,000 PUT-class, 16,347 GET-class | 6,000 PUT-class, 16,851 GET-class |
| the stage as made | 7,916 PUT-class, 20,641 GET-class, a discarded attempt included | 6,000 PUT-class, 16,851 GET-class |
| the bill covers | 8,136 PUT-class and 20,952 GET-class, a discarded attempt included | 6,216 PUT-class and 17,162 GET-class |
| `peakRssMB` | 726 to 728 | 720 to 724 |

The two medians differ by 237 ms, and each run's own three calls spread by more: the defaults run's span 9,305 ms (42,063 to
51,368 ms) and this run's 1,906 ms (45,961 to 47,866 ms), and this run's three calls all lie inside the defaults run's range. Two runs of three
calls from one session do not show a call at 64 to be faster or slower than one at 8, so none is claimed. What the two do show is
requests and concurrency: at 64 the call ran in 9 groups, not 8, and made 168 more GET-class requests (118 range reads and 50
pointer reads more; the same 2,000 PUT-class), and its median-time call held more requests in flight (peak 105 against 49, mean 23.85
against 4.92; the three calls' peaks were 105, 106 and 106 against 49, 49 and 49, and their means 22.31 to 23.85 against 4.80 to 5.06). That is about twice the peak and about 4.8 times the mean at the same median time. It is weak evidence against the inference that publishing 8 outputs at a time sets the pace of a call (the 8 run's in-flight figures are what that inference was drawn from), and it is no more than that: one run of three calls each, from one session, and no default is recommended. The 9 groups and the extra GET-class requests are what the engine plans for that setting, not run-to-run variation: `publishConcurrency` is one of the inputs to the grouping (the largest outputs' bytes held while they are written are charged against the buffer limit), and the harness computes the grouping and the requests in memory before the run, with the same options, which is why each is stated as the count the engine was expected to make. The defaults run's bill is higher because it includes the discarded attempt's 1,916 PUT-class and 4,294 GET-class requests; this
run's three kept calls made 504 more GET-class requests in all (168 a call) than the defaults run's.

**What these figures are not.** A first materialization onto new destinations at one other value of one setting: not another
`publishConcurrency` than 64, not `concurrency` or `maxBufferedBytes`, not a dry run, not the refresh call onto destinations that
already hold a generation, not the `target` shape and not the `*Into` side. It is one client with 128 sockets and 2 CPUs, one storage
class in one region, three calls on cold stores, in a session of two runs.

## The multi-operand suite — run `2026-11-29-17b36`

> **Codec:** the TypeScript codec, the one the store uses in the release the run installed (named by the evidence's `packageVersion`).
>
> **Measured** against real S3 in `us-east-1` on 2026-11-29 (UTC), from AWS CloudShell in the same region (2 CPUs, a
> round-trip floor of 5.09 ms to the region, so in-region), through the published `0.27.0` packages. This is the first
> committed run of the harness's [multi suite](../bench/README.md#the-multi-operand-suite); an earlier run of 2026-11-19 was
> not committed, because two of its checksums were written as bare twelve-digit numbers, which the harness now writes grouped. The evidence is
> [`bench/calibration/multi/2026-11-29-17b36.json`](../bench/calibration/multi/2026-11-29-17b36.json). It has no report
> file; this section and the gate over it (`tests/docs/multi-figures.test.ts`), with the evidence's own gate (`bench/lib/multi-evidence.cjs`), are its record.

**What was run.** Thirty operands loaded through `store.load()` (25 single-part objects and 5 multipart: 75 PUT-class,
90 GET-class, exactly the expected requests), then, for each of seven shapes, 20 cold `intersect` reads (streamed and
drained, every id counted and summed) and 20 cold `intersectCount` reads, each on a store that had read nothing. Every one of
the 280 reads returned exactly the ids the layout holds (**measured**; the stage records nothing for an inexact read), and each made
the requests the engine was expected to make. No sample was discarded, and the run was not partial.

**Time, and what a read fetched.** Latency is per call, as a median (p50) and a 99th percentile (p99), in milliseconds; with 20 reads a
shape, the 99th percentile is the slowest read (**measured**). "Bytes read" is the bytes a call fetched in all (pointer, tail
and range reads), against the bytes of the k stored objects it intersected:

| shape | `intersect` p50 / p99 | `intersectCount` p50 / p99 | median GET-class a call | bytes read, of the objects' bytes |
| --- | --- | --- | --- | --- |
| `k3` (3 operands, 1,000,000 ids, 20 % core) | 107.9 / 147.3 | 99.9 / 139.6 | 9 | 2,002,139 of 6,117,098 |
| `k5` (5 operands, 1,000,000 ids, 20 % core) | 114.2 / 147.1 | 115.8 / 195.0 | 15 | 3,336,901 of 10,195,164 |
| `k10` (10 operands, 1,000,000 ids, 20 % core) | 166.9 / 222.7 | 160.5 / 216.4 | 30 | 6,673,802 of 20,390,329 |
| `k5-5M` (5 operands, 5,000,000 ids, 20 % core) | 187.0 / 256.6 | 168.8 / 218.7 | 20 | 11,336,110 of 50,189,064 |
| `k5-core5` (5 operands, 1,000,000 ids, 5 % core) | 100.3 / 170.6 | 98.3 / 132.4 | 15 | 1,818,908 of 10,195,044 |
| `k5-core50` (5 operands, 1,000,000 ids, 50 % core) | 154.0 / 192.3 | 148.5 / 194.9 | 15 | 6,372,747 of 10,195,044 |
| `k5-nearmiss` (5 operands, a 50-chunk band held by all but one) | 111.7 / 133.4 | 113.8 / 141.8 | 15 | 3,336,888 of 3,376,270 |

The requests of a call do not grow with the core: 3 an operand at 1,000,000 ids (a pointer, a tail and one range) in every
shape, and 4 an operand at 5,000,000 ids, where each operand's core read passes the engine's 1 MiB read cap. The bytes do,
from 1,818,908 of 10,195,044 at a 5 % core to 6,372,747 at a 50 % core. In the near-miss shape the call reads 3,336,888 of the
objects' 3,376,270 bytes: its objects are small because they hold only the core and four bands, and the call still reads the core's
chunks in all five. That is not a comparison with a pairwise fold, which this suite does not run.

**Requests.** Each read stage made exactly 0 PUT-class and 2,380 GET-class requests (**measured**, each equal to the
expected count). The `multiLoad` stage made 75 PUT-class, 90 GET-class. The whole run, the bucket's own requests included, made
79 PUT-class and 4,861 GET-class, and the bill at the `aws-us-east-1-ondemand` list prices was 0.002339 USD (`cost` in the file),
against a projected upper bound of 0.011360 USD (**derived** from the counts before the run).

**What these figures are not.** An `intersect` and an `intersectCount`, in these seven shapes, on stores that had read nothing,
from one client with 2 CPUs, in one region, 20 reads a shape in one CloudShell session. Not measured: a `union` or an `andNot`
over k operands, run-encoded containers, operands of unequal sizes, the chunk-skipping ratio at other overlaps than these
cores, and a speed-up over a pairwise fold (the suite has no stage that runs the folds). The latencies of runs from different
CloudShell sessions are not comparable, so no difference between a shape's two verbs, or between shapes, is called a speed-up.

## Counting a combine — counted in memory, and measured on S3

> **Counted**, not measured. These are the requests and bytes the engine makes, taken by running it over the in-memory
> backend ([`bench/combine-counts-results.json`](../bench/combine-counts-results.json), written by
> [`bench/combine-counts.cjs`](../bench/combine-counts.cjs) and held to the engine in CI by `pnpm
> bench:combine-counts:check`). No time was recorded and no cloud was touched; a count of requests and bytes is the same on
> every machine, and a latency is not.
>
> **Measured on S3 as well.** The two tables below stay what they are, in-memory counts. Run
> [`2026-11-03-56b81`](../bench/calibration/2026-11-03-56b81.md#the-count-stage) measured `andNotCount` on S3 against the
> `andNot` stream (33 GETs each, 3,455,937 bytes a call against 4,436,321, 124.62 ms at the median against 230.61 ms, 3 calls against 10 and the stream drained one id at a time by the harness, so that pair compares the count method with stream-and-count), and the
> [large run `2026-11-03-fbbb8`](#large-operands--run-2026-11-03-fbbb8) measured all three count verbs on operands of
> about a million, five million and ten million ids, where each made the GETs of an `intersect` of the same operands and read
> only the chunks they share. The requests and the bytes of those runs are the engine's counts and the pointer reads the
> in-memory count leaves out, and the latencies are those sessions'.

**What was counted.** For each shape, the size of a combine three ways: the count method (`intersectCount`, `unionCount`
or `andNotCount`); the stream-and-count recipe, which streams the combine in batches and adds up the lengths of the
arrays; and the `*Into` workaround, which writes the combine to a scratch segment and calls `count()` on it. For each, the
requests by class (range reads, tail reads and pointer reads, and the writes the `*Into` run makes) and the bytes the
reads returned. The shapes are two operands of 500,000, 1,000,000, 5,000,000 and 10,000,000 ids over about 2,000 chunks
each, sharing 100 of them, and a union of 31 operands of 500,000 ids on the same chunks. Each runs on two layouts: **packed**,
where the shared chunks come first in each object, and **spread**, where they are spread over each object with each
operand's own chunks between them. All three ways returned the same answer on every cell.

**The stop rule, written before the first run:** the count ships only if it makes no more requests than the stream-and-count recipe on
every cell, and reads fewer bytes than the recipe on union and andNot on the packed layout, and no more bytes than the
recipe on every other cell (the spread layout, and intersect on either layout). The `*Into` run is reported, not judged.
**Verdict: every cell passed.**

**Packed layout** (counted).

| Operands (ids) | Count method | Count: requests | Count: range / tail / pointer | Count: bytes read | Recipe: requests | Recipe: bytes read | `*Into`: requests | `*Into`: bytes read | `*Into`: bytes written |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2 × 500,000 | `intersectCount` | 6 | 2 / 2 / 2 | 627,488 | 6 | 627,488 | 12 | 627,488 | 52,712 |
| 2 × 500,000 | `unionCount` | 6 | 2 / 2 / 2 | 627,488 | 6 | 2,587,256 | 12 | 2,587,256 | 2,050,461 |
| 2 × 500,000 | `andNotCount` | 6 | 2 / 2 / 2 | 627,488 | 6 | 1,607,372 | 12 | 1,607,372 | 998,987 |
| 2 × 1,000,000 | `intersectCount` | 6 | 2 / 2 / 2 | 727,488 | 6 | 727,488 | 12 | 727,488 | 102,712 |
| 2 × 1,000,000 | `unionCount` | 6 | 2 / 2 / 2 | 727,488 | 8 | 4,586,256 | 14 | 4,586,256 | 3,999,461 |
| 2 × 1,000,000 | `andNotCount` | 6 | 2 / 2 / 2 | 727,488 | 7 | 2,656,872 | 13 | 2,656,872 | 1,948,487 |
| 2 × 5,000,000 | `intersectCount` | 6 | 2 / 2 / 2 | 1,527,888 | 6 | 1,527,888 | 12 | 1,527,888 | 502,912 |
| 2 × 5,000,000 | `unionCount` | 6 | 2 / 2 / 2 | 1,527,888 | 24 | 20,586,252 | 30 | 20,586,252 | 19,599,257 |
| 2 × 5,000,000 | `andNotCount` | 6 | 2 / 2 / 2 | 1,527,888 | 15 | 11,057,070 | 21 | 11,057,070 | 9,548,285 |
| 2 × 10,000,000 | `intersectCount` | 6 | 2 / 2 / 2 | 2,165,888 | 6 | 2,165,888 | 12 | 2,165,888 | 821,912 |
| 2 × 10,000,000 | `unionCount` | 6 | 2 / 2 / 2 | 2,165,888 | 36 | 33,339,872 | 42 | 33,339,872 | 32,033,877 |
| 2 × 10,000,000 | `andNotCount` | 6 | 2 / 2 / 2 | 2,165,888 | 21 | 17,752,880 | 27 | 17,752,880 | 15,606,095 |
| 31 × 500,000 | `unionCount` | 93 | 31 / 31 / 31 | 9,726,064 | 93 | 40,102,468 | 99 | 40,102,468 | 31,017,807 |

**Spread layout** (counted).

| Operands (ids) | Count method | Count: requests | Count: range / tail / pointer | Count: bytes read | Recipe: requests | Recipe: bytes read | `*Into`: requests | `*Into`: bytes read | `*Into`: bytes written |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2 × 500,000 | `intersectCount` | 6 | 2 / 2 / 2 | 2,567,648 | 6 | 2,567,648 | 12 | 2,567,648 | 52,811 |
| 2 × 500,000 | `unionCount` | 6 | 2 / 2 / 2 | 2,567,648 | 6 | 2,587,256 | 12 | 2,587,256 | 2,050,559 |
| 2 × 500,000 | `andNotCount` | 6 | 2 / 2 / 2 | 2,567,648 | 6 | 2,577,452 | 12 | 2,577,452 | 999,085 |
| 2 × 1,000,000 | `intersectCount` | 8 | 4 / 2 / 2 | 4,509,040 | 8 | 4,509,040 | 14 | 4,509,040 | 102,811 |
| 2 × 1,000,000 | `unionCount` | 8 | 4 / 2 / 2 | 4,509,040 | 8 | 4,586,256 | 14 | 4,586,256 | 3,999,559 |
| 2 × 1,000,000 | `andNotCount` | 8 | 4 / 2 / 2 | 4,509,040 | 8 | 4,547,648 | 14 | 4,547,648 | 1,948,585 |
| 2 × 5,000,000 | `intersectCount` | 24 | 20 / 2 / 2 | 18,679,412 | 24 | 18,679,412 | 30 | 18,679,412 | 503,011 |
| 2 × 5,000,000 | `unionCount` | 24 | 20 / 2 / 2 | 18,679,412 | 24 | 20,586,252 | 30 | 20,586,252 | 19,599,355 |
| 2 × 5,000,000 | `andNotCount` | 24 | 20 / 2 / 2 | 18,679,412 | 24 | 19,632,832 | 30 | 19,632,832 | 9,548,383 |
| 2 × 10,000,000 | `intersectCount` | 34 | 30 / 2 / 2 | 28,661,312 | 34 | 28,661,312 | 40 | 28,661,312 | 822,011 |
| 2 × 10,000,000 | `unionCount` | 34 | 30 / 2 / 2 | 28,661,312 | 36 | 33,339,872 | 42 | 33,339,872 | 32,033,975 |
| 2 × 10,000,000 | `andNotCount` | 34 | 30 / 2 / 2 | 28,661,312 | 35 | 31,000,592 | 41 | 31,000,592 | 15,606,193 |
| 31 × 500,000 | `unionCount` | 93 | 31 / 31 / 31 | 39,798,544 | 93 | 40,102,468 | 99 | 40,102,468 | 31,017,806 |

Where the operands share few chunks and those chunks are together (packed), `unionCount` and `andNotCount` read only the
shared chunks, because a chunk only one operand holds is answered from its index; the recipe reads every chunk of a
union's operands, and for a difference every chunk of the first operand and the others' shared ones. On the spread layout,
where the shared chunks sit among the others, a union's count reads from under 1% (the 500,000-id shapes) to 14% (the
10,000,000-id shape) fewer bytes than its recipe, and a difference's count from under 1% (the 500,000-id shape) to 8%
(the 10,000,000-id shape); an intersect reads the same bytes as its recipe on both layouts. The `*Into` run reads what the
recipe reads and also writes the scratch segment, so it makes more requests.

**What this does not show.** These tables record no time and touched no cloud, so request prices, latency and the behaviour of
a real object store are not in them; the S3 runs above measured `andNotCount` at one layout and the three verbs at the large suite's
layout, and not the 31-operand union, the spread layout's shapes or other overlaps. Whether a smaller read is a faster one is
not measured: the S3 runs set each count method against its stream drained by the harness (stream-and-count), as medians of one
session each, and the large suite's union and `andNot` counts also make fewer requests than their streams. The tables ran on the in-memory
backend, over chunks of 250 ids (the 500,000-id shapes, the calibration's own layout) to 5,003 ids (the 10,000,000-id shape)
each; real ids can be denser or sparser, and operands with other overlaps, run-encoded containers or more than the shapes
above are not counted.

## At scale — measured (1K → 10K → 100K segments)

> **Codec:** the TypeScript codec, the one the store uses, on 2026-11-18 (the commit, Node version and load are in the footnote under the table). The 1-minute load average was 2.1 at the start of the run and 2.4 at its end, so read the wall-clock columns (the discovery scan, the seed rate) with that in mind.
>
> **Measured, not modeled.** Unlike the cost curve above (which comes from the estimator), the numbers here are
> wall-clock + memory from a real run of `pnpm bench:scale` that builds a fleet of up to 100K segments on local
> disk and reads across all of it, and intersects two large segments on in-memory storage. They're
> machine-dependent — a point-in-time snapshot, **not** a CI gate. What CI does check is that the table below is
> what the committed results file renders.

Three things could make a large fleet expensive to run: an unbounded `.crbm` reader cache, an `O(total)`
fleet-wide registry scan, and an intersection of large segments that read more than it needs. This is the
measured evidence at fleet scale:

<!-- BENCH:SCALE:START -->
| Fleet | Retained heap (cap 1024) | Peak RSS | Discovery scan |
| --- | --- | --- | --- |
| 1,000 segments | 13.0 MiB | 83.7 MiB | 102.7 ms |
| 10,000 segments | 12.3 MiB | 181.5 MiB | 1,035.2 ms |
| 100,000 segments | 12.4 MiB | 185.3 MiB | 21,825.6 ms |

Intersection of two 2,000,000-id segments on in-memory storage (2,000 chunks each, 100 shared): **fetched only 100 of the 2,000 chunks per segment** — the shared keys; the rest skipped by key alignment — in 27.8 ms, which times the engine rather than object storage. The run's range requests carried 403,200 bytes, against the 8,104,225 bytes of the two stored objects (4,052,112 and 4,052,113): 5.0% (derived), a floor, because the counter leaves out each reader's first read, the object's last 262,144 bytes. With those two reads the run read about 927,488 bytes, about 11.4% (derived).

_Measured on Apple M3 Pro (arm64, node v24.22.1, commit df765485, 2026-11-18, load 2.1 at the start and 2.4 at the end). **The bound is the retained heap** (post-GC): 13 MiB @ 1,000 · 12.3 MiB @ 10,000 · 12.4 MiB @ 100,000 — the reader cache holds bounded live data regardless of fleet. Process **peak RSS** (83.7, 181.5, 185.3 MiB, shown for context) is a high-water that may also fold in the benchmark's own fleet-*seeding* allocations and isn't returned to the OS after GC, so it is not a clean read-path footprint (isolating read-path RSS in a reader-only process is a follow-up). Fleet seeded through `store.load()` at ~45–63 durable segments/s (fsync-bound); discovery is LocalFs-filesystem-bound, and its scan took 10.1x for 10x the segments, then 21.1x for 10x the segments — read the milliseconds as this run's, not as a law._
<!-- BENCH:SCALE:END -->

- **Memory is a function of the working set, not the fleet.** The storage-reader cache is capped by open-segment
  _count_ (`cache.readerMax`, default 1024) **and** aggregate parsed-index _bytes_ (`cache.readerMaxBytes`,
  default 64 MiB), so **retained live heap after reading the _entire_ fleet is flat from 1K to 100K segments** — a 100×
  larger fleet holds the same resident reader set, and unusually _wide_ segments can't pin gigabytes of indices
  while the count looks "in bounds". Peak RSS is shown for context only: it is a **process high-water** that may also
  fold in the benchmark's own fleet-_seeding_ allocations (not returned to the OS after GC), and is **not** a clean
  read-path footprint. The flat **live-heap** column is the bound. The soak (`pnpm soak`, [`bench/soak-results.json`](../bench/soak-results.json), **measured**) ran 90 seconds over 400
  segments: 11,632 combines alongside 4,656 re-loads. The store's external memory (the typed arrays its bitmaps live in)
  moved by -0.36 MiB, where a rise above 1.49 MiB would have failed the run. Across the 100× larger fleet the retained
  heap stayed inside a 0.7 MiB band (13.0 MiB at 1,000 segments, 12.3 at 10,000, 12.4 at 100,000; **derived** from the
  table above). Live
  heap plus the soak's external-memory watch (typed arrays' backing stores, which the store's bitmaps use) prove **no leak** on the read path. A store with a timed refresh also keeps each segment's resolution in a second cache bounded at 8 × `cache.readerMax` entries and `cache.readerMaxBytes` / 16 bytes (8,192 and 4 MiB by default), a few hundred bytes an entry; [what each reader holds](guide/sizing.md#what-each-reader-holds) gives the heap it takes.
- **The hard RSS ceiling — measured.** A sustained read + combine + re-load workload over **400 segments**
  completes inside a hard **384 MiB** cgroup ceiling with swap disabled (`--memory-swap == --memory`), so the
  limit is a true RSS bound rather than a heap one, and it covers memory that a JS heap sample
  cannot see (the allocator's retained arenas, buffers, the runtime's own floor). The gate runs the built packages as they are: nothing it runs loads a native addon. No OOM-kill; both creep verdicts (heap and external memory) inside their bands. `pnpm rss-gate` records the
  run to `bench/rss-gate-results.json`, which the site figure gate checks the published number against.

  **Why a ceiling and not an RSS reading.** The ceiling is a property of the workload; a reader-process RSS
  figure is a property of the machine, and published as a headline it gets read as a spec the project has not
  promised. [Why a ceiling is published](#why-a-ceiling-is-published-and-not-a-number) says more.

- **The fleet-wide registry scan is `O(total segments)`** — the "discovery" column (its step-by-step growth is in the footnote above) is the
  enumeration that every admin pass (`checkConsistency`, `retireExpired`, `eraseSubject`, `subjectReport`)
  pays before it does any
  work. **No read verb enumerates**: `has`, `count`, `iterate` and `intersect` each address one segment. The
  retention sweep enumerates too by default (`scan: 'fleet'`); `retireExpired({ scan: 'index' })` reads a due-day
  index instead of the fleet, and is the fast half of a pair, since a periodic `'fleet'` pass is what retires a
  policy the index missed. `checkConsistency`, `eraseSubject` and `subjectReport` always enumerate, and the
  column above is that enumeration. The total is the rows the registry holds: live segments, and retired ones still
  inside their grace. On a registry that reports `conditionalDelete` the sweep's purge removes a retired row for good,
  so a namespace that churns short-lived segments does not grow it; elsewhere each purged row stays as a tombstone the
  scan reads, and the total is every name the namespace ever held (the
  [how retention stays correct](guide/correctness.md#how-retention-stays-correct) says which backends are which).
- **Chunk-skipping intersection holds at scale** — intersecting two large multi-chunk segments fetches only the
  shared chunks and skips the rest by key alignment (the crown jewel, on the ids-per-segment axis). The
  load-bearing figure there is the chunk **count** — 100 fetched of 2,000 — because key alignment does not depend
  on how the ids inside a chunk are distributed. The run's counter of payload bytes read 403,200 of the 8,104,225 the two objects hold (derived: 5.0%), a floor: it counts the bytes of range requests sent and leaves out each reader's first read, the object's last 262,144 bytes, so with those two reads the run read about 927,488 bytes, about 11.4% (derived); and this fixture spreads 1,000 ids across each chunk's range, so a chunk is about 2 KB. How many bytes a chunk read takes depends on how the ids sit inside the chunk (ids in runs make a chunk far smaller), so for a bill, price the requests.

## One billion ids per segment, local run `2026-12-06-eeaa7`

> **Measured** on 2026-12-06 (UTC) on one Mac (darwin-arm64, 11 CPUs, Node v24.22.3), by `node --expose-gc bench/billion.cjs --ids 1000000000 --rounds 20 --budget-min 150`
> ([`bench/billion.cjs`](../bench/billion.cjs)). The evidence is
> [`bench/billion-local-2026-12-06-eeaa7.json`](../bench/billion-local-2026-12-06-eeaa7.json), committed as the harness wrote it. It has
> no report file; this section and the harness's tests (`tests/bench/`) are its record. The run took 9.5 minutes (derived: 572,327 ms) inside a
> wall-time budget of 150 minutes (the record's `thresholds.budgetMs`, 9,000,000 ms), with no stop rule crossed and every round exact. The machine's
> one-minute load was 1.3 at the start and 3.0 at the end, with 48 and 45 % of its memory free. The record writes every integer of 10^11 or more,
> the result checksums among them, as a string grouped in threes.

**What this is not.** It is the **local disk through `LocalFs`**, with no network and no object store: its times are this
machine's disk and CPU, and say nothing about S3's latency, throughput or bill. The real-bucket run of one billion ids per segment, the
calibration harness's `billion` suite on S3, is [the next section](#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc).

Each shape is two segments of a billion ids loaded `sorted: true` from a generator (never an id array), a known intersection, and 20
**cold** rounds of `intersect` and of `intersectCount`, a store that has read nothing for each. Every round returned exactly the count and both
checksums the shape's arithmetic gives, and an `intersect` stream is also held to strictly ascending ([how the run stays exact](../bench/README.md#the-billion-id-run)).

| Shape | Chunks (both sides together) | Ids in the intersection | Object bytes, each side | Load, each side | Load ids a second, each side | Process peak |
| --- | --- | --- | --- | --- | --- | --- |
| wide: every chunk a bitset | 65,536 | 99,942,400 | 538,574,960 | 40.8 s and 42.1 s | 24.54 and 23.75 million | 589 MiB |
| dense: a billion customers in a 1.2 billion id space | 18,311 | 799,992,676 | 150,498,221 | 38.7 s and 40.0 s | 25.81 and 25.00 million | 586 MiB |
| run: contiguous ids | 22,889 | 500,000,000 | 381,587 and 381,612 | 32.0 s and 31.9 s | 31.24 and 31.35 million | 298 MiB |

Object bytes, load time, ids a second, the intersection's count and the process peak (the process's high-water resident set,
`process.resourceUsage().maxRSS`) are **measured**; each is one run's figure.

| Shape | `intersect` p50 | `intersect` p95 | `intersectCount` p50 | `intersectCount` p95 |
| --- | --- | --- | --- | --- |
| wide | 3,833 ms | 3,911 ms | 2,990 ms | 3,055 ms |
| dense | 6,304 ms | 6,909 ms | 682 ms | 709 ms |
| run | 3,139 ms | 3,517 ms | 57 ms | 64 ms |

Percentiles of 20 cold rounds each (**measured**). A cold `intersect` here streams the whole result, drained a chunk at a time with `.batches()` and checksummed, so
its time grows with the ids in the result; an `intersectCount` returns a number.

**The longest event-loop block in each phase** (**measured**: Node's `monitorEventLoopDelay`, 10 ms resolution, over the phase):

| Shape | setup | load | point reads | `intersect` | `intersectCount` |
| --- | --- | --- | --- | --- | --- |
| wide | 0 ms | 16.4 ms | 12.7 ms | 201.3 ms | 167.5 ms |
| dense | 10.6 ms | 14.7 ms | 11.0 ms | 1,226.8 ms | 133.4 ms |
| run | 12.5 ms | 13.1 ms | 9.7 ms | 0 ms | 12.1 ms |

- **A cold `intersect` of the dense shape held the event loop for 1.23 s at once** (1,226.8 ms), with a result of 799,992,676 ids; the wide shape's longest block was 0.20 s. The block is synchronous work between awaits on the calling thread; the run does not say how much of it is the engine's and how much the harness's own checksum of each batch it drains. The
  [production guide](guide/production.md#what-blocks-the-event-loop-and-where-to-run-it) says where work that holds the loop belongs, and
  [`intersectCount`](guide/reading.md#count-a-combine) returns how many ids a combine holds without streaming them, which is the call to
  make when only the count is needed: the dense shape's took 682 ms at the median here and its longest block was 0.13 s.
- **Memory.** The wide shape's 589 MiB peak is the figure the S3 suite's [memory floor](../bench/README.md#running-it-on-s3) is built from. The load's peak
  was 124.4, 99.2 and 98.1 MiB for the three shapes (the sorted load streams a chunk at a time; this run measured it at one size only), and
  the cold `intersect` is the phase that peaks in each. The peaks are one run's, taken on a Mac; a Linux resident set can differ.
- **Requests are the engine's, counted locally.** Each cold read made as many calls into the local storage wrapper as the projection's GETs for the shape (1,038 for the wide shape,
  294 for the dense, 6 for the run), the counts the engine's range rule gives on S3's shape; the local calls are not S3 requests.

## One billion ids per segment, S3 run `2026-12-20-b21fc`

> **Codec:** the TypeScript codec, the one the store uses in the release the run installed (named by the evidence's `packageVersion`).
>
> **Measured** against real S3 in `us-east-1` on 2026-12-20 (UTC), from AWS CloudShell in the same region (2 CPUs, 2,651 MiB of
> available memory, a round-trip floor of 5.21 ms to the region, so in-region), on Node v24.24.0, through the published `1.0.0`
> packages, by the harness at commit `e43ac16c` ([`bench/calibrate-aws.cjs --suite billion`](../bench/README.md#the-billion-id-run)).
> The evidence is [`bench/calibration/billion/2026-12-20-b21fc.json`](../bench/calibration/billion/2026-12-20-b21fc.json), whose
> [README](../bench/calibration/billion/README.md) says that its six checksums were re-spelled (the harness wrote them as bare numbers,
> one of twelve digits, which the leak scan refuses). It has no report file; this section and the gate over it
> (`tests/docs/billion-s3-figures.test.ts`) are its record. The run took 17.7 minutes (derived: 1,062,329 ms), was not partial, and its
> log reported the bucket removed (the evidence records the one metered `DeleteBucketCommand` and no incomplete upload listed or aborted).

**What was run.** Three shapes, each two segments of a billion ids loaded `sorted: true` from a generator: `wide` (every chunk a
bitset, 65,536 chunks a segment), `dense` (a billion ids in a 1.2 billion id space, 18,311 chunks a segment) and `run` (contiguous ids, 15,259 and 15,260 chunks a segment). The six
objects were loaded through `store.load()` (multipart for the wide and dense sides: 65 and 18 parts), then each shape was read
cold, 20 `intersect` reads (streamed and drained, every id counted and checksummed) and 20 `intersectCount` reads, each on a store
that had read nothing, and then point reads. Every kept read returned exactly the count (and, for `intersect`, the checksums) the shape's
arithmetic gives (**measured**; the stage records nothing for an inexact read), and each made the requests the engine was expected to make.

**Time, and what a read fetched.** Latency is per call, in milliseconds, as a median (p50) and a 99th percentile (p99); with 20 reads a
shape the 99th percentile is the slowest read (**measured**). "Bytes read" is what a call fetched in all (pointer, tail and range reads),
against the bytes of the two stored objects (the sizes the loads recorded):

| shape | `intersect` p50 / p99 | `intersectCount` p50 / p99 | median GET-class a call | bytes read, of the objects' bytes |
| --- | --- | --- | --- | --- |
| `wide` | 11,506.4 / 12,283.2 | 10,431.6 / 11,398.4 | 1,038 | 1,077,150,796 of 1,077,149,920 |
| `dense` | 10,664.4 / 11,714.2 | 2,720.1 / 2,867.3 | 294 | 301,118,562 of 300,996,442 |
| `run` | 4,579.6 / 5,002.5 | 154.8 / 177.6 | 6 | 754,076 of 763,199 |

These are the requests the engine's range rule gives, read for read (**measured**, each call equal to the expected count): two pointer reads, two
tail reads (one a side) and the chunk ranges, which at a billion ids are 1,034 ranges for the wide shape and 290 for the dense. The wide and dense
shapes fetch about all of both objects, since their chunks are shared throughout; the run shape fetches 754,076 bytes of the 763,199 its two objects hold, 228,900 of them in two ranges.

At the same median 294 GET-class requests, a dense `intersectCount` took 2,720.1 ms against 10,664.4 ms for the `intersect`; the wide
shape's two verbs differ by 1,074.8 ms at the median, and the run shape's `intersectCount` took 154.8 ms against 4,579.6 ms. The run does
not say why a verb that returns a number is faster here; the `intersect` drains and checksums every id, so its time is plausibly
dominated by work on the client that grows with the result, which is an inference and not a measurement. The median peak of requests in flight
in a call was 64 for the wide and dense shapes and 2 for the run shape.

**Point reads** (cold, `count()` and `has()`, **measured**), p50 / p99 in milliseconds, over 40 `count()` reads and 12, 8 and 7 `has()` probes:

| shape | `count()` | median GET-class | `has()` | median GET-class |
| --- | --- | --- | --- | --- |
| `wide` | 23.6 / 69.1 | 1 | 81.8 / 113.0 | 3 |
| `dense` | 25.0 / 42.5 | 1 | 70.2 / 89.8 | 3 |
| `run` | 23.9 / 71.8 | 1 | 73.2 / 75.8 | 3 |

**Writing the six objects.** They were written with 182 PUT-class requests, 18 GET-class requests, exactly the expected: 68 PUT-class for each wide side (65 parts), 21 PUT-class for
each dense side (18 parts) and 2 PUT-class for each run side (one object). Together they uploaded 1,378,912,239 bytes. The median rate was 23.65 million ids a second
over the four multipart loads and 33.72 million over the two single-part loads (**measured**, each the median of only four and of two loads).

**Two samples were discarded.** Samples 5 and 6 of the dense shape's cold `intersect` each met a transient S3 fault: a connection reset (the recorded transport code is `ECONNRESET`), which the S3 driver raises as the library's `TransientError`. Each failed on its first attempt, after 3,921.6 ms and 3,883.8 ms, having made 164 and 160 GET-class requests. As the harness
is designed, a sample that meets a transient fault is not retried inside its timing: it is discarded whole and run again on a fresh store,
and the figures are those of the attempts that finished, 20 of them, all exact. The run's bound is three discards and two in a stage; this
run used two, both in that one stage, so the stage was at its bound. Their 324 GET-class requests are billed and recorded
(27,084 GET-class in the `intersect` stage against the 26,760 of the 20 kept reads a shape), and the figures above come from the kept samples only.

**Requests and the bill.** The `intersect` stage made 0 PUT-class and 27,084 GET-class, of which the kept reads made the expected 26,760; the
`intersectCount` stage 0 and 26,760, the point stage 0 and 201 (each equal to the expected count). The whole run made 186 PUT-class and 54,074
GET-class, 55,496,121,881 bytes downloaded, and the bill at the `aws-us-east-1-ondemand` list prices was 0.0225596 USD (`cost` in the file), against a
projected upper bound of 244 PUT-class and 57,607 GET-class requests (**derived** from the counts before the run).

**Memory.** The harness records the process's high-water resident set after each stage (`process.resourceUsage().maxRSS`): 258 MiB after the
load, 473 MiB after the `intersect` stage and 486 MiB after the `intersectCount` and point stages (**measured**, one process on a
CloudShell machine of 2 CPUs). It is a whole-process figure that does not separate the engine from the harness, and it is not the
[local run's](#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7) per-phase peak, which was taken on a different machine in a different way; the
two are not compared here.

**What these figures are not.** Two segments of a billion ids in three shapes, read cold by one client with 2 CPUs in one CloudShell
session in one region, 20 reads a verb. Not measured: a store of many such segments, other sessions or regions (the latencies of
different CloudShell sessions are not comparable), more than two operands at this size, `union` and `andNot`, and a peak memory per read. The local run's
latencies and this run's are different measurements of different things, and no difference between them is called a network cost.

## What RSS is, and why it is the number we bound

The memory figures above are **RSS**, not heap. The difference is the whole reason the bound is meaningful, so
it is worth stating plainly.

### What RSS is

**Resident Set Size** is the amount of physical RAM a process occupies right now — not what it reserved, not
what it might use. It is the number your OS reports (`top`, Activity Monitor, `docker stats`), and it is the
number the kernel consults when a container hits its memory limit and something has to die.

### Why RSS and not the JavaScript heap

CloudBitmaps keeps a bitmap's containers in typed arrays, whose backing memory V8 allocates outside its JavaScript
object heap, and a `Buffer` read from storage is the same kind of memory. (The read, at-scale, soak and RSS-gate figures on this page were measured on the TypeScript codec; the native codec kept its containers in `malloc`
memory outside V8 altogether.) So a process holding a large bitmap looks like this:

```
┌──────────────── RSS — what the OS sees ────────────────┐
│  Node binary, shared libraries      ~50–60 MiB, a floor │
│  V8 JavaScript heap                 ← heap sampling     │
│  bitmap containers (typed arrays)   ← INVISIBLE to it   │
│  stacks, buffers, allocator arenas  ← invisible too     │
└─────────────────────────────────────────────────────────┘
```

**A leak in the bitmap containers is invisible to a sample of the object heap.** The heap graph stays flat while the process
grows until the kernel kills it. Since ["bounded memory & cost, always"](../AGENTS.md#hard-correctness-invariants) is one of this project's
hard invariants, a measurement that cannot see the allocator doing the most work would be evidence of nothing.

RSS is the figure that includes all of it. That is why the ceiling is expressed in RSS, and why
`--memory-swap` is pinned equal to `--memory`: with swap enabled a process that outgrows RAM merely spills to
disk and keeps running, and the limit stops being a memory bound at all. With swap off it is a hard wall.

### Why a ceiling is published, and not a number

The gate answers a **pass/fail** question — *did this workload survive inside 384 MiB, or was it OOM-killed?* —
rather than reporting a measurement. Two reasons the reading is the less useful half:

1. **It is mostly Node.** The harness labels its own figure `~Node floor`: an idle Node process already sits
   around 50–60 MiB, so the workload's contribution is small against that baseline. Quoting the total would
   mostly be quoting the runtime.
2. **It moves with the machine** — allocator behaviour, page size, what the OS has handed back. Published as a
   headline it would be read as a specification this project has not promised.

The ceiling, by contrast, is a property of *the workload and the bound*, which is what the gate actually
establishes and what a reader can act on. The committed run, `bench/rss-gate-results.json`, is the file the gate wrote in CI on 2026-10-21, on the TypeScript codec: Node 22 on an x64 Linux runner under Docker. Its isolated reader process sat at 68.2 MiB of RSS, well inside the ceiling. CI runs the same gate on every push and fails the build if the workload is OOM-killed or creeps; it keeps no reading beyond that file. A latency
number moves with the machine and the network as well, which is why the latency figures above come from a run
inside the region and not from a laptop.

## What a sorted load holds in memory

> **Measured** by `tests/core/load-sorted-heap.test.ts`, which every pull request runs at the reduced size and a
> nightly run at the full size, on GitHub's Ubuntu runners with the newest Node 22 and Node 24 that `setup-node`
> installs, and which was run by hand on an Apple M3 Pro with Node 24.18.1, on 2026-10-17. The figures are heap
> readings, not RSS.

**How it is measured.** A warm-up load runs first, as a precaution. Then three `sorted: true` loads of ten and a
hundred times as many ids, spread over the same 8,192 chunks (array containers, ids three apart), so the writer's index
is the same size at every tier, and an unsorted load of the largest tier's ids: a million on a pull request, ten
million at full size. The ids come from a generator, and the storage hashes what it is sent and keeps none of it, so
neither the input nor a backend's buffer is in the figure. Every 65,536 ids and at every sink write of 32 KiB or more,
the test lets a turn of the event loop pass, forces four synchronous major collections, and reads the JS heap and external
memory (a typed array's backing store, where the codec's bitmaps live). Each figure is the highest reading over the one
taken just before the load. Every run prints its readings in its log.

**The bound, enforced on every CI run.** A sorted load's peak stays **under 3 MiB** at every tier, and the largest
tier's within 0.5 MiB of the smallest's. An unsorted load of the largest tier's ids peaks at least four times as high
as the sorted one, at most two chunk bitmaps are alive at any reading of a sorted load, and the two write the same
object. A run that breaks one fails, naming every reading.

**What it typically reads: about 1.1 MiB** for a sorted load at 8,192 chunks, at every tier from 10,000 to 10,000,000
ids, on both CI Node versions and on the M3 Pro; the unsorted load grows with its ids. The cap is more than twice that,
and the slack more than twice the largest difference read between tiers. The contrast has about twice the room it needs:
the unsorted load of a million ids has read about eight times the sorted one's peak. The smallest tier reads a little
higher than the larger two on every run, with the warm-up or without it, and why is not known; it makes the flat line's
difference smaller, never larger. What the test can detect, measured by keeping part of what a load writes: a leak of
more than about 20% of the serialized data on a pull request, and about 5% at full size.

**What these leave out.** They are samples after collection, not a high-water mark: what lives between two readings
and is gone by the next is not in them. The index's encoding writes into one buffer sized to the index, so it builds no
temporary array beside it. Measured by hand once, the same way, over all 65,536 chunks (4,000,000 ids, before the
warm-up was added): 6.76 MiB for a sorted load, against 37.78 MiB for the unsorted load. That reading is taken as the
encoded index reaches the sink, so it holds the writer's entries and the encoded index. For that load's shape (an
inference from "the same way": the heap test's generator, 61 to 62 ids and a payload of 138 to 140 bytes in each
chunk) the index is 589,824 bytes, 9 bytes a chunk, 0.56 MiB, so the entries are about 6.2 MiB. At the footer a sorted
load therefore holds about 110 bytes a chunk, **up to about 7 MiB at the 65,536 chunks a segment can have** (6.76 MiB
measured; 6.9 MiB at the densest index roaring payloads give, 11 bytes a chunk).

An encrypted segment holds more. The cipher seals the index with `cipher.update` and then `Buffer.concat` of its
output (`packages/core/src/drivers/crypto.ts`), so while it runs the plain index, `update`'s output and the
concatenated copy are all live: three index-sized buffers, two more than a cleartext segment holds. That is
6.2 + 3 x 0.56 = 7.9 MiB for the measured shape and 6.2 + 3 x 0.69 = 8.3 MiB for the densest, so **about 8 MiB**, about
125 bytes a chunk (derived from the writer's code and the measured figures). The index grows with the chunk count,
never with the ids.

Before the encoding wrote into a buffer it built a temporary array first, one number for each byte of the index (9 to
11.5 a chunk), and that array was live beside the entries while the index was encoded. The probe
`bench/index-encoder.cjs` replays the old and the new encoding over entries held live, each in a fresh process, with a
forced major collection before each reading, over the heap and the array buffers together. Run
`node bench/index-encoder.cjs` (or `--shape wide`) to reproduce the figures. Its `load` shape is the heap test's
generator described above; its `wide` shape is synthetic, with payloads of 64 to 60,063 bytes (more than a roaring chunk
makes) and cardinalities of 1 to 65,536, so its index is 11.5 bytes a chunk. Every entry is read once before the
baseline. Figures are MiB over the entries; the three columns are the array at the end of the encoding, the array and
the copy `Uint8Array.from` makes together (the peak), and the index buffer the new encoding writes (measured, M3 Pro,
Node 24):

| Shape | Chunks | Index | Before: array | Before: array and copy | After: index buffer |
| ----- | -----: | ----: | ------------: | ---------------------: | ------------------: |
| load | 8,192 | 0.07 MiB | 0.60 MiB | 0.67 MiB | 0.07 MiB |
| load | 65,536 | 0.56 MiB | 4.54 MiB | 5.11 MiB | 0.56 MiB |
| wide | 8,192 | 0.09 MiB | 0.92 MiB | 1.01 MiB | 0.09 MiB |
| wide | 65,536 | 0.72 MiB | 6.97 MiB | 7.68 MiB | 0.72 MiB |

The array is eight to ten times the index (8.1 for `load`, 9.7 for `wide`). At 65,536 chunks the encoding no longer
holds about 4 or 6.3 MiB of it at the end (3.98 MiB for `load`, 6.25 MiB for `wide`), and no longer holds about 4.5 or
7 MiB at the peak (4.55 and 6.96 MiB). A
backend's upload buffer comes on top of all of it:
[memory, and where a load runs](guide/loading.md#memory-and-where-a-load-runs).

## The TypeScript codec against native

> **The native figures are a dated record.** The repository no longer installs the native `roaring` package, so a pull
> request cannot re-take a figure of it: the native numbers on this page are what the native library did on the day and
> machine each record states, and the checks that guard this page need no native library: they check that the TypeScript side runs and, for the codec bench and the materialize counts, that its cells or counts are the recorded ones. Agreement with CRoaring is the golden files' and the live check's. They are
> re-taken with the live check (`node scripts/oracle/live-check.cjs`, which installs the pinned `roaring` in a throwaway
> folder and runs the codec bench against it), which also runs weekly and at a release tag.

> **Measured**, on one machine, on 2026-10-22, by `node --expose-gc bench/ts-codec-engine.cjs --all` (about an hour),
> through the store (`CloudRoaring` over `MemoryStorage`, warm cache). The machine was an Apple M3 Pro with 11 cores
> running macOS and Node v24.22.1, with the bench's load gate off, so every figure in the record carries the load beside
> it (the reads' peaks run from 1.96 to 2.62 per process in the figures below). The record is
> [`bench/ts-codec-comparison-results.json`](../bench/ts-codec-comparison-results.json): every round of every figure,
> from the clean tree at commit `c387921b`, with 22 read figures re-taken at commit `6467779c` because their controls or
> their load were out of band (each first take is kept beside the figure that replaced it).
> [`tests/bench/ts-codec-verdict.test.ts`](../tests/bench/ts-codec-verdict.test.ts) recomputes every verdict from the
> rounds. The report is [`bench/ts-codec-comparison.md`](../bench/ts-codec-comparison.md). These are wall-clock figures
> from one machine, recorded and not asserted; they are the figures taken for the switch to the TypeScript codec, and CI does not re-measure them.

**How.** Each cell times the same call on three subjects, in an order that rotates through the six permutations: the native
codec, the TypeScript codec, and the native codec again as an A/A control. A cell's figure is the median over 31 rounds of
`typescript / native - 1`, and a negative number means the TypeScript codec was faster. The bar was "no more than 5% slower
with the control within +-2%". Reads are measured in two ways, and the table gives the first: **one codec per process**
(three fresh processes, each timing every operation once per round, which is how a store runs in production, and what the
verdict uses), and in one process (three stores in one process; its figures agree on every cell that resolves and are in the
report). The write path is measured in one process only. Data sets: `dense` is 32 chunks of 32,768 ids, `sparse` 256 chunks
of 1,000, `runs` 128 chunks of 150 runs, `mixed` 128 chunks of the three kinds in turn, `spread8k` 8,192 chunks of 16 ids (a
`spread` set of the same shape over 62,500 chunks is timed on `has`, `count` and `iterate` only, since its combines take
seconds, and is in the report: `has` -1.7%, `count` -1.5%, `iterate` -11.7%).

**Reads through the store, one codec per process** (the TypeScript codec against native; negative is faster):

| operation | dense | sparse | runs | mixed | spread8k |
|---|---|---|---|---|---|
| `has` (512 probes a call) | +1.1% | -2.5% | -1.3% | -2.2% | -8.2% |
| `count` (read from the index) | -0.1% | +1.1% | +0.4% | +0.6% | +1.7% |
| `iterate` (a full stream) | -0.0% | -2.5% | -3.4% | -0.9% | -9.3% |
| `intersect`, two operands | +0.2% | -40.2% | -0.6% | -5.4% | -17.2% |
| `intersect`, four operands | +3.4% | -37.0% | +0.6% | +2.9% | -9.5% |
| `andNot` | -0.6% | -0.8% | -0.6% | -2.9% | -12.9% |

Every cell is inside the 5% bar. The worst is dense `intersect` with four operands, +3.4% (17.9 ms native, 18.6 ms
TypeScript). `count` makes no codec call, so its row measures the noise of the comparison (about +-2%), not the codec; `has`
is dominated by the store's own asynchronous call (about 1 microsecond a probe), so it has little power to show a codec
difference. The TypeScript codec's `intersect` takes operands smallest-first; the native path keeps the order it is given.
Given the same smallest-first order, native is itself 7.7% slower per process on the mixed four-operand cell than native as
shipped, and the TypeScript codec reads -3.8% against that reordered native (both measured), so the +2.9% in the table is
not purely a codec difference.

**There is no union row, and the reason matters.** Every per-operation figure on this page (here and in the paragraph after the memory table) was taken on 2026-11-10 at commit `1bee11b9`, a later commit than the store comparison's own run (2026-10-22); read each as that commit's figure on that day. The store comparison is the headline. The store comparison times `intersect` and `andNot`, not `union`: no
union cell was measured through the store. The per-operation microbenchmark (one operation on one chunk, medians of 11
interleaved rounds after a warm-up, Apple M3 Pro, Node v24.22.1, commit `1bee11b9` of 2026-11-10, a 1-minute load of 1.57 before and 2.41 after (2.82 at most inside a cell), record
[`bench/ts-codec-results.json`](../bench/ts-codec-results.json)) is the only union figure, and it is not a win for the
TypeScript codec: `or` on one pair of containers took 900 ns native and 3,066 ns TypeScript on dense/dense (3.41 times, the worst pair
measured),
1,431 and 3,731 on sparse/sparse (2.61), 1,634 and 2,686 on run/run (1.64), and 4,393 against 14,133 on a skewed pair of
64 and 4,000 values (3.22). Its `and` and `andNot` on one pair are 1.2 to 2.9 times slower in the
same record, except `andNot` on the skewed pair (0.45). Through the store, the combines above are inside the bar or faster
anyway, because a store combine is dominated by chunk handling and the store's own work, not the pair kernel; that is a
measured result for `intersect` and `andNot`, and an expectation, not a measurement, for `union`.

**The write path** (in one process, 1,000,000 ids over 62,500 chunks, a fresh store per round, a garbage collection before
each timed call, 31 rounds, load 1.3 to 1.4):

| operation | native | TypeScript | change | A/A control |
|---|---|---|---|---|
| `store.load()` | 183.1 ms | 117.2 ms | -35.6% | -0.4% |
| an erasure's rewrite of one id | 195.6 ms | 129.9 ms | -33.8% | +0.3% |
| an export | 406.8 ms | 350.5 ms | -14.1% | +0.1% |

The exported bytes were identical in all 31 rounds. That is a warm process.

**A cold process is slower.** The cold row (a fresh process, a mixed set of 128 chunks, a first load of two segments, then
the first `has` calls; the median of 31 processes per codec, load 1.7) is where the TypeScript codec loses:

| first use in a fresh process | native | TypeScript | change | A/A control |
|---|---|---|---|---|
| the first `load` of two segments | 135.02 ms | 153.0 ms | +13.1% | +0.3% |
| the first `has` | 3,076.6 us | 3,262.3 us | +6.6% | +0.4% |
| the first ten `has` calls | 3.747 ms | 4.033 ms | +8.3% | +0.3% |
| the first thousand `has` calls | 8.32 ms | 8.90 ms | +7.0% | +0.1% |
| the next thousand `has` calls | 1.59 ms | 1.61 ms | +1.3% | +0.0% |
| the first full `iterate` | 465.91 ms | 483.88 ms | +1.5% | +1.5% |
| the first `intersect` | 136.43 ms | 132.91 ms | -2.8% | -0.1% |

A bulk load that is 35.6% faster warm is 13.1% slower the first time a process runs it, and the first few thousand `has`
calls are 7% to 8% slower; the record does not say why, and the first decode of each chunk is the likely cause (an expectation, not measured). The TypeScript row's process still loaded the native
addon (the bundle it ran then carried both), so it is not a measurement of a process without the addon.

**Start-up.** Loading the codec's module in a fresh process took 19.5 ms for the native addon and its codec and 1.1 ms for
the TypeScript codec (-94.2%, control +0.4%; median of 31 processes).

**Memory** (bytes per cached chunk, heap plus external as V8 counts them, median of seven repeats with each codec in a fresh
process; the native codec keeps part of its memory outside V8's counters, and how much is not measured):

| data set | native | TypeScript | TypeScript minus native (derived) |
|---|---|---|---|
| dense (64 chunks) | 4,207 | 13,082 | 8,875 |
| sparse (256) | 1,443 | 3,911 | 2,468 |
| runs (256) | 1,473 | 2,503 | 1,030 |
| mixed (192) | 1,823 | 5,915 | 4,092 |
| spread8k (8,192) | -52 | 363 | 415 |

Derived: a cache of N chunks holds about N times the figure for its kind (spread8k's native figure is below the counters' resolution, a negative count, so no ratio is meaningful there), and the chunk cache is bounded by a count of chunks. Resident
growth, which includes what V8's counters cannot see, is unreliable (an order of magnitude): its TypeScript-to-native ratio
was 1.08 on dense, 0.86 on sparse, 1.18 on runs, 1.26 on mixed and 0.95 on spread8k, with the two codecs' ranges overlapping
on all but spread8k, where every TypeScript sample is below every native one. No multiple of native's memory is claimed.

**One container pair at a time is slower, and a few operations a lot.** In the per-operation record (commit `1bee11b9`, 2026-11-10; one chunk, ratio of
TypeScript to native): `optimize` on a run chunk 3.06 times (1,985 ns to 6,081 ns), `build` on a run chunk 1.74 times,
`iterate` of a dense chunk 1.34 times; the other way, `build` of a dense chunk is 0.32 times, `serialize` 0.55 to 0.85 times,
and a dense `has` 0.32 times. The largest moves from the record of 2026-10-21 are `clone` (dense 1.09 to 0.03 times, sparse 1.05 to 0.06, run 0.91 to 0.07; the class's clone shares containers, so these cells time that policy) and `optimize` of a dense chunk (1.22 to 0.40).

**What was not measured.** The two codecs have not been compared in region against real S3 (the in-region comparison is
prepared in [`bench/README.md`](../bench/README.md#the-codec-comparison-in-region) and not run). The in-region runs of 2026-10-30 and 2026-11-03 ran the TypeScript codec alone, and latencies of runs from different CloudShell sessions are not comparable, so how far the codec moves a latency in region is not measured. The request counts the engine makes were measured to be
identical on both codecs (`bench/range-counts.json`, held to the engine in CI). Alpine and arm64 Lambda were not run. Only Node 22 and 24 run in CI;
Bun and Deno ran a local self-check only, so no edge-runtime claim is made. A week of nightly fuzz on the TypeScript codec had
not run when these figures were taken. The in-memory table of the public class also times a load of a bitmap, `store.load(ref, { bitmap })`, on memory storage
(see the next section); the guide's `bench:load-input` bench, which pairs a load from ids with one from a bitmap on five
sets up to 14.4M members, has its figures in [the loading guide](guide/loading.md).

[Our own Roaring](guide/roaring-codec.md) says what the codec guarantees and what it can be used for alone.

## The public bitmap class against native, in memory

A third body of figures, apart from the store comparison above and the native-codec figures elsewhere on this page: the
public `RoaringBitmap` class, timed in a loop in memory against the pinned `roaring` package (CRoaring through its
binding) and against the codec call the store runs, one cell per operation and data set, losses printed. It has no
store and no network, so nothing hides a slow combine. The table is generated from
[`bench/bitmap-api-results.json`](../bench/bitmap-api-results.json) and printed in
[Our own Roaring](guide/roaring-codec.md#the-public-class-against-native-in-memory) and in
[the API reference](guide/api-reference.md#build-and-combine-bitmaps-by-themselves--roaringbitmap), where its header says
which commit it was taken at, on which machine; read a figure as that build on that machine, and not as a bound.
Two methods are more than 10 times native and ship with their figures shown: the union of 64 dense bitmaps with `orMany` (about 11 times) and the first `deserialize` in a fresh process (about 14.6 times; later calls 2.2 to 5.9, both ends marked as read outside the control band).
`pnpm bench:bitmap-api:check` and `pnpm bench:bitmap-api:table:check` hold the pages to the record.

## Encoded size on four shapes of ids

**Measured**, by [`bench/encoding.cjs`](../bench/encoding.cjs) into
[`bench/encoding-results.json`](../bench/encoding-results.json): the bytes of Roaring's encoding against the best fixed
form for the same ids (a sorted array of 32-bit ids, or a flat bitset over the ids' span), on four shapes.

| Shape | Ids | Roaring | Best fixed form | Factor |
| --- | --- | --- | --- | --- |
| Sparse random, scattered over a wide space | 100,000 | 212,216 bytes | array, 400,000 bytes | 1.88× smaller |
| Dense contiguous, one solid range | 1,000,000 | 230 bytes | bitset span, 125,000 bytes | 543× smaller |
| Clustered runs, 2,000 runs of about 500 | 995,135 | 8,747 bytes | bitset span, 548,085 bytes | 63× smaller |
| Half-dense block, every other id in a 2,000,000 block | 1,000,000 | 254,208 bytes | bitset span, 250,000 bytes | 1.02× larger |

On the half-dense block, the case a flat bitset is built for, the bitset wins by about 2%; on the other three Roaring is
smaller than the best fixed form. A plain bitset over the whole 32-bit id space, 4,294,967,296 bits, is 512 MiB however
few ids it holds.

## What sealing costs on an open

The encrypted object format (1.1) seals every object under a key derived for that one write, and puts the write id and the
whole interpretation header in the associated data ([the format reference](format.md#8-encryption-at-rest)). That work is
paid once per open of an object, so this section measures the cost of an open. **The write path was not measured.** The
figures are one machine and one session of paired runs, read as that build on that machine, not as a bound.

**Method.** A scratch script (not part of the repository) alternated a built copy of the base and a built copy of the head,
nine rounds, and took each side's median. The base is commit `a02407ba` and the head is the head of
[#539](https://github.com/cloudbitmaps/cloudbitmaps/pull/539), the pull request that added the sealing; the runs are from
2026-12-03. Each round used the in-memory backend and a segment of 64 chunks. One timing is one cold open plus one `has` on
a fresh store; the other is 20,000 `has` calls on one warm store. **Machine and load:** Apple M3 Pro (arm64, 11 cores),
Node v24.22.1, with other builds running beside it, a one-minute load of about 6, so the noise is a few percent a figure.

| Path | Base | Head | Change |
|---|---:|---:|---:|
| encrypted cold open and `has` | 56.0 µs | 73.3 µs | +17.3 µs (+31%) |

**Where the +17.3 µs goes.** A CPU profile of 4,500 encrypted cold opens, five profiles a side, at a 100 µs interval, took
69.6 µs an open on the base and 85.9 µs on the head, so its totals are higher than the table's. The table splits the
profiler's 16.3 µs:

| Part of an open | µs |
|---|---:|
| the two key derivations, the object key and the summary key | about 9.2 |
| spelling and parsing the three-part fingerprint | about 3.3 |
| building the associated data and the summary's fields | about 2.5 |
| garbage collection | about 1.2 |

A counting run showed both builds make one registry read, one tail read and four AEAD opens, and the head adds exactly two
HMAC calls: no extra read and no repeated derivation. A derivation costs about 4.6 µs inside a real open, against 2 µs in
a hot loop, because it also frames the names and builds the input bytes cold.

**The warm `has`.** The first paired run read the encrypted warm `has` as +15% and put it down as noise. A warm-only pair
(nine rounds, 200,000 `has` calls a side after a 20,000-call warm-up) measured it as real: the encrypted warm `has` went
from 801.5 ns to 905.1 ns (+12.9%), with ranges that did not overlap, while the cleartext warm `has` stayed within noise.
The cause was the write id: it lengthened the version in every chunk cache key, and a `has` spelled and hashed that key on
every call. The fix, in [#545](https://github.com/cloudbitmaps/cloudbitmaps/pull/545), keeps each key per segment and
version, so a warm `has` spells none. After it, warm reads measure 528.4 ns encrypted and 536.4 ns cleartext, against about
780 ns before the format freeze.

**Result.** This cost is intended: it buys the per-write key and the authenticated header.

## Caveats

- **Default rates, one cluster** (`aws-us-east-1-ondemand` against `ONE_REDIS_HA_CLUSTER`, cache off). Your
  region, cloud, committed term and cache-hit rate all move the crossover, and so does your data's size: the
  estimator's default prices the Redis that would hold it, which [what it costs at your size](guide/sizing.md)
  works through. Feed your own `PricingProfile` and workload to `estimateCost()` from `@cloudbitmaps/tools`.
- **Model, not a cloud bill** — the dollars in the crossover chart come from the cost formulas + published
  rates. Measured AWS dollars live in [Real-cloud calibration](#real-cloud-calibration--aws).
- **Three kinds of number here, and one heap reading.** The crossover chart is _modeled money_ (estimator, deterministic, CI-gated);
  the at-scale table is _measured memory + wall-clock_ (a real run, the fleet on local disk and the large
  intersect in memory, machine-dependent, never CI-gated — shared runners are too noisy); the sorted load's figure is
  _measured heap_ from a unit test, whose bounds CI holds; and the real-cloud section is _measured AWS cost_ (owner-run against
  a real account, on 2026-11-03, from inside the region). Only the last is cloud-calibrated, and even then the dollars are
  published prices applied to wire-metered requests, not the invoice itself.
- **Rates are the vendor's to change, and are region-specific.** Every dollar figure in this document uses the
  default `aws-us-east-1-ondemand` rates, dated where it was measured; the crossover is drawn against
  `ONE_REDIS_HA_CLUSTER`, and the stats table's last row against the Redis the default profile sizes for the
  reference set. Treat the _ratios_ as the durable
  finding and re-derive any absolute figure from your own region and contract — `estimateCost()` takes a
  `PricingProfile` so you can plug your real rates in rather than trusting ours.

## What is still owed

The [in-region run](#the-in-region-run--run-2026-11-03-56b81) measured the loaded store's latency and load
throughput on S3. These are not published yet:

- **`iterate` on S3.** Its request count is [expected, not measured](#expected-not-measured), and the run did not time it.
- **Ranges of other sizes.** The cold intersect's and the `andNot`'s times are measured for ranges of up to about
  1 MiB; the latency of the larger chunks of a medium or large deployment, and the cost of the bytes a range reads
  outside the region, are not.
- **A Lambda figure** — a function's cold start and initialisation against a real store, from inside one.
- **The refresh call of `materializeMany` onto destinations that already hold a generation.** Its request counts (3,913
  GET-class, 1,768 PUT-class, 8 groups) are counted in memory, not measured. The [batch suite's runs](#many-outputs-from-one-call--run-2026-11-19-cb5aa)
  measured a first materialization onto new destinations. That call neither measures nor confirms the 3,913, 1,768 and 8. Also unmeasured: any
  `publishConcurrency` other than the default 8 and the 64 of one run ([`2026-11-19-86991`](#many-outputs-from-one-call--run-2026-11-19-86991-publishconcurrency-64)), the `target` shape (operands of 3,000,000 ids) and the `*Into` side. The `*Into` verbs and combines on
  operands of about a million, five million and ten million ids are [measured](#large-operands--run-2026-11-03-fbbb8), with
  operands of 1,374 to 1,497 chunks, 20 % shared; operands that are run-encoded, or with other overlaps, are not.
- **Other combine shapes** — an `intersect` and an `intersectCount` over three to ten operands are [measured](#the-multi-operand-suite--run-2026-11-29-17b36)
  in seven shapes. Not measured: a `union` over k operands, an `andNot` of other shapes than the in-region run's one against ten, run-encoded containers, operands of unequal sizes, other
  overlaps than those shapes' and the sweep's, and a comparison with a pairwise fold, against a real object store.
- **A steady `store.load()` at another `keep`.** The run above measured `keep: 12`; the requests at a `keep` of 1, or of 64, are counted by the engine and not measured on S3.
- **One billion ids per segment, beyond the one S3 run.** The [S3 run](#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc) measured three shapes of two segments each, at 20 cold reads a verb, from one CloudShell session. Not measured: a store of many such segments, a second session or region, more than two operands, `union` and `andNot` at that size, and a peak memory per read (the run records only the process's high-water mark after each stage).
- **GCS and Azure Blob in-region runs** — the run measured S3 only.

**The harness is built, and has run for real from inside the region.** [`bench/calibrate-aws.cjs`](../bench/calibrate-aws.cjs)
(`pnpm calibrate:aws`) measures, in one run against a real bucket, in the default suite's nine stages: load throughput through
`store.load()`, single-part and multipart, each load's own requests recorded; cold `A ∩ B` latency for two 500,000-id
operands spanning ~2,000 chunks with 100 shared — the chunk-skipping ratio the at-scale section reports, at a quarter
of its density — and again with the same overlap spread uniformly over each segment's chunks; a sweep over how many
chunks the operands share; the same intersects answered again from memory, held to no requests at all; `count()` and
`has()` as a first read, `has()` on a segment already open, and both again warm; `andNot` of one segment against ten, and `andNotCount` over the same operands; and a steady `store.load()`, one segment loaded repeatedly at `keep: 12`, each load held to the requests of its kind. Every request the single-bucket topology
bills, pointer reads and conditional PUTs included, is counted attempt by attempt and by stage. Each intersect must
return exactly the planned ids or no latency is reported, and each cold one turns off its store's timed pointer
refresh, so its request count does not move with the network. A sample that meets a transient fault is not retried
inside its timing: it is discarded whole and run again from the start, from a state the failed attempt left nothing
cached in (a fresh store, or for a point read that assumes a store in a given state, that store put back in it), for
at most three samples a run and two a stage. Its requests are billed, projected and recorded beside its stage; every
latency and request-count figure comes from the samples each stage kept, held to their expected counts exactly,
while the bill counts both; and a run's report states how many it discarded. A fault in a load, or one past the bound,
fails the run. Every run records its own round-trip floor to the
region and labels its latency in-region only below 30 ms — a line that keeps another continent out, not a
neighbouring region, so the raw floor is recorded with it for a reader who wants a stricter one, and so is the region the shell ran in. A page states a run's latency as in-region only when that region is the bucket's too. Each cold intersect also records how many requests were in flight at once and how many it waited for one after another, and every run records the AWS SDK and handler versions and the handler's socket cap. Its run
`2026-11-03-56b81`, from AWS CloudShell in `us-east-1`, paid the in-region rows: intersect and point-read latency,
load throughput, `andNot` and `andNotCount` with a large `exclude`, the sweep, and what `store.load()` costs on S3. The `*Into` verbs are measured, with the count verbs, by the
[large suite's run](#large-operands--run-2026-11-03-fbbb8), and the Lambda figure is not measured yet.
How it guards against spending more than it says, and how to run it from inside the region:
[`bench/README.md`](../bench/README.md#real-cloud-calibration).

Nothing above should be read as covering any of these.

<!-- No count in that sentence, deliberately: a tally in prose beside a list it does not derive from is a
     drift surface with nothing checking it, and a count that happens to be right reads as maintained. -->

## Reproduce

```sh
pnpm calibrate:aws            # projection only — touches nothing, needs no credentials
pnpm calibrate:aws --rehearse # the workload against MinIO from docker-compose, free — no money guards run
node bench/calibrate-aws.cjs --suite large   # the large suite's projection; add --rehearse to run it on MinIO
bash bench/calibrate-cloudshell.sh   # from AWS CloudShell: in-region, against the PUBLISHED packages
pnpm bench         # builds, then regenerates bench/crossover.svg, bench/results.json, and the cost table here + the site
pnpm bench:scale   # HEAVY: builds a fleet up to 100K segments on local disk (fsync-bound), measures, and prints
SCALE_INJECT=1 pnpm bench:scale   # the same, then rewrites bench/scale-results.json and the at-scale table here + the site
SCALE_FLEETS=1000,10000 pnpm bench:scale   # smaller + faster for a quick check
pnpm soak          # sustained loaded-store reads + combines + re-loads; heap/external creep verdict
pnpm rss-gate      # the same soak under a hard cgroup --memory ceiling (needs Docker)
```

The formulas are in `packages/tools/src/cost.ts` — every rate, the crossover derivation and what each term
does and does not model are stated there — and the
[cost guide](guide/cost.md) covers the estimator API.
