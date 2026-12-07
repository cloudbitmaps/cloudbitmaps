# Limits

Every limit a caller can reach, what happens at it, whether it can change, and how we know.

Each row says the limit, the error you get when you hit it (its class, and its message as the code writes it), whether
an option changes it and under what name, **how we know** it, and the page that explains it. How we know is one of:

- **code**: the library enforces it, and a test on this page's figures holds the number here to the constant in the source;
- **measured**: a run, named by its id;
- **documented by the service**: a figure from the storage service's own documentation, not checked by the library.

A message in a table is quoted from the code; a part that varies (a number, a name) is written as `N`. The limits of the
format itself are in [the format page](../format.md). How these limits play out for a segment of millions to billions of
ids is in [the playbook](../playbooks/segmenting-at-scale.md), and the common questions are answered in [the FAQ](faq.md).

A writer's caps are a promise: the format page says a 1.x writer stays within every limit a 1.0 reader enforces (an
extension block of 4 KiB, an index of 8 MiB, a chunk payload of 1 MiB, a registry row of 1 MiB, a wrapped key of 4 KiB and
at most 8 wrapped keys, governance objects of 64 Ki characters of JSON, metadata of 1 KiB, and a tail read of at most
8,392,820 bytes), and writes a ledger of at most 192 entries and holds at most 64 live leases, below the 384 and 256 a reader
accepts. The compatibility promise takes effect with the 1.0 release; until then these can change in a minor release
([the format page](../format.md#11-versioning-and-compatibility)).

## Contents

- [Ids](#ids)
- [A segment and its object](#a-segment-and-its-object)
- [Reading an object](#reading-an-object)
- [Loads](#loads)
- [Reads and budgets](#reads-and-budgets)
- [The store](#the-store)
- [Generations and retention](#generations-and-retention)
- [Names, metadata and governance](#names-metadata-and-governance)
- [The storage services](#the-storage-services)

## Ids

| Limit | Value | When it is hit | Change it | How we know | See |
|---|---|---|---|---|---|
| Largest id | 4,294,967,295 | `ValidationError`: `an id must be an integer from 0 to 4294967295; got a number above 4294967295 (ids are 32-bit)`. A load adds the position, `ids[N]: `, and never the value. | No. The format is 32-bit; a 64-bit width is reserved and not built (`UnsupportedError` on read). | code | [id mapping](../playbooks/id-mapping.md), [the playbook](../playbooks/segmenting-at-scale.md#more-than-4294967295-people) |
| Chunks per segment | 65,536 | A chunk key above 65,535 is refused by the writer (`ValidationError`: `chunkKey must be a u16`) and by a reader (`IntegrityError`). | No. | code | [format](../format.md#5-the-index) |
| Ids per chunk | 65,536 | `ValidationError`: `cardinality must be in [1, 65536]; got N`, from the writer. | No. | code | [format](../format.md#5-the-index) |
| Members in a segment | 4,294,967,296 | The id range sets it: ids are distinct, so a segment cannot hold more. | No. | code | [the playbook](../playbooks/segmenting-at-scale.md) |

## A segment and its object

| Limit | Value | When it is hit | Change it | How we know | See |
|---|---|---|---|---|---|
| Bytes of one chunk payload | 1,048,576 | The writer refuses first: `ValidationError`: `chunk payload of N bytes is over the 1048576-byte cap a reader opens`. A reader refuses the object. An encrypted chunk's stored payload may be 28 bytes over it, 1,048,604. A legitimate payload is at most 8,208 bytes. | No. | code | [format](../format.md#3-the-chunk-payload-region) |
| Bytes of one bitset chunk payload | 8,208 | The largest a roaring chunk of up to 65,536 ids stores as: a 16-byte header and 8,192 bytes. | No. | code | [format](../format.md#3-the-chunk-payload-region) |
| Bytes of the index region | 8,388,608 | `IntegrityError`: `.crbm index NB exceeds cap 8388608B`. | No. | code | [format](../format.md#5-the-index) |
| Bytes of the extension block | 4,096 | `IntegrityError`: `.crbm extension block NB exceeds cap 4096B`. | No. | code | [format](../format.md#4-the-extension-block) |
| Bytes of the largest tail read | 8,392,820 | The most a cold open reads at the end of an object: the index cap, the extension block, the trailer and the footer. | No. | code | [format](../format.md) |
| Bytes a cold open first reads at the end of an object | 262,144 | Not an error: an index too large for it is read with a second request. | No. | code | [reading in depth](reading.md#what-a-read-costs) |
| Bytes a reader keeps for each index entry | 20 | A reader holds its parsed index at this weight, so the index of a full segment is 1.25 MiB, counted against `cache.readerMaxBytes`. | `cache.readerMaxBytes`. | code | [what each reader holds](sizing.md#what-each-reader-holds) |

## Reading an object

| Limit | Value | When it is hit | Change it | How we know | See |
|---|---|---|---|---|---|
| Bytes between two chunks that one range request may span | 262,144 | Chunks further apart are read by separate requests. | No. | code | [reading in depth](reading.md#what-a-read-costs) |
| Bytes of one range request that joins chunks | 1,048,576 | A range holds more only when a single chunk is that large. | No. | code | [reading in depth](reading.md#what-a-read-costs) |
| Range requests held ahead of a read, for each operand | 32 | Reads wait for the consumer. | `concurrency`, on each combine. `iterate` and `everyNth` take no `concurrency`: their window is always 32. | code | [reading in depth](reading.md#page-through-a-segment) |
| Concurrency of a combine | 32 | The default of `concurrency`. | `concurrency`. | code | [reading in depth](reading.md#combine-segments-intersect-union-andnot) |

## Loads

| Limit | Value | When it is hit | Change it | How we know | See |
|---|---|---|---|---|---|
| Bytes of a `{ serialized }` load | 537,403,396 | `ValidationError`: `... is N bytes, more than any canonical 32-bit bitmap serializes to (537403396). If it was serialized from a bitmap, call runOptimize() on the bitmap first.` | No. `RoaringBitmap.deserialize` takes its own `maxBytes`, which lowers its cap and cannot raise it. | code | [loading in depth](loading.md) |
| Ids an unsorted load buffers | 1,048,576 | Not an error: the load holds one bitmap for each non-empty chunk, and this buffer between the input and the bitmaps, about 28 MB measured. | No. | code | [memory, and where a load runs](loading.md#memory-and-where-a-load-runs) |
| Ids a sorted load holds | ascending order | `ValidationError`: `ids[N]: lower than the id before it; { sorted: true } takes ids in ascending order (repeats are fine): sort at the source, or leave sorted off`. The upload fails part way and no object is committed. | `sorted`, on `store.load`. | code | [loading in depth](loading.md#loading-in-depth) |
| Generations a load records as its window | 127 | `keep` above this still collects, but the row records no more. | `keep`. | code | [generations and `keep`](loading.md#generations-and-keep) |
| Generations a load collects by name | 64 | A `keep` above this makes the load list the bucket to collect, which costs more requests. | `keep`. | code | [generations and `keep`](loading.md#generations-and-keep) |
| Every Nth generation, a load lists the bucket | 16 | Not an error: a load that collects by name still lists on every 16th generation. | No. | code | [generations and `keep`](loading.md#generations-and-keep) |
| Bytes of generation metadata | 1,024 | `ValidationError`: `metadata is NB as canonical JSON, over the 1024B cap`. | No. | code | [loading in depth](loading.md) |
| Bytes of one metadata key | 128 | `ValidationError`: `metadata key is NB, over the 128B cap`. | No. | code | [loading in depth](loading.md) |

## Reads and budgets

| Limit | Value | When it is hit | Change it | How we know | See |
|---|---|---|---|---|---|
| Chunk fetches (or segments scanned) one call may fan out to | 1,000,000 | `BudgetExceededError`: `<op> would fan out to N units, over the per-op budget of M — raise ...`, before any fan-out. | `budget: { maxRequests }` on the store or on a call; `budget: false` turns it off. | code | [production](production.md#limits-the-per-op-budget-and-the-memory-ceilings) |
| Operators an expression nests | 64 | `ValidationError`: `expression nests more than 64 operators deep ...`. | No. | code | [loading in depth](loading.md#many-outputs-from-one-pass-materializemany) |
| Nodes in one output's expression | 4,096 | `ValidationError`: `more than 4096 nodes in one output's expression`. | No. | code | [loading in depth](loading.md#many-outputs-from-one-pass-materializemany) |
| Nodes in the expressions of one `materializeMany` call | 200,000 | `ValidationError`: `the expressions of the call hold more than 200000 nodes in all; split the outputs across calls`. | No. | code | [loading in depth](loading.md#many-outputs-from-one-pass-materializemany) |
| Bytes a `materializeMany` call holds | 268,435,456 | `BudgetExceededError`, when one output cannot fit alone; the others regroup. | `maxBufferedBytes`. | code | [loading in depth](loading.md#many-outputs-from-one-pass-materializemany) |
| Outputs a `materializeMany` call publishes at once | 8 | Not an error: the publishes queue. | `publishConcurrency`. | code | [loading in depth](loading.md#many-outputs-from-one-pass-materializemany) |
| Most `publishConcurrency` or `concurrency` a `materializeMany` call may ask for | 1,024 | `ValidationError`: `publishConcurrency must be an integer from 1 to 1024; got N`, and `materializeMany: concurrency must be an integer from 1 to 1024; got N`. | No. | code | [loading in depth](loading.md#many-outputs-from-one-pass-materializemany) |
| Range requests a `materializeMany` call holds ahead for each operand, by default | 1 | Not an error: reads wait for the consumer. | `concurrency`. | code | [loading in depth](loading.md#many-outputs-from-one-pass-materializemany) |
| Range requests a `materializeMany` call keeps in flight across all its operands | 64 | Not an error: reads wait. | No. | code | [loading in depth](loading.md#many-outputs-from-one-pass-materializemany) |
| Decoded chunks the cache holds | 1,024 | Not an error: the least recently used chunk is evicted. | `cache.maxChunks`. | code | [API reference](api-reference.md#construction--result-types) |
| Open segment readers | 1,024 | Not an error: the least recently used reader is evicted and the segment opens again when read. | `cache.readerMax`. | code | [sizing](sizing.md#what-each-reader-holds) |
| Bytes of open readers | 67,108,864 | Not an error: readers are evicted. | `cache.readerMaxBytes`. | code | [sizing](sizing.md#what-each-reader-holds) |
| Milliseconds a reader trusts the generation it has | 2,000 | Not an error: after this a read looks for a newer generation. | `cache.genTtlMs`. | code | [how soon a reader sees a new load](reading.md#how-soon-a-reader-sees-a-new-load) |
| Milliseconds a storage read may take | 0 | `0` means no timeout. A read over the option throws `TransientError`, for the store's read retry. | `readTimeoutMs`, on each storage driver. | code | [production](production.md) |
| Longest `readTimeoutMs`, in milliseconds | 2,147,483,647 | `ValidationError`: `readTimeoutMs must be a non-negative safe integer no larger than 2147483647; got N`. | No. | code | [production](production.md) |
| Attempts a storage read makes in all, the first included | 4 | The fourth failure reaches the caller as it is, a `TransientError` for a transient fault. | `retry: { maxAttempts }`, on the store; `retry: false` turns the read retry off. | code | [API reference](api-reference.md), [your client's own retry](correctness.md#sdk-retry) |
| Segments an admin scan works on at once | 8 | Not an error: the rest wait. | `concurrency`, on `subjectReport`, `eraseSubject` and `checkConsistency`. | code | [API reference](api-reference.md) |
| Bytes an `ndjson` export holds before it writes a batch, by default | 65,536 | Not an error: the batch is written and the next one starts. | `ndjsonBatchBytes`, on `exportSegments`. | code | [export](export.md) |

## The store

| Limit | Value | When it is hit | Change it | How we know | See |
|---|---|---|---|---|---|
| Segments in a store | about 100,000 | Not an error. This is the size the envelope is validated to: the retained heap stayed at 12 to 13 MiB while peak RSS rose from 83.7 to 185.3 MiB, and a discovery scan of a local-disk registry took 21,825.6 ms at 100,000. | No. | measured, `bench/scale-results.json`, 2026-11-18 | [at scale](../benchmarks.md#at-scale--measured-1k--10k--100k-segments), [the validated envelope](../ROADMAP.md#the-validated-envelope--whats-proven-and-what-isnt) |
| Segments a fleet-wide scan holds | 250,000 | `BudgetExceededError`: `<op> would enumerate more than N segments — the scan was abandoned there rather than completed. ...` | `maxScanSegments`, on `retireExpired`, `checkConsistency` and `eraseNamespace`. | code | [production](production.md#limits-the-per-op-budget-and-the-memory-ceilings) |
| Bytes of a registry row, on the object-store registries | 1,048,576 | `ValidationError`: `registry object NB exceeds cap 1048576B`, on a write; `IntegrityError` on a read. | No. | code | [correctness](correctness.md) |
| Bytes of a registry row, on the local-filesystem registry | 1,048,576 | `ValidationError`: `registry row NB exceeds cap 1048576B`, on a write; `IntegrityError` with the same text on a read. | No. | code | [correctness](correctness.md) |
| Attempts a registry read makes when the row is overwritten under it each time | 8 | `TransientError`: `registry read: <store> object "<key>" was overwritten on every one of 8 attempts — retry`. | No. | code | [correctness](correctness.md) |

## Generations and retention

| Limit | Value | When it is hit | Change it | How we know | See |
|---|---|---|---|---|---|
| Entries a writer records in a row's generation ledger | 192 | A row written with more is refused by the registry's shape check. | No. | code | [format](../format.md#9-identity-fingerprint-pins-and-the-known-generations-ledger) |
| Entries a stored row may hold in its ledger | 384 | A stored row with more is an `IntegrityError` when it is read. | No. | code | [format](../format.md#9-identity-fingerprint-pins-and-the-known-generations-ledger) |
| Live leases on one segment | 64 | `LeaseLimitError`: `segment "NAME" already has N live leases, the most one segment records`. | No. | code | [reading in depth](reading.md#hold-a-generation-for-a-job-a-lease) |
| Longest lease, in milliseconds | 1,209,600,000 | `ValidationError`: `leaseUntil is more than 14 days away; the longest lease is 1209600000 ms. ...` | No. | code | [reading in depth](reading.md#hold-a-generation-for-a-job-a-lease) |
| Earliest `retention.expiresAt`, in epoch milliseconds | 1,000,000,000,000 | `ValidationError`: `retention.expiresAt (N) is before 1000000000000 — that is almost certainly epoch SECONDS rather than milliseconds, ...`. | No. | code | [retention](retention.md) |
| Latest `retention.expiresAt`, in epoch milliseconds | 8,640,000,000,000,000 | `ValidationError`: `retention.expiresAt (N) is past the latest time a date can name (8640000000000000); to keep a segment, ...`. | No. | code | [retention](retention.md) |
| Entries a stored row may hold in its lease list | 256 | `IntegrityError` when the row is read: `registry record leases: has N entries, cap 256`. | No. | code | [reading in depth](reading.md#hold-a-generation-for-a-job-a-lease) |
| Attempts an erasure makes to shred a row that other writers keep changing | 8 | `WriteConflictError`: `<op>: contention shredding "NAME" — retry`. A race lost to a lease write does not use an attempt. | No. | code | [erasure](erasure.md) |
| Segments one `retireExpired` call retires | 100 | Not an error: the result says `limited: true`, and the rest wait for the next call. | `limit`, on `retireExpired`. | code | [retention](retention.md) |
| Days of due buckets a sweep looks back | 7 | Not an error: older buckets are not read. | `lookbackBuckets`, an integer from 0 to 3,660. | code | [retention](retention.md) |
| Milliseconds a retired row waits before it is purged | 86,400,000 | Not an error. A value under 3,600,000 is refused with `ValidationError`. | `tombstoneGraceMs`. | code | [retention](retention.md) |

## Names, metadata and governance

| Limit | Value | When it is hit | Change it | How we know | See |
|---|---|---|---|---|---|
| Characters of a namespace or segment name, once encoded for a storage key | 256 | `ValidationError`: `<field> is too long: N characters (limit 256 once encoded for a storage key)` for a name typed over 256 characters, and `<field> is too long: N characters once encoded for storage (limit 256). ...` for a shorter name whose encoding is over. | No. | code | [API reference](api-reference.md) |
| Bytes of a file name on the local-filesystem backend | 255 | `ValidationError`: `a name is too long for a file name on this backend: ... must fit in 255 bytes once encoded`. | No. | code | [API reference](api-reference.md) |
| A reserved namespace prefix | cbm.due. | `ValidationError`: `namespace "NAME" is reserved: names starting with "cbm.due." hold the library's own bookkeeping rows, ...` | No. | code | [retention](retention.md) |
| Wrapped keys in a segment's row | 8 | `ValidationError`: `wrappedDeks has N entries; a segment holds at most 8`. | No. | code | [encryption](encryption.md), [format](../format.md#10-the-registry-row-schemas-5-and-6) |
| Characters of one wrapped key | 4,096 | `ValidationError`: `wrappedDeks entry is N characters; a segment holds at most 4096 for each`. | No. | code | [encryption](encryption.md), [format](../format.md#10-the-registry-row-schemas-5-and-6) |
| Characters of a governance object, the JSON text of `retention` or `residency` | 65,536 | `ValidationError`: `<field> is NB, exceeds cap 65536B`, checked when a row is written and not when it is read. | No. | code | [retention](retention.md), [format](../format.md#10-the-registry-row-schemas-5-and-6) |

## The storage services

| Limit | Value | When it is hit | Change it | How we know | See |
|---|---|---|---|---|---|
| S3: bytes of one upload part, by default | 8,388,608 | Not an error: an object under one part goes up as one request. | `partBytes`, on `S3Storage`. | code | [loading in depth](loading.md#memory-and-where-a-load-runs) |
| S3: bytes of one upload part, at least | 5,242,880 | Not an error: a smaller `partBytes` is raised to this, with no message. | No. | code | [loading in depth](loading.md#memory-and-where-a-load-runs) |
| S3: bytes of one upload part, at most | 5,368,709,120 | `ValidationError`: `partBytes must be at most S3's 5 GiB part limit (5368709120); got N`. | No. | code | [loading in depth](loading.md#memory-and-where-a-load-runs) |
| S3: parts in one upload | 10,000 | `ValidationError`: `multipart upload exceeded the S3 10000-part limit`. | No. | code | [before production](production.md) |
| S3: bytes of one object, by default | 83,886,080,000 | `ValidationError`: `object exceeds maxObjectBytes N`. | `maxObjectBytes`, on `S3Storage`, up to 5 TiB. | code | [before production](production.md) |
| S3: bytes of one object, at most | 5,497,558,138,880 | `ValidationError`: `maxObjectBytes must be at most S3's 5 TiB object limit (5497558138880); got N`. | No. | code | [before production](production.md) |
| S3: sockets of a client the store builds, by default | 128 | Not an error. | `maxSockets`, on `S3Storage`. | code | [sizing](sizing.md) |
| S3: GET requests a second for each partitioned prefix | 5,500 | S3 answers `503 Slow Down` while it scales a prefix. | Spread reads over prefixes. | documented by the service: [AWS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html) | [sizing](sizing.md) |
| GCS: bytes of one object, by default | 5,497,558,138,880 | `ValidationError`: `object exceeds maxObjectBytes N`. | `maxObjectBytes`, on `GcsStorage`, up to 5 TiB. | code | [before production](production.md) |
| GCS: bytes of one object, at most | 5,497,558,138,880 | `ValidationError`: `maxObjectBytes must be at most GCS's 5 TiB object limit (5497558138880); got N`. | No. | code | [before production](production.md) |
| GCS: bytes below which an upload is one request | 8,388,608 | Not an error. | `simpleUploadThresholdBytes`, on `GcsStorage`. | code | [loading in depth](loading.md#memory-and-where-a-load-runs) |
| Azure: bytes of one block, by default | 8,388,608 | Not an error. | `blockBytes`, on `AzureBlobStorage`. | code | [loading in depth](loading.md#memory-and-where-a-load-runs) |
| Azure: blocks in one upload | 50,000 | `ValidationError`: `upload exceeded the Azure 50000-block limit`. | No. | code | [before production](production.md) |
| Azure: bytes of one block, at most | 4,194,304,000 | `ValidationError`: `blockBytes must be at most Azure's 4,000 MiB block limit (4194304000); got N`. | No. | code | [before production](production.md) |
| Azure: bytes of one object, by default | 419,430,400,000 | `ValidationError`: `object exceeds maxObjectBytes N`. | `maxObjectBytes`, on `AzureBlobStorage`, or a larger `blockBytes`, up to the ceiling below. | code | [before production](production.md) |
| Azure: bytes of one object, at most | 209,715,200,000,000 | `ValidationError`: `maxObjectBytes must be at most Azure's limit of 50000 blocks of 4,000 MiB (209715200000000); got N`. | No. | code | [before production](production.md) |
