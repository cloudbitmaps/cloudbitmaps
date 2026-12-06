# Estimate your own cost

[What it costs at your size](sizing.md) prices three example deployments. This page is how to price yours: call
`estimateCost()` with your workload for a plan, or `groundedReport()` with the size a segment's `stat()` reports for
what a real segment costs. The [benchmarks page](../benchmarks.md) charts exactly where pay-per-use beats one Redis-HA
cluster, whatever the data size, drawn from this same estimator and turned into build-breaking CI assertions, so the
numbers cannot drift ahead of reality.

The estimator is in its own package, `@cloudbitmaps/tools`: offline tools that need nothing internal from a store.
Install it beside the library, or alone where you only plan:

```bash
pnpm add @cloudbitmaps/tools
```

It is a planning tool, not part of reading or writing a set. Its price lists are as old as the release that ships
them, so for a decision that turns on the price, pass your own (see [the profile](#cost-estimate-it-then-ground-it)
below).

## Cost: estimate it, then ground it

CloudBitmaps can tell you what a workload will cost, and what your real segments are costing, because the library owns
the storage and the cache. The model has six terms and no per-id write:

- object-store **GETs** for point reads;
- GETs for **intersections**, each operand's pointer and index as well as its chunks;
- the requests of a **load**: the object's write and what `store.load()` does around it;
- the **pointer refresh** a long-lived reader pays;
- the **retention sweep**: the registry reads and writes of a retirement and a purge;
- **storage**.

Each request count is one the engine is tested to make.

**Planning** (pure, no instance needed — sizing, sales, what-if):

<!-- SIZING:GUIDE_EXAMPLE:START -->
<!-- typecheck -->
```ts
import { estimateCost } from '@cloudbitmaps/tools';

const report = estimateCost({
  segments: [{ sizeBytes: 6e8, count: 2 }], // or { cardinality }
  workload: {
    readsPerSec: 200, // point reads; each cache miss is at most one GET
    cacheHitRate: 0.8, // hits are free
    intersectsPerSec: 1, // priced cold: each operand's pointer and index are read too
    chunksPerIntersect: 20, // the range requests it makes for its chunks: 2 operands × 10
    loadsPerMonth: 30, // one store.load() a day, single-part
    hotSegments: 2, // segments a long-lived reader keeps reading: each refreshes its pointer every 2 s
  },
});
report.monthlyUSD.byOp; // { reads: ≈42, intersects: ≈25.2, storage: ≈0.0257, loads: ≈0.00037, pointerRefresh: ≈1.05, retention: 0 }
report.monthlyUSD.total; // ≈68.4
report.redisBaseline; // $142.35 a month: the cheapest cluster in the catalogue that holds 1.12 GiB, 1 shard of 3 cache.t4g.medium nodes
report.verdict; // 'win' — 'win-big' | 'win' | 'lose-zone', never hides the lose case
report.redisCrossover.readsPerSec; // ≈ 672 sustained reads/s at THIS report's 80% cache-hit rate (≈ 134 at 0%)
```
<!-- SIZING:GUIDE_EXAMPLE:END -->

Both functions refuse input they cannot price, with a `ValidationError`: a key they do not take, at any level (a misspelt `segments[0].size`, `workload.readsPerSecond` or `pricing.storage.getPerMilion`; the message names the key and where it sits), and a workload or rate card so large that a cost is not a finite number of dollars. `estimateCost` also refuses a segment `count` that is not a whole number.

**Grounded** (a segment's real size, which `stat()` reports from the registry row's summary, which records the size of
the generation's object, or from its `.crbm` footer when the row has no summary to use — exact, no payload reads):

<!-- typecheck: store -->
```ts
import { groundedReport } from '@cloudbitmaps/tools';

const { sizeBytes } = await store.segment('active-us').stat();
const report = groundedReport({
  storageBytes: sizeBytes,
  workload: { readsPerSec: 200, cacheHitRate: 0.8 },
});
report.assumptions.grounded; // true — storage is this segment's real, measured size
```

`sizeBytes` is the bytes of the segment's current generation in storage, so the report prices what the bucket holds, not
an estimate from the id count. It is `null` for a segment with no generation and on a store whose source cannot report
one; `groundedReport` then prices storage at $0, sets `assumptions.grounded` to `false` and says so in the notes, so a
missing size never reads as a confident $0. Pass `storageBytes: 0` for a segment you know is empty. To price several
segments together, sum their sizes into one report, checking each for `null` first: JavaScript adds `null` as `0`, so
a sum would hide a segment that was not measured. If your store sets `cache.genTtlMs`, pass the same value as
`workload.genTtlMs`: the model prices the pointer refresh at the store's default, 2 s, unless you do.

Rates are a pluggable `PricingProfile` — `{ name, storage: { getPerMillion, putPerMillion, storagePerGiBMonth,
requestsPerPointerRead?, requestsPerSizedRead? }, redis }`, default `AWS_US_EAST_1_ONDEMAND` (`aws-us-east-1-ondemand`)
from the fact-checked published pricing; override it for your region/cloud. [What it compares
against](#what-it-compares-against) covers `redis`. The report is honest: `verdict` always includes the lose-zone, and
`assumptions.notes` lists the model's simplifications (same-region egress free; request cost from your supplied workload
rates, not derived from live metrics; how many GETs each intersection was priced at; and, when you leave `loadsPerMonth`
or `hotSegments` unset, that **loads** or **the pointer refresh are not modeled** — disclosed rather than silently
under-counted; what a retirement and a purge were priced at, when you set `retirementsPerMonth` or `purgesPerMonth`;
and, last, which Redis it compared with and how it priced it).

### What it compares against

The verdict compares the bill with **the Redis that would hold the data**: the cheapest ElastiCache cluster that
holds the report's stored bytes, in memory or, on a data-tiering node, in memory and SSD. `report.redisBaseline`
names it: its monthly price, the node type, the shards, the nodes, and whether they tier to SSD.
<!-- SIZING:COMPARES:START -->
Every shard is a primary and two replicas, AWS's best practice, and each node keeps back the 25% of its memory ElastiCache reserves by default, at AWS's us-east-1 on-demand prices (`ELASTICACHE_REDIS_US_EAST_1_ONDEMAND`). So 200 MB is priced as three `cache.t4g.micro` nodes at $35.04 a month, 20 GB as three `cache.r6g.xlarge` nodes at $900 a month, and 2 TB as three `cache.r6gd.16xlarge` nodes at $27,325 a month: a data-tiering node, which keeps the values read least recently on its SSD.
<!-- SIZING:COMPARES:END -->

<!-- SIZING:GUIDE_LEANINGS:START -->
It is the cheapest cluster of one kind, not the least Redis could cost, and its choices lean both ways. Toward Redis: the data is held at its compressed size, where a native Redis bitmap is sized by its highest id, so sparse ids take more memory than this; among node types the cheapest fit wins; a data-tiering node counts its SSD in full, though ElastiCache [moves no item larger than 128 MiB](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/data-tiering.html) to it; and every node keeps back only the 25% reserved by default, where AWS [advises 30% on small nodes and 50% on micro ones](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/redis-memory-management.html) in production. Toward CloudBitmaps: the nodes are on-demand, every shard has two replicas, the engine is Redis OSS, and burstable `t4g` nodes are priced only as one shard. Reserved nodes, fewer replicas, or [ElastiCache for Valkey](https://aws.amazon.com/elasticache/pricing/), which AWS prices 20% lower a node, each cost less, and against them the saving is smaller. So does the Redis of the planning example above: bought all three ways, it costs $51.39 a month on one year with nothing upfront, and $34.27 a month on three years paid upfront, where CloudBitmaps costs $68.35. It prices nodes, not quotas: a cluster of more than 90 nodes needs AWS to raise ElastiCache's [default quota](https://docs.aws.amazon.com/general/latest/gr/elasticache-service.html#limits_elasticache), which it [raises to at most 500 nodes a cluster](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Shards.html) on Redis OSS 5.0.6 to 7.1 or Valkey 7.2 and later, and data that needs more is several clusters, at the same price a node.
<!-- SIZING:GUIDE_LEANINGS:END -->

A report on one segment sizes its Redis to that segment alone, so the baselines of a store's segments do not add up
to the store's. To judge a store, price all its segments in one `estimateCost()`, or one `groundedReport()` of their
summed sizes. To alarm on one, sum the
segments' `monthlyUSD.total` and compare the sum with the Redis you would run for the store, as
[the cost gauge](dashboards.md#2-cost-gauge-groundedreport--a-scheduled-sample) does: a per-segment verdict against that
whole price fires only when one segment alone costs more than all of it. Two ways to compare differently:

- **One cluster you name**, whatever the data size: `pricing: { ...AWS_US_EAST_1_ONDEMAND, redis: { monthlyUSD } }`.
  <!-- SIZING:ONE_CLUSTER:START -->
  `ONE_REDIS_HA_CLUSTER` is the one the benchmarks page charts: a primary and two replicas of `cache.m7g.large`, $346 a month. The catalogue leaves that node type out: three `cache.m6g.large` of 6.38 GiB each cost $326, so it is a fixed point to compare with, not a price the estimator picks.
  <!-- SIZING:ONE_CLUSTER:END -->
- **Your own prices**: `redis: { sizedToData: { source, nodeTypes, replicasPerShard, reservedMemoryFraction } }`,
  each node type `{ name, memoryGiB, hourlyUSD }` with `ssdGiB` for a data-tiering node and `maxShards` to cap it.
  [ElastiCache for Valkey](https://aws.amazon.com/elasticache/pricing/), also Redis-compatible, costs AWS's stated
  20% less a node than the Redis OSS prices the default uses.

### The read crossover

`redisCrossover.readsPerSec` is the sustained point-read rate at which pay-per-use GETs cost more than
`redisBaseline`, once storage and the pointer refresh are taken out of it. It is not a ceiling on the library —
it is a property of three inputs, and of the data size, which sets the Redis:

| Input | Default | Change it and |
| --- | --- | --- |
| `cacheHitRate` | `0` | Every read is billed. A working cache moves the crossover by the reciprocal of the miss rate — 80% hits is 5× the reads for the same bill; 100% is `Infinity`. |
| `hotSegments` | `0` | The pointer refresh comes out of the baseline before any read is priced, like storage: a hundred hot segments at the default refresh cost about $53 a month, which can be more than the whole Redis a small store is compared with, and the crossover is then 0. |
| `pricing.storage.getPerMillion` | `$0.40` | Your region's or your committed rate; the formula is the spec, the rate is yours. |

### What each term counts

- **An intersection is priced cold**: 2 reads for each operand (`operandsPerIntersect`, 2 by default, `exclude`
  operands included), its pointer and then its index in one read of the object's tail, before the chunk range requests it
  makes (`chunksPerIntersect`). `chunksPerIntersect` counts chunk range requests, not chunks: chunks that lie within 256 KiB of each other are read in
  one request. Two segments whose shared chunks each need r range requests make 4 + 2r GETs: 6 GETs, $2.40 per million
  at the default GET price, when the 100 shared chunks lie together and take one range each (measured on S3 in region: [the run](../benchmarks.md#the-in-region-run--run-2026-11-03-56b81) made 6).
  An `exclude` of an intersect of two or more segments is read in batches of the surviving keys it holds, half of
  `concurrency` keys (16 of 32 by default) a batch. Where the survivors' chunks sit together in the exclude's object, 1,000
  surviving keys cost the exclude itself 63 range requests, where reading each key on its own makes 1,000, and the whole
  intersect 65, where it makes 1,002 (counted on the in-memory backend with 250 ids a chunk, read a chunk at a time as `intersectInto` does; a consumer
  that takes the ids one at a time makes smaller batches, 65 requests for the exclude with no storage latency and 125 at
  20 ms a request). It never costs more than one request for each surviving key that holds a chunk of the exclude
  that the cache lacks, and a chunk that is already being read is joined, not read again. A key whose intersection is empty
  asks for nothing, so a large opt-out list costs requests only where the survivors reach it. A source with no `getChunks`,
  and an `exclude` with no generation, still read per key, one request for each such key.
  Count these with the others in `chunksPerIntersect`; an `andNot` and a union read an exclude's chunks with the
  includes', as ranges of their own.
  **A batch trades bytes for requests.** Survivors spread thinly through a dense exclude are read as parts of the same
  ranges, as an include's chunks are (chunks within 256 KiB of each other, up to 1 MiB a request), so they cost fewer
  requests and more bytes: with a survivor every 31 keys of an exclude of 1,000 chunks of 8 KiB, reading each key on its own makes 32 requests for
  262,656 bytes and a batch makes 8 to 10 for about 5.7 to 6.2 MB, by where its batches fall (at 25 ms a request and 100 MB/s
  that is about 83 ms against 105 ms, about 27% longer). Inside the bucket's region S3 bills no bytes read, and the requests saved are
  the saving; across regions the bytes are billed, and one request costs about what 20 KB of cross-region transfer does,
  so such a shape can cost more. Limiting it needs a gap option on the chunk source, which it does not have.
  A segment whose chunks all arrive with its tail read takes no range request: when the whole object fits the tail read and its
  chunks total at most the reader cache's share per reader (`cache.readerMaxBytes` over `cache.readerMax`, 64 KiB by default),
  the reader keeps them, so such an operand makes 2 GETs, its pointer and its tail, and a cold intersect of two of them 4 (counted
  on the in-memory backend: the in-region run's segments were larger than a tail read, so it did not measure this). **The requests saved are
  not the whole bill.** A layout that spreads the shared chunks over an object reads most of the object to get them: the
  requests fall and the bytes read rise. Inside the bucket's region S3 Standard bills no bytes read; across regions it
  bills them, and that can cost more than the requests saved. There is no setting for it: run readers in the bucket's
  region, and size `chunksPerIntersect` from the requests you expect, which the
  [sizing guide's overlap tables](sizing.md#how-much-the-overlap-matters) show for both layouts. An operand whose index outgrows the reader's 256 KiB tail read (tens of thousands of chunks) makes one more GET, to read
  it whole, when its segment is encrypted or its row has no summary the store can use; a cleartext segment's row records
  how many bytes its open needs, so its tail read is sized to take the whole index and costs no more than a narrow
  segment's. An intersect slow enough to outlive `cache.genTtlMs` reads its pointers again; add either to
  `chunksPerIntersect`. `cacheHitRate` does not apply to intersections, so a long-lived reader that answers
  repeats from its cache pays less than the report says, and pays the pointer refresh instead.
- **A cold `count()` is one pointer read.** The row records the current generation's id count, so a count reads no
  object, whatever the segment's size or index width, encrypted or not (one request on every backend, held by a test
  that counts the requests). A cold `stat()` is the same pointer read: the row's summary records the object's size
  too. A row with no summary it can use is read from the object, which adds the tail read, and a range read for an
  index longer than the tail read (tens of thousands of chunks). Counts and stats within `cache.genTtlMs` are free
  beyond the pointer refresh.
- **A load** is `requestsPerLoad` PUT-class requests for the object (1 by default; a multipart write of P parts is
  P + 2), plus what `store.load()` adds: the pointer's write, PUT-class on S3, and five GETs: three pointer reads (the
  row before the publish, again before the delete, and once after it, which sees a rollback that landed between that
  read and the delete) and two checks, each a single request on every backend (a `HeadObject` on S3), that the next
  generation number is free and that the current generation's object is there. The load reads no index: the row's summary of the current
  generation gives its guard the size, and its publish is written against the row the load read, with no read of its own. The
  row records which generations the load keeps, so the load then deletes by name the generations its publish pushed out
  of the window, a request S3 does not bill, and lists the segment only on every 16th generation, which adds a
  PUT-class request and two pointer reads there and makes no check that the current object is there, a sixteenth of each
  a load on average. That is a segment with a full window behind it, whose row carries a summary and a list of kept
  generations, at any `keep` from 1 to 64, and about $12.34 per million single-part loads at the default prices
  (derived from the counted kinds, weighted as every 16 generations make them: 15 loads that delete by name and one
  that lists). The requests are counted by the engine's tests at every `keep` from 1 to 64
  ([the run](../benchmarks.md#the-in-region-run--run-2026-11-03-56b81) measured each kind of load at `keep: 12`, each in
  the requests counted here); a segment's first two loads collect
  nothing and make fewer requests, and the first load onto a row with no summary of its current generation (one a
  rollback left when it could not open the key, one a registry of your own stores without one, or one this store cannot use) reads that
  generation's index, a tail read, in place of the check that its object is there. A publish
  that loses a race to another writer reads the pointer again, and a load whose check finds the number taken (a
  crashed load's object, or the generations a rollback left above the pointer) lists the segment to number past it
  and lists again to collect, two PUT-class requests and two more pointer reads, and one check fewer. So does every load with a `keep`
  above 64, whose window is wider than the 64 generations a load deletes by name from and which therefore lists to collect: one more PUT-class request and two more
  pointer reads than a load that deletes by name, and one check fewer, which the model does not price: it counts a load at a `keep` from 1 to 64. The first load over a row with a pointer and no ledger (a registry restored without one) lists twice when its number was free (once to seed the ledger, once to collect) and writes the window a count by `keep` keeps in the same write as the pointer, with no separate write, after one 104-byte footer read for each generation it keeps and each live-leased one beside them, run eight at a time, and, when it has a clock, one more read of the row just before, for the leases. A load after a rollback lists twice when the generations the rollback left above the pointer hold its number (once to number past them, once to collect), and otherwise lists only to collect where its `keep` calls for a listing.
  These are a cleartext segment's counts: an encrypted segment's load reads its row once more, after its ids and
  before it unwraps the key, one more GET ($0.40 per million at the default prices), which the model leaves out, as
  it leaves out the key-management calls an encrypted load makes. Loads are cheap by construction: a thousand
  100-part loads a month is about $0.52.
- **The retention sweep** is priced per segment, from the registry requests `retireExpired` makes, which a store
  that counts its requests measured. Set `retirementsPerMonth` and `purgesPerMonth` (at a steady state the same number,
  a `tombstoneGraceMs` apart), and `conditionalDelete` to what your registry reports (`true` by default, which is what S3 on AWS reports; `AzureBlobStorage` and a `GcsStorage` report `false` unless you set their options (`removeRows: true` for Azure Blob), so set `false` here for them):

  | Per segment | Reads | Writes | Deletes |
  | --- | --- | --- | --- |
  | A retirement, `conditionalDelete` on | 8 | 2 | 1 |
  | A purge, `conditionalDelete` on | 5 | 0 | 2 |
  | Each later sweep, `conditionalDelete` on | 0 | 0 | 0 |
  | A retirement, `conditionalDelete` off | 7 | 2 | 0 |
  | A purge, `conditionalDelete` off | 4 | 1 | 0 |
  | Each later full sweep, `conditionalDelete` off | 2 | 0 | 0 |

  One of a purge's reads is the request that asks the storage service how old the row is (a HEAD on S3, a metadata
  request on GCS and Azure Blob), which the sweep makes once a segment's own grace has passed; a registry of your own
  without `rowAgeMs` makes one read fewer.

  With it on, a purge removes the row and every pointer to it, so a purged segment costs the sweep nothing again. With
  it off, a purge rewrites the row as a tombstone, and every later full sweep reads what is left, two objects a purged
  segment; the model prices that last row in prose only, since how often you sweep is yours. Reads are priced at the
  GET rate and writes at the PUT rate; a delete is counted and priced at nothing, because S3 bills none. At the default
  prices a segment retired and purged costs $15.20 per million with the gate on and $19.40 per million with it off.
  At fleet scale, a fleet that retires and purges 2,000,000 segments a month pays $30.40 a month with it on and
  $38.80 with it off, and with it off, once a year's 24,000,000 tombstones are left, each full sweep reads 48,000,000
  objects, $19.20, where with it on a sweep reads only the segments that are live or inside their grace.
- **The pointer refresh**: a long-lived reader re-reads a segment's pointer when it reads the segment after
  `cache.genTtlMs` has passed. So each hot segment costs at most one GET per `genTtlMs`, 1,314,000 a month at the
  default 2 s, about $0.53, and the whole term at most one GET per point read. Pass `hotSegments` for the segments
  each reader keeps reading, and **`readerProcesses`** for how many readers keep them: each refreshes on its own,
  so ten processes reading the same hundred segments pay ten times one's refresh.
  It is priced at `workload.genTtlMs`, 2 s by default: pass your store's `cache.genTtlMs` if it sets another. Raising the TTL lowers it, at the price of
  a new load taking longer to become visible; `0` turns the timed refresh off, and the term with it: a reader then
  re-reads a pointer only on an eviction, a read that finds its generation swept, or an invalidation.

  It assumes each hot segment stays open in the reader's cache: 1,024 segments by default (`cache.readerMax`), and
  64 MiB of parsed indices, a fixed 3.75 KiB for each open reader, and the chunk bytes a reader keeps of a small generation (`cache.readerMaxBytes`). A read
  of a segment the cache evicted opens it again, a tail read, when it needs the index or a chunk the chunk cache does
  not hold (`iterate` and the combines always do; a `has()` whose chunk is cached, a `count()` and a `stat()` do not,
  where the row has a summary the store can use),
  which the model does not price, and the report says so when `hotSegments` is past 1,024. On an encrypted segment it
  also unwraps the key again, a request to your keystore, which the model leaves out as it leaves out every keystore
  call; an open that starts from the object sends its tail read beside that request, so when the keystore fails the
  tail GET was sent and is billed all the same, for each attempt, which the model also leaves out. Its pointer is not
  read again for the eviction: the store keeps the segment's resolution apart from its reader (up to
  8 × `cache.readerMax` segments), and reads the pointer when that lapses, which is the refresh priced here. A
  store with no timed refresh keeps none, and reads the pointer at every reopen, unpriced. Nor does the model price the
  index each reader opens again after every load. Size the caches to keep the hot set open.

**An erasure is not in the model.** Beside the reads that search a segment's generations, an erasure that deletes an
object a load may still publish (above the pointer, a first load's object on a segment with no generation yet, or one
no read of the segment can open) renews the segment's registry row before it deletes it, reads the row again before
each such delete, and once more after the last: on a segment with no generation yet, `4 + n` registry reads and 1
write for `n` objects, where an erasure that deletes nothing reads the row once (counted at the registry the S3, GCS
and Azure Blob drivers share). The collection an erasure runs below the pointer reads the row once more after its last
delete too, and the erasure reads it once more, one read per call, after its last listing of the bucket when that
listing names the generation the erasure found current or its own rewrite, which it skips while the row's ledger names
it with the checksum of the object it read or wrote. It opens again every other generation it found clean, one open
each, which `eraseSubject`'s per-op budget does not charge again (on a segment with no generation yet, that is every
object it found clean, with no registry read added). An erasure that finds the id only
in generations below the pointer, on a row whose ledger of known generations names what it deletes, writes the row once
before its first delete, to take those names out of [the ledger](correctness.md#ledger-loses-what-it-deletes): 8 registry reads and 1 write; where the ledger names nothing it deletes, the
write renews the row's `pointerId` instead (8 reads and 1 write), and on a row with no usable
ledger it is 9 reads and 1 write, which also opens the current generation again; a call whose row's `pointerId` or ledger another write
already changed since it read it makes no write of its own; a rewrite of the current generation is 10 reads and 1 write (counted at the registry the S3,
GCS and Azure Blob drivers share, over an in-memory store, for a segment with one older generation that holds the
id). Each of these is paid once per affected segment,
since the next run finds nothing to delete. The ledger write moves the row's token, so a load running on that segment
at that moment is refused (`superseded`). A renewal that gets no answer
waits up to 3.5 s in all before it gives up, within one segment, and `eraseSubject` erases 8 segments at once by
default. A renewal on a segment with a generation moves its `pointerId`, so each store reading it opens its current
generation again once, at its next refresh: one tail read where the generation is cleartext and its row has a summary (which sizes the read to take the index), and a
range read for the index as well where it is encrypted, or the row has no summary, and the index does not fit in the tail read. See [what an erasure
costs](erasure.md#find-an-id-and-erase-it).

**The default `checkConsistency` makes one object-store request per healthy segment, and lists only a segment it cannot
confirm.**
It asks whether the segment's current object is there with a zero-length tail read: a `HEAD` on S3, a metadata request
on GCS, the properties on Azure Blob. With `{ summaries: true }` it opens each current object to compare the row's
summary with it. For a row with a clear summary that open's own tail read answers whether the object is there, so the
segment costs the open and nothing more; a sealed summary (opened with the keystore) is asked about first, so its
segment costs the zero-length read and then the open. When the zero-length read fails in any way, or the open fails
before its first read answered (a missing object, among them), the listing of the segment's objects decides, so a
segment that looks torn or unreadable costs that listing as well.

The model does not price it, since a consistency check is a run of your own, not a rate. At the default prices a
million healthy segments cost $0.40 on S3 and GCS for the default check, and for the open of `summaries: true` where
the summaries are clear (`requestsPerSizedRead` of 1). On Azure Blob the default check costs $0.40 (one request) and
the open $0.80 (two). The open's tail read is sized from the summary, so a wide segment's index comes with it and adds no
range read. Each listing of a
segment that does not confirm costs a list request on top: $5.00 per million on S3. The registry reads are separate: the scan reads every row, and each segment's row once more.

**`generations: true` adds one footer read, 104 bytes, per generation the row's ledger names, and no listing.** A
ledger names the generations the row made current and has not decided to delete: 2 per segment at the default `keep: 1`
(the one below the pointer and the current one), and up to 128 (up to 192 with leases) on a destination an `*Into` call wrote. A generation the
ledger names whose object is gone costs the read that finds it so (a missing object is a billed request too), and a row
whose ledger cannot be used costs none. A footer read is a tail read: one request on S3 and GCS, two on Azure Blob
(`requestsPerSizedRead`). At the default prices, derived from the model's `getPerMillion` of $0.40, a million segments
at `keep: 1` cost $0.80 on S3 and GCS and $1.60 on Azure Blob for these reads, on top of the default check's $0.40 on
each (so $1.20 and $2.00 in all); a million segments of 128 known generations each would cost $51.20 on S3 and GCS and
$102.40 on Azure Blob for the footer reads, on top of the same $0.40. The reads are counted by a test: 2 footer reads and
one zero-length read per segment at `keep: 1`, and 128 and one for a ledger of 128.

One result differs from a check that listed every segment: a store that answers reads but refuses listings (an identity
without list permission, or a listing-only outage) reports each object that is there as present, where every segment
was reported errored.

**A pointer read is one request on every backend**: S3, GCS and Azure Blob each answer it with a single GET whose
headers carry the version beside the bytes. **A tail read needs the object's size.** S3 and GCS answer it with a single
suffix-range GET whose `Content-Range` carries the size; Azure Blob takes no suffix range, so there it is two requests,
the properties and then the bytes. The pricing profile prices the two apart: `storage.requestsPerPointerRead` (1 by
default) for each pointer read, and `storage.requestsPerSizedRead` (1 by default) for each tail read. For Azure Blob,
set `storage.requestsPerSizedRead: 2` and leave `requestsPerPointerRead` at 1; a range request of chunks and a point read of one chunk are one request each, and
S3 and GCS keep both defaults. Each count above is held to the engine by a test that counts its requests, on S3's
request shape, and each backend's own tests pin the requests it makes (a pointer read in one everywhere; a tail read in
one on GCS and two on Azure Blob), so the model moves when the engine does. The
[benchmarks page](../benchmarks.md#the-in-region-run--run-2026-11-03-56b81) has the request shapes measured
on real S3.

**See it at three sizes.** [What it costs at your size](sizing.md) prices a small, a medium and a large deployment
with this function, term by term, and says where a standing cache still wins.

### Many small segments, refreshed often

**Every load is a whole new generation, so every refresh pays the same requests, however small the segment.** A steady single-part
`store.load()` of a segment on S3 makes 2 PUT-class requests (the object and the pointer's write), 5 GET-class
requests and one delete, 8 requests, with the delete free (the counts are in the [load term](#what-each-term-counts)
above and are **measured** at `keep: 12` in [the in-region run](../benchmarks.md#the-in-region-run--run-2026-11-03-56b81)).
At the default prices that is $12.00 per million loads that delete by name (2 × $5.00 + 5 × $0.40, **derived**). One
load in sixteen lists the segment to collect instead: 3 PUT-class requests, 6 GETs and the delete, 10 requests; a load
that lists costs $17.40 a million. Averaged over a whole cycle of 16 loads, a load makes 130 / 16 = 8.125 of these
requests and costs (15 × $12.00 by name + $17.40 for the listing load) / 16. That is $12.34 per million single-part
loads on average (**derived**, as the benchmarks page derives it under the run's table). The price does not shrink with the segment: a
segment of a few hundred ids pays the same requests as a megabyte one, and for a small segment the requests, not the
bytes, are the bill.

Cost is therefore segments × refreshes × $12.34 per million (**derived**, worked here for a 30-day month):

| Segments | Refreshed | Loads a month | Requests a month (8.125 each) | Dollars a month at $12.34 per million |
| --- | --- | ---: | ---: | ---: |
| 100,000 | 4 times a day | 100,000 × 4 × 30 = 12,000,000 | 12,000,000 × 8.125 = 97,500,000 | 12 × $12.34 = $148.08 |
| 100,000 | every hour | 100,000 × 24 × 30 = 72,000,000 | 72,000,000 × 8.125 = 585,000,000 | 72 × $12.34 = $888.48 |

The figures leave out
storage and the reads your readers make, and assume a cleartext segment on S3 at list prices (an encrypted load adds a
GET and key-management calls). They price the pointer's reads and write as S3 requests, which they are with the S3
driver, whose registry rows live in the bucket; a registry of your own bills its own way.

**Why the library does not pack segments into one object, or batch their publishes.**

- **A generation is the unit everything else names.** An erasure rewrites a generation, a lease holds one, a rollback
  moves the pointer to one and collection deletes one. Segments sharing an object would share that unit: erasing an id
  from one segment would rewrite the others' bytes, and rolling one back would move or hold the others with it.
- **A store has no write across objects or rows.** A load's publish is one conditional write to one segment's row, and
  the registry port offers no multi-row transaction. A batched publish of N segments would be N conditional writes that
  can each succeed or lose a race, which is N publishes with the same requests.

**The levers that remain:**

- **Publish only what changed.** `load()` never compares: loading the ids a segment already holds writes a newer
  generation of the same ids and pays every request above. Nothing in `guard` (`minCardinality`, `minRetained`,
  `maxGrowth`) skips an unchanged publish, and `load()` has no dry run, so detect change in your own code and call
  `load()` only when the source moved. One way is to record the source's version (a modification time, an object version
  id, a sequence number, a run id; not an ETag or a checksum of a file of the ids, which is a digest of them) in the
  load's `metadata`, which the same write that moves the pointer stores, and compare it with what
  `seg.stat()` returns before the next load: one registry read, $0.40 a million (**derived**), against the $12.34 of the
  load it skips. Keep anything derived from the ids themselves, such as a digest, out of `metadata`: an erasure carries
  metadata over unchanged ([the loading guide](loading.md#metadata-what-a-generation-was-computed-from) says why).
- **Refresh each segment only as often as it needs.** The bill is linear in refreshes: the hourly row above costs six
  times the four-a-day row.
- **Keep `keep` at 64 or less.** At any `keep` from 1 to 64 a load makes the same requests and deletes one generation;
  a lower `keep` saves storage, one whole copy for each generation fewer (the default is 1). `keep: 0` also skips the
  zero-byte check of the generation it supersedes, which it deletes at once: $11.60 a million by name and $11.96
  averaged over a cycle (**derived**), at the cost of leaving no earlier generation for a rollback, and of making a
  read still fetching from the superseded generation resolve again, and a pin of it fail, for any chunk not yet fetched;
  the [loading guide](loading.md#generations-and-keep) keeps `keep: 0` for a large segment, where a re-read is cheaper
  than a second copy. A `keep` above 64 is
  the one load option that adds requests: a load deletes by name only from a window of at most 64, so every load lists
  to collect, as the sixteenth of a cycle does, and costs what that load costs, $17.40 a million (**derived**). That is
  one more PUT-class request and two more pointer reads than a load that deletes by name, and one check fewer: $5.40 a
  million more than it, and $5.06 more than the $12.34 average.
- **`materializeMany` for outputs of shared operands.** Many outputs computed from the same stored operands read each
  operand once per group of outputs, one group when they fit the memory budget
  ([the guide](loading.md#many-outputs-from-one-pass-materializemany)). Each output is still published as its own
  generation, and since the call takes a `keep`, each output's publish lists to collect, as an `*Into` given a `keep`
  does: $17.40 a million (**derived**), more than a plain load's $12.34. It saves operand reads, not the publish floor.
