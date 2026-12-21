# `bench/` — the measurements behind every published number

Everything in this directory **measures**; nothing here is a test. The distinction matters because the two are
held to different standards:

- A **test** asserts something that must be true on every machine, and runs in CI on every pull request.
- A **measurement** produces a number that depends on the machine, the network and the cloud. It is run by hand,
  its output is committed as a results file, and a published figure is then checked against that file — so the
  number on the site cannot drift from the run that produced it, and cannot improve without a new run.

The deterministic parts of these harnesses — the ones that hold on any machine — are pulled out and gated in CI
by [`tests/bench/`](../tests/bench). What stays here is the part that cannot be.

For what each published number means, how it was measured, and what it does *not* establish, read
[`docs/benchmarks.md`](../docs/benchmarks.md). This file is the map of the code that produces them.

## Contents

- [The harnesses](#the-harnesses)
- [The results files, and what reads them](#the-results-files-and-what-reads-them)
- [How a pass records its tree, and where a bench keeps its temp files](#how-a-pass-records-its-tree-and-where-a-bench-keeps-its-temp-files)
- [Real-cloud calibration](#real-cloud-calibration)
- [The billion-id run](#the-billion-id-run)
- [`lib/`](#lib)
- [Adding a harness](#adding-a-harness)

## The harnesses

| file | measures | run with | writes | in CI? |
|---|---|---|---|---|
| `run.cjs` | The read-cost curve against one Redis-HA cluster (`ONE_REDIS_HA_CLUSTER`), and where they cross — computed from the **shipped** estimator (`estimateCost`, from `@cloudbitmaps/tools`) at the default rates, so the chart cannot drift from the library's own arithmetic. | `pnpm bench` (builds first); `pnpm bench:check` to verify | `crossover.svg`, `results.json`, the chart inside `site/benchmarks.html`, and the chart and stats table inside `docs/benchmarks.md` (between `BENCH` markers) | yes — `pnpm bench:check` fails if a file it writes is not what the built estimator gives, and `tests/bench/anchors.test.ts` holds its figures to the estimator |
| `sizing.cjs` | A small, a medium and a large deployment — illustrative workloads, labelled as such — priced by the **shipped** estimator (`estimateCost`, from `@cloudbitmaps/tools`) at the default pricing, against the Redis that would hold each one's data, so the page cannot quote a bill the library would not. | `pnpm bench:sizing` (builds first) | the `SIZING` regions of `docs/guide/sizing.md`, `docs/guide/cost.md`, `docs/guide/why-cloudbitmaps.md` and `README.md`, and the explainer's two charts in `bench/`, each in a light and a dark file | yes — `pnpm bench:sizing:check` fails if a region or a chart is not what the generator draws from the estimator; on a marker it would not check; outside the regions of a page whose figures are generated, on a digit but in the names it lists, on a number word from two up but in the phrases it lists, on a share's sign and any character but plain ASCII, `§` and `—`, on HTML, an image or a code fence, which could hide one, and on a share, a multiple or an amount in words, in the spellings it knows; and on an entity GitHub decodes in any page it writes. It is a check against drift, not a bar to a figure written on purpose in a form it has never seen. `tests/bench/sizing-check.test.ts` holds the check itself to failing |
| `range-counts.cjs` | The storage requests the engine makes of the object store for a cold intersect and a cold `andNot`, by the size of a deployment's chunks and by how much two segments share and where it sits in each object, **counted by running the built engine** over the in-memory backend. Nothing is measured on a cloud: the counts are what the code makes, and the cost figures built from them are labelled expected. | `pnpm bench:range-counts` (builds first; about 25 seconds) | `range-counts.json` | yes, `pnpm bench:range-counts:check` counts again and fails if the file is not what the engine makes |
| `materialize-many-counts.cjs` | The requests of a refresh-shaped `store.materializeMany` call, and of the same outputs as one `*Into` call each with scratch segments, **counted** by wrapping the storage driver and the registry of the in-memory backend and counting every call, by kind. Three shapes: `small` (20 operands, 100 outputs), `refresh` (100 operands of 200,000 ids, 1,000 outputs) and `target` (100 operands of 3,000,000 ids over 1,500 chunks, 1,000 outputs of about 5 MB, the batch only, at 256 MiB and at 2 GiB: some ten minutes and a few gigabytes, so it is committed and recounted on demand with `--check --shape target`). Nothing is measured on a cloud and no time is recorded. | `pnpm bench:materialize-many-counts` (builds first; about 55 seconds for both shapes) | `materialize-many-counts.json` | yes, `pnpm bench:materialize-many-counts:check` recounts `small` (about 8 seconds) and `--check --all` both, and `tests/docs/materialize-many-figures.test.ts` holds the guide's and the changelog's figures to the file |
| `combine-counts.cjs` | The requests and bytes of counting a combine three ways: `intersectCount` / `unionCount` / `andNotCount`, the stream-and-count recipe (stream the batches, add up their lengths) and the `*Into` workaround (`intersectInto` / `unionInto` / `andNotInto` into a scratch segment, then `count()`), for intersect, union and `andNot` on two operands of 500,000, 1M, 5M and 10M ids (1,999 chunks each, sharing 100) and a 31-operand union, each on a packed and a spread layout, **counted** by wrapping the storage driver and the registry of the in-memory backend. Nothing is measured on a cloud and no time is recorded. The stop rule is in the file's header and in the record: the count ships only if it makes no more requests than the recipe on every cell, and reads fewer bytes on union and `andNot` on the packed layout and no more on every other cell; the bench prints the verdict per cell and overall. | `pnpm bench:combine-counts` (builds first) | `combine-counts-results.json` | yes, `pnpm bench:combine-counts:check` counts again and fails if the file is not what the engine makes |
| `expected-figures.cjs` | Writes `expected-figures.json`: the figures the engine is expected to cost (a cold intersect's, `andNot`'s and `iterate`'s GETs and dollars, the Redis line in cold intersects a second, a spread layout's bytes), derived from `range-counts.json`, `results.json` and the **built** estimator's prices. `--check` (`pnpm bench:expected-figures:check`, after the build) fails if the committed file is not what that gives. Nothing in it is measured on a cloud. |
| `scale.cjs` | A fleet of up to 100,000 segments on local disk: retained heap as the fleet grows (the memory bound; read once forced collections stop changing `heapUsed`, at least 8 and at most 40, and the count is recorded as `heapSettleGcs`, the reading after the first collection as `heapFirstGcMiB`; `rssAfterGcMiB` is read after that settle step too), the `O(total)` cost of enumerating it, and chunk-skipping on two large segments (each chunk's ids spread across its 65,536-id range, so a chunk is about 2 KB and an object about 4 MB, well past what a reader keeps whole, and the run's range requests send bytes). Records the day (`measuredOn`, read when the run ends), the CPU, Node version, the commit (read after the last child finishes; `-dirty` when `packages/` or `scale.cjs` differs from it, `unknown` outside git) and the 1-minute load average at the start (before the first fleet, after the wait below) and at the end (after the intersect), so a busy machine is visible in the evidence; `pnpm bench:scale` builds and then runs the bench at once, so the bench first waits for the build's load to leave: at least 3 minutes, and until the 1-minute load reads under 2.5 at two readings a minute apart, both taken at or after the 3 minutes (`SCALE_SETTLE_LOAD` sets the threshold), for at most 30 minutes (`SCALE_SETTLE_MAX_MIN`), printing each reading and what it waited for, and recording `env.settle` (`met`, `skipped`, `unreachable`, `waitedSeconds`, the threshold, the shortest and longest wait, and the last load before the start); a run that timed out measures anyway and its record says `met: false`; `SCALE_SETTLE_MAX_MIN=0` skips the wait (one reading, no sleep, `skipped: true`), which is what to set beside `SCALE_FLEETS` for a quick pass; a longest wait under 4 minutes (the floor and one reading gap) can never be met, so the run waits that long, prints why, and records `met: false, unreachable: true`; a value that is empty, only whitespace, not a number, or negative is ignored; the wait is timed on a monotonic clock, so a wall-clock correction does not stretch it; on Windows `os.loadavg()` always returns zeros, so the wait reads as settled at minute 4 and the recorded load is not a measurement; the footnote on both pages prints the commit, day and both loads, read from the file. Wall-clock and machine-dependent: recorded, not asserted. The intersect block's `storageBytesRead` counts the bytes of range requests sent, and a segment small enough for its reader to keep whole sends none, so it would read 0 for a small fixture (`storageBytesReadMeans` says so in the file); it leaves out each reader's one tail read, and the block records each object's size in `objectBytes`. | `pnpm bench:scale` (heavy); `SCALE_FLEETS=1000,10000` for a quick pass | `scale-results.json`, and the at-scale table in `docs/benchmarks.md` and `site/benchmarks.html` | no — too slow and too machine-dependent |
| `billion.cjs` | One segment of a billion ids, in three shapes, on local disk through a counting storage wrapper: wall time per phase, each phase's sampled peak resident set, heap and longest event-loop block, object bytes, calls into the local storage wrapper by kind and bytes, latency percentiles, and every read held to the shape's exact result. [The billion-id run](#the-billion-id-run) says how to run it and what it stops on. | `pnpm bench:billion -- --ids 1000000000` (builds first; `--ids` is required); `pnpm bench:billion:smoke` for the 10,000,000-id size | `bench/billion-local-run.json` (ignored by git); the committed record of the first full run is [`billion-local-2026-12-06-eeaa7.json`](billion-local-2026-12-06-eeaa7.json) | the smoke size only, `pnpm bench:billion:smoke`, after the build |
| `soak.cjs` | The loaded store under **sustained** mixed load — point reads, combines with `exclude` lists, and re-loads — watching post-GC heap *and* external memory (typed arrays' backing stores) for creep over time. A run with no combines or no re-loads is reported inconclusive, never a pass. The creep band for each axis is 15% of its first-third median plus a 1 MiB floor; the external floor is kept at 1 MiB because the recorded external series is bimodal (2.6 to 3.9 MiB sample to sample) and its creep measure spans -0.85 to +0.60 MiB over the sub-runs of the committed record (+0.17 in CI), so a tighter floor would trip honest runs; a ramp of about 60% of the baseline passes and about 80% fails. | `pnpm soak` (`SOAK_INJECT=1` to persist) | `soak-results.json` | yes, inside `pnpm rss-gate` (see `scripts/`) |
| `encoding.cjs` | Encoded size of the same ids under roaring against a fixed array, a fixed bitset and a fixed run-length encoding — the evidence behind the site's claim that roaring's advantage is choosing a representation *per chunk*. | `pnpm bench:encoding` | `encoding-results.json` | no |
| `resolution-heap.cjs` | The heap the resolution cache's entries take, against the bytes the cache counts for them, for four row shapes (cleartext and encrypted, with no metadata and with 300 bytes of it): one `.crbm` source at the default reader-cache settings, filled through the built package with a resolution for each of 8,192 segments, its heap read after a forced GC with them held and once they are cleared. It reaches into the source's private caches to clear them. Depends on the Node version and the machine: recorded, not asserted. | `pnpm run build && node --expose-gc bench/resolution-heap.cjs` (a few seconds); `RESOLUTION_HEAP_INJECT=1` to persist | `resolution-heap-results.json` | no: it never re-measures in CI. `pnpm bench:sizing:check` holds the sizing guide's range to the results file |
| `event-loop.cjs` | `store.load()` of 1M ids spread across the id space onto in-memory storage, through the built package, 20 trials each in a fresh process: the load's wall time and the longest single event-loop stall, with the store's yielding clock and with a clock that yields nothing. Records the CPU, Node version, commit and the load average before and after, so a busy machine is visible in the evidence. Wall-clock and machine-dependent: recorded, not asserted. | `pnpm bench:event-loop` (builds first; wants an idle machine); `EVENT_LOOP_INJECT=1` to persist; `EVENT_LOOP_TRIALS` (default 20); `EVENT_LOOP_ROOT` (test only: points `--check` at a copy of the tree); `pnpm bench:event-loop:check` to verify | `event-loop-results.json` | yes — `pnpm bench:event-loop:check` fails if the guide's event-loop section, or the two source comments quoting the same run, differ from the results file. It never re-measures, because CI hardware is not the hardware that measured |
| `index-encoder.cjs` | What the writer's chunk-index encoding holds while it runs: an array of numbers beside the index, against one buffer sized to the index, over entries held live, each in a fresh process, after forced major collections, at 8,192 and 65,536 chunks and two entry shapes (the heap test's own, and a synthetic wide one). Machine-dependent: recorded in `docs/benchmarks.md`, not asserted | `node bench/index-encoder.cjs [--shape load\|wide] [chunks ...]` (needs no build) | stdout only | no — it never writes a file and nothing compares it with the docs |
| `load-input.cjs` | `store.load()` of the same set from ids (a plain array, and through an async generator), from `{ bitmap }` and from `{ serialized }`, onto in-memory storage, through the built package, 5 trials each in a fresh process: five sets, among them a 12M-member sparse set in 65,536 chunks and one container layout at 10 % and at 90 % density, which a path with per-id work pays for in proportion to its members and a path without it does not. Records the wall time, the longest event-loop stall, and that every input wrote the same bytes, apart from the write's identity in the footer (a SHA-256 of each stored object with the footer's `indexNonce` and the `footerCrc32c` covering it zeroed, read after the load, outside the timed region). Wall-clock and machine-dependent: recorded, not asserted; that no per-id code runs is asserted on every pull request by `tests/roaring/load-no-per-id.test.ts`, which counts calls. | `pnpm bench:load-input` (builds first; wants an idle machine); `LOAD_INPUT_INJECT=1` to persist; `LOAD_INPUT_TRIALS` (default 5, the least the check accepts); `LOAD_INPUT_ROOT` (test only: points `--check` at a copy of the tree); `pnpm bench:load-input:check` to verify | `load-input-results.json` | yes — `pnpm bench:load-input:check` fails if the loading guide's "How fast a bitmap loads" figures differ from the results file (or quote any figure while there is none), and unless every input of a set records one hash and one size. It never re-measures |
| `ts-codec.cjs` | The TypeScript Roaring codec against the native one, one operation at a time on one chunk: `has`, `decode`, `serialize`, `iterate`, `toUint32`, `optimize`, `count`, `clone`, `build`, `addMany` on dense, sparse and run chunks, and `and`, `or`, `andNot` on six operand pairs (dense/dense, sparse/sparse, run/run, sparse/dense, run/dense, skewed 64/4,000). Median nanoseconds per call over 11 interleaved rounds (the codec that goes first alternates) after a 300 ms warm-up per codec by time, each cell in its own child process so earlier cells cannot shape the TypeScript codec's inline caches, every result stored where V8 cannot drop it, with the highest 1-minute load average seen beside each figure; it refuses to time while the load is 6 or more. It records the day (`measuredOn`, read after the last cell), the CPU, Node version, the commit (read after the last cell; the one `TS_CODEC_SRC_COMMIT` names when the TypeScript codec is benched from another commit) and the 1-minute load before the first cell and after the last (`loadBefore`, `loadAfter`). `count` is 256 reads per call, reported per read. **There is no cold-process figure here: every figure is a warmed codec, and this bench has no cold-process figure.** The optimizing tier is not confirmed (a natives-syntax check sees the cell's closure, not the codec functions it calls). `TS_CODEC_SRC_DIR` benches the TypeScript codec from another commit's `packages/roaring/src` copy, which is how `ts-codec-results-before.json` was taken. With `--memory`, the bytes each decoded chunk holds, by kind. It bundles the codec sources itself, so it needs no build. Wall-clock and machine-dependent: recorded, not asserted. | `pnpm bench:ts-codec` (needs `node --expose-gc`, which the script passes); `TS_CODEC_INJECT=1` to persist | `ts-codec-results.json` | yes — `pnpm bench:ts-codec:check` times nothing and loads no native codec: it runs every operation once on the TypeScript codec and fails if it does not answer, a cell is missing or extra, or the cells are not exactly the ones `ts-codec-results.json` records |
| `ts-codec-engine.cjs` | The TypeScript Roaring codec against the native one **through the store**: `seg.has`, `seg.count()`, a full `iterate()`, `intersect` of two and of four operands and `andNot` on `CloudRoaring` over `MemoryStorage` with a warm cache, on six data sets (dense, sparse, runs, mixed, a million ids over 62,500 chunks, and the same shape over 8,192 chunks, the only one of the two that is combined); the bulk load, an erasure's rewrite and an export of the 62,500-chunk set, with a collection before each timed call; the heap, external and resident memory of a full chunk cache, each codec in a fresh process, seven repeats in alternating order; and a fresh process's module load and first 2,000 `has` calls (a cold row, kept apart). Every read cell is measured **two ways**: *in-process*, three stores (native, TypeScript, native again as the **A/A control**) in one process in an order that rotates through the six permutations, and *per-process*, the same three as three fresh processes with one codec each, so the call sites see one codec and the heap holds one store, as in production. A cell reports the median of at least 31 paired differences for each, with the quartiles and every round, and its verdict (the per-process one) is computed by `lib/codec-verdict.cjs`: within the 5% bar only when the control's median is within +-2% and the TypeScript median is at most +5%, over the bar when it is above, inconclusive when the control is out of band. A figure is taken only while the 1-minute load is under 6, and every round carries the load. The stores that were timed are counted per codec (a store that ran the wrong codec fails), and the storage calls during the timed rounds are counted, in-process and per-process (a warm cache makes no object read). Each part of a run records its start and end time, the commit and whether the tree was clean. The in-process figures share a process, so the call sites there are polymorphic and the heap carries both caches; the per-process figures share the machine, not a process; the report and the script's header say what each cannot see. The codec switch is flipped by `bench/lib/codec-engine.cjs`, which bundles the sources; nothing under `packages/` is touched. Wall-clock and machine-dependent: recorded, not asserted. | `node --expose-gc bench/ts-codec-engine.cjs --all` (builds nothing; about an hour on an idle machine; `--reads`, `--reads-in-process`, `--reads-per-process`, `--write`, `--memory`, `--startup` run one part, `--only=<text>` keeps the cells whose "<data set> <op>" contains the text). Environment: `TS_ENGINE_RESULTS` (the file `--all` writes), `TS_ENGINE_ROUNDS` (rounds of a read cell, at least 31), `TS_ENGINE_TRACE` (progress on standard error), `TS_ENGINE_ANY_LOAD=1` (turns the load gate off and records `anyLoad: true` in the file's rules). `TS_ENGINE_NATIVE_SMALLEST_FIRST=1` (a measurement knob: every native subject asks for the smallest-first intersect order, as the TypeScript codec does) and `TS_ENGINE_FAIRNESS=1` (the second subject of each cell is the native codec with that order, against native as shipped); `--all` sets each for a child of its own and writes the two measurements, on the intersect cells of the mixed and spread8k sets, under `nativeSmallestFirst`, each with its commit, tree state and times, and the main figures do not use either. `--only=<a>|<b>` keeps the cells containing either text. `--check-scale` and the `--child-*` flags are the script running itself in a fresh process | `ts-codec-comparison-results.json`, the evidence behind `ts-codec-comparison.md`: every round of every figure, with the medians and verdicts computed from them | yes — `pnpm bench:ts-codec-engine:check` runs every part once on tiny data (reads both ways, the write path, start-up, and the memory pass, whose output it parses) and fails only if the output is malformed, the codecs disagree on an answer, a store ran the wrong codec, the cache was not warm or the two codecs wrote different bytes; it loads no native package, and its `native` subjects run the TypeScript codec under that name, so it checks the pipeline and not agreement with CRoaring. It compares no duration with any bound; `tests/bench/ts-codec-verdict.test.ts` holds the verdict rule to its boundaries and the committed file to the rule |
| `ts-codec-paired.cjs` | A change under `packages/roaring/src/ts-roaring/` against the store's hot paths and write path, **paired**: the codec at the base commit (the merge base with `origin/main`, or `PAIRED_BASE`), the codec of the working tree and the base codec a second time as an A/A control, one subject per process, in an order that rotates through the six permutations, 31 rounds. Cells: `seg.has`, `count()`, a full `iterate()`, `intersect` of two and four operands, `andNot` and `union` of two on dense, sparse, runs, mixed and a million-id spread set, the union alone on `runsarray` (run chunks united with array chunks of 1,000 ids), `runs1k` (chunks of 1,200 runs united with array chunks of 1,500 ids: a result that is no longer a run container), `runsfew` (run chunks united with arrays of 3 ids) and `runsedge` (chunks of 1,000 runs of 5 values united with arrays of 1,050 ids: just over the size rule that sends the union through words), cells the first seven passes predate, a bulk `load` of 1,000,000 ids over 62,500 chunks and an `eraseSubject` of one id (each in a fresh process, after one untimed round), the codec's own operations one call at a time (`--ops`: `has`, `decode` warm and `decode first`, the first call of a fresh process, which is the cold decode the store's warm read cells never reach, `serialize`, `iterate`, `toUint32`, `optimize`, `count`, `clone`, `build`, `addMany`, `removeMany`, and `and`, `or`, `andNot` on six operand pairs, on dense, sparse and run chunks and a 128-container bitmap, and `and new`, `or new`, `xor new` and `andNot new` on the same six pairs: the combine that returns a new bitmap, timed on the bitmap class's static where the codec has one and, for a base that has none, on a clone and an in-place combine, or for `xor` the three passes it derives from). Each run **appends a pass** to the results file (its time, base and head commits, machine and the load at the start and the end of every round), never replacing an earlier one; a pass with an inconclusive cell is recorded and taken again (`PAIRED_RETAKES`, default 2). A cell's verdict (`lib/paired-verdict.cjs`, pure, so another bench can import it, held to its boundaries by a test) is rule `median-interval-v2`: per round the head is compared with the mean of the base and the control, the cell reports the distribution-free 95% interval of the median of those differences, and it is within when the interval's upper end is at most the fixed 2% bar, slower when its lower end is above 2%, faster when its upper end is below -2%, and inconclusive otherwise, or whenever the control's median differs from the base by more than 2%. The gate reads every pass, so a later green pass never erases a "slower": a cell judged slower in any pass fails unless that pass carries an `explained` note, and a cell still inconclusive in the last pass is published only with its bound, in an `unresolved` note on that pass quoting it (`--gate` applies the gate to the file; a run exits 3 on a slower and 4 on any other failure of the record, and 2 when it gives up: more rounds set aside for load or as slept than twice the rounds it wants, a load that never settles, or a run started wrongly. Exit 2 records nothing, not even the parts already measured, so a run that gave up leaves no pass behind; take it again). Every subject must give the same answer for a cell. **The load rule:** the machine is waited for before a round, the load average is recorded at the start and at the end of every round, and a round that ends at a load of 6 or more is not kept: it is stored under the cell's `discarded` and taken again, so no kept round ended at a load of 6 or more (`PAIRED_ANY_LOAD=1` turns the rule off and the pass records it, and the summary says so). **The sleep rule:** a machine that sleeps turns a call of milliseconds into one of minutes, and a head that is really slow in some rounds looks the same in wall time, but a slow head burns CPU and a sleeping machine does not. So every child times each span in wall time and in CPU time (`process.cpuUsage()` deltas that bracket the same span: the CPU read comes before the wall start and after the wall end, so the wall span holds no CPU read, and each child makes one untimed CPU read before its first span), and a subject's figure in a round counts as slept only when it is more than 100 times that subject's median in the cell and less than half of its wall time was on CPU. A round with a slept figure in any cell is not kept: it is stored under the cell's `slept`, each such round with its evidence (for every slept figure, the cell, the subject, the wall figure and the CPU figure), and taken again. The numbers come from the record: the largest ordinary round on file is 11.95 times its cell's median (the first pass, `sparse count`, the control, `rounds[8]`, the ninth round), the second and third passes reach 5.1 times, and every sleep on file is at least 1,116 times its median and hit the base, the head and the control alike. The pass records the rule it was taken under (`sleepRule`: `factor` 100, `maxOnCpu` 0.5) and only a pass that records it is read by it; the first three passes carry no CPU figures and are read exactly as stored. The gate re-checks every recorded slept round against its own evidence and refuses a cell whose slept rounds fall on the head two or more times and more often than on the base and the control together, unless the cell carries an `explained` note (take the cell again); one head-only slept round is set aside without a refusal because the backstop needs two, which is accepted because a single off-CPU head round over 100 times the median is a sleep or a deschedule far more often than a slowdown. Each pass states the highest load its kept rounds ended at, how many rounds it discarded for load and how many as slept. Every duration in a pass is milliseconds with the decimals of its instrument's resolution (six for the cells measured in whole nanoseconds, seven for the per-operation cells, measured to a tenth of a nanosecond), recorded as `"unit": "ms"`, so no run of twelve digits can occur in a duration. The process ends when its pass is written and the gate has printed, even if a helper it started left a handle open (`tests/bench/bench-exit.test.ts`). Wall-clock and machine-dependent: recorded, not asserted. | `pnpm bench:ts-codec-paired` (needs `node --expose-gc`; measured: the five most recent passes of 31 rounds, which hold the reads, the write path and the per-operation cells, took 97 to 112 minutes with the load rule on (no kept round ended at a load of 6 or more) (the first pass took 41 for the reads and the write path, before the per-operation cells existed); `--reads`, `--write`, `--ops` run one part, `--only=<a>|<b>` keeps the read cells containing either text, `--only-ops=<text>` the per-operation cells, `--gate` judges the file without measuring); environment `PAIRED_BASE`, `PAIRED_WORKDIR`, `PAIRED_RESULTS`, `PAIRED_RETAKES`, `PAIRED_ROUNDS` (at least 31), `PAIRED_ANY_LOAD=1`, `PAIRED_SMOKE=1` (a few rounds at a tiny scale through the whole pipeline into the scratch file `PAIRED_RESULTS` names; the gate refuses such a pass) | `ts-codec-paired-results.json`, every pass, each with every round of every figure (`[order, base, head, control, loadAtStart, loadAtEnd]`, schema 2; the first pass is recorded under the earlier rule and its older layout), the rounds set aside for load or as slept (the latter with their evidence), and the medians, intervals and verdicts computed from them, the base and head commits, the machine and the tree's state | `pnpm bench:ts-codec-paired:check` runs every part once at a tiny scale (the stored bytes come from the TypeScript codec: no native package is loaded) and fails only if the output is malformed or the subjects disagree on an answer; it needs the history to extract the base and compares no duration with any bound, and CI runs it after the build, beside the other benches' checks. `tests/bench/ts-codec-paired-verdict.test.ts` holds the rule, the gate and the load rule to their boundaries and the committed file to the rule each pass records, and `tests/bench/codec-ops.test.ts` holds the per-operation cells to their list and to one answer on both codecs, and `tests/bench/codec-data-union.test.ts` the union data sets' shapes and the way the union takes through them |
| `count-kernels.cjs` | `andCardinality` against building the intersection and taking its size (clone, `andInPlace`, `size`), with `intersects`, `isSubset` (true and false) and `isEqual` timed beside it against the same build as information only. The `orCardinality`, `xorCardinality` and `andNotCardinality` counts are arithmetic on the AND count and the two sizes and have no cell of their own. Cells are `<group> <operation>` over eight groups: the five data sets of `lib/codec-data.cjs` (dense, sparse, runs, mixed, spread8k, each as segments 0 and 1), eight values against one chunk of 150 runs (the per-value run search), and two disjoint pairs (evens against odds over 1,000 values, and 1,000 each in 256 chunks) that only `andCardinality` and `intersects` are timed on. It is the paired comparison of `ts-codec-paired.cjs` with other subjects: the build, the count, and the build again as the control, one subject per process, in an order rotating through the six permutations, 31 rounds, each cell's verdict, interval and A/A control computed by `lib/paired-verdict.cjs` and printed as information, with its load rule and its sleep rule applied by the same code; each child reports which function it timed, and the run stops if the head did not time the count. **The decision is one for the family:** the four cardinalities and `intersects` call the kernels if `andCardinality` beats building then taking the size on every data set (the eight groups), which is when the median of the 31 rounds of the count against the build is below zero on each; otherwise all five are derived by building then counting. **`--gate` prints each cell's median, interval and A/A control as information, and one final line, `RESULT kept`, `RESULT derived` or `RESULT invalid`, and exits 0 (kept), 3 (derived) or 4 (invalid)**; a record that does not hold every cell of every group of the full run (a partial `--only` pass), whose cells disagree on an answer, that was judged by another rule or is a smoke pass, or that the paired gate refuses for its load or sleep rounds, is invalid and decides nothing. A run that gives up exits 2 and one that fails its own checks exits 1. It does not judge the store's hot paths: that is `ts-codec-paired.cjs` against the same commit. Each run appends a pass to the results file, never replacing an earlier one, and takes a pass with an inconclusive cell again (`COUNT_RETAKES`, default 2). The process ends when its work is done. Wall-clock and machine-dependent: recorded, not asserted. | `pnpm bench:count-kernels` (needs `node --expose-gc`, which the script passes); `--only=<a>\|<b>` keeps the cells containing either text, `--gate` judges the file without measuring; environment `COUNT_RESULTS`, `COUNT_ROUNDS` (at least 31), `COUNT_RETAKES`, `COUNT_ANY_LOAD=1`, `COUNT_SMOKE=1` (3 rounds at a tiny scale into the scratch file `COUNT_RESULTS` names; the gate refuses such a pass) | `count-kernels-results.json` (written by the run), every pass, each with every round of every cell and its verdict | yes: `pnpm bench:count-kernels:check` runs every cell once at a tiny scale and fails if a count differs from the build, a cell is missing, or the head does not time the count; it times nothing against any bound. `tests/bench/count-kernels-cells.test.ts` holds the cell list, the decision, the gate's exit statuses and the committed record to the rule; `tests/bench/bench-exit.test.ts` holds that the process ends |
| `bitmap-api.cjs` | The public `RoaringBitmap` class (imported from `@cloudbitmaps/roaring`) against the pinned `roaring` package and, where the codec has a counterpart, the codec's own call, on dense, sparse, runs, mixed and spread8k: build (array, `Uint32Array`, `addMany`, per-id `add`), `has`, the four combines returning and in place, the first operand's next write after a returning `or`, `xor` or `andNot`, `andCardinality`, `orCardinality`, `isSubset`, `isEqual`, `intersects`, `serialize`, `deserialize`, `runOptimize`, iteration, `toUint32Array`, `toArray`, `orMany` of 8 and 64, `clone` and a write after it, the first call of a fresh process (a pass records how many fresh processes each cold sample took, `environment.coldProcesses`, and how many it set aside as slept, `environment.coldSlept`: a full pass takes five a subject and each round's figure is their median, each process judged by the sleep rule against the median of its own sample's processes before that median is taken, and another run in place of one that slept; a smoke pass takes one; the first two committed passes were taken before the field existed, with one process a sample, and read as one, which the generated table says; the later passes record five), and `store.load(ref, { bitmap })` against the serialize and checked decode it makes. One subject per process, four per round (the package, the class, the class again as the A/A control, the codec), rotated orders, 31 rounds, the paired bench's load rule and sleep rule from `lib/paired-verdict.cjs`. A figure is the median of the class's time over the package's in the same round with its 95% interval; the control must be within 2% or the table marks the cell. The count cells: `andCardinality` and `orCardinality` against the package and against build-then-count (the codec's combine, then its size), and `isSubset` and `isEqual` (both answering true, a full scan) and `intersects` against the package, on a pair that meets at its first shared container and on a disjoint pair that is walked in full. Whether the count kernels ship is the count bench's decision (`count-kernels.cjs --gate` ends with `RESULT kept` or `RESULT derived`), read and never recomputed here: a pass records the route the build ran (`environment.countRoute`) and the decision it was taken under (`environment.countResult`), and the gate refuses a pass whose route is not that decision's. Every sleep and load rule is the paired bench's, applied to the load part as well. A pass is complete only when it holds every cell of the full run; a pass from `--only`, a part of the run or a smoke run is marked `partial`, is kept, and is never the pass the table or the stop rules are judged on (the gate exits 5 when the record holds passes and none is complete). Each run appends a pass, never replacing one. Wall-clock and machine-dependent: recorded, not asserted. Measured at five processes a cold sample: the four passes taken that way (passes 3 to 6) took 76 to 99 minutes each with the load rule on (the sixth retook 460 rounds set aside at a load of 6 or more); the earlier estimate of about 70 minutes was made for one process, and five adds about 1,500 process starts over 31 rounds. | `pnpm bench:bitmap-api` (builds first; `node --expose-gc`); `--steady`, `--cold`, `--load` run one part (a partial pass), `--only=<a>\|<b>` (a partial pass), `--gate` (exit 4 for a problem, 5 when no pass is complete); environment `BITMAP_API_RESULTS`, `BITMAP_API_ROUNDS` (at least 31), `BITMAP_API_RETAKES`, `BITMAP_API_ANY_LOAD=1`, `BITMAP_API_SMOKE=1` (a few rounds at a tiny scale into the scratch file `BITMAP_API_RESULTS` names; the gate refuses such a pass) | `bitmap-api-results.json`, every pass with every round of every cell | yes: `pnpm bench:bitmap-api:check` runs every cell once at a tiny scale from the built package and fails if the output is malformed or the subjects disagree; it loads no native package, and its `native` subject is the class itself under that name, so agreement with CRoaring is not what this mode shows; `tests/bench/bitmap-api-cells.test.ts` holds the cells to one answer on all three subjects |
| `calibrate-aws.cjs` | Against a **real** object store: load throughput (single-part and multipart), cold intersect latency, and what a single-bucket topology actually costs per request. It spends money — see [below](#real-cloud-calibration). | `pnpm calibrate:aws` | one evidence file per finished real run, `calibration/<runId>.json`; a real run that does not finish writes `calibration/<runId>.partial.json`, and a rehearsal `calibrate-aws-rehearsal.json`, both of which git ignores. `--suite large` writes the same three kinds of file for the [large suite](#the-large-suite), its evidence under `calibration/large/` and its rehearsal to `calibrate-aws-rehearsal-large.json`, and `--suite batch` the [batch suite](#the-batch-suite)'s, under `calibration/batch/` and to `calibrate-aws-rehearsal-batch.json`, and `--suite multi` the [multi suite](#the-multi-operand-suite)'s, under `calibration/multi/` and to `calibrate-aws-rehearsal-multi.json`, and `--suite billion` the [billion-id run](#the-billion-id-run)'s on S3, under `calibration/billion/` | its guards, via `tests/bench/calibrate-guards.test.ts`, and how it discards a sample that meets a transient fault, via `tests/bench/calibrate-samples.test.ts` |
| `calibrate-cloudshell.sh` | The same calibration, run from AWS CloudShell inside the region, against the **published** packages installed from npm; with `CR_CALIBRATE_CLEANUP=<runId>`, the removal of a dead run's bucket instead ([how](#cleaning-up-after-a-dead-session)); with `CR_CALIBRATE_CODEC=native` or `typescript`, against stores bundled from the clone's own sources with the store package's internal codec switch set to that codec ([how](#the-codec-comparison-in-region)). | `bash bench/calibrate-cloudshell.sh` | `~/<runId>.json` in CloudShell, which belongs in `calibration/`, or `~/<runId>.partial.json` for a run that did not finish; the large suite's land in `~/bench/calibration/large/` and belong in `calibration/large/`, and the batch suite's in `~/bench/calibration/batch/` and belong in `calibration/batch/`, and the multi suite's in `~/bench/calibration/multi/` and belong in `calibration/multi/` | no |
| `check-elasticache-prices.cjs` | Holds the estimator's on-demand catalogue, and the reserved prices `sizing.cjs` prices Redis with, to a downloaded AWS price list, node by node and on each node's full key. | `node bench/check-elasticache-prices.cjs <offer.json>`, by hand whenever the cited price list version moves | nothing: it exits non-zero, naming every node that disagrees | no: it needs the price list, a 2 MB download from AWS. CI tests its reader, `tests/bench/elasticache-prices.test.ts` |

## The native figures are a dated record

The repository's pull-request checks install no `roaring` package, so a figure of the native library in a results file
(`ts-codec-results.json`, `ts-codec-comparison-results.json`, `bitmap-api-results.json`, and the pages that quote them) is
a record of what the native library did on the machine and the day that file says, not something a pull request can
re-take. Every `--check` mode above is native-free: it checks that the TypeScript side runs and, for `ts-codec` and `materialize-many-counts`, that its cells or counts are the recorded ones. Agreement with CRoaring is the golden files' and the live check's, not the `--check` modes'. To take native
figures again, run the live check, which installs the pinned `roaring` in a throwaway folder, verifies its binary and runs
`ts-codec.cjs` against it (`node scripts/oracle/live-check.cjs`; [`scripts/oracle/README.md`](../scripts/oracle/README.md)
says what it downloads, how to run one bench against it, such as `bitmap-api.cjs --all` or `ts-codec-engine.cjs --all`,
through `scripts/oracle/use-roaring-from.cjs`, and every error). `encoding.cjs`, `load-input.cjs` and the
real-cloud calibration with `CR_CALIBRATE_CODEC=native` also load `roaring` when they measure, and are taken the same way: they reach it only through `scripts/oracle/native-roaring.cjs` (and the codec benches through `scripts/oracle/native-codec.ts`), which resolve it from the throwaway install and stop with this page's instructions where it is not there. No test, and no bench file but those, imports `roaring`; `tests/arch/no-roaring-import.test.ts` holds that.

## The results files, and what reads them

Each is committed and regenerated only by its harness. The last column says what checks each one — and where a
figure is published from it with no check behind it, the row says that too.

| file | written by | read by |
|---|---|---|
| `results.json` | `run.cjs` | `scripts/site-figures.cjs`, which checks the site's money figures against it |
| `range-counts.json` | `range-counts.cjs` | `sizing.cjs`, which prices a cold intersect at the range requests it holds for each deployment's chunks, and `pnpm bench:range-counts:check`. Counted from the engine, not measured on a cloud |
| `materialize-many-counts.json` | `materialize-many-counts.cjs` | `tests/docs/materialize-many-figures.test.ts`, which holds the guide's and the changelog's figures for a refresh-shaped batch to it. Counted from the library, not measured on a cloud |
| `combine-counts-results.json` | `combine-counts.cjs` | `tests/bench/combine-counts.test.ts`, which recomputes each figure's totals and the stop rule's verdict from the cells, and `pnpm bench:combine-counts:check`. Counted from the engine, not measured on a cloud |
| `expected-figures.json` | `expected-figures.cjs` | `scripts/site-figures.cjs`, which holds the pages to these figures and reads the file, so the tests and the site gate need no build, and `pnpm bench:expected-figures:check`. Expected, not measured |
| `bill-as-data-grows.svg`, `where-each-costs-less.svg` | `sizing.cjs` | `docs/guide/why-cloudbitmaps.md`, as images, for readers in the light theme. `pnpm bench:sizing:check` compares each with what `sizing.cjs` draws now, byte for byte, like the page's generated regions, so a chart cannot drift from the estimator |
| `bill-as-data-grows-dark.svg`, `where-each-costs-less-dark.svg` | `sizing.cjs` | the same page, through `<picture>`, for readers in the dark theme: the same charts in the dark palette, checked the same way |
| `crossover.svg` | `run.cjs` | `docs/benchmarks.md`, as an image. The site does **not** read this file: `run.cjs` writes the page's own chart, in the 3.0 design's markup (a framed plot of positioned lines and labels, drawn from the same estimator figures), between the `BENCH:CHART` markers of `site/benchmarks.html`, where the page's colour tokens resolve so the chart follows light and dark. `results.json` also records the standalone chart's axis ticks (`chartAxes`), the labels the page's full record lists for that diagram |
| `scale-results.json` | `scale.cjs` | `scripts/site-replay.cjs`, which holds the worked example on `site/architecture.html` (the stepper) to it, and `scale.cjs` itself: `pnpm bench:scale:render` renders the at-scale table in `docs/benchmarks.md` from it, and `pnpm bench:scale:check` fails in CI if that copy, footnote included (the commit, day and loads), is not what it renders, or if the memory table or heap band of `site/benchmarks.html` is not what the results give; `tests/bench/scale-check.test.ts` holds that check to failing |
| `ts-codec-results.json` | `ts-codec.cjs` | nothing: wall-clock, recorded, not asserted (`pnpm bench:ts-codec:check` runs the operations, not this file) |
| `ts-codec-paired-results.json` | `ts-codec-paired.cjs --all` | `tests/bench/ts-codec-paired-verdict.test.ts`, which recomputes every median, interval and verdict of every pass from its rounds by the rule the pass records, and applies the gate to every pass: a conclusive slower in any pass, a kept round that ended at a load of 6 or more, or a cell left open in the last pass without a note quoting its bound fails it. Wall-clock, recorded, not asserted. Passes 1 and 5 also hold an `import` block, which timed the module load and an esbuild bundle of the class from the flavor's separate `./bitmap` entry against the main entry; that entry has since been removed, so the cell no longer runs and the block is kept as the record of those passes |
| `count-kernels-results.json` | `count-kernels.cjs` | `node bench/count-kernels.cjs --gate`, which judges the last pass (it must be complete, or the record is invalid) by the median of the count against the build on `andCardinality` in each of the eight groups, and prints one family decision for `andCardinality`, `orCardinality`, `xorCardinality`, `andNotCardinality` and `intersects`: `RESULT kept`, `RESULT derived` or `RESULT invalid` (exit 0, 3 or 4). Every pass is kept; the `intersects`, `isSubset` and `isEqual` cells are recorded as information, not judged |
| `bitmap-api-decisions.json` | by hand: the date of the maintainer's decision, their words and the methods accepted although above 10 times native (the union of 64 dense bitmaps, `RoaringBitmap.orMany`, and the first `deserialize` in a fresh process, `RoaringBitmap.deserialize`, today) | `bitmap-api-table.cjs`: the generated text names each accepted method above the bar as shipping by that decision, keeps the "not shipped" sentence for any other, and `--check` refuses an accepted method that is not above the bar on the last complete pass; `tests/bench/bitmap-api-table.test.ts` fires each of those |
| `bitmap-api-results.json` | `bitmap-api.cjs --all` | `tests/bench/bitmap-api-table.test.ts`, which applies the gate to every pass (every stored figure recomputed from its rounds, the load rule, the round floor, the sleep rule, the cell inventory, the route against the count bench's decision) and holds the generated regions of the API reference and the codec page to the record (a figure, the commit, the Node version, the round count, the load line, the words "close to native" in every spelling on every public page, and every method above 10 times native, the cold rows included). Each of those checks is fired at a planted lying record or page. While it holds no complete pass the pages say the table is not measured |
| `ts-codec-comparison-results.json` | `ts-codec-engine.cjs --all` | `ts-codec-comparison.md`, written by hand from it: every figure there is labelled measured, derived or expected. `tests/bench/ts-codec-verdict.test.ts` recomputes every median, quartile and verdict in the file from the rounds beside it, and looks every figure of every table of the report, its module-load sentence and its per-kind memory differences up in it. Wall-clock, recorded, not asserted |
| `ts-codec-comparison.md` | by hand, from `ts-codec-comparison-results.json` and `ts-codec-results.json` | nothing: a record, dated 2026-10-22, of the comparison for the decision to switch codecs (the switch shipped in 0.24.0, 2026-10-23), every figure labelled measured, derived or expected, with the machine, the load and the commit; the rows it could not judge then are still open only where it says so (the in-region run on this codec has not been made) |
| `bitmap-api-table.cjs` | the "against native" regions of `docs/guide/api-reference.md` and `docs/guide/roaring-codec.md`, between `BITMAP_API:TABLE` markers, from `bitmap-api-results.json` (`pnpm bench:bitmap-api:table`; `--check` in CI; it reads the count bench's decision live, scans every public page for the phrase, and exits 5 when no pass is complete; the methods the maintainer accepted above 10 times native are read from `bitmap-api-decisions.json`) | `tests/bench/bitmap-api-table.test.ts` |
| `ts-codec-results-before.json` | `ts-codec.cjs` with `TS_CODEC_SRC_DIR` | nothing: the same bench run on the TypeScript codec of the parent branch (58fd21c2), the "before" column of the speed-up table |
| `soak-results.json` | `soak.cjs` | `scripts/site-figures.cjs`, against the combine count and external-memory creep `site/benchmarks.html` quotes |
| `event-loop-results.json` | `event-loop.cjs` | `event-loop.cjs --check`, against the guide's "What blocks the event loop, and where to run it" section and the figures quoted in `packages/core/src/core/cooperative.ts` and `packages/roaring/src/system-clock.ts` |
| `load-input-results.json` | `load-input.cjs` | `load-input.cjs --check`, against the figures in the loading guide's "How fast a bitmap loads" section |
| `resolution-heap-results.json` | `resolution-heap.cjs` | `sizing.cjs`, which publishes the range of its heap-to-counted multiples, and the Node version that measured them, in the `SIZING:RESOLUTIONS` region of `docs/guide/sizing.md`, and `pnpm bench:sizing:check`, which holds the page to it. Measured, not derived |
| `encoding-results.json` | `encoding.cjs` | `scripts/site-figures.cjs`, against the sizes `site/flavors/roaring.html` quotes |
| `billion-local-2026-12-06-eeaa7.json` | `billion.cjs --ids 1000000000 --rounds 20 --budget-min 150`, run 2026-12-06 | the benchmarks page's section "One billion ids per segment, local run `2026-12-06-eeaa7`": the record as the harness wrote it, never edited (integers of 10^11 or more are grouped strings, [`lib/billion-record.cjs`](lib/billion-record.cjs)) |
| `rss-gate-results.json` | `scripts/rss-gate.sh` | `scripts/site-figures.cjs` — the hard RSS ceiling on the benchmarks page |
| `calibration/` | `calibrate-aws.cjs`: one evidence file per real run, beside that run's report. The directory has [its own README](calibration/README.md), which lists every run; the large suite's runs live in `calibration/large/`, which has [one of its own](calibration/large/README.md), the batch suite's in `calibration/batch/` ([its README](calibration/batch/README.md)) the multi suite's in `calibration/multi/` ([its README](calibration/multi/README.md)) and the billion suite's in `calibration/billion/` ([its README](calibration/billion/README.md)); these gates read none of them | `tests/docs/calibration-reports.test.ts`, against each run's report and the benchmarks page's section on the latest run; `scripts/site-figures.cjs`, against the site's single-bucket figures |

A rehearsal writes `calibrate-aws-rehearsal.json` instead, which git ignores — it has the same shape as a real
run's file, so under an evidence name it would be one `git add` from being committed as the evidence.
Both write every fractional number to nine decimals: below a nanosecond for a time in milliseconds and a billionth of
a dollar for a cost. A ratio's binary tail runs to 17 digits, and one of exactly 12 is a run the leak scan refuses.
An id-range checksum is a whole number of any length, and a bare one of exactly 12 digits would be refused the same way, so
it is written as a string of digits grouped by `_` every three from the right (`"122_497_550_000"`, `"9_000"`, `"0"`),
whatever its size. A checksum is a `sum` field (the multi suite's workload) or the `hi` or `lo` of
`workload.shapes[i].expected` in a results object whose `suite` is `billion` (a shape's exact intersection); the writer
finds them by that place, not by the keys the holder has, so any other `hi` or `lo`, including a `{ count, hi, lo }` anywhere
else, is written as a plain number. `groupSum` writes a checksum and `parseSum`, in `lib/calibrate-guards.cjs`, is the only reader, refusing a JSON
number or any other form. A checksum that is not a whole number (none is written today) is written like any other
number. If the results still hold a standalone 12-digit run
anywhere, the file is written all the same, since the run has been paid for, and the run prints `calibrate: WARNING: the
results hold a standalone 12-digit run at <path>. The file is still written, but pnpm leak-scan will refuse it …`: such a
file cannot be committed as it is.

## How a pass records its tree, and where a bench keeps its temp files

A pass records `environment.tree`, whether the measured code was the commit's own. `lib/tree-state.cjs` decides it for
`ts-codec-paired.cjs`, `bitmap-api.cjs` and `count-kernels.cjs` from `git status` (tracked, staged and untracked files
alike), each with its own results file as the one exemption (`ts-codec-engine.cjs` records the same rule as its boolean
`treeClean`). Passes already committed keep what they recorded:

```
nothing differs from the commit                         -> clean
only the bench's own results file differs               -> clean   (a pass just written is not an edit of the code)
anything else differs: packages/, any other bench/ file,
the lockfile, an untracked file, a rename or a deletion -> dirty
git cannot say                                          -> unknown
```

A pass taken right after another, before the first is committed, is therefore still clean. A dirty pass also records
`environment.dirtyPaths` (every path that differs, the results file included, sorted, at most 20) and
`environment.dirtyTotal` (how many there are), so a stray file reads differently from a change to the code. A pass
taken before these fields existed has neither and stays valid; a gate refuses a dirty pass whose fields disagree
(unsorted or repeated paths, a total below the paths named, a list over the cap) and a clean pass that carries them.

Files git ignores do not count, `dist/` included: a rebuilt or hand-edited `dist/` reads clean. `bitmap-api.cjs`
imports the built `packages/roaring/dist`, which imports the built `packages/core/dist`; its `pnpm` script builds first,
but `node bench/bitmap-api.cjs` run by hand measures whatever `dist/` is there, under a clean tree. So a pass records
`environment.built`, one SHA-256 for each of those two folders beside `head` (`lib/built-digest.cjs`: the sorted lines
`<path> <SHA-256 of the file>` of every `.js`, `.mjs` and `.cjs` file under the folder, so a changed, added, removed or
renamed file changes it; declarations and source maps are left out), taken when the pass starts, and the run stops when
a folder is missing. The digest says which build a pass measured; it does not say that build came from `head`: a reader
who needs that builds `head` and compares. Passes 1 to 6 were committed before the field existed and stay valid as they
are; the gate (`pnpm bench:bitmap-api:table:check`, and `--gate`) refuses any later pass that lacks it or records it
malformed. `ts-codec-paired.cjs` and `count-kernels.cjs` bundle the sources themselves and are not affected;
`event-loop.cjs` and `load-input.cjs` import the built package too and record no digest.

The benches that make a temp folder (`ts-codec-paired.cjs`, `bitmap-api.cjs`, `count-kernels.cjs`,
`ts-codec-engine.cjs`, `soak.cjs`, `scale.cjs`) make it through `lib/work-folder.cjs`, which removes it however the
process ends: on a return, a thrown error, `process.exit`, SIGINT or SIGTERM (a signal can arrive while the bench is in
a synchronous call, where a JavaScript handler would not run) and a kill. A small detached sentinel holds a pipe from the
bench and removes the folders when the pipe closes; it covers the folders `BITMAP_API_WORKDIR` and `PAIRED_WORKDIR`
name, too: the `bitmap-api-XXXXXX` or `ts-codec-paired-XXXXXX` folder a bench makes inside them is removed, not the
folder named. If the sentinel cannot start or be reached (a stage that copied `bench/` without it), one line on stderr
names each folder that a kill would leave behind and the bench carries on. A missing script or a failed spawn is
reported when the folder is made, before any synchronous work; a later failure (a sentinel killed while the bench
runs) is reported when the bench next yields to the event loop. The sentinel is one idle node process beside the bench
(measured once on macOS (arm64): 37,552 KiB resident, about 37 MiB), inside the 384 MiB limit of
`scripts/rss-gate.sh`. Windows hides its console window; the signal tests prove
POSIX behaviour only, including a signal sent to the whole process group, as a terminal's Ctrl-C does.
`tests/bench/work-folder.test.ts` proves each way out and fails on a direct `mkdtemp` call in `bench/`;
`tests/bench/tree-state.test.ts` holds the dirt rule.

The committed records are held to it. Every pass of `ts-codec-paired-results.json` must say `tree: "clean"`, with no
exemption (`tests/bench/ts-codec-paired-verdict.test.ts`: a missing or empty record fails, and a failure names the
passes, numbered from 1, that are not clean), and the same holds for every pass of the api record
(`tests/bench/bitmap-api-table.test.ts`), except the two it lists by index because they were recorded dirty before a dirty
pass named its paths. A pass taken on a dirty tree is taken again on a clean one rather than listed.

## Real-cloud calibration

`calibrate-aws.cjs`'s default suite measures three things that need a real object store rather than local disk; its
[large suite](#the-large-suite) measures combines at larger sizes. The benchmarks page publishes the default suite's three:

1. **Load throughput** — ids/s and bytes/s into a bucket through `store.load()`, the whole write path, for
   objects that fit one PUT and objects large enough to upload multipart. **Paid** by the in-region run,
   [`2026-11-03-56b81`](calibration/2026-11-03-56b81.md), from AWS CloudShell in `us-east-1`, on the published `0.27.0`.
2. **Cold intersect latency** — wall-clock for a chunk-skipping `A ∩ B` that has to fetch from the object store.
   **Paid** by the same in-region run, [`2026-11-03-56b81`](calibration/2026-11-03-56b81.md).
3. **The single-bucket bill** — the registry pointer lives in the same bucket as the data, so resolving a
   generation costs an object GET and advancing one costs a conditional PUT. **Paid** by the same in-region run,
   [`2026-11-03-56b81`](calibration/2026-11-03-56b81.md). Every run, with its report, is listed in
   [`calibration/`](calibration/README.md). A request count, and so the bill for
   requests, does not depend on where the client is, with one exception: an intersect
   slower than the pointer refresh reads each pointer again. The harness's timed store turns the pointer refresh
   off (`cache.genTtlMs: 0`). Bytes read out of the region are billed as transfer, which the harness counts and
   does not price.

### The stages

A run is a sequence of stages. Each records the requests it made, by class and by kind of read, beside the bound the
projection gave it and the exact count the engine is expected to make when nothing races it, from the layout alone
(`lib/calibrate-stages.cjs` holds both). A stage that misses its expected count says so on the console and in the
file under `expectedMissed`, and the run carries on, because a count that differs is a finding.

| stage | what it does | requests it is expected to make |
|---|---|---|
| `load` | 20 single-part and 5 multipart (two-part) loads through `store.load()`, each recording its own requests | per segment's first load: 2 PUT-class and 3 GET; a multipart object swaps its PUT for a create, its parts and a complete |
| `intersect` | 40 cold intersects over the calibration layout (100 shared chunks packed at keys 0 to 99), each on a fresh store | 4 + 2r GET each: both pointers, both tails, and r chunk range requests from each operand, where r is what the engine makes of the layout, counted by running it over the in-memory backend (`lib/range-counts.cjs`) before anything is created |
| `spread` | 10 segments of the same overlap with the shared chunks spread uniformly over each segment's chunks from a fixed seed, and 40 cold intersects | the same 4 + 2r, with r counted for this layout, so a difference in latency is the layout's |
| `sweep` | segments sharing 1,000 chunks (10 intersects) and 2,000 (5), `CR_CALIBRATE_SWEEP` to change the list | 4 + 2r each, with r counted for each k |
| `warm` | the calibration pairs again on one store that trusts its pointers and holds every chunk it read; a priming pass first | the priming pass reads each segment once (a pointer, a tail, the shared chunks); a warm intersect makes none, **and a stage in which one does fails** |
| `pointReads` | three phases, each with its own count and the store it ran on: `count()` on 10 segments (a first read); `has()` of one id in every shared chunk of each, on the store `count()` resolved, each segment opened first (no chunk cached); and the same pairs once more, each on a fresh store (a first read); then the open-segment reads repeated warm | `count()` first read: a pointer, exactly 1; each segment opened by a `has()` that reads no chunk: one tail read; `has()` on an open segment: exactly one chunk read; `has()` first read: a pointer, a tail and a chunk, exactly 3; warm: none, which fails the stage if not. A cold phase that differs is recorded under `expectedMissed` and the run carries on |
| `andNot` | 10 calls of one calibration segment against 10 others, each on a fresh store | 2 + 2 x 10 + the chunk range requests the engine makes of the include operand and of each exclude where it overlaps it, counted by running the call over the in-memory backend |
| `counts` | up to 3 calls of `andNotCount` over the `andNot` stage's operands (one calibration segment against the same 10 others), each on a fresh store; on a release before `0.26.0`, which has no count verbs, it runs no call and records `runs: 0` | the `andNot` stage's requests, 2 + 2 x 10 + the ranges, counted by running `andNotCount` over the in-memory backend: it makes the stream's requests and reads fewer bytes (counted in memory at the default layout: 33 GET and 3,451,184 bytes against the stream's 33 GET and 4,431,568). Held to the same ids as the stream (a count that differs fails the stage and the run). Measured on S3 by [`2026-11-03-56b81`](calibration/2026-11-03-56b81.md): 33 GET and 3,455,937 bytes a call against the stream's 33 GET and 4,436,321, each 4,753 bytes above the in-memory count, the pointer reads it leaves out. At the default layout an intersect's count reads exactly the requests and bytes of its stream (6 GET, 627,488 bytes each, counted in memory), so the stage counts the `andNot` alone. Three calls, not ten: bounded as the `andNot` is, ten would take the default plan past the $0.05 ceiling |
| `steadyLoad` | 18 loads of one small segment (1,000 ids, different each generation) through `store.load()` at `keep: 12`, each recording its own requests by class (PUT, GET, HEAD, LIST, DELETE), its bytes and its time | by kind of load, S3's request shape: the first load 2 PUT-class + 3 GET; the loads up to generation 12, which collect nothing, 2 + 2; a load that deletes by name 2 + 5 and a delete (8 requests); the load at generation 16, which lists, 3 + 6 and a delete (10). Before it creates anything the harness runs the installed engine in memory to see whether its load reads the pointer after its collection's last delete, and records the answer as `measured.readsRowAfterCollect`; an engine that does not is held to one GET fewer for each load that collects, and so is evidence with no answer, written by a harness that held its loads to those counts. A load that differs fills `expectedMissed`. The stage runs last |

**Depth.** A count of requests does not say how many ran at once, so the meter also keeps the requests in flight, their
peak, and the sum of every request's own time (sent to answered; a request is timed to its headers, so a chunk is about
the whole request and the 256 KiB tail is without its body). Each cold intersect and each `andNot` call starts its peak
afresh and records `peakInFlight`, `meanInFlight` (the summed request time over the wall time) and `rounds`: its
requests times its wall time over the summed request time, which is how many it waited for one after another. The stage
record carries their medians as `medianPeakInFlight`, `medianMeanInFlight` and `medianRounds`, beside `modelRounds`, the
engine's model of 2 + the rounds a window that opens 4 ranges wide and widens to 32 takes over r ranges (`windowRounds`
in `lib/calibrate-stages.cjs`, stepped at an even latency from the engine's two constants), for a pointer, a tail and
the window. A peak of 64 is the full window, 32 range requests held ahead of each operand; rounds above the model with a
mean in flight well under that is a slow request holding the window. In flight counts requests the library issued, including any waiting for a free socket, so a mean or a peak above the
client's sockets (`maxSockets`, which the record carries: what the run's client held, read back from its agents, 128 by default, as the library's built client has) means requests queued, a wait the rounds model, which assumes no limit, does not count.
The run of 2026-11-03 held at most 11 requests in flight against 128 sockets, and its rounds sit above the model.

`andNot` reads every chunk of the segment it filters, as ranges, since any of them can survive, and each exclude only where it
overlaps, so what it costs scales with the include operand and not with the size of the exclude list.

### A sample that meets a transient fault is discarded, and run again

The workload's client makes one attempt per request and every timed store has its own retry off, so no retry's backoff
can sit inside a latency sample and every count stays exact. On its own, that would let one transient fault anywhere
in a run's requests (up to about 116,000 GET-class and 567 PUT-class at the default workload) fail the whole run, and a
partial run is not evidence. One in-region run failed on a single transient connection fault after about 86,300
requests; at that rate a run of this size would finish about a quarter of the time. So a **sample** that fails with a
transient fault is **discarded**, never retried inside ([`lib/calibrate-samples.cjs`](lib/calibrate-samples.cjs)):

- **What a sample is.** One cold intersect (in `intersect`, `spread` and `sweep`), the warm stage's priming pass, one
  cold point read (`count()` as a first read, `has()` on a store that has resolved the segment, `has()` as a first read), one `andNot`
  call and one `andNotCount` call. A warm read makes no request, so it cannot meet a fault, and one that does make a request fails its stage.
- **What a load is not.** A load is never discarded: a write that failed transiently may still have landed, its object
  or its pointer with only the answer lost, so the same load run again is a reload, which makes more requests than the
  first load the projection bounds. A load that meets a transient fault fails the run. The loads are
  about half a percent of a run's requests.
- **What counts as transient.** The library's `TransientError`, which the S3 driver raises for a throttle, a 5xx or a
  dropped or timed-out connection, or anything the installed SDK's own retry would have retried (its
  `isThrottlingError`, `isTransientError` and `isServerError`), anywhere in the error's causes. That takes in every
  5xx, 501 included, and a 403 refusing a skewed clock that the SDK has corrected, both of which the SDK retries
  itself. Never a wrong answer, another 403, a 404, an integrity failure, or the interrupt gate refusing a send.
- **Discarded whole, then run again from the start.** The failed attempt is abandoned. Its other requests still
  answer, since a cold intersect keeps its window of chunk reads in flight, so the harness waits until nothing is in
  flight and nothing new has been sent for a second, and counts all of it against the discard; a request still
  unanswered after 30 s fails the run. The wait watches a request until its headers arrive, not its body, so a body
  that stalls past the second lets the failed sample's next reads land in the sample run again; that sample then
  misses its expected count, and the run is refused as evidence rather than publishing a wrong figure. The sample then
  runs from the start, from a state the failed attempt left nothing cached in: a cold intersect, a first read, an
  `andNot` call and the priming pass on a store of their own, a first `count()` on its store after telling the store to
  forget that segment, and a `has()` on an open segment on the same store, which the failed chunk read left with the
  segment open and nothing cached. A test holds each re-run to the requests of the read it replaced.
- **Bounded.** At most three discards a run and two a stage. One more transient fault fails the run, with the fault
  under `error`.
- **Projected.** The projection allows three discarded samples, each at the bound of the costliest sample the run
  makes: at the default workload, a cold intersect sharing 2,000 chunks, 4,006 GET-class. The finished run holds each
  stage's kept samples to its bound and the discards together to that allowance.
- **Recorded.** Each stage's `discarded` lists its discards: which sample (`of`, `sample`), the error's `name`, the
  `cause` at the bottom of it, the transport `code` beneath it, the SDK's `attempts` and `httpStatus` where it has them,
  its message, how long the attempt ran, and the `requests` it made. Those requests are in the stage's `requests` and
  in the bill, since they were billed, and out of what the stage is held to: its expected count is checked against
  its requests less its discards'. The console says `DISCARDED` for each. The run records `discards`, its count and
  its bounds, and a stage a failure cut short under `discards.unfinished`. The run's `error` records a fault the same
  way: the SDK's HTTP handler gives a request error whose code is `ECONNRESET`, `EPIPE` or `ETIMEDOUT` one name, its
  timeout error's, and the code kept under the rename is what says which it was.
- **And the figures.** `lib/calibration-figures.cjs` treats a run with discards within the harness's bounds as
  evidence. Every latency and request-count figure comes from the samples each stage kept, held to its expected count
  exactly; the bill counts the discarded samples too, since they were billed. The run's report has to state how many
  it discarded (`N discarded samples`), and the count it states is held to the evidence. A run that met more faults
  than the bounds allow did not finish, and is refused like any partial run.

A rehearsal can show it: `CR_CALIBRATE_FAULT_GETS=1200,40000 pnpm calibrate:aws --rehearse` fails the 1,200th and the
40,000th GetObject the workload's client sends, once each, as a reset socket fails one, and `1200:denied` fails it as a
403 instead, which is not transient and fails the run. The harness refuses the variable in every other mode, and the
rehearsal's file lists each request it failed, and how, under `injectedFaults`. The integration lane runs the
harness through such a rehearsal on a small workload (`tests/integration/calibrate-rehearsal.test.ts`), so it needs
the packages built.

### It spends money, so it is hard to run by accident

| mode | what it does |
|---|---|
| `pnpm calibrate:aws` | **Projection only.** Prints the worst-case request count and dollar cost. Touches nothing, reads no credentials. It runs on a developer checkout where `pnpm install` and `pnpm build` are done; a fresh CloudShell clone has no packages installed, and there it fails with `Cannot find package '@cloudbitmaps/tools'`, so there read the projection a run prints before it creates anything (it refuses above `CR_CALIBRATE_MAX_USD` first). |
| `pnpm calibrate:aws --rehearse` | The workload, the metering, teardown and signal handling, against the MinIO in `docker-compose.yml` (`docker compose up -d minio`). Free — and so none of the money guards run. `CR_CALIBRATE_FAULT_GETS` fails the GetObject requests it lists once each, to rehearse a discard. |
| `pnpm calibrate:aws --run` | The real thing. Refuses unless the region, a spend ceiling and a typed confirmation are each set. |
| `pnpm calibrate:aws [--rehearse] --cleanup <runId>` | Removes a run's bucket after a kill that nothing could catch. It needs the AWS SDK, so on a developer checkout; **from CloudShell use `CR_CALIBRATE_CLEANUP=<runId> bash bench/calibrate-cloudshell.sh`** ([how](#cleaning-up-after-a-dead-session)). A bucket the batch suite made needs `pnpm calibrate:aws [--rehearse] --suite batch --cleanup <runId>`, since without the suite its limits (3 delete passes, 10 listing pages) cannot reach the bucket's versions. It checks the account pin as a run does, and refuses a bucket holding anything the harness did not write. |

A real run needs, separately:

```
CR_CALIBRATE_REGION=us-east-1          # never guessed, and us-east-1 only: the one region it has prices for
CR_CALIBRATE_MAX_USD=0.05              # checked before the run AND during it
CR_CALIBRATE_CONFIRM=yes-spend-money   # a typo must not spend money
CR_CALIBRATE_EXPECT_ACCOUNT=<12 digits> # optional: refuses to run in any other account
```

It then prints the account — **last four digits only**, enough to recognise, not enough to be worth pasting — and
waits ten seconds so you can Ctrl-C before anything is created. The default workload's projection, which is an upper
bound, is $0.0493 with every discard it allows (116,049 GET-class and 567 PUT-class requests, the count stage's three calls included), under a ceiling of five cents; `pnpm
calibrate:aws` prints each stage's bound, the allowance for discards and the total before anything is created.

### The guards

Most live in [`lib/calibrate-guards.cjs`](lib/calibrate-guards.cjs) as pure functions, each with a test that
plants the bug it exists for and fails unless the guard stops it; teardown's pass and page bounds are held by their
constants and the source text:

- **The spend ceiling is validated before it is compared.** `Number('abc')` is `NaN`, and every comparison
  against `NaN` is false — so a malformed ceiling, compared as it comes, silently *removes* the bound.
- **An explicit `0` means zero.** A helper that maps a falsy size to the default hands someone shrinking a run the
  full workload.
- **Only a clean 404 means "the bucket does not exist".** `HeadBucket` answers **403** for a bucket you own but
  cannot list, and in `us-east-1` `CreateBucket` on a bucket you already own returns **200 OK** — so reading 403
  as absent would run the workload inside a real bucket of yours and then delete it on teardown.
- **The projection covers every stage, and every run checks each one.** One table (`STAGES`) names the stages and one
  function bounds each, and a test fails when the harness runs a stage the table does not name, or the table names one
  the harness never runs, so a stage cannot spend money the ceiling never saw. The finished run is held to each
  stage's bound as well as to the total, so a stage that overspent is named. It counts both operands of an intersect, and
  its retry bound must match the publish loop in `packages/core/src/core/publish.ts`: a test reads the loop's number out of the source and
  fails if they differ, because a retyped number can be wrong. A load, `store.load()` of a new segment, checks that its
  generation number is free and lists nothing when it is, since it has nothing to collect (up to twice when the check
  finds the number taken, to number past the object and to collect, and once more it writes the row to record the window
  it kept; on S3 a listing and that write bill at the PUT rate), and reads
  the pointer twice with nothing racing it, up to six when the check finds the number taken, twice more for each publish
  attempt it loses, and fifteen times at most (fourteen at the default `keep` over two strays, fifteen at `keep: 0`, which
  deletes both): sixteen GET-class requests with the check, the bound the projection uses. A test drives each count through the real registry code, so a projection allowing one
  read per attempt fails it. The workload's client makes one attempt per request, and every attempt teardown's client
  may make is allowed for, so no SDK retry can fall outside it either. A sample discarded after a transient fault was
  billed too, so the projection allows every discard a run may make, at the costliest sample's bound, and a plan that
  names no bound on discards is refused rather than projected without them. After teardown, the run compares what it
  actually issued against what it projected, each stage's kept samples against its bound and its discards against the
  allowance, and flags itself if it went over.
- **A segment is loaded once.** The projection bounds a segment's first load. A reload of a row with a summary
  opens nothing and makes at most six GET-class requests under four lost races, and at most eight when it collects, inside that bound;
  one of a row with none that also lists to collect also opens the current generation's index, and makes at most eleven. The harness claims each name before it loads (`firstLoads`) and
  refuses a repeat before sending anything. The steady-load stage claims its one segment for its first load and loads it
  again through the same helper, each later load bounded as a load is.
- **The steady-load stage needs an engine that collects by name.** At `keep: 12` a load collects by name, and an
  engine that lists on every load makes other requests, so a run on it would spend its bill and then fail its own
  evidence. Before anything is created the harness loads 17 generations over the in-memory backend
  (`collectsByName`, `lib/range-counts.cjs`) and refuses, exit code 2, an installed library that does not delete by name
  once the window is full, list on the 16th generation and nothing else. The check reads what the engine does, not its
  version string, so a rehearsal of this checkout passes before the release is cut.
- **A warm read that makes a request fails the stage.** Its count is not recorded and compared afterwards: the stage
  throws, the run keeps what it had finished and exits non-zero. Each warm store trusts its pointer for an hour and
  holds more chunks than the default cache, so the zero depends on neither the clock nor the cache size.
- **Evidence is write-once.** A real run's results go to a file named by its run id, and the harness refuses —
  before it reads any credentials, and before it even loads the library — to overwrite one that exists: a second
  run under a published run's id would replace the file its figures are checked against. The id is checked before
  anything uses it, because it names the bucket and the file: a real date, then a label, with none of the suffixes
  S3 keeps for its own kinds of bucket. Nothing is replaced at the end either: a run whose file appeared while it
  ran, or a retry whose partial name is taken, writes `<runId>.<start>.partial.json` beside it and says so.
- **The workload fits one teardown listing.** Teardown lists 1,000 object versions a pass and each segment leaves
  two, so a run loads at most 500 segments, counting every stage's. A run of 1,510 segments would leave 20 versions behind after three passes.
- **Teardown empties only a bucket the harness made.** It aborts every upload and deletes every version of every key
  it lists, and `--cleanup` points it at a bucket by name. So before it touches anything it lists every upload and
  every page of versions, up to ten pages, and refuses and reports a bucket holding any key outside `calib/`, the
  store's prefix, rather than empty it. `--cleanup` checks `CR_CALIBRATE_EXPECT_ACCOUNT` as a run does.
- **Teardown cannot hang.** Its requests time out, 5 s to connect and 30 s to answer, and are retried; the SDK waits
  for ever by default. The workload's requests have no timeout, since a timed request must not be cut short: its
  client sets none, and its store is built with `readTimeoutMs: 0`, stated rather than left to the S3 package's
  default, so a change of that default cannot add one.
- **It runs only where it has prices.** Every run is priced at `us-east-1`'s rates, so a run anywhere else would
  record the wrong bill and check its ceiling against the wrong one. It is refused until a pricing profile for that
  region exists.
- **Error text is redacted.** AWS puts the caller's ARN, account id and all, in an AccessDenied message, so ARNs are
  removed and account ids masked in everything the harness prints and records.
- **Only `NoSuchBucket` means teardown has nothing left to remove.** An abort retried after its first answer was
  lost gets back a 404 `NoSuchUpload`, so a teardown that read *any* 404 as "already gone" would skip deleting the
  objects and the bucket, and report nothing. An abort that finds its upload gone is simply done, and only S3's own
  `NoSuchBucket` counts as removed.
- **Teardown's delete passes are bounded.** `DeleteObjects` reports a key it could not delete inside a 200, where no
  retry sees it, so a key that can never be deleted would keep an unbounded listing loop running — and billing.
  After three passes, what is left is reported as a leftover, and the projection covers every listing those passes
  make.

**Ctrl-C stops the work, then tears down.** A signal handler replaces Node's default exit, so a handler that only
logs leaves the workload running. This one first stops the workload's client, so every later request fails before it
is sent, and waits up to 30 s for the requests already sent to answer (`interruptGate` and `stopThenTearDown`, in
[`lib/calibrate-process.cjs`](lib/calibrate-process.cjs)). Only then does it tear down: a teardown that lists the
bucket while loads are still writing leaves the bucket behind, because a PUT that lands after the listing is not in
it. Waiting also lets a `CreateBucket` still in flight land before teardown looks for the bucket; if a request is
still unanswered after 30 s, teardown goes ahead, and a bucket it then cannot find is reported as one that may yet
appear, with the cleanup line (`--cleanup`, or the script's cleanup mode when the script started the harness). The handler writes the results, every phase it had finished and the cost, marked
`interrupted`, with anything teardown left under `leftovers`, and a request that failed meanwhile under `error`. It
exits 130, unless the workload had finished and only teardown was left, when the run keeps its own exit code. A
second signal warns instead of killing the process mid-delete. The handler is armed before the bucket is created, so
an interrupt during creation tears down too, and a signal during `--cleanup` waits for the cleanup it interrupts.

A hang-up (a closed terminal, a dropped session) is handled the same way, with one more step. Node opens its
stdout and stderr on first use, and on macOS opening one on a terminal that has hung up never returns. A handler
whose first line of output is stderr's first use blocks there, before any teardown, so the harness opens both
streams at startup and writes nothing more to a terminal once it hangs up. Output to a pipe or a file carries on,
since a log still has a reader. The harness stops on a hang-up by design, `nohup` included, so to keep a run going
after the terminal closes, run it inside `tmux` or `screen`. A supervisor that sends SIGKILL soon after SIGTERM, as
`docker stop` does after 10 s, can kill it during the 30 s wait; give it longer, or run the cleanup afterwards (`--cleanup` on a checkout, [the script's cleanup mode](#cleaning-up-after-a-dead-session) in CloudShell).

The gate is tested against a local server that answers slowly, the stop-drain-teardown order with stand-ins, the
hang-up on a real pseudo-terminal that is then closed, and the whole path by interrupting rehearsals. Each ended with the bucket gone and the results written: eleven interrupted during the loads, three during the intersects, four by closing the terminal, and a cleanup interrupted mid-delete, which finished and exited 130. A cleanup was also pointed at a bucket holding someone else's upload, and at one whose foreign key sat on a second page of 1,002 objects; each was refused with nothing touched.

### Cleaning up after a dead session

A SIGKILL, an out-of-memory kill or a session that ends gives the harness no chance to tear down, and the bucket
`cloudbitmaps-calib-<runId>` stays. `node bench/calibrate-aws.cjs --cleanup <runId>` removes it, but it needs the AWS SDK,
which a fresh CloudShell clone does not have: the run installed it into a scratch folder, and CloudShell's `/tmp` does not
survive the session. So in CloudShell the cleanup is a mode of the script, which installs what a run installs, into a new
scratch folder, and runs the harness's `--cleanup` there. Run it in AWS CloudShell, from the clone, in the region the run used:

```
cd ~/cloudbitmaps
CR_CALIBRATE_CLEANUP=<runId> bash bench/calibrate-cloudshell.sh
CR_CALIBRATE_CLEANUP=<runId> CR_CALIBRATE_SUITE=batch bash bench/calibrate-cloudshell.sh
```

The second is for a bucket the batch suite made: without the suite, the cleanup's limits (3 delete passes, 10 listing pages)
cannot reach its versions. The script then runs `node bench/calibrate-aws.cjs --suite batch --cleanup <runId>`. Any suite
named in `CR_CALIBRATE_SUITE` is passed the same way. The harness's own LEFTOVERS line, and the line it prints on a second
signal, name this command when it ran from the script, and name `--cleanup` when it ran from a developer checkout. The
`<runId>` is on the run's first lines of output (`~/calibrate-*.log` if it was piped through `tee`).

- **It is the one command that touches real AWS without a spend phrase** (a rehearsal needs none either, but it touches no
  cloud account). It needs no spend phrase and no ceiling. It makes a few requests (a listing, deletes, the bucket's removal), runs no
  workload and can delete only the bucket named for that run; the harness refuses a bucket holding any key it did not write.
  The harness's own `--cleanup` asks for neither, and a recovery that wants a phrase typed first is a recovery that waits.
  `CR_CALIBRATE_CONFIRM` and `CR_CALIBRATE_MAX_USD`, if set, are not read.
- **It checks `CR_CALIBRATE_EXPECT_ACCOUNT` and the region as a run does.** The shell must export `AWS_REGION` (CloudShell
  does), and a `CR_CALIBRATE_REGION` must be that region: a bucket is removed in the region the shell sits in.
- **It runs the harness as the same kind of job.** A Ctrl-C, a closed tab or a `kill` reaches the harness once, and the
  script waits for it, so a cleanup interrupted mid-delete finishes and reports what it left, as `--cleanup` does.
- **It refuses before it installs anything, with exit status 2:**

| what you did | what you see |
|---|---|
| gave an id that cannot name a bucket, or set `CR_CALIBRATE_CLEANUP` to nothing (the harness's rule: 1 to 44 lowercase letters, digits, dots and hyphens, ending with a letter or digit, not starting with two hyphens, no two dots together, none of the suffixes S3 keeps) | `cloudshell: CR_CALIBRATE_CLEANUP is "<id>", which cannot name a calibration bucket: ...` |
| also set `CR_CALIBRATE_CODEC`, `CR_CALIBRATE_RUN_ID` or `CR_CALIBRATE_MAX_SOCKETS`, which belong to a run | `cloudshell: <name> is set, but CR_CALIBRATE_CLEANUP removes a bucket and runs nothing; unset <name>, or unset CR_CALIBRATE_CLEANUP to run` |
| also set `CR_CALIBRATE_REHEARSE=1`, which targets local MinIO | `cloudshell: CR_CALIBRATE_REHEARSE=1 targets local MinIO, and CR_CALIBRATE_CLEANUP removes a bucket in this region; ...` (a rehearsal's bucket is removed from a checkout: `node bench/calibrate-aws.cjs --rehearse --cleanup <runId>`) |
| set a `CR_CALIBRATE_CODEC` that is not `native` or `typescript` (refused before the conflict above, by the codec's own check) | `cloudshell: CR_CALIBRATE_CODEC must be native or typescript, or unset, not "<value>"` |
| set a `CR_CALIBRATE_SUITE` that is not a suite | `cloudshell: CR_CALIBRATE_SUITE must be default, large, batch, multi or billion, not "<value>"` |
| set a `CR_CALIBRATE_REHEARSE` that is not unset, empty, `0` or `1` | `cloudshell: CR_CALIBRATE_REHEARSE must be 1 or unset, not "<value>"` |
| ran it in a shell with no `AWS_REGION`, or a `CR_CALIBRATE_REGION` that is not the shell's | `cloudshell: this script is for CloudShell, which exports AWS_REGION; it is not set here` or `cloudshell: this shell runs in <region>; open CloudShell in <region>` |

After the install, the harness's own refusals apply and are printed as it prints them: a bucket holding a key it did not
write (nothing is touched), a mismatched account, or credentials that cannot be verified. A `CR_CALIBRATE_CLEANUP` that is set
but empty is refused, not read as unset: a variable that came out empty after a dead session must not start a run. Unset it
to run. `CR_CALIBRATE_PACKAGE_VERSION`
works as it does for a run, since the install is the one a run makes.
The script's id rule is a second copy of the harness's (its `--cleanup` argument check, then `checkCleanupId`), so that a typo
is refused before the install, and it matches letters as ASCII whatever the shell's locale;
`tests/bench/calibrate-cloudshell-cleanup.test.ts` runs a table of ids through both and holds them equal, and holds each
message in the table above to what the script prints.

### What a run records, so its numbers cannot be misread

- **How far away the client was.** Ten trivial requests give a round-trip floor, recorded raw and labelled
  `in-region` below 30 ms or `REMOTE — latency below is network-dominated` above it (a rehearsal says `local
  container`). From outside the region, latency measures the internet. The line keeps another continent out, not
  a neighbouring region, so the raw floor is kept for a reader who wants a stricter one.
- **Every attempt, and only one per request.** The meter counts each attempt the SDK makes, retries included.
  The workload's client is pinned to a single attempt, and the timed intersects run with the store's own read
  retry off — so the request count is exact, and no retry's backoff hides inside a latency sample. A sample that
  meets a transient fault is not retried either: it is discarded whole and run again
  ([above](#a-sample-that-meets-a-transient-fault-is-discarded-and-run-again)), and a fault past the bound, or in a
  load, fails the run, keeping every phase it had finished. The latency figures are therefore from fault-free
  samples: on that path they match what a consumer with default settings sees, whose worst case adds up to three SDK
  attempts for each of the store's four, with backoff. Teardown and `--cleanup` keep the SDK's retries, on a second
  client metered into the same bill: a transient failure there would otherwise leave the bucket behind.
- **Cold reads only, and a count the network cannot move.** Each intersect gets a fresh store, so no cache can
  answer it, and the store's timed pointer refresh is off (`cache.genTtlMs: 0`). On the default 2 s refresh, an
  intersect slower than that reads each pointer again, which adds GETs to the 6 an intersect of this shape makes,
  so a count taken on the default would describe the network. A test drives the real engine on a slow clock to prove each pointer is read once.
- **Exact content.** Every pair of segments shares a planned set of ids, so each intersect must return precisely
  that set — the count *and* the sum — or the run refuses to report a latency.
- **The published shape.** 500,000-id segments spanning ~2,000 chunks with 100 shared, so the run tests the "100
  of 2,000 chunks" claim itself; plus dense segments of ~12 MiB so multipart is actually exercised.
- **Each stage's own requests, and each load's.** A load makes pointer reads that the meter files with an intersect's,
  so a run's totals cannot be divided between stages afterwards. Every stage records its requests as it makes them,
  every load records its own, and `lib/calibration-figures.cjs` prices each load from its record and refuses a file
  whose stages do not add up to what was billed. It also refuses a file for what the run reports as wrong itself:
  anything teardown left behind, a missed expected count, a stage whose requests are not the ones it expected, and a
  shell that ran in another region than the bucket's. Latency is labelled in-region only when the floor is under the
  line and the shell's region is the bucket's.
- **Chunk reads and the tail read, separately.** Measured request by request, a cold intersect reads exactly 100
  chunks per operand (about 516 bytes each) plus one 256 KiB read from the end of each object, which fetches the
  footer and index in a single round trip. They are reported apart: the chunk count is the proportional part and
  the tail read is a fixed cost per operand, and a single "fraction fetched" would describe neither.
- **The SDK that sent the requests.** `measured.sdk` holds the versions of `@aws-sdk/client-s3` and of the HTTP handler
  under it, read from what is installed (a CloudShell run installs the latest and deletes the scratch directory once the
  results are copied out), with `maxSockets`, the socket limit the workload's client had, read back from its agents after
  the run, and `maxSocketsSource`, which says where it came from. The harness gives that client 128, the limit the library
  gives the client it builds (`CR_CALIBRATE_MAX_SOCKETS` overrides it: a positive integer of at most 1024; the run is refused before anything is created if the handler does not take the limit), by setting `maxSockets` on the
  SDK handler's own agents and changing nothing else about it; teardown's client keeps the SDK's default of 50. A value that
  could not be read back is `null`. Runs before the harness set it (up to run `2026-10-04-73668`) record 50, the SDK's default, as they
  ran with. The limit bounds how many requests can really be in flight: an `andNot` widens its window from 8 keys to 32 and fetches every exclude of a key in the same round as its include, so
  on its first shared keys it can want more than the limit, and its latency is read against that.
- **What it measured.** The package version, the harness commit (marked `-dirty` when the harness had uncommitted
  edits, since the commit alone would name a harness that did not run), the Node version, and how the timed stores
  were built.

### Running it in the region

```
# in AWS CloudShell, in the region being measured
test -d ~/cloudbitmaps || git clone https://github.com/cloudbitmaps/cloudbitmaps ~/cloudbitmaps
cd ~/cloudbitmaps && git checkout main && git pull --ff-only
CR_CALIBRATE_CONFIRM=yes-spend-money CR_CALIBRATE_MAX_USD=0.05 bash bench/calibrate-cloudshell.sh 2>&1 | tee -a ~/calibrate-default-$(date -u +%Y%m%dT%H%M%SZ).log
```

From CloudShell, in practice:

- **CloudShell keeps the home directory between sessions**, so the first two commands reuse a clone an earlier session left
  and bring it up to `main`; a bare `git clone` there stops at "already exists", and a run started from the home
  directory finds no script.

- **Pipe the script through `tee` into the home directory**, as above, so a session that ends keeps the log. Give each run its own log name (the stamp above does), or use `tee -a`, so a second run does not overwrite the first's log; for a large run, the command is in [the large suite](#the-large-suite). Once the harness has stopped, the script ignores a `tee` that has gone away, so the copy-out of the evidence completes.
- **A run's evidence lands in the home directory even when the session ends after the run**, because the script copies it out on every exit. Before running again, list `~/*.json` and `~/bench/calibration/large/` to see what an earlier run left. A finished run is `<runId>.json` and one that stopped early is `<runId>.partial.json`; a name that was already taken gets the new copy beside it, stamped (`<runId>.<UTC stamp>.json`, or `<runId>.<UTC stamp>.partial.json`); a rehearsal writes `calibrate-aws-rehearsal.json` (or `calibrate-aws-rehearsal-large.json`), never a run's name. The large suite's files are under `~/bench/calibration/large/`.
- **Copy a large-suite file to the home directory before downloading it.** On the runs of 2026-10-30, CloudShell's "Download file" refused the nested path, and a copy worked: `cp ~/bench/calibration/large/<runId>.json ~/large-<runId>.json`, then download that, or `cat` it; it is committed as `calibration/large/<runId>.json`, without the `large-` prefix. The script prints this command for a large-suite file; this is what was seen on those runs, not a standing fact about CloudShell.
- **Keep the session alive.** CloudShell ends a session after a period with no keyboard or pointer input; AWS documents the length, and it is not measured here, so treat keeping the session active as a precaution. The harness is quick: the nine in-region runs committed by 2026-10-30 took 2.4 to 5.8 minutes by the harness's own `elapsedMs` (measured: the smallest is 141,115 and the largest 345,687, over the runs in `calibration/` and `calibration/large/` made from `us-east-1`), which leaves out the install the script does first.

The workload's client has 128 sockets, as the library's built client does; `CR_CALIBRATE_MAX_SOCKETS=<n>` sets another
limit, and the script echoes the one asked for before it installs anything.

Before it installs anything the script refuses three things: a `CR_CALIBRATE_REHEARSE` that is not unset, empty, `0` or
`1` (any other value would take the run that spends money); a shell with no `AWS_REGION`, which CloudShell exports; and
a `CR_CALIBRATE_REGION` that is not that region, since a floor under 30 ms cannot tell a neighbouring region from this
one. The shell's region is recorded with the results as `network.clientRegion`. The release measured is the one this
clone's `packages/roaring/package.json` names, which its expected counts were written for;
`CR_CALIBRATE_PACKAGE_VERSION` overrides it, and the script prints the version before it installs. Run it from a clone
of the release you are measuring: the steady-load stage is held to the counts of an engine that collects by name, and
the harness refuses an installed library that does not, before it creates anything.

The script installs Node 22 if CloudShell's is older, installs the **published** `@cloudbitmaps/roaring` and
`@cloudbitmaps/s3` into a scratch directory, with `@cloudbitmaps/tools` of the same release for the prices the run is
billed at, and runs the harness against those — so the figures describe what a consumer installs, not a build of this
checkout. A finished run's results land in `~/<runId>.json`, and an
interrupted one's in `~/<runId>.partial.json`, which is not evidence; the large suite's land under
`~/bench/calibration/large/` instead, and the batch suite's under `~/bench/calibration/batch/`. A name already taken in `~` is left alone,
and this run's copy goes beside it with a timestamp, still a `.partial.json` if it was one. The script runs the
harness as a job of its own and passes on every signal that would stop it: a Ctrl-C, a closed CloudShell tab or a
`kill` reaches the harness exactly once, and the results are copied out only after it has stopped, with SIGPIPE
from a reader that has gone, such as a `tee`, ignored while they are. Were the harness run in the foreground, a
SIGTERM or a hang-up would stop the script at once, delete the scratch directory under the harness mid-teardown and
copy nothing, and a SIGTERM to the script alone would never reach the harness at all. A job of its own may write to
the terminal only while `tostop` is off, as it is by default, so a terminal with it set is refused before anything is installed. Commit a finished run's file as
`bench/calibration/<runId>.json` (a large-suite run's as `bench/calibration/large/<runId>.json`), with its report — [`calibration/`](calibration/README.md) says how. `CR_CALIBRATE_REHEARSE=1` runs the same install path against local MinIO, to test the script; its
results land in `~/calibrate-aws-rehearsal.json`.

### The large suite

`--suite large` (or `CR_CALIBRATE_SUITE=large`; `CR_CALIBRATE_SUITE` is `default` or `large`, and a run that names two
different suites is refused) measures combines on operands of about a million, five million and ten million ids, which
the default suite's layout cannot hold. It is a suite of its own: its own table of stages, its own bound, its own exact
expected counts and its own evidence directory, so the default suite's stages, projection, evidence and report gates are
the same whether or not this suite has ever run. The default suite's workload settings (`CR_CALIBRATE_SEGMENTS`,
`CR_CALIBRATE_READS` and the rest) are refused under it by name, since a run that ignored one would measure something
other than the setting says.

**The shapes.** Two operand segments a size, each of about 1,500 chunks, 20 % of their ids shared, laid out by
`planLayout` at the stride that gives that many chunks: `floor(1500 x 65536 / n)`, which is 98, 19 and 9.

| ids an operand | chunks | shared chunks | an operand's object | parts at 8 MiB |
|---|---|---|---|---|
| 1,000,000 | 1,497 | 300 | 2.04 MB, array containers | one PUT |
| 5,000,000 | 1,450 | 290 | 10.04 MB, array containers | 2 |
| 10,000,000 | 1,374 | 275 | 11.29 MB, bitset containers | 2 |

The object sizes are what the engine writes for those ids (counted in memory before anything is created), and the parts
follow from them. No container is a run, so a run-heavy operand is not measured.

**The stages**, in run order, each size in turn. `R` is `CR_CALIBRATE_LARGE_READS` (default 40, the published run's
count) and `I` is `CR_CALIBRATE_LARGE_INTOS` (default 5).

| stage | what it does | requests it is expected to make |
|---|---|---|
| `largeLoad` | the 6 operand segments through `store.load()` | a first load each, as the default suite's `load` stage: a multipart object swaps its PUT for a create, its parts and a complete |
| `largeIntersect` | `R` uncached intersects of the two operands, each on a fresh store | a pointer and a tail an operand and the ranges of the shared chunks: 6, 8 and 10 GET |
| `largeUnion` | `R` uncached unions | the ranges of every chunk of both operands: 8, 24 and 26 GET |
| `largeAndNot` | `R` uncached `andNot`s, one segment against one | the include's every chunk and the exclude's shared ones: 7, 16 and 18 GET |
| `largeCount` | `R` uncached calls of each of `intersectCount`, `unionCount` and `andNotCount` on the operand pairs the three stages above read, each on a fresh store; per verb and size it records the median requests by kind of read and bytes a call, the latency percentiles and the count it returned, which must be the size of the combine the matching stream stage read and the size the engine counted in memory. Measured on S3 by [`2026-11-03-fbbb8`](calibration/large/2026-11-03-fbbb8.json); on a release before `0.26.0`, which has no count verbs, the suite refuses to start (the in-memory count verbs run before anything is created, so a release without them fails before any spend; a pre-release such as `0.26.0-rc.1` passes the version check as its core `0.26.0`) | a pointer and a tail an operand and the ranges of the chunks the count reads: 6, 8 and 10 GET at each size, for each of the three (counted in memory, `lib/large-counts.cjs`) |
| `largeInto` | `I` calls each of `intersectInto`, `unionInto` and `andNotInto`, on a fresh store, onto a destination segment of its own per verb | the read's GETs and the destination's load: the first call a first load, the repeats loads of a segment that has a generation, which make one request fewer. The output's parts follow its size: a union of 3.67, 18.07 and 20.32 MB is one PUT, then 3 parts; an `andNot` of 1.63, 8.03 and 9.03 MB is one PUT, one PUT, then 2 parts |

Each read is drained a chunk at a time (`batches()`), with every id counted and summed: it must be exactly the ids the
layout says. The default suite's reads are drained one id at a time (`for await`), so **the large suite's latencies are
not comparable with the default suite's**: they time a different way of consuming a stream, as well as other operands.
An `*Into` call must publish exactly the cardinality the layout says.

**Counted, not restated.** The expected counts are what the real engine makes of these layouts, counted over the
in-memory backend before anything is created (`lib/large-counts.cjs`), as the default suite counts its ranges. Each stage
is held to its exact count in both classes, PUT-class and GET-class, and a stage that differs is recorded under
`expectedMissed`. A rehearsal against MinIO runs the same loads and reads through the S3 driver, so a wrong table fails
it. At the default plan the stages are expected to make 169 PUT-class and 8,532 GET-class requests: $0.0043 at
`us-east-1` on-demand prices, with the bucket's own requests left out (**derived** from the counts). The suite's first two runs on S3, [`2026-10-07-88cd3`](calibration/large/2026-10-07-88cd3.json) and [`2026-10-30-5a2f4`](calibration/large/2026-10-30-5a2f4.json), predate the count stage: each made the other stages' 169 PUT-class and 5,652 GET-class requests exactly, and an evidence file without `largeCount` is still valid evidence. The third, [`2026-11-03-fbbb8`](calibration/large/2026-11-03-fbbb8.json), has it: it made the 169 and 5,652 and the count stage's 2,880 more GET-class requests exactly (173 PUT-class and 8,543 GET-class with the bucket's own).

**The bound.** The ceiling is checked against the most the suite can request, which for a cold read is the pointer, the
tail and one more request an operand, and the range requests of the chunks it needs. A range is bounded by bytes, not
by chunks: two neighbouring range requests either have more than the gap between them, or would together span more than
the read cap, and a chunk is far smaller than the difference, so a read of an object of `B` bytes makes at most
`ceil(B / 256 KiB) + 1` range requests, 9, 40 and 45 for the three operands. Bounding by chunks would put the same plan
at more than twenty times the byte bound, and over the ceiling. The two constants are literal copies in
`lib/calibrate-large-stages.cjs` (neither is exported from a package, and none becomes one), each held by a test to its
source, and by the harness, before it creates anything, to the installed packages' own text (a CloudShell run measures the
published packages, which another release's constants could differ in, and is refused if they do); a property test holds the engine to the cap over random selective layouts and over layouts built to approach it,
and fails against a cap of half its size. A load's bound is the default suite's, with the parts its object can take. At
the default plan the bound is 663 PUT-class and 53,693 GET-class requests with every discard the run allows (the count stage's
three verbs are bounded as the three streams are, 24,720 of them), which a
sample discarded part-way through an `*Into`'s upload is held to as well as one discarded in a read, $0.0248, and
the ceiling stays five cents. The per-sample ceiling check and the end-of-run `PROJECTION EXCEEDED` check work as they
do for the default suite.

**Rehearse it, then run it.** On a checkout with `pnpm install` and `pnpm build` done, `node bench/calibrate-aws.cjs --suite large` prints the projection: the layouts, each
stage's bound and exact expected requests, and the bound priced. `node bench/calibrate-aws.cjs --rehearse --suite large`
runs the suite against MinIO (about a minute), writes `calibrate-aws-rehearsal-large.json`, and holds every stage to its
counts. A real run is the same command with `--run` and the guards above, or, from CloudShell,

```
CR_CALIBRATE_SUITE=large CR_CALIBRATE_CONFIRM=yes-spend-money CR_CALIBRATE_MAX_USD=<cap> bash bench/calibrate-cloudshell.sh 2>&1 | tee -a ~/calibrate-large-$(date -u +%Y%m%dT%H%M%SZ).log
```

(with `<cap>` above the priced bound that the projection prints: a cap equal to the bound is refused), which validates the suite name before it installs anything and copies
the evidence out of `bench/calibration/large/` to the same path under `~`, so that it is committed beside the large
suite's runs and never the default suite's. `CR_CALIBRATE_LARGE_READS` and `CR_CALIBRATE_LARGE_INTOS` size the plan.

**What the machine needs.** A rehearsal or a run prints the memory available and the disk free in the home directory
once, as `free -m` and `df -h ~` do, and refuses to start, before it imports the library or creates anything, below 768
MiB of memory or 256 MiB of disk. The harness holds no operand on disk: ids stream from a generator into the load. On a
platform with no figure for the memory available (macOS), the machine's total stands in and the line says so.
`CR_CALIBRATE_LARGE_MIN_MEMORY_MB` and `CR_CALIBRATE_LARGE_MIN_DISK_MB` raise a floor, never lower one.

**Evidence** goes under `calibration/large/`, one file a finished run, partials and rehearsals ignored by git as the
default suite's are. `evidenceFiles` and the report gates list `calibration/` without descending into it, so a large run
is never the default suite's latest evidence, and `tests/bench/calibrate-large.test.ts` holds that, and the large
evidence's own gate, which is proven on a rehearsal's file and holds each committed run, [`2026-10-07-88cd3`](calibration/large/2026-10-07-88cd3.json), [`2026-10-30-5a2f4`](calibration/large/2026-10-30-5a2f4.json) and [`2026-11-03-fbbb8`](calibration/large/2026-11-03-fbbb8.json).

**What it will not show.** One storage class in one region (`us-east-1`), one client, cold reads on fresh stores, and the
harness's own socket limit; array-only and bitset-only containers; one task at a time, and `keep` left at its default for
the destinations. Latencies from different CloudShell sessions are not comparable.

### The batch suite

`node bench/calibrate-aws.cjs --suite batch` measures one `store.materializeMany` call on S3 of the refresh shape's
outputs: **100 stored operands of 200,000 ids and 1,000 outputs**, each output a tree of one or two levels of `and`, `or`
and `andNot` with the same opt-out operand excluded, built by the generator `materialize-many-counts.cjs` uses (its
`refresh` shape: the same seeds, so the same operands and outputs, which a test holds). **It is a first materialization,
onto destinations nothing has written, and not the guide's refresh call**, whose every destination already holds a
generation (3,732 GET-class, 1,768 PUT-class, 6 groups, 768 published). The two make different requests and group
differently (a publish onto a destination that has a generation reads twice; onto a new one, three times; and an empty
output is refused onto an existing destination and published onto a new one), so a run **does not measure, and cannot
confirm, the guide's refresh figures**: it measures the counts below. The already-loaded case stays unmeasured on S3. It is a suite of its own, so the default suite's projection
and the large suite's are untouched. The `target` shape of that file (operands of 3,000,000 ids over 1,500 chunks, about
5 GB written a sample and a few gigabytes of memory) is not run: it is too big for CloudShell. An `*Into` side is not run
either: its requests are counted in memory, at about $0.07 a sample.

| stage | what it does | requests it is expected to make |
|---|---|---|
| `batchLoad` | the 100 operands through `store.load()` | a first load each, as the other suites' loads are |
| `batch` | `N` cold `materializeMany` calls of the 1,000 outputs (`N` is 3), each on a store that has read nothing, onto destinations no earlier sample wrote; per sample it records the wall time, outputs a second, the requests by class and by kind of read, the bytes read and written and the groups the call made. Then, after the timing, the count the store records for each published output is read back on a store that has read nothing (its registry row, one pointer read; the object itself is not read) | the requests of the same call over the in-memory backend, counted before anything is created: 4,449 GET-class and 2,000 PUT-class a sample (every destination is new, so each output is an object and a registry create), in 8 groups, and 1,000 GET-class to read the outputs back, one pointer read each (**counted** in memory, `lib/batch-counts.cjs`) |

The call is `materializeMany({ operands, outputs, keep: 12, budget: false })`: `keep: 12` is the generations kept, and
`budget: false` lifts the engine's own cap on the requests of one call, so what limits the spend of a call is the ceiling
below, not the engine. The call's other options (`publishConcurrency`, `concurrency`, `maxBufferedBytes`) are the library's
defaults unless a run sets one (below).

**`CR_CALIBRATE_BATCH_PUBLISH_CONCURRENCY`** passes `publishConcurrency` to the call: an integer from 1 to 1,024 (the
engine's own maximum, refused with a message otherwise), and unset passes nothing, so the call runs at the library's
default. It belongs to the batch suite, so any other suite refuses it, as it refuses the shape and the samples. It
changes more than the pace: the engine groups outputs by what each group costs to hold and to publish, so the number of
groups, and with it how many times each operand is read, depends on it. The in-memory count the run is held to is therefore
made with the same option, and the expected requests and groups in the evidence are those of the call that was made. The
printed projection and the spend ceiling keep their shape (the estimate is the counted sample at one and a half times, and
the ceiling is checked before every request the workload's client sends); at `publishConcurrency` 64 the same call is counted at 9 groups, 4,617 GET-class and 2,000 PUT-class a sample (the
default's is 8 groups and 4,449 GET-class; **counted** in memory), the estimate is 16,015 PUT-class and 43,741 GET-class,
**$0.097571** (the default's is $0.097067), and the **$0.10** ceiling still covers it, 2.5% above the estimate; the exact
expected requests are 6,200 PUT-class and 17,151 GET-class, $0.037860 (**derived** from the counts).

**What a run records about its call.** The evidence's `workload` records `publishConcurrency`, `concurrency` and
`maxBufferedBytes` as passed to the call (`null` for "not passed: the library's default"), beside `samples`, and each
sample records `peakInFlight` and `meanInFlight` (the call's own peak requests in flight, and its requests' summed time
over its wall time) and `noObjectReads`, its GET-class requests that returned no object (a HEAD, a read that found nothing,
the earlier attempt of a retried one), which the meter files under no kind of read: a sample's `get` is `rangeReads +
tailReads + pointerReads + noObjectReads`. `lib/batch-evidence.cjs` refuses a new run's file that lacks them, and reads their
absence in the two committed files, written before the fields existed, as "not passed". One run at 64 has been made, in the same session as a run at the defaults. The calls' medians, 47,208 ms against 46,971 ms, differ by less than either run's own spread of three calls, so it does not say what
`publishConcurrency` does to the time of the call.
It measured more requests in flight at 64: a peak of 105 against 49 and a mean of 23.85 against 4.92 for the median-time calls, one run of three calls each from one session.
That the default of 8 publishes at a time sets the pace is an **inference** from the in-flight figures at 8, and that run is weak evidence against it (about twice the peak and about 4.8 times the mean at the same median time), not a test of it.

**Comparing `publishConcurrency` values.** Latencies of runs from different CloudShell sessions are not comparable, so a
comparison needs both runs **in one CloudShell session**: the defaults first, then the other value, each with a log of its
own.

```
# in AWS CloudShell in us-east-1, in one session
test -d ~/cloudbitmaps || git clone https://github.com/cloudbitmaps/cloudbitmaps ~/cloudbitmaps
cd ~/cloudbitmaps && git checkout main && git pull --ff-only
CR_CALIBRATE_SUITE=batch CR_CALIBRATE_CONFIRM=yes-spend-money CR_CALIBRATE_MAX_USD=0.10 bash bench/calibrate-cloudshell.sh 2>&1 | tee -a ~/calibrate-batch-default-$(date -u +%Y%m%dT%H%M%SZ).log
CR_CALIBRATE_SUITE=batch CR_CALIBRATE_BATCH_PUBLISH_CONCURRENCY=64 CR_CALIBRATE_CONFIRM=yes-spend-money CR_CALIBRATE_MAX_USD=0.10 bash bench/calibrate-cloudshell.sh 2>&1 | tee -a ~/calibrate-batch-publish64-$(date -u +%Y%m%dT%H%M%SZ).log
ls -l ~/bench/calibration/batch/
```

Each run copies its evidence to `~/bench/calibration/batch/<runId>.json`; copy each to the home directory before
downloading it (`cp ~/bench/calibration/batch/<runId>.json ~/batch-<runId>.json`). The two files are committed unedited under `calibration/batch/`, and the page and the README
give the run at the other value a place of its own ([how](calibration/batch/README.md#a-run-at-another-value)); the run at
the other value never takes over the page's section on the defaults.

**Each output is checked three ways.** The size each output must have is worked out by plain arithmetic over the ids the
generator makes (intersection, union and difference of sorted arrays, written in `lib/batch-counts.cjs` with no library
code), before anything is created; the engine's in-memory count must agree with it, or the count is refused. After a call,
untimed, the count the store records for each published output is read back (its row; the object is not read), and both that and the call's own answer must equal
the arithmetic's size, or the stage fails; an output that comes back with an error is thrown as it is, so a transient fault
discards the sample and runs it again on destinations of its own, and a wrong count is not run again. The read-backs'
requests are counted and held to the same exact counts as the call's (per sample, and in the stage's total).
**Run on S3** (the runs so far: 2026-11-03, 2026-11-08 and two on 2026-11-19, the second at `publishConcurrency` 64, all from CloudShell in `us-east-1`; [the runs](calibration/batch/README.md#runs)). A release below `0.18.0`, the first with `materializeMany`, is refused before anything is created.

**Counted, not restated.** The shape is counted over the in-memory backend before anything is created (about 20 seconds on a
laptop, measured once and not recorded, and printed as it starts; the large suite's two CloudShell runs recorded two CPUs, so expect tens of seconds to a few minutes there), and each
stage is held to its exact requests in both classes, as the other suites' stages are; a difference is recorded under
`expectedMissed`, and `lib/batch-evidence.cjs` is the check a finished run's file is held to (it refuses one with a count
missed, a stage's kept requests, or any sample's own, off by one in either class). At the default plan the stages are
expected to make 6,200 PUT-class and 16,647 GET-class requests: $0.037659 at `us-east-1` on-demand prices (**derived** from
the counts).

**The estimate, and the ceiling that is the cap.** The number of groups, which sets how many times each operand is read, is
the engine's to decide from the sizes of what it holds, and the S3 driver sends a throttled write again (up to three more
sends of it, and at most one HeadObject, when a resend is answered with a conflict). So the projection of this suite is an **estimate**, not a
bound: a sample is estimated at one and a half times its counted requests (the call and its read-backs), the loads at the
default suite's bound, and the resends are not in it. Only the `batch` stage can discard a sample, so the discard allowance
is the fewer of a run's and a stage's (2), each at the costliest sample's estimate. At the default plan the estimate is
16,015 PUT-class and 42,481 GET-class requests, **$0.097067**. What caps the spend is the ceiling: the workload's client
checks it before **every** request (not between samples), so a call that makes more requests than estimated, throttled or
retried, is stopped at the ceiling, wherever it is, and the run tears down and writes no evidence; past it only the
request that reached it is billed (the meter counts a request before it is sent, and the gate runs before the meter, so the
requests in flight are already in the tally), and teardown's listings, on a client the gate does not cover (at most 114
PUT-class, under a tenth of a cent). The ceiling to give is
**$0.10**, 3% above the estimate (a ceiling equal to the estimate is refused), so a run that makes more than 3% over its
estimate is stopped at it: the figure is a round one above the estimate, not a measure of what S3 will do. An ordinary run
spends about $0.038, so the ceiling is 2.6 times that; and a single throttle resend already makes a count miss its exact
figure, so a run that needs the room has no evidence to give. The end-of-run
`PROJECTION EXCEEDED` check still works as it does for the others.

**Teardown.** The suite writes a thousand destinations a sample, each an object and a registry row (and a delete marker, on
a versioned bucket, for an output the call refused), more than the thousand versions or fewer the other suites leave, which
three delete passes and ten listing pages cover. Teardown's delete passes and listing pages are sized for the largest
workload the suite accepts, a thousand versions a pass (`teardownLimits`), and the pre-flight refuses a workload past it;
`--cleanup <runId> --suite batch` uses the same limits (in CloudShell, `CR_CALIBRATE_CLEANUP=<runId> CR_CALIBRATE_SUITE=batch bash bench/calibrate-cloudshell.sh`), and the hint a run prints for leftovers names the batch suite. The
rehearsal proves the bucket ends gone.

**Rehearse it, then run it.** On a checkout with `pnpm install` and `pnpm build` done, `node bench/calibrate-aws.cjs --suite batch` prints the projection;
`node bench/calibrate-aws.cjs --rehearse --suite batch` runs the suite against MinIO and writes
`calibrate-aws-rehearsal-batch.json`. `CR_CALIBRATE_BATCH_SAMPLES` sets the cold calls (at most 3 for the refresh shape, which a real run is; the small shape accepts more) and
`CR_CALIBRATE_BATCH_SHAPE=small` (20 operands of 100,000 ids, 100 outputs) makes the rehearsal smaller;
`CR_CALIBRATE_BATCH_PUBLISH_CONCURRENCY` (above) sets the call's `publishConcurrency`. A real run, from
CloudShell:

```
CR_CALIBRATE_SUITE=batch CR_CALIBRATE_CONFIRM=yes-spend-money CR_CALIBRATE_MAX_USD=0.10 bash bench/calibrate-cloudshell.sh 2>&1 | tee -a ~/calibrate-batch-$(date -u +%Y%m%dT%H%M%SZ).log
```

The evidence goes under `calibration/batch/`, which the default suite's gates do not read.

**Memory.** The suite refuses to start below 1,280 MiB, read as the lower of `MemAvailable` and the container's limit
(cgroup v2 `memory.max`, or v1 `memory.limit_in_bytes`). The one measured figure is the in-memory count's peak resident set
size, **812 MiB** on a Mac (`/usr/bin/time -l`, measured once and not recorded; the count alone with every operand and destination held in memory, which a
run on S3 does not; the arithmetic for the sizes is part of it); the floor is that at about 1.5 times, a chosen margin. Each
sample records `peakRssMB`, the process's resident-set high-water mark so far, in MiB, which includes the in-memory
count made earlier in the same process, so it is not the call's own peak; and the large suite's two CloudShell runs recorded about 2.5 GiB available (2,536 and 2,563 MiB) of 3,771 MiB. The batch suite's four runs recorded `peakRssMB` 720 to 754 MiB with 2,581 to 2,687 MiB available; the harness read `MemAvailable` (`memoryKind` `available` in the runs), and neither cgroup file was there when the maintainer looked in a CloudShell shell once before the 2026-11-08 run, which the evidence does not record. Check the container's limit in the shell with `free -m` and
`cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes` before a run. The large
suite's settings `CR_CALIBRATE_LARGE_MIN_MEMORY_MB` and `CR_CALIBRATE_LARGE_MIN_DISK_MB` apply here too: they
raise a floor, never lower one.

### The multi-operand suite

`node bench/calibrate-aws.cjs --suite multi` measures an `intersect` over **three to ten operands** on S3, and the
matching `intersectCount`. It is a suite of its own, so the default, large and batch suites' projections, stages and
evidence are untouched. It has run on S3 once, run `2026-11-29-17b36` from AWS CloudShell in `us-east-1` against the published
`0.27.0` packages: every read exact and at the expected requests, and [the benchmarks page](../docs/benchmarks.md#the-multi-operand-suite--run-2026-11-29-17b36) publishes its figures.

**What a k-way intersect reads.** The engine takes the chunk keys present in *every* operand, starting from the smallest
key set, and reads each operand at those keys only: per operand a pointer read and a tail read (the index, no payload),
then range requests over the common chunks. Those ranges are coalesced (a gap up to 256 KiB, a read up to 1 MiB), so on
operands this small **per operand the requests do not grow with k or with the size of the common core** (3 an operand at
1,000,000 ids): the headline is **the bytes
read against the bytes of the k objects**, and, in the near-miss group, the chunks a pairwise fold would read and the
k-way plan does not. Each run records both, with the requests by kind.

```
operand i:  [ core: same keys in all k ][ private band i, an empty chunk apart ]
k-way keys = the core only  ->  each operand: pointer + tail + ranges over the core
requests: 2k + ranges        bytes read: about k x the core's bytes     object bytes: k x the whole object
```

**The shapes** (operands are laid out with the large suite's stride, about 1,500 chunks at 1,000,000 ids; the
intersection of any subset is the core, its count and sum known exactly, except in group D):

| group | shapes | ids an operand | core |
|---|---|---|---|
| A, how k scales | k = 3, 5, 10 | 1,000,000 | 20 % (300 chunks); ten operands are loaded and k = 3 and 5 read the first 3 and 5 |
| B, a size with multipart objects | k = 5 | 5,000,000 | 20 % (290 chunks); each object is two parts |
| C, other overlaps | k = 5 | 1,000,000 | 5 % (75 chunks) and 50 % (748 chunks), five operands each |
| D, a near miss | k = 5 | 331,076 | a 20 % core of the 1,000,000-id layout (300 chunks) plus five bands of 50 chunks; band j is held by every operand but j |

Group D is the one layout that tells a k-way plan from a pairwise one: in A to C a chunk is held by one operand or by all
of them, but in D every chunk of every band is in four of the five operands' key sets, so folding the operands two at a
time reads it, and the k-way plan must not. The intersection of all five is still the core. An operand holds the core and
four bands, which is 331,076 ids, not 1,000,000. Thirty operands are loaded in all.

| stage | what it does | requests it is expected to make |
|---|---|---|
| `multiLoad` | the 30 operands through `store.load()` | a first load each: 25 single-part and 5 multipart objects |
| `multiIntersect` | `R` cold `intersect` reads of each shape (`R` is 20), each a fresh store, drained a chunk at a time with every id counted and summed | the requests of the same reads over the in-memory backend: 2,380 GET-class in all (**counted**, `lib/multi-counts.cjs`) |
| `multiCount` | `R` cold `intersectCount` reads of each shape, each a fresh store | the same, as a count makes the requests of its stream: 2,380 GET-class |

The counted GET-class of one read, by shape, against its bound (the objects' bytes are the k stored objects'; "bytes read"
is the range bytes of one read, **counted** in memory):

| shape | counted GET | ranges | bytes read | object bytes | bound |
|---|---|---|---|---|---|
| k = 3 | 9 | 3 | 1,214,400 | 6,117,098 | 36 |
| k = 5 | 15 | 5 | 2,024,000 | 10,195,164 | 60 |
| k = 10 | 30 | 10 | 4,048,000 | 20,390,329 | 120 |
| k = 5, 5,000,000 ids | 20 | 10 | 10,023,200 | 50,189,064 | 215 |
| k = 5, 5 % core | 15 | 5 | 506,000 | 10,195,044 | 60 |
| k = 5, 50 % core | 15 | 5 | 5,059,840 | 10,195,044 | 60 |
| k = 5, near miss | 15 | 5 | 2,024,000 | 3,376,270 | 35 |

Requests are 3k at 1,000,000 ids in every shape (a pointer, a tail and one range an operand, **counted**), whatever the
core, and 4k at 5,000,000 ids (two ranges an operand: each operand's core is about 2.0 MB, over the engine's 1 MiB read cap): they do not rise with the core. The bytes do,
from 5 % of the objects at a 5 % core to about half at a 50 % core, and the near-miss shape reads the same bytes as the
20 % core of group A at k = 5, though its objects hold the bands too.

**Each read is checked exactly, twice.** The count and the sum of the ids the engine returns in memory must equal the
layout's arithmetic, before anything is created (`multi-counts.cjs`; the intersect of any subset of a group A to C pool is
`shared` ids with the sum `stride * shared * (shared - 1) / 2`, a safe integer at every size here, which the layout
refuses to exceed); and each real read must return exactly that count and sum, or the stage fails and no latency is
recorded. A read that meets a transient fault is discarded and run again by the harness's own ledger, as in every suite.

**The bound, the projection and the ceiling.** A read of k operands makes at most `k x (3 + min(common chunks, range cap))`
GET-class requests, the range cap being the large suite's (`ceil(object bytes / 256 KiB) + 1`, 9 at a 2 MB operand and 40
at 10 MB). The bound is checked against the ceiling before anything is created, and the end-of-run `PROJECTION EXCEEDED`
check works as in the large suite. At the default plan: **306 PUT-class and 24,576 GET-class, $0.011360** (the bound,
**derived** from the counts), against exactly **75 PUT-class and 4,850 GET-class, $0.002315** expected. The ceiling to give is
**`CR_CALIBRATE_MAX_USD=0.02`**, 1.76 times the bound (**derived**); the harness refuses a ceiling at or below the printed bound. The
read is never retried: the workload's client makes one attempt and the timed store's retry is off; a sample that meets a fault
is discarded and run again, within the discard allowance in the bound (up to 3 samples at the costliest shape's bound), and the
ceiling's margin is beyond it; a run that exceeds the bound anyway is reported as `PROJECTION EXCEEDED` after it, and the spend ceiling stops it first if it reaches it. `CR_CALIBRATE_MULTI_READS` sets `R`
(a non-negative integer; the other suites refuse it, as it refuses theirs). A release below `0.26.0`, the first with the
count verbs, is refused before anything is created, as the large suite's is.

**Rehearse it, then run it.** On a checkout with `pnpm install` and `pnpm build` done, `node bench/calibrate-aws.cjs --suite multi` prints the projection (counting the five
operand sets in memory took about 3 s on a laptop, measured once and not recorded, and takes longer on the two CPUs CloudShell has);
`node bench/calibrate-aws.cjs --rehearse --suite multi` runs the suite against MinIO and writes
`calibrate-aws-rehearsal-multi.json`; `tests/integration/calibrate-multi-rehearsal.test.ts` does it in CI. A real run, from
CloudShell in `us-east-1`, after the change has merged, from `main`:

```
test -d ~/cloudbitmaps || git clone https://github.com/cloudbitmaps/cloudbitmaps ~/cloudbitmaps
cd ~/cloudbitmaps && git checkout main && git pull --ff-only
CR_CALIBRATE_SUITE=multi CR_CALIBRATE_CONFIRM=yes-spend-money CR_CALIBRATE_MAX_USD=0.02 bash bench/calibrate-cloudshell.sh 2>&1 | tee -a ~/calibrate-multi-$(date -u +%Y%m%dT%H%M%SZ).log
cp ~/bench/calibration/multi/<runId>.json ~/multi-<runId>.json
```

The evidence goes under `calibration/multi/` ([its README](calibration/multi/README.md)), which the default suite's gates
do not read; `lib/multi-evidence.cjs` is the check a finished run's file is held to. Each shape's entry records the
requests by kind and the bytes read, with each sample's own requests and in-flight depth (`peakInFlight`,
`meanInFlight`, `noObjectReads`, as the batch suite records them). The call makes no option the suite sets: every read is a
default `intersect` or `intersectCount` on a store with the pointer refresh off and a generation TTL of 0, so there is no
call setting to record.

**What this does not establish.** Unequal operand sizes (the pivot is the smallest key set); run-encoded containers;
overlaps beyond 5, 20 and 50 %; k above 10; `union` and `andNot` over k operands (a union reads every chunk of every
operand and cannot prune; `andNot` of one include against ten excludes is the default suite's measurement); an
`intersect` with `exclude`; warm reads; other regions or storage classes; latency across CloudShell sessions. A near-miss
band of 50 chunks is one shape, not a general claim. The suite shows that the k-way key plan reads only the common chunks
on S3; it does **not** show a speed-up over a pairwise fold, which would need a stage that runs the folds. The one run measured
the k-way plan alone, so no figure here is a comparison.

### What it does not measure

The default suite's scope is the three measurements above, on one workload shape. Still owed, and **not** in this harness yet:

- **The `*Into` verbs and a union at the default suite's size.** The [large suite](#the-large-suite) measures them, on
  operands of a million to ten million ids; the default suite's operands hold 500,000.
- **Other shapes of combine** — a `union` or an `andNot` over more than two operands (the [multi suite](#the-multi-operand-suite) measures an `intersect` and an `intersectCount` over three to ten, and not these, run-encoded containers or unequal sizes), or an `andNot` with a different include
  operand. This suite measures two operands, and one include operand against ten excluded.
- **Lambda.** CloudShell is a long-lived shell inside the region; a function's cold start and initialisation are
  a separate figure, which needs a run from inside a function.
- **Another `publishConcurrency` on S3.** One run at another value has been made, `publishConcurrency` 64, in the same CloudShell session as a
  run at the defaults.
  It was three calls each, and the runs' own spreads do not separate the medians.
  Any other value, and a second session at 64, are not measured.
- **A steady load at another `keep`.** The steady-load stage runs at `keep: 12`, with a first load, 12 reloads, 4 loads that
  delete by name and one that lists; the requests at a `keep` of 1 or 64, of a multipart or an encrypted segment, are not measured.

### What the rehearsal cannot cover

MinIO is not AWS. A rehearsal proves the stages, the metering, the teardown order, the probe, the end-of-run
projection check and the signal handling. It never reaches the money guards — the region, the confirmation, the
spend ceiling and the account pin — which is why the ceiling's are pure functions with their own tests. It cannot
rehearse emptying a versioned bucket or aborting an in-flight multipart upload on a real account, and it does not
reproduce `us-east-1` answering 200 OK to `CreateBucket` on a bucket you own. Those paths first meet reality on a
real run — which is why the probe refuses anything that is not a clean 404.

### The codec comparison, in region

`CR_CALIBRATE_CODEC=native|typescript` makes `calibrate-aws.cjs` (and `lib/range-counts.cjs`, which counts what it expects) take `CloudRoaring` and `S3Storage` from one bundle of the checkout's sources with the store package's internal codec switch set, instead of the installed published packages; unset, nothing changes. `native` is the same bundle with the native codec, so a pair of runs differs by the codec and nothing else. The repository installs no `roaring`: for `native` the script installs the version the live check pins (`scripts/oracle/live-check-lib.cjs`) in its scratch folder, with a copy of `scripts/oracle`, and points the native loader at that folder. The counts it expects (the large suite's too) and the large suite's engine-constant check come from that same bundle, so nothing is counted or checked against another engine than the one under test. Any other value is refused by `calibrate-cloudshell.sh` before it copies or installs anything. A run records the codec in `measured.codec` of its evidence file. From CloudShell, in a clone of the branch (the clone's own version is not on npm yet, so name a published release for the packages the cost model comes from):

```
export CR_CALIBRATE_CONFIRM=yes-spend-money CR_CALIBRATE_MAX_USD=0.05 CR_CALIBRATE_PACKAGE_VERSION=<latest published release>
CR_CALIBRATE_CODEC=native     CR_CALIBRATE_RUN_ID=codec-native-1 bash bench/calibrate-cloudshell.sh
CR_CALIBRATE_CODEC=typescript CR_CALIBRATE_RUN_ID=codec-typescript-1 bash bench/calibrate-cloudshell.sh
```

Compare the two evidence files: the request counts of every stage are identical (the harness already holds each stage to the counts the engine makes), and the latencies (`p50`, `p95`, `p99` of the cold intersects, the load throughput) side by side. A pair of runs is one sample of a noisy network: a difference smaller than the spread between two runs of the same codec is not a difference. Run the pair again, in the other order, before reading one.

## The billion-id run

One segment of a billion ids. The 32-bit id space holds up to 4,294,967,296 ids in a segment. This suite measures a billion, and has
been run twice (see [the benchmarks](../docs/benchmarks.md) for what is published): locally first, run `2026-12-06-eeaa7` ([`billion-local-2026-12-06-eeaa7.json`](billion-local-2026-12-06-eeaa7.json), published in
[the benchmarks](../docs/benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7)), and then on S3, run `2026-12-20-b21fc` ([`calibration/billion/2026-12-20-b21fc.json`](calibration/billion/2026-12-20-b21fc.json), published in
[the benchmarks](../docs/benchmarks.md)). **What stays unmeasured, whatever this run shows:** the number of segments in a store (the
validated figure stays at about 100,000), more than 11 operands, Lambda, GCS and Azure, and any id above 2^32 - 1 (ids are 32-bit).

```
                  generator (ascending, never an id array)
                          |
          store.load({ sorted: true })  -->  one .crbm object, 65 parts of 8 MiB at the widest
                          |
   cold store ---> intersect / intersectCount / count / has ---> held to the exact result
```

### The three shapes

Each shape is two segments (side 0 and side 1) of the same number of ids, with a known intersection. Letters are the suite's own.

| shape | ids | chunks, both sides together | what it shows |
|---|---|---|---|
| A, `wide` | spread over every chunk of the id space (about 15,259 in each of 65,536 chunks at a billion); side 1 shares a tenth of each chunk with side 0 | 65,536 | every chunk is a bitset (at the full 65,536 chunks that needs about 4,600 ids a chunk or more, so 300 million ids and up; a smaller `--ids` over all the chunks is arrays and the run says so, the record's `allBitsets` is `false`), so an intersect can skip nothing: the worst case for bytes and requests |
| B, `dense` | packed into an id space 1.2 times their number, each full chunk 54,613 of 65,536 ids (83.3 percent); the sides share four residues of six | 18,311 | the README's example: a billion customers in a 1.2 billion id space |
| C, `run` | contiguous ids; side 1 starts half way along side 0 | 22,889 | a control: one run a chunk, so the object is under a megabyte and the figures are the engine's, not the bytes' |

The expected result is arithmetic, not a run of the generators: the count of ids in the intersection, the sum of their chunk keys
(`id >>> 16`) and the sum of their low 16 bits. The sum of the ids themselves (about 10^18) would pass 2^53, so the two smaller
sums are the checksum. A read that is not exact makes no figure.

### Running it locally

```
pnpm bench:billion:smoke
node bench/billion.cjs --project
pnpm bench:billion -- --ids 1000000000
```

The first runs the three shapes at 10,000,000 ids a segment (the wide shape over 2,048 chunks, so its chunks are bitsets) in seconds;
CI runs it after the build. The second prints the projection at a billion ids and stops. The third is the run (`pnpm bench:billion` builds first, then runs `node --expose-gc bench/billion.cjs`). It refuses to start (exit 2) unless `--ids` is given: no default size starts a billion-id job, so a bare `pnpm bench:billion` cannot. The projection (`--project`) and `--smoke` (10,000,000 ids) need no `--ids`. A run: each shape in a child
process of its own, so its peak resident set is its own, with every phase preceded by the stop rule's check. Options:

| option | what it does |
|---|---|
| `--shape wide,dense,run` | which shapes (default all three) |
| `--ids N` | ids a segment. Required for a run (`--ids 1000000000` is the billion-id job); `--smoke` sets 10,000,000 and `--project` prints the billion-id projection without it |
| `--wide-chunks N` | the wide shape's chunk count (default all 65,536; 2,048 with `--smoke`). The wide shape holds at most 16,384 ids a chunk, so `--ids` over `--wide-chunks` above that is refused |
| `--rounds N` | rounds of the cold reads (default 5) |
| `--budget-min N` | the wall-time budget in minutes (default 60) |
| `--unsorted-peak` | also one unsorted load of the wide shape, in a child of its own, to record its peak memory |
| `--out <path>` | where the record goes (default `bench/billion-local-run.json`, ignored by git) |
| `--check-every-ms N`, `--thresholds '{...}'` | how often the timer runs the stop rule while a phase is awaited (default 20 s; 0 checks only between phases), and a threshold to override, each value a finite number (anything else exits 2 naming the key; the tests lower one to make each fire) |

**What it records**, for each shape: wall time per phase (load, point reads, the rounds), the ids a second and the object's bytes,
the chunk count and the parts the object will take on S3, the calls each phase made into the local storage wrapper and the bytes of each,
latency p50, p95 and p99 over the rounds, the result's count and both checksums, and the projection beside the counted calls.
Loads are `sorted: true` from a generator. Reads are cold: a store that has read nothing for each.

Three things in the record are named so they are not misread:

- **Request counts are local calls.** Every count starts with `local` (`localGets`, `localRangeReads`, `localPuts`, `localTailBytes`):
  they count calls into the counting wrapper over `LocalFsStorage`, one for each `getTail`, `getRange`, registry read or
  `putImmutable`. They are not S3 requests. The projection's `gets` are S3's, derived from the object's parts and the engine's range
  rule (on S3 a wide side's load is a multipart upload of many parts, counted in the projection table below, and locally it is one `putImmutable`), and equal the local count of reads only
  because a read makes one wrapper call for each request it would send.
- **Peak memory is measured per phase.** `measured` lists, for `setup`, `load`, `pointReads`, `intersect` and `intersectCount`, the
  highest resident set and heap a 25 ms timer sampled while the phase ran (a peak that rises and falls between two samples is
  missed), the longest event-loop block (`perf_hooks.monitorEventLoopDelay`, 10 ms resolution) and the process's own high-water mark
  so far. Phases of one name are merged, each figure the highest seen. Every other `processPeakSoFarMiB` and `peak.processPeakMiB` is
  that high-water mark (`process.resourceUsage().maxRSS`): it covers every phase before it, so it never falls from one round to the
  next and is not a phase's own peak.
- **What the exact check proves.** The two sums (chunk keys and low 16 bits) and the count do not depend on order, and two wrong
  ids can add up to the right ones, so the stream of an `intersect` is also held, as it is drained, to strictly ascending: an id that
  does not come after the one before throws. Together that is the exact count, exact sums, ascending and unique; it does not compare
  every id against the expected set, which at a billion ids would need the set.

**The stop rule.** Before each phase and between rounds, and on a timer while a phase is being awaited (every 20 seconds, so a long
load, a cold intersect or a point read is checked too), the run reads the machine and stops cleanly, deleting what it wrote and
writing the record with `stopped` set, when:

| limit | stops when |
|---|---|
| the 1-minute load | it has been at or above 6 for 2 minutes |
| free memory | under 25 percent (`memory_pressure` on macOS, `/proc/meminfo` elsewhere) |
| the run's resident set | over 6 GiB |
| free disk where it writes | under 4 GiB |
| the wall time | past the budget (60 minutes) |
| a reading it cannot take | any of the above unreadable |

The exit status is 3 when a stop ended the run. Run it with nothing else heavy on the machine; it needs about 1.1 GiB of disk for the wide shape.
The timer fires only between event-loop turns: a stretch of synchronous work holds a stop (and a signal) back by its own length, and
the longest such stretch of each phase is in the record's `loopBlockMaxMs` (the committed one-billion-id run's longest was 1,226.8 ms, a dense `intersect`). The rule guards every local billion-id path: this run,
its unsorted load, and a rehearsal of the S3 suite against MinIO, which runs on this machine too (next section).

**What a hard kill leaves.** Each shape runs in a child process and writes its files to a folder of the system's temp directory,
`crbm-billion-<shape>-*`. A normal end, a thrown error, a stop and a SIGINT or SIGTERM all remove it, and so does a SIGKILL or a
crash: `lib/work-folder.cjs` starts a detached process holding a pipe to the run, which removes the folders when the pipe closes. The
only thing a kill can leave is that sentinel not running (a line on stderr names the folder in that case); delete the named
`crbm-billion-*` folder by hand. Nothing here touches a cloud account.

A kill sent to the run's own process alone (SIGINT or SIGKILL to its pid, not to its process group) does not reach a child. Each child is told its parent's pid (`--parent-pid`) and compares it with `process.ppid` on every timer tick; once the parent is gone it deletes its work folder and exits (code 4) within a tick, so the child does not run on with its folder.

**At the smoke size.** `pnpm bench:billion:smoke` runs the three shapes at 10,000,000 ids a segment and writes the record (`bench/billion-local-run.json`, ignored by git), whose
`shapes[].measured[]` holds, for each phase, the highest resident set a 25 ms timer sampled in it (`rssPeakMiB`) and the longest event-loop block
(`loopBlockMaxMs`). No smoke figure is committed: a peak wobbles from run to run, because freed buffers are returned late, and it
rises with the rounds, so a figure means something only with its rounds (20 is the S3 suite's default) and its machine. **The resident set is not reset
between phases**: a phase that frees memory still reads what an earlier phase left resident, so a later phase can show an earlier one's residue (a cold
`intersectCount` can repeat the cold `intersect`'s figure because that is where the process peaked, not because the count needs as much). The committed
one-billion-id run's figures, from the same fields, are in [the benchmarks](../docs/benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7); its
load phase streams a chunk at a time, and its highest peaks are in the cold `intersect`. The memory floor of the S3 suite comes from that run (next section).

### Running it on S3

The same shapes run through the calibration harness as its `billion` suite, from AWS CloudShell, which the maintainer starts:

```
CR_CALIBRATE_CONFIRM=yes-spend-money CR_CALIBRATE_MAX_USD=0.10 CR_CALIBRATE_SUITE=billion bash bench/calibrate-cloudshell.sh
```

This is the run, in the region CloudShell sits in, against the published packages. It prints the projection first, and refuses
above `CR_CALIBRATE_MAX_USD` before it creates anything. (`node bench/calibrate-aws.cjs --suite billion` prints the same projection
and touches nothing, but only on a checkout where `pnpm install` and `pnpm build` are done: in a fresh CloudShell clone it
fails with `Cannot find package '@cloudbitmaps/tools'`.) It has the harness's guards: the projection before anything is created, refused above `CR_CALIBRATE_MAX_USD`, teardown that
deletes every object it wrote, a run id and an evidence file at `bench/calibration/billion/<runId>.json`. Its settings:
`CR_CALIBRATE_BILLION_IDS` (default 1,000,000,000), `CR_CALIBRATE_BILLION_SHAPES` (default `wide,dense,run`),
`CR_CALIBRATE_BILLION_READS` (cold reads of each verb a shape, default 20) and `CR_CALIBRATE_BILLION_WIDE_CHUNKS`. A release below
0.23.0 is refused: it has no sorted load.

**A rehearsal runs on this machine, so it is a smoke size.** `--rehearse --suite billion` runs the suite's real path against the
MinIO in `docker-compose.yml` with no spend ceiling and no confirmation, and the suite's default size is a billion ids; it therefore
refuses (exit 2, before anything is created) unless `CR_CALIBRATE_BILLION_IDS` is set, and set to at most 10,000,000:

```
CR_CALIBRATE_BILLION_IDS=10000000 CR_CALIBRATE_BILLION_WIDE_CHUNKS=2048 CR_CALIBRATE_BILLION_READS=1 \
  node bench/calibrate-aws.cjs --rehearse --suite billion
```

`tests/integration/calibrate-billion-rehearsal.test.ts` runs that against CI's MinIO: the wide shape's two 16.8 MB objects go multipart
from a generator, every stage is held to its exact requests and results, and teardown leaves no object and no incomplete multipart
upload, after a clean run, after a SIGINT in the middle of a multipart load, and (by `--cleanup`) after a SIGKILL. It also runs the
local stop rule below, on a 5 second timer, with `CR_CALIBRATE_BILLION_STOP_RULE='{"loadMax":1000}'` available to loosen a
threshold for a busy runner (a rehearsal takes every threshold of the rule; `--run` takes three, below; a projection refuses it). The test lists the
incomplete multipart uploads of the bucket right before teardown's abort step through the harness's own record (`teardown.uploadsListed`
and `teardown.uploadsAborted` in the results, and a `teardown: aborted N of M` line) and holds the SIGINT case to exit code 130 and to
an abort count of at least one, sent only after the test has seen an upload open: that the bucket is gone afterwards does not show the abort, because MinIO deletes a bucket that still holds uploads, so the count is what a teardown that skipped the abort would fail.

**A real run is watched too.** `--run` of the suite starts the same timer watch as a rehearsal, during every stage: it samples the process every 25 ms and
runs the stop rule every 5 seconds, with three limits and the rehearsal's defaults: the run's resident set (6 GiB), the machine's free memory (under 25
percent) and the wall time (60 minutes). The load average and free disk are a rehearsal's alone (a run writes nothing local). Each can be set
with `CR_CALIBRATE_BILLION_STOP_RULE`, a JSON object of `rssMaxBytes`, `memoryFreeMinPct` and `budgetMs`, each a finite number (a name outside
those three, or a value that is not a finite number, exits 2). A limit crossed stops the run, runs the normal teardown (every object deleted,
every incomplete multipart upload aborted), writes the results as partial and exits 3 with the reason on stderr (`calibrate: STOPPED`). This
watch, not the memory floor below, is what stops a run that outgrows its machine.

**Memory.** The suite refuses to start below a floor, **1,042 MiB** for a billion ids (**derived**): 1.25 x (589 + 16 + 128 + 100) = 1,041.25 MiB. The
589 is the process's high-water resident set in the local one-billion-id run `2026-12-06-eeaa7`, the wide shape over 65,536 chunks (**measured**; the
dense shape's was 586 and the run shape's 298): darwin-arm64, Node v24.22.3, 11 CPUs, `LocalFs` on the local disk, 20 cold rounds of each read,
the cold `intersect` the phase that peaks. The other three terms are what the S3 driver holds that a local run does not:

| term | MiB | where it comes from |
|---|---|---|
| upload buffers | 16 | one 8 MiB part buffered while the codec writes (`S3_PART_BYTES` and `S3MultipartSink` in `packages/s3/src/storage.ts`), and the same bytes joined into one body to send |
| reads in flight | 128 | a window of 32 ranges on each of two operands (`DEFAULT_INTERSECT_CONCURRENCY`, `packages/core/src/core/engine.ts`), each at most 1 MiB (`MAX_COALESCED_READ_BYTES`, `packages/core/src/core/crbm/plan-reads.ts`), held twice while the driver joins a body (`readBounded`, `packages/s3/src/bounded-body.ts`); the local run holds each range once, so this counts those bytes twice on purpose |
| the SDK's own overhead | 100 | **an assumption**: the AWS SDK's client, its handler with up to 128 sockets and its retry state cannot be measured without a cloud account; the S3 run recorded only a whole-process high-water mark (`peakRssMB`, `ceil(maxRSS / 1024)`: 486 MiB at most, after its last stage), which does not isolate the SDK's overhead, so this row stays an assumption |

The floor does not depend on the chunk count, because the peaks do not follow it: 586 MiB at 18,311 chunks and 589 at 65,536, so every shape
is held to the wide shape's. The floor is the same at every size: it never falls below the large suite's 768 MiB, and no committed record measures a smoke-size peak. A rehearsal needs less, and its floor is simply not tuned to it. A Linux resident set can differ from this
Mac's, which is what the 1.25 margin and the timer watch below are for. `tests/bench/calibrate-billion.test.ts` holds the arithmetic and each
buffer's constant to their sources.

**The watch, not the floor, is what stops a run that outgrows its machine.** Under `--run` and under `--rehearse` the timer watch (above) ends the
run with a clean teardown when the resident set, the free memory or the wall time crosses its limit, so a floor that proves low costs a clean stop and
not an out-of-memory kill that leaves the bucket. The large suite's two CloudShell runs recorded about 2.5 GiB available (2,536 and 2,563 MiB, above), which clears the 1,042 MiB floor with room; a CloudShell
with less than 1,042 MiB available is refused before anything is created. The settings `CR_CALIBRATE_LARGE_MIN_MEMORY_MB` and
`CR_CALIBRATE_LARGE_MIN_DISK_MB` raise a floor and never lower one. The per-stage `peakRssMB` in the evidence is the process's high-water mark so far, which
includes every earlier stage.

**A hard kill.** The run's teardown removes every object and aborts every incomplete multipart upload on a normal end, an error and
SIGINT, SIGTERM or SIGHUP (the signal handler runs between event-loop turns, so a block holds it back by its own length: the longest the committed run recorded was
1,226.8 ms). A SIGKILL, an out-of-memory kill or a closed CloudShell gives it no chance: the bucket `cloudbitmaps-calib-<runId>` stays,
with whatever it held. Remove it with the run id from the run's first lines of output. From CloudShell, where a fresh clone has no
packages, that is the script's cleanup mode ([how it works](#cleaning-up-after-a-dead-session)):

```
CR_CALIBRATE_CLEANUP=<runId> CR_CALIBRATE_SUITE=billion bash bench/calibrate-cloudshell.sh
```

On a developer checkout with the packages built, `node bench/calibrate-aws.cjs --suite billion --cleanup <runId>` does the same.

**The projection at a billion ids** (derived from the engine's own object sizes and range rule, and held to the engine's counts at smoke
size; nothing here was measured on a cloud):

| shape | object bytes | parts | load PUT-class | cold read GET-class | bytes read by ranges |
|---|---|---|---|---|---|
| A, wide | 538,574,960 | 65 | 68 | 1,038 | about 1.076 GB |
| B, dense | 150,498,221 | 18 | 21 | 294 | about 0.30 GB |
| C, run | about 380,000 | 0 | 2 | 6 | about 0.2 MB |

At 20 rounds that is about 182 PUT-class and 53,658 GET-class requests, about $0.022 at the harness's list prices, and the objects take
about 1.3 GiB while they exist. Set the ceiling well above it (`CR_CALIBRATE_MAX_USD=0.10`).

**Keep CloudShell alive.** A run is expected to take 20 to 45 minutes (4 to 10 for each billion-id load), an estimate from the
10,000,000-id loads at about half a second a side scaled by 100 to 200 for S3's part uploads, not a measurement; it is far longer than any committed run. CloudShell
ends an idle session, which would stop the run part way: keep the tab open and active (type a key, or run `sleep 60` loops in a second
tab) until it prints that teardown finished. If the session dies, start a new one and run `CR_CALIBRATE_CLEANUP=<runId> CR_CALIBRATE_SUITE=billion bash bench/calibrate-cloudshell.sh`
from the clone, with the same run id: it removes the bucket and everything in it.

## `lib/`

| file | what it is |
|---|---|
| `lib/codec-engine.cjs` | The store with a choice of Roaring codec, for the benches that compare the two: bundles the sources of the roaring facade (and the S3 driver, when asked) with esbuild into one CommonJS module, so the facade, the store package's internal codec switch and both codecs are one copy of each, sets the switch, and returns the exports. Core is inlined through the roaring package's `tsconfig.json` paths, so every package in the bundle shares one copy of it; the native addon and the cloud SDK stay external. `bundleText` is the one esbuild call, for the engine and for the single-codec modules the start-up figures load. `packageFor` is what the calibration harness calls: the installed published package when `CR_CALIBRATE_CODEC` is unset, the bundle's otherwise, and `bundledSources` the bundle's text, which the large suite's engine-constant check reads in place of the installed packages' entry files. The harness reaches the library packages only through `packageFor` (`tests/bench/calibrate-codec.test.ts` holds that by text). Bench only; no variable or export in `packages/` serves it. |
| `lib/codec-verdict.cjs` | The rule that turns the engine bench's paired rounds into a verdict (`verdictOf`, `worstOf`, `writeVerdictOf`), the medians, quartiles and signed worst, and `cellFrom`, which derives a cell's figures from its rounds. Pure. |
| `lib/paired-verdict.cjs` | The rule that judges the paired bench: `judge` and `cellOf` (the head against the mean of the base and the A/A control, round by round; the distribution-free 95% interval of the median of those differences, from `medianInterval`; a control median past +-2% making the cell inconclusive; the fixed 2% bar; a figure that is not a positive number malformed), `gateProblems` (the gate over every pass: a slower in any pass, a kept round that ended at a load of 6 or more, a cell left open without a note quoting its bound; a recorded slept round whose evidence fails, a pass that holds slept rounds without recording its sleep rule, and a cell whose slept rounds fall mostly on the head; a pass recorded before the sleep rule is read exactly as stored), `keepRound` (the load rule), `sleptFigure`, `sleepEvidence` and `collectRounds` (the sleep rule), `nsToMs` and `figurePlaces` (the unit) and `worstPaired`. `legacyVerdictOf` keeps the earlier rule so the first recorded pass can be recomputed. Pure, so another bench can import it (the count kernels judge a count against a build with their own bar); `tests/bench/ts-codec-paired-verdict.test.ts` fires it at its boundaries.
| `lib/codec-ops.cjs` | The per-operation cells of the codec (`opCells`, built on `storedBytesOf`, which the native codec writes so every subject decodes the same bytes), a cell being `{ name, unit, cold, make(codec) }` over the codec seam alone, with `digest` (a result as a string two subjects can be compared by), `measureSteady` (warm by time, then one batch, nanoseconds per operation) and `measureCold` (the first call). The paired bench's `--ops` part times them, and another paired bench can import them for its own cells. `tests/bench/codec-ops.test.ts` holds the list and the agreement of both codecs. | |
| `lib/codec-data.cjs` | The engine bench's data sets: seeded ids of the dense, sparse, run, mixed and spread shapes, and the two the store's union is timed on, `runsarray` and `runs1k` (`idsOf`). Pure. |
| `lib/count-cells.cjs` | The cells of `count-kernels.cjs`: the eight operand-pair groups, each operation beside the building path it replaces (`operationsOf`, over any codec's bitmaps), and the decision (`decisionOf`: the four cardinalities and `intersects` are kept only if the median of `andCardinality` against the build is below zero on every group, and a record that is not whole decides nothing). Pure but for the codec it is handed. `tests/bench/count-kernels-cells.test.ts` holds it. |
| `lib/bitmap-api-cells.cjs` | The cells of `bitmap-api.cjs` and its three subjects (`nativeApi`, `oursApi`, `internalApi`): every cell, the data, the digest each subject's answer is compared by (the bytes of a serialization compared as bytes), and `inventory`, the list of cells a complete pass holds. `tests/bench/bitmap-api-cells.test.ts` holds it. |
| `lib/bitmap-api-count.cjs` | The count kernels' decision, read from the last line of `count-kernels.cjs --gate` (`kept`, `derived`, `invalid`, or `unavailable` when no such line ends the output). `tests/bench/bitmap-api-count.test.ts` holds it. |
| `lib/bitmap-api-pages.cjs` | The public pages the phrase check reads: the two that carry the table and every other. |
| `lib/bitmap-api-verdict.cjs` | What a pass of `bitmap-api.cjs` says: `cellOf` (the ratio to the package, its interval, the control's band), the stop rules (`groupsOf`: within 3 times; `overShipBar`: above 10 times) `fresh` and the other recomputations a printed figure comes from, the inventory of a complete pass and `gateProblems`. Reuses the median, interval, load rule and sleep rule (`collectRounds`, `sleptProblems`) of `lib/paired-verdict.cjs`. `tests/bench/bitmap-api-verdict.test.ts` fires it at its boundaries. |
| `lib/bitmap-api-table.cjs` | The generated table and the check of a page against the record (`render`, `problemsOf`). `tests/bench/bitmap-api-table.test.ts` holds it. |
| `lib/aws-meter.cjs` | Counts every request the AWS SDK sends, as middleware — every attempt, retries included, read from the attempt count the SDK's retry loop records, and including requests the library never reports, like a multipart upload's parts. Classifies by **billing class**, not HTTP verb (a `LIST` bills like a `PUT`, twelve and a half times a `GET`), and splits `GetObject` by the shape of its `Range` header so chunk reads and the tail read can be told apart. An unrecognised command is counted as a paid read, never as free. A `HeadObject` names its object's size and sends no body, so it adds no bytes read. |
| `lib/calibrate-guards.cjs` | The guards above, plus the planned id layouts (`planLayout`, `planSweepLayout`, `layoutIds`), the account mask and the redaction of error text (`maskAccount`, `redact`), what LEFTOVERS says last, naming `--suite` for a bucket of the large or batch suite (`leftoversHint`), which file each kind of run writes and what makes a usable run id (`resultsFile`, `stampOf`, `EVIDENCE_DIR`, `checkRunId`, `checkCleanupId`), the workload's bounds and the one priced region (`checkWorkload`, `MAX_SEGMENTS`, `checkRunRegion`), how the timed and the warm stores are built (`TIMED_STORE`, `warmStore`, `STORE_PREFIX`), how many attempts each of the two S3 clients makes (`clientConfigs`), and what teardown counts as done, what it refuses and how long it waits (`bucketIsGone`, `uploadIsGone`, `TEARDOWN_PASSES`, `foreignKeys`, `MAX_LISTING_PAGES`, `ADMIN_TIMEOUTS`). Pure functions, so each can be tested against the bug it exists for. |
| `lib/calibrate-large-stages.cjs` | The large suite's table of stages (`LARGE_STAGES`), its shapes (`planLargeLayout`, `largeStride`), the most each stage can request, with each range bounded by the object's bytes (`projectLarge`, `rangeCap`) and the exact requests the engine is expected to make (`expectedLarge`), the literal copies of the engine's coalescing constants and the driver's part size, which a test holds to their source and the harness holds to the installed packages' own (`constantsIn`, `checkEngineConstants`), which suite a run is and where it was named (`resolveSuite`, `suiteFrom`), the knobs (`resolveLargeKnobs`, `refuseDefaultKnobs`) and the floors the machine must meet (`checkResources`, `resolveFloors`). Pure, so each can be tested against the bug it exists for. |
| `lib/calibrate-large.cjs` | The large suite's stages: the loads, the uncached intersects, unions and `andNot`s, the count verbs (`largeCount`) and the `*Into` calls, run through the harness's own meter, discard ledger, load helper and ceiling check, each read held to exactly the ids the layout says. Also its projection-only report (`projectionLines`). |
| `lib/calibrate-large-resources.cjs` | What the machine has for the large suite, and the installed engine's text to check its constants against (`installedSources`): the memory available (`/proc/meminfo`'s `MemAvailable`, the machine's total where there is no such figure) and the disk free in the home directory, and the one line a run prints about them. |
| `lib/calibrate-batch-stages.cjs` | The batch suite's table of stages (`BATCH_STAGES`), its shapes, each stage's estimated requests (the counted requests with headroom: an estimate, not a cap), the expected counts, the per-output checks (`checkOutputs`, `checkReadBack`), its knobs and the refusal of a release below `0.18.0`. |
| `lib/calibrate-batch.cjs` | The batch suite's stages: the operands' loads and the cold `materializeMany` calls, run through the harness's own meter, discard ledger, load helper and ceiling check, each output held to the size set arithmetic gives, and the stage's requests to the counted ones. Also its projection-only report. |
| `lib/batch-counts.cjs` | The batch suite's operands and outputs, built as `materialize-many-counts.cjs` builds them without the native binding, the size each output must have by plain arithmetic over those ids (`expectedSizes`), and one call's requests, groups and per-output results, and the requests of reading the outputs back, counted by running the real engine over the in-memory backend. |
| `lib/batch-evidence.cjs` | The check a finished batch run's results file is held to (`batchRunProblems`): the suite, finished, no count missed, the projection not exceeded, a bill, every stage's kept requests and every sample's own equal to the expected in both classes. |
| `lib/calibrate-reads.cjs` | The read helpers the large and multi suites share: draining a stream a chunk at a time, counting and summing every id (`drain`), holding it to the exact content (`exact`), and one uncached read on a fresh store with its requests, bytes and in-flight depth (`readHelpers`: `coldRead`, `describe`). |
| `lib/billion-shapes.cjs` | The billion-id suite's three shapes (`planShape`: `wide`, `dense`, `run`), each a pair of segments as an ascending generator and the exact intersection as a count with a sum of chunk keys and a sum of offsets (`expected`), by closed form and a bounded loop for the one partly filled chunk (the wide shape refuses more than 16,384 ids a chunk and says whether every chunk is a bitset); the probes of a point read, and `checksumOf` (which also holds a stream to strictly ascending) and `checkChecksum`, which hold a read to that result. Pure. `tests/bench/billion-shapes.test.ts` holds each form to a merge of the two generators and to the engine. |
| `lib/billion-plan.cjs` | What a shape weighs and what reading it costs before anything runs: the object's bytes from the engine on one and three chunks (`calibrateObject`), the parts, the requests of a load and of a cold read from the engine's range rule (`describeShape`), the bytes a cold read takes (each chunk's index entry sized from the format's entry layout, `indexEntryBytes`, so a chunk of 15,260 ids has a 10-byte entry and one of 54,613 an 11-byte entry), the prices (`dollars`) and the projection's lines (`projectionLines`). `tests/bench/billion-plan.test.ts` holds it to the engine's own counts at smoke size, and its billion-id figures to the stored sizes and range bytes the local and S3 runs recorded. |
| `lib/billion-stop-rule.cjs` | The local run's stop rule (`createStopRule`, `readSystem`): the load, free memory, the run's resident set, free disk and the wall time, each with its threshold; the two readers of free memory as pure functions of their text (`parseMemoryPressure`, `parseMeminfo`), each with a fixture test. |
| `lib/billion-watch.cjs` | The timer that guards a long phase (`createWatch`): it samples the resident set and heap every 25 ms, runs the stop rule every `checkEveryMs`, rejects `guard(promise)` the moment a tick finds a limit crossed, and records each phase's sampled peaks and longest event-loop block. A child of `billion.cjs` also gives it `orphaned()` and `onOrphaned()`, so it stops when its parent is gone. Used by `billion.cjs` and by the S3 suite's `--rehearse` and `--run`. `tests/bench/billion-watch.test.ts` holds it. |
| `lib/billion-record.cjs` | How a record writes its numbers (`stringifyRecord`, `readCount`): an integer of 10^11 or more (a result checksum, free disk bytes) is written as a string grouped in threes, `"3,274,862,592,000"`, so a record holds no run of twelve or more digits (the leak scan reads one as an account identifier); a smaller integer stays a number, every other non-integer is rounded to at most 6 decimal places (so no run of twelve digits can form), `NaN` and `Infinity` are written as `null` and a bigint is a `TypeError`; in memory every value stays a number, and `readCount` takes a canonically grouped string or a safe integer back as the number it spells and refuses anything else (leading zeros, `-0`, a value past 2^53 - 1). `billion.cjs` calls `stringifyRecord` once, where it writes the record. `tests/bench/billion-record.test.ts` holds it. |
| `lib/calibrate-billion-stages.cjs` | The billion suite's table of stages (`BILLION_STAGES`), its settings, the most each stage can request and the requests it is expected to make; the rehearsal's size limit (`checkRehearseSize`, 10,000,000 ids) and the memory floor with its arithmetic (`billionMemoryFloorMB`). |
| `lib/calibrate-billion.cjs` | The billion suite's stages: the sorted loads, the cold `intersect` and `intersectCount` of each shape and the point reads, run through the harness's own meter, discard ledger, load helper and ceiling check, and `runGuardedBillionSuite`, which runs them under the timer watch for `--rehearse` and `--run` (a stop exits 3).
| `lib/calibrate-multi-stages.cjs` | The multi suite's table of stages (`MULTI_STAGES`), its operand sets and shapes (`MULTI_POOLS`, `MULTI_SHAPES`), the near-miss layout (`planNearMissLayout`), the bound of a k-way read (`multiReadBound`), each stage's bound and exact expected requests (`projectMulti`, `expectedMulti`) and its knob. |
| `lib/calibrate-multi.cjs` | The multi suite's stages: the operands' loads and the cold `intersect` and `intersectCount` reads of each shape, run through the harness's own meter, discard ledger, load helper and ceiling check, each read held to the exact ids the layout holds. Also its projection-only report. |
| `lib/multi-counts.cjs` | The multi suite's requests, counted by running the real engine over the in-memory backend: each operand set's object sizes, each shape's cold `intersect` and `intersectCount` by pointer, tail and range requests and range bytes, with the content held to the layout's arithmetic before anything is created. |
| `lib/multi-evidence.cjs` | The check a finished multi run's results file is held to (`multiRunProblems`): the suite, finished, no count missed, the projection not exceeded, a bill, every stage's kept requests equal to the expected in both classes, each pool's recorded count and checksum equal to the suite's plan, each shape's checksum equal to its pool's, and each shape's reads exact, as many as asked, at the expected requests and under the bound. |
| `lib/large-counts.cjs` | Counts the large suite's requests by running the real engine over the in-memory backend: the operands' object sizes, each cold read's pointers, tails and ranges, each count verb's with the count it returned, and each `*Into` call repeated onto one destination, with its parts and PUT-class requests. The engine's module is passed in, so a test counts the source. |
| `lib/calibrate-process.cjs` | How a run stops and what it leaves behind: the gate that stops the workload's client and waits for what it sent before teardown (`interruptGate`, `stopThenTearDown`), the gate that refuses every send once the spend ceiling is reached, which the batch suite's workload client has (`ceilingGate`), what a failure records, its name, its code and its message, and what a signal exits with (`faultOf`, `failureOf`, `describeFault`, `exitCodeAfterSignal`), the SDK's own classes of retryable fault (`sdkFaultClasses`), the terminal's streams opened at startup and silenced on a hang-up (`holdTerminal`, `silenceTerminal`), results written without ever replacing a file (`writeResultsFile`), and the harness commit, marked when dirty (`harnessRef`). Kept apart from the pure guards so each can be driven in a test. |
| `lib/calibrate-samples.cjs` | The timed samples that survive a transient fault: what counts as one (`transientFault`), the ledger every timed sample runs through, which discards a failed one whole, records it beside its stage and runs it again, at most three a run and two a stage (`discardLedger`, `DISCARDS_PER_RUN`, `DISCARDS_PER_STAGE`), the wait for a failed sample's requests to answer (`quiesce`), a stage's requests with and without its discards (`keptRequests`, `discardedRequests`), and a rehearsal's injected faults (`parseFaultGets`, `injectFaults`). |
| `lib/calibrate-spread.cjs` | The spread layout: the calibration overlap with its shared chunks at keys spread uniformly over each segment, from a fixed seed, so the bytes between two shared chunks are chunks an intersect never wants. A pure function (`planSpread`, `spreadIds`) whose placement is reproducible and whose overlap, as a count and a sum, is known exactly. |
| `lib/calibrate-stages.cjs` | The one table of the calibration run's stages (`STAGES`), the most each can request and the most one of its samples can (`projectStages`, the pre-flight projection and the end-of-run check, with its allowance for discarded samples; `sampleBounds`) and the exact requests the engine is expected to make for each (`expectedReads`), plus the sweep list (`parseSweep`) and the steady-load stage's window, number of loads and the requests of each kind of load (`STEADY_KEEP`, `STEADY_LOADS`, `STEADY_LOAD_REQUESTS`, `steadyKind`). A stage the harness runs that is not in the table fails its test. |
| `lib/expected-figures.cjs` | Computes the figures the engine is expected to cost (and reads the committed `expected-figures.json`), from `range-counts.json` and the shipped estimator's prices: a cold intersect's GETs and dollars, the `andNot`'s and the `iterate`'s, and the bytes a spread layout reads. Nothing in it is measured on a cloud; `scripts/site-figures.cjs` holds every page that quotes one of them to the strings it gives. |
| `lib/range-counts.cjs` | Counts the requests of one cold read by running the real engine (and asks it, in memory, whether it collects by name at `keep: 12`, `collectsByName`): builds the layout on `MemoryStorage`, reads it through the built library, and counts what the storage driver and the registry were asked. Used by `range-counts.cjs` for the cost model and by the calibration harness, which counts the layout it is about to load before it spends anything, so what it expects of a real run is what the engine does on the same ids. It restates none of the planner's rules. |
| `lib/sizing-pages.cjs` | Which generated `SIZING` regions live on which page, and which charts `sizing.cjs` draws: one list, read by `sizing.cjs`, which writes them, and by `scripts/site-figures.cjs`, which leaves exactly those regions to `pnpm bench:sizing:check` and refuses any other `SIZING` marker |
| `lib/resolution-heap-range.cjs` | The range `sizing.cjs` publishes for the heap a filled resolution cache's entries take against the bytes it counts for them (`heapRange`): the Node major version and the lowest and highest multiple in `resolution-heap-results.json`, to one decimal. It refuses a file with no Node version it can read, no shapes, or a shape without a positive, finite multiple, since no gate runs the harness that writes it. Held to that by `tests/bench/resolution-heap-range.test.ts`. |
| `lib/sizing-markers.cjs` | The one reader of `SIZING` markers, for `sizing.cjs` and `scripts/site-figures.cjs` alike, so the two agree on where every region begins and ends: each takes every comment shaped like a marker for one, so a page quotes none, and refuses a malformed one |
| `lib/log-chart.cjs` | The log–log chart `sizing.cjs` draws its two charts with, in the crossover chart's style, once for each theme: a card and palette of its own, every line and region named in words, and in-plot text ringed in the card's colour. It refuses rather than draws a point outside the axes, a label past the card's edge, within a third of an em of another label, across a line or a marker's dot, or on the wrong side of the region it names, and an axis from zero |
| `lib/elasticache-prices.cjs` | ElastiCache's reserved prices for every catalogue node type, and the one reader of AWS's price list they are held to: each node on its full key, `NodeUsage:<type>`, and a key that matches none or several refused |
| `lib/calibration-figures.cjs` | Every figure a calibration run lets the project publish, derived from the run's evidence, the pricing profile and the library's own constants — and a refusal for evidence that does not reconcile with itself. `tests/docs/calibration-reports.test.ts` holds the latest run's report and the benchmarks page to it as it stands, each earlier report to the model recorded for it, and `scripts/site-figures.cjs` takes the site's single-bucket figures from it. |
| `lib/remove-all.cjs` | Takes markup out of a page's text for the gates that read what a reader sees (`scripts/site-figures.cjs`, `scripts/site-replay.cjs`, `calibration-figures.cjs` and the docs tests): a replace repeated until nothing matches, since removing one comment or tag can join the text around it into another |
| `lib/built-digest.cjs` | The digest of the built folders `bitmap-api.cjs` imports (`builtDigest`) and the gate's reading of a pass's `environment.built` (`builtProblems`: required of a pass numbered after 6, checked for shape wherever present). `tests/bench/built-digest.test.ts` holds it. |
| `lib/tree-state.cjs` | Whether a pass's tree was the commit's own (`treeState`: `clean` when only the bench's own results file differs, else `dirty` with the paths that differ, sorted and capped, and their total) and the gates' reading of those fields (`treeProblems`). |
| `lib/load-settle.cjs` | The wait `scale.cjs` makes before it measures: until the 1-minute load has been under the threshold (2.5) at two readings a minute apart, both after at least 3 minutes, giving up at the longest wait (30 minutes; 0 skips the wait, and under 4 minutes but above 0 it can only time out), with the load reader, clock and sleep injected so `tests/bench/load-settle.test.ts` runs it in milliseconds. A timeout is returned (`met: false`), not thrown. |
| `lib/tail-bytes.cjs` | The size of a reader's first (tail) read, parsed from `DEFAULT_TAIL_BYTES` in the format source rather than restated, for `scale.cjs`'s rendered sentence and `scripts/site-replay.cjs`, which both count that read the byte counter leaves out (`readTailBytes`; fails naming the file when the constant is missing or not a positive integer) |
| `lib/work-folder.cjs` | A bench's temp folder, removed however the process ends (`make`). |
| `lib/work-folder-sentinel.cjs` | The detached process `work-folder.cjs` starts: it removes the bench's folders when the pipe from the bench closes, which is when the bench is gone. |

## Adding a harness

- **Open with a header that says why it exists** — what claim it measures and what would be wrong without it.
  Every file here does, and it is the part a later reader most needs.
- **Write a results file, not only a log line.** A measurement that is not recorded does not exist: a figure
  measured on every pull request is still owed if its numbers go to a container's stdout and nowhere else.
- **Gate any figure you publish.** A number that reaches the site is checked against its results file by
  `scripts/site-figures.cjs`; add it there, or the page can drift from the run. A calibration run's figures come
  out of `lib/calibration-figures.cjs`, which the run's report, the benchmarks page and the site all share.
- **List it here.** `tests/docs/directory-readmes.test.ts` fails if a file in this directory has no row in a
  table here, or if a row names a file that does not exist.
