# CloudBitmaps

[![npm](https://img.shields.io/npm/v/@cloudbitmaps/roaring?logo=npm&label=%40cloudbitmaps%2Froaring)](https://www.npmjs.com/package/@cloudbitmaps/roaring)
[![CI](https://github.com/cloudbitmaps/cloudbitmaps/actions/workflows/ci.yml/badge.svg)](https://github.com/cloudbitmaps/cloudbitmaps/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/node/v/@cloudbitmaps/roaring)](https://nodejs.org)

CloudBitmaps stores large sets of integer ids, such as an audience or a cohort, in your own object-storage bucket and
reads them from anywhere: `has`, `count`, `iterate`, `intersect`. There is no server or cache to run. You compute a set
upstream (a warehouse query, a nightly job), load it, and query it, from a script or a stateless function. It is
built on [Roaring Bitmaps](https://roaringbitmap.org/), the compressed-bitmap format behind Lucene, ClickHouse, Druid
and Spark.

> **These docs describe `main`.** [The changelog](CHANGELOG.md#unreleased)
> lists what `main` has that the latest release does not, and the docs for each release are at its tag, on the
> [releases page](https://github.com/cloudbitmaps/cloudbitmaps/releases).

Three words appear everywhere:

- **segment**: a named set of integer ids.
- **generation**: one immutable file holding the whole set at one point in time. A load writes a new one.
- **pointer**: the small record that names a segment's current generation.

## Install & entry points

Install:

```bash
pnpm add @cloudbitmaps/roaring    # the store, with in-memory and local-disk backends
pnpm add @cloudbitmaps/s3         # the storage you have: or @cloudbitmaps/gcs, or @cloudbitmaps/azure-blob
```

Install the same version of every `@cloudbitmaps/*` package. The six release together at one version, and each one pins the exact version of `@cloudbitmaps/core` it was built with, so a flavor and a driver of different versions are two copies of `core`. A mix, such as a later `pnpm add @cloudbitmaps/s3` run beside an older `roaring`, installs with no warning and puts two copies of `core` in your tree. `new CloudRoaring({ storage: new S3Storage(...) })` then fails to compile with `TS2322 ... Property '[STORAGE_BACKEND_BRAND]' is missing`, and `instanceof` does not hold across the copies (`errorKind(err)` still classifies an error). `npm ls @cloudbitmaps/core` shows the copies; `pnpm up --latest '@cloudbitmaps/*'`, or `npm install @cloudbitmaps/roaring@X.Y.Z @cloudbitmaps/s3@X.Y.Z` with the same `X.Y.Z`, aligns them. Mixed minor versions always did this; mixed patch versions now do too.

**ESM-only, Node ≥ 22.12.** For CommonJS, Jest and TypeScript details, see
[CommonJS, Jest and TypeScript](docs/guide/getting-started.md#commonjs-jest-and-typescript).

You install two packages: `@cloudbitmaps/roaring` (the store) and one storage package for your cloud. Each storage
package depends on its cloud SDK, so installing it is the whole step. `@cloudbitmaps/core`, the engine underneath,
arrives on its own, and you install it only to name a driver port's type, such as `IStorageDriver`, which
`@cloudbitmaps/core/driver-kit` exports ([the storage interfaces](docs/guide/api-reference.md#the-storage-interfaces-used-to-type-storage--registry) say how, or how to
derive the type instead). Install one copy of `@cloudbitmaps/roaring` in a process; a combine
refuses a segment of another store, and a segment of another copy always belongs to another store.
The store's Roaring is written in TypeScript, with no native code: [what that means](docs/guide/roaring-codec.md).
The family is six packages, released together at one version:

| Package | What it is | Install it |
|---|---|---|
| `@cloudbitmaps/roaring` | the store, `CloudRoaring`, with the in-memory and local-disk backends | always |
| `@cloudbitmaps/s3` | S3 and S3-compatible storage, with `@aws-sdk/client-s3` | for S3 |
| `@cloudbitmaps/gcs` | Google Cloud Storage, with `@google-cloud/storage` | for GCS |
| `@cloudbitmaps/azure-blob` | Azure Blob Storage, with `@azure/storage-blob` | for Azure |
| `@cloudbitmaps/tools` | offline tools that need nothing internal from a store: the [cost model](docs/guide/cost.md) | to price a store |
| `@cloudbitmaps/core` | the engine underneath, with no cloud SDK | never: it arrives with the others |

### First run, in memory

Save this as `first-run.mjs` (the `.mjs` extension allows top-level `await`) and run `node first-run.mjs`:

```js
import { CloudRoaring, MemoryStorage } from '@cloudbitmaps/roaring';

const store = new CloudRoaring({ storage: new MemoryStorage() });

// A load replaces a segment's contents with the ids you give it.
await store.load({ segment: 'shoppers' }, [5, 99_999, 1_234_567_890]);
await store.load({ segment: 'active' }, [5, 7, 1_234_567_890]);

const shoppers = store.segment('shoppers');
console.log(await shoppers.has(99_999)); // true
console.log(await shoppers.count()); // 3

const both = [];
for await (const id of shoppers.intersect([store.segment('active')])) both.push(id);
console.log(both); // [ 5, 1234567890 ]
```

It prints `true`, `3`, then `[ 5, 1234567890 ]`. The [getting-started guide](docs/guide/getting-started.md) goes on
from here.

### The same code on S3

Install `@cloudbitmaps/s3`, give it a bucket, and change one line. Everything after it is unchanged:

```js
import { S3Storage } from '@cloudbitmaps/s3';

const store = new CloudRoaring({
  storage: new S3Storage({ bucket: 'my-bitmaps', prefix: 'prod', region: 'us-east-1' }),
});
```

It builds its own client from your usual AWS credentials. The bucket must honor conditional writes, as AWS S3 does.
On a first run, `await store.preflight()` writes, tries to write again, reads, lists and deletes one probe object and answers `{ ok, checks }`, so a
missing permission or a bucket that overwrites shows before the first load; the [production checklist](docs/guide/production.md#check-the-setup-with-storepreflight)
says [what it does not check](docs/guide/production.md#what-preflight-does-not-check).

### Which backend

You pass one **backend** as `storage`. It decides where generations and pointers live:

| Backend | Package | Use it for |
|---|---|---|
| `MemoryStorage` | `@cloudbitmaps/roaring` | Tests and a first look. Gone when the process exits. |
| `LocalFsStorage` | `@cloudbitmaps/roaring` | One process on one folder: a laptop or a CI job. |
| `S3Storage` | `@cloudbitmaps/s3` | Production. The validated one, on AWS S3. It also runs against MinIO, which the tests use, and any S3-compatible service that honors conditional writes and is strongly consistent: a read or a listing made after a write or a delete returns sees it. |
| `GcsStorage` | `@cloudbitmaps/gcs` | Google Cloud Storage. Passes the conformance suites; outside the validated envelope. |
| `AzureBlobStorage` | `@cloudbitmaps/azure-blob` | Azure Blob Storage. Passes the conformance suites; outside the validated envelope. |

The [validated envelope](docs/ROADMAP.md#the-validated-envelope--whats-proven-and-what-isnt) says what has been
proven: read-mostly, up to about 100,000 segments, single-tenant and single-region, on S3. Choosing GCS or Azure
means being an early user.

## Use it when, and when not

**Use it when:**

- You have many large id sets (audiences, cohorts, suppression lists, eligibility) that you compute in batches and read often.
- You want them durable and cheap at rest, in a bucket you own, rather than held in always-on memory.
- You need fast set algebra (intersect, union, difference) over them, including from short-lived or serverless workers.

**Do not use it when:**

- You need to add or remove one id at a time. There is no `add`, no `remove` and no `SETBIT`: a segment changes only
  by loading a new generation. If events arrive one at a time, collect them where they arrive (Redis is good at that)
  and load the set on a schedule. Removing one id everywhere is a compliance operation (`eraseSubject`), not a
  hot-path call.
- You need sub-millisecond answers on a small working set. A read that misses the cache makes one ranged GET for its
  chunk, plus a pointer read and a ranged read of the object's tail when the segment is not open yet (three requests,
  measured).
- You want an addressable bit buffer. `BITPOS`, `BITFIELD` and `BITOP NOT` have no equivalent, and the stored bytes
  are not a flat bit array.

A load is a batch job, not a request handler: it replaces a whole segment and holds the set in memory while it runs,
unless its ids already ascend and it is given `sorted: true`, which writes them one chunk at a time. If you need fresher
data, shorten the load interval. Coming from Redis bitmaps? See
[the mapping, command by command](docs/guide/getting-started.md#coming-from-redis-bitmaps).

## Why CloudBitmaps

A Roaring Bitmap holds a huge set of integer ids, such as *"which of my 1.2 billion customers are in the
`high-value-shoppers` segment?"*, in very little space. The established libraries are local, in-process data
structures, so teams reach for an always-on Redis cluster and pay for memory around the clock to hold sets that are
mostly read. CloudBitmaps keeps the bitmap engine and puts the sets in your own object storage.

What it costs at three illustrative sizes, priced by the project's own estimator (`estimateCost()` in
`@cloudbitmaps/tools`) against the cheapest on-demand Redis OSS cluster that would hold each one's data:

<!-- SIZING:WHY_SIZES:START -->
| | data | CloudBitmaps a month | the Redis that holds it | CloudBitmaps costs |
|---|---:|---:|---:|---:|
| **Small** — a product team keeping its user cohorts | 200 MB | $1.70 | $35.04 | **95% less** |
| **Medium** — an ad platform matching audiences | 20 GB | $71.66 | $900 | **92% less** |
| **Large** — a marketplace filtering its catalogue | 2 TB | $2,541 | $27,325 | **91% less** |
<!-- SIZING:WHY_SIZES:END -->

<!-- SIZING:WHY_CAVEATS:START -->
Each Redis is the cheapest on-demand ElastiCache for Redis OSS cluster in the estimator's catalogue that holds the data, every shard a primary and two replicas: the cheapest of one kind, not the least Redis could cost. Against [ElastiCache for Valkey](https://aws.amazon.com/elasticache/pricing/), which AWS prices 20% lower a node, CloudBitmaps costs 94% less, 90% less and 88% less; with one replica a shard, 93% less, 88% less and 86% less; with both, 91% less, 85% less and 83% less. Reserved nodes cost less again, and stack on both: on a one-year term with nothing upfront, CloudBitmaps costs 87% less, 78% less and 74% less, and on three years paid upfront, 80% less, 67% less and 61% less.

All three assume that two segments share 100 of their 2,000 chunks, side by side in each object, and filters over one catalogue or one audience can share most of theirs, spread over it: with every chunk shared and spread, the medium and large deployments cost 0.087× and 0.11× their Redis, and each intersect reads 8 MB and 20 MB from the two objects, most of them.

The large deployment's 200,000 segments are past the roughly 100,000 the library has been validated at, and its readers would need an index budget and a chunk cache far past their defaults ([what each reader holds](docs/guide/sizing.md#what-each-reader-holds)), in memory not priced here.
<!-- SIZING:WHY_CAVEATS:END -->

Where it loses: small data queried hard, where a node that costs the same however hard it is used wins, and wherever
an answer cannot wait on object storage. [What it saves, and where it doesn't](docs/guide/why-cloudbitmaps.md)
explains these, S3's request rate and overlap, with the charts; [what it costs at your size](docs/guide/sizing.md) has each bill term by term, and
[the measured AWS bill](docs/benchmarks.md#real-cloud-calibration--aws) says what was measured on real S3.

## What it costs on real AWS

A cold `intersect` of two 500,000-id segments sharing 100 of 1,999 chunks made 6 GETs and took 103.85 ms at the median,
**$2.40 per million** at list prices. The requests are measured: run [`2026-11-03-56b81`](bench/calibration/2026-11-03-56b81.md),
made on 2026-11-03 from AWS CloudShell in `us-east-1` on the published packages, with the pointer in the same
bucket as the data.

| Operation | Cost | Kind |
|---|---|---|
| Cold `intersect` of two 500,000-id segments sharing 100 of 1,999 chunks: 6 GETs | **$2.40 / million** | measured requests at list prices |
| A segment's first single-part `store.load()`: 2 PUT + 3 GET, pointer included | **$11.20 / million** | measured requests at list prices |
| A steady single-part `store.load()` at `keep: 12`, deleting a generation by name: 2 PUT + 5 GET and a free delete | **$12.00 / million** | measured requests at list prices |

Run from inside the region with a client of 128 sockets, a cold `count()` is one request at
25.43 ms, a single-part load ran at 6,382,544 bytes a second, and an `andNot` against ten excludes made 33 GETs in 230.61 ms. The
[benchmarks page](docs/benchmarks.md#real-cloud-calibration--aws) says exactly what it did and did not measure.

## Your data stays yours

If the library breaks, you are not stuck:

- **It is a library, not a service.** Your data lives in your bucket, your account or your filesystem. CloudBitmaps never sees it, and you are the data controller (see [`PRIVACY.md`](PRIVACY.md)).
- **The files are an open format.** Each `.crbm` object is a documented container with a footer index and CRC32C checksums, wrapping standard Roaring serialization that every Roaring library (Java, Go, Python, C++, Rust, C#) reads. [The format reference](docs/format.md) gives every byte of the object and of the registry row.
- **A bad load does not overwrite the last good one.** Generations are write-once and checksummed, and corruption is rejected before it is decoded. The one answer taken without decoding a payload, [`count()`](docs/guide/reading.md#what-count-trusts), comes from the registry row's summary, or from the index when the row has none, and is checked for internal consistency but not against the payloads. A bad load writes a new generation, and the previous one stays in the bucket for you to [roll the pointer back](docs/guide/loading.md#roll-back-a-segment) to. Under the default `keep: 1` it stays only until the next load, so roll back before you load again, or raise [`keep`](docs/guide/loading.md#generations-and-keep).
- **You can leave.** `store.exportSegments(sink)` writes every segment's current generation to portable `roaring` or
  `ndjson` (a destroyed segment, crypto-shredded, destroyed in the clear or dropped, is listed in the manifest's
  `skipped` instead). The `export-segments` command does the same for a local-filesystem store only; for S3, GCS or
  Azure, call `exportSegments` in code. See [Export your data](docs/guide/export.md).

How this compares with pure Roaring libraries and bitmap databases on lock-in is in
[Beyond the bill](docs/guide/why-cloudbitmaps.md#beyond-the-bill), and what a raw copy of the bucket holds is in
[Export your data](docs/guide/export.md#things-to-know).

## The whole surface, in three steps

```
  ┌─ STEP 1 ── pick a backend ────────────────────────────────────────────┐
  │  MemoryStorage()          LocalFsStorage(root)                        │
  │  S3Storage({ bucket, prefix })   GcsStorage(…)   AzureBlobStorage(…)  │
  │                                                                       │
  │  One object. It decides where the generations go AND where the        │
  │  pointer that says which one is current goes, from one bucket and     │
  │  one prefix.                                                          │
  └───────────────────────────────────────────────────────────────────────┘
                                    │
  ┌─ STEP 2 ── build a store ─────────────────────────────────────────────┐
  │  new CloudRoaring({                                                   │
  │    storage,                          ← the ONLY required option       │
  │    cache?, encryption?, retry?, metrics?, budget?, seams?             │
  │  })                                                                   │
  └───────────────────────────────────────────────────────────────────────┘
                                    │
  ┌─ STEP 3 ── call verbs ────────────────────────────────────────────────┐
  │                                                                       │
  │  on the STORE                      on a SEGMENT                       │
  │  ─────────────                     ──────────────                     │
  │  load(ref, input)    ← the write   has(id)      count()   iterate()   │
  │  segment(name, opts)               intersect()  union()   andNot()    │
  │  materializeMany() ← many *Into    intersectInto() unionInto()        │
  │  exists()  segments()              andNotInto()                       │
  │  generations() rollback()          intersectCount() unionCount()      │
  │  dropSegment() retireExpired()     pin()        ← one fixed instant   │
  │  setRetention() getRetention()     stat()       ← number, count, size │
  │  clearRetention()                  andNotCount()  ← sizes, no ids     │
  │  eraseSubject() subjectReport()    ← GDPR Art. 17 / Art. 15           │
  │  checkConsistency() exportSegments()                                  │
  │  invalidate()        ← forget what this store cached for a segment    │
  └───────────────────────────────────────────────────────────────────────┘
```

<!-- typecheck-skip: a fragment: the page leaves `engagedFromWarehouse`, `idsFromWarehouse`, `retained` to the reader -->
```ts
import { CloudRoaring } from '@cloudbitmaps/roaring';
import { S3Storage } from '@cloudbitmaps/s3';

const store = new CloudRoaring({ storage: new S3Storage({ bucket: 'bitmaps', prefix: 'prod' }) });

// Yours: idsFromWarehouse() and engagedFromWarehouse() each yield ids (an array, a generator, a cursor), and
// `retained` is a `RoaringBitmap` you computed.
const r = await store.load({ segment: 'vips' }, idsFromWarehouse());
if (!r.published) console.warn({ reason: r.reason, had: r.cardinalityBefore });
await store.load({ segment: 'engaged' }, engagedFromWarehouse()); // an operand has to exist: load it first
await store.load({ segment: 'retained' }, { bitmap: retained }); // a bitmap loads with no per-id work

for await (const id of store.segment('vips').intersect([store.segment('engaged')])) {
  /* the audience */
}
```

**Where next:** [getting started](docs/guide/getting-started.md) ·
[before production](docs/guide/production.md) ·
[coming from Redis bitmaps](docs/guide/getting-started.md#coming-from-redis-bitmaps) ·
[API reference](docs/guide/api-reference.md) ·
[errors and what to do](docs/guide/api-reference.md#errors-typed--you-catch-these)

### A bitmap on its own

`RoaringBitmap` is the codec's bitmap as a public class: a mutable set of unsigned 32-bit ids with the portable Roaring
bytes, in TypeScript with no native code. Import it from `@cloudbitmaps/roaring`, the same line as the store:
`import { CloudRoaring, MemoryStorage, RoaringBitmap } from '@cloudbitmaps/roaring'`. A store loads one as it is, and
`RoaringBitmap.deserialize(bytes)` is the one door for bytes you did not write.

Two calls are slower than the native `roaring` package by a ratio above 10 in the bench, and ship with their figures shown. The first `deserialize` in a fresh process has a measured ratio of about 14.6 (median 2.20 ms against 0.151 ms); it is a one-time cost of the first call (the expected reason is code not yet optimized plus compile time), and later decodes have measured ratios of 2.2 to 5.9 across the five data sets. The union of 64 dense bitmaps with `orMany` has a measured ratio of about 11. Every figure is in [the table](docs/guide/roaring-codec.md#the-public-class-against-native-in-memory).

<!-- typecheck -->
```ts
import { CloudRoaring, MemoryStorage, RoaringBitmap } from '@cloudbitmaps/roaring';

const store = new CloudRoaring({ storage: new MemoryStorage() });

const vip = new RoaringBitmap([5, 99_999, 1_234_567_890]); // any iterable of ids
vip.add(7);
vip.removeMany([99_999]);
vip.addMany(new RoaringBitmap([8, 9])); // another bitmap, or a Uint32Array, works too

await store.load({ segment: 'vip' }, vip); // read, never changed or kept

// Bytes from another process go through the one safe door: capped, checked, one whole bitmap.
const received = RoaringBitmap.deserialize(vip.serialize());
console.log(received.size, received.minimum(), received.maximum()); // 5 5 1234567890
```

[The API reference](docs/guide/api-reference.md#build-and-combine-bitmaps-by-themselves--roaringbitmap) has every method
and where it differs from the `roaring` package.

## How it works

**Chunks.** Every 32-bit id is split into a 16-bit chunk key and a 16-bit remainder. Each chunk is a small Roaring
bitmap of up to 65,536 ids, and it is the unit of storage and transfer: you never read a whole segment to test one id.

**Two tiers and one pointer.**

```text
  load(ids) ─► group by chunk ─► write ONE immutable .crbm object ─► publish the pointer
                                   (segment.<gen>.crbm, write-once)     (a registry compare-and-swap)

  has(id)   ─► CACHE? (RAM + bounded LRU) ─► STORAGE (single-chunk byte-range read)
  count()   ─► the registry row's summary (1 request, no object read; 0 payload reads)
  intersect(A,B) ─► align chunk indexes ─► fetch only the chunks present in BOTH ─► stream IDs
```

- **Storage** holds immutable, generation-keyed `.crbm` objects, each with a footer index that makes single-chunk reads cheap; the registry row's summary of the current generation makes `count()` one request.
- **The registry** is one small row per segment saying which generation is current. A load moves it by compare-and-swap, and it is the only thing a write changes.
- **The cache** is a bounded in-memory LRU of decoded chunks, keyed by generation, the row's `pointerId` and the opened object, so a new generation misses it instead of being answered with the old one's bytes. A reader moves to a new generation within [`cache.genTtlMs`](docs/guide/reading.md#how-soon-a-reader-sees-a-new-load), 2 s by default.

**Intersection.** To find the ids in both of two huge segments, CloudBitmaps reads the two small chunk indexes,
aligns their keys, and fetches only the chunks present in both. Two 100 MB segments overlapping in 5% of chunks
need about 10 MB of chunks, not 200 MB (arithmetic, for chunks of equal size). When those chunks lie together, that is
about what is read. When they are spread over the objects, the reads merge chunks within 256 KiB of each other (up to
1 MiB a request), so they make far fewer requests but fetch most of each object: free inside the bucket's region on S3
Standard, billed across regions ([the overlap tables](docs/guide/sizing.md#how-much-the-overlap-matters)). An `exclude`
list is read only at the keys that survived.

More: [Loading in depth](docs/guide/loading.md), [Reading in depth](docs/guide/reading.md) and [Before production](docs/guide/production.md).

## Status

CloudBitmaps 1.0 is released. SemVer covers every public entry except the main entry of `@cloudbitmaps/core` and its
`/node` entry, and the `.crbm` format moves only by [its versioning policy](docs/format.md#11-versioning-and-compatibility):
a minor release adds and never redefines. Everything described here is built
behind tests and an adversarial review. The
[validated envelope](docs/ROADMAP.md#the-validated-envelope--whats-proven-and-what-isnt) says where it is ready;
GCS and Azure Blob sit outside it. [The roadmap](docs/ROADMAP.md) lists what is shipped and what is still open after
`1.0`.

## Documentation

- **[Getting started](docs/guide/getting-started.md)**: the 10-minute path.
- **[The guide index](docs/guide/README.md)**: production, loading, reading, retention, encryption, erasure, observability, export and disaster recovery.
- **[API reference](docs/guide/api-reference.md)**: every export, kept in sync with the code by CI.
- **[Playbooks](docs/playbooks/README.md)**: one runnable walkthrough per job (audience segments, feature flags, dedup, permissions, counting a combine, a Redis migration, Lambda and twelve more), each run by the tests.
- **[Usage walkthrough](https://cloudbitmaps.pages.dev/usage.html)**: the flows end to end.
- **[Benchmarks](docs/benchmarks.md)**, **[Privacy and shared responsibility](PRIVACY.md)**, **[Roadmap](docs/ROADMAP.md)**, **[Changelog](CHANGELOG.md)**.

## Building & contributing

You need **Node ≥ 22.12** and **pnpm 10**, the version `packageManager` pins (Dependabot supports pnpm up to 10, and
pnpm 11 and later can write a lockfile GitHub's dependency graph reads as empty); Docker is needed only for the
integration tests.

```bash
pnpm install
pnpm lint && pnpm lint:arch && pnpm format:check && pnpm typecheck && pnpm test && pnpm build && pnpm api:surface:check && pnpm smoke
```

Using CloudBitmaps? Tell us in [`ADOPTERS.md`](ADOPTERS.md); questions go to
[Discussions](https://github.com/cloudbitmaps/cloudbitmaps/discussions). [`CONTRIBUTING.md`](CONTRIBUTING.md) is the
canonical record of how we work. [`AGENTS.md`](AGENTS.md) is the AI-agent operating manual (`CLAUDE.md` is a symlink to
it).

## Credits

The Roaring Bitmap format and its algorithms are the work of Daniel Lemire and colleagues. See
[roaringbitmap.org](https://roaringbitmap.org/) and the [Roaring format specification](https://github.com/RoaringBitmap/RoaringFormatSpec),
which defines the portable bytes every chunk of a `.crbm` object holds. The store's codec implements that format and those
algorithms in TypeScript ([how it is held to CRoaring](docs/guide/roaring-codec.md#the-guarantee-the-same-bytes)); CRoaring is the reference its tests hold it to, through committed files of what CRoaring wrote and a weekly live check. The papers:

- S. Chambi, D. Lemire, O. Kaser, R. Godin, "Better bitmap performance with Roaring bitmaps", *Software: Practice and
  Experience* 46(5), 2016. [arXiv:1402.6407](https://arxiv.org/abs/1402.6407)
- D. Lemire, G. Ssi-Yan-Kai, O. Kaser, "Consistently faster and smaller compressed bitmaps with Roaring", *Software:
  Practice and Experience* 46(11), 2016. [arXiv:1603.06549](https://arxiv.org/abs/1603.06549)
- D. Lemire, O. Kaser, N. Kurz, L. Deri, C. O'Hara, F. Saint-Jacques, G. Ssi-Yan-Kai, "Roaring Bitmaps: Implementation
  of an Optimized Software Library", *Software: Practice and Experience* 48(4), 2018.
  [arXiv:1709.07821](https://arxiv.org/abs/1709.07821)

## License

**Apache-2.0.** The `@cloudbitmaps` scope is where the packages publish. The license does not grant permission to use
the CloudBitmaps name beyond reasonable and customary use in describing where the work comes from and reproducing the
content of the [`NOTICE`](NOTICE) file ([section 6](LICENSE)).
