# Frequently asked questions

Short answers to what people ask about CloudBitmaps' scale, limits, cost and safety. Each answer says only what the page
it links to says; follow the link for the figures, how each was measured or derived, and the caveats. Where a figure is
derived and not measured, the answer says so.

## Contents

- [Scale](#scale)
- [Limits](#limits)
- [Cost](#cost)
- [Safety](#safety)
- [Operations](#operations)

## Scale

### How many ids can one segment hold?

A segment holds up to 4,294,967,296 ids: ids are 32-bit integers, and the largest is 4,294,967,295. A segment has at most 65,536 chunks, and a chunk holds at most 65,536 ids. These are limits of the format, so no option raises them.

See [ids, on the limits page](limits.md#ids).

### What is the largest segment you have measured?

On S3, operands of 10,000,000 ids have been read and combined, and a segment of 12,582,912 ids has been loaded and not read back. A load onto in-memory storage reached 14,450,718 ids, measured on a laptop and not on a bucket. The widest object read in the S3 runs behind those figures held 3,899 chunks. A run on local disk, with no network, loaded, read and combined segments of 1,000,000,000 ids. The run of the next answer did the same on S3, and past all of these figures what the format allows is derived arithmetic.

See [what is measured, in the scale playbook](../playbooks/segmenting-at-scale.md#millions-what-is-measured), [the benchmarks](../benchmarks.md) and [the billion-id local run, in the benchmarks](../benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7) and [the billion-id S3 run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc).

### Can one segment hold a billion ids?

The format can: one billion ids spread over every chunk make an object of 538,574,960 bytes, derived from the format and worked out in full in the playbook. A run on local disk loaded, read and combined segments of one billion ids in three shapes with every read exact, and the wide shape's object was 538,574,960 bytes, the size the format's arithmetic gives. A run on S3 from AWS CloudShell in the same region loaded and read the same three shapes, and the cold `intersect` of its two wide segments took 11,506 ms at the median, measured on S3.

See [the billion-id section of the scale playbook](../playbooks/segmenting-at-scale.md#one-billion-ids-per-segment-what-the-format-gives-you) and [the billion-id local run, in the benchmarks](../benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7) and [the billion-id S3 run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc).

### What would a billion-id load hold in memory?

Derived, not measured: an unsorted load keeps one bitmap for each chunk until it writes the object, so it holds about 0.54 GiB. Also derived: a load with `sorted: true` holds one chunk and the writer's index, up to about 7 MiB of its own heap, with the storage backend's upload buffer on top. Either way, pass a generator or a cursor, never an array of a billion numbers. Measured on local disk, a load with `sorted: true` of one billion ids reached a process peak of at most 124.4 MiB in one run on one Mac, and no unsorted load of that size was run. On S3 the run recorded only a whole-process high-water mark, 258 MiB after its loads, which bounds each load's peak from above; a load's own peak, apart from the process, was not measured on S3.

See [what a load holds, in the scale playbook](../playbooks/segmenting-at-scale.md#one-billion-ids-per-segment-what-the-format-gives-you), [memory, and where a load runs](loading.md#memory-and-where-a-load-runs) and [the billion-id local run, in the benchmarks](../benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7) and [the billion-id S3 run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc).

### What would a cold intersect of two segments of a billion ids read?

Derived, not measured: when both segments are cleartext with a usable row summary and hold ids in every chunk, chunk-skipping saves nothing, so the intersect reads all 65,536 chunks of each: 1,075,838,976 bytes of chunks in 1,038 GETs for the two. Derived the same way, an encrypted pair makes two more GETs, 1,040 in all. Measured on local disk, a cold `intersect` of two wide segments of one billion ids, drained to the end, took 3,833 ms at the median in one run on one Mac. Measured on S3 from AWS CloudShell in the same region, the same call made 1,038 GETs, the count above, and took 11,506 ms at the median.

See [the cold intersect, in the scale playbook](../playbooks/segmenting-at-scale.md#one-billion-ids-per-segment-what-the-format-gives-you), [what is not measured yet](../playbooks/segmenting-at-scale.md#what-is-not-measured-yet) and [the billion-id local run, in the benchmarks](../benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7) and [the billion-id S3 run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc).

### What happens to an id above 4,294,967,295?

It is refused with a `ValidationError` that names its position and never its value. There are three ways past the limit: map your keys to dense integers, which works while you have at most 4,294,967,296 distinct people; keep one segment for each range of 4,294,967,296 ids, with a router of your own; or wait for 64-bit ids, which the format reserves and the library has not built, with no date.

See [ids past the limit, in the scale playbook](../playbooks/segmenting-at-scale.md#more-than-4294967295-people).

## Limits

### What are the main limits, and what error does each throw?

An id above 4,294,967,295 is a `ValidationError`. A chunk payload over 1,048,576 bytes is refused by the writer with a `ValidationError`, and a reader refuses the object. An index region over 8,388,608 bytes is an `IntegrityError`. A call that would fetch more than 1,000,000 chunks throws a `BudgetExceededError` before any fetch. A namespace or segment name over 256 characters, once encoded for a storage key, is a `ValidationError`.

See [the limits page](limits.md), which lists every limit a caller can reach, with its error text.

### Can I change a limit?

Some, and the limits page says which. A limit that comes from the format, such as the largest id or the size of a chunk, is not an option. Others have one: the request budget of a call, the sizes of the cache, the read timeout and the concurrency of a combine are each set by an option the page names in its "Change it" column.

See [the limits page](limits.md).

### What does a call do when it would fetch too much?

It throws a `BudgetExceededError` before it fetches anything, when it would fan out to more chunk fetches than `budget.maxRequests`, which is 1,000,000 by default. Raise the budget with room to spare, or narrow the read with `after` and `through`; `budget: false` turns the check off. An intersect of two segments of 65,536 chunks counts 131,072 chunk fetches at most, so the default does not refuse it.

See [the per-op budget, in the production guide](production.md#limits-the-per-op-budget-and-the-memory-ceilings).

## Cost

### When is an always-on cache cheaper?

When the data is small and queried hard. A Redis node costs the same however hard it is used, while CloudBitmaps pays for each request, so a small set read constantly is Redis's ground. CloudBitmaps costs less where the data is large and mostly cold: many segments, each rarely queried. For a large company the usual answer is both, with CloudBitmaps holding the long tail and a cache or a Redis node in front of the hottest paths.

See [where it loses, in what it saves](why-cloudbitmaps.md#where-it-loses).

### What would it cost at my size?

The sizing guide prices a small, a medium and a large deployment term by term, and `estimateCost()` in `@cloudbitmaps/tools` estimates your own. The saving each shows against Redis is modelled, not measured: AWS on-demand prices against the cheapest cluster of one kind that holds the data (ElastiCache Redis OSS, a primary plus two replicas), not the least Redis could cost, for illustrative workloads and not anyone's measured system. Reserved nodes, fewer replicas or Valkey make that saving smaller.

See [what it costs at your size](sizing.md) and [how to estimate your own](cost.md).

## Safety

### Is my data encrypted?

Only if you turn it on: pass a keystore, and each segment gets its own random data key, wrapped under a key-encryption key you hold. The objects (payloads, the chunk index and any metadata) and the registry row's summary are encrypted, so a leaked bucket reveals no ids. Sizes still leak, because nothing is padded, and the segment name and generation stay visible in each object's key. Lose every key-encryption key of a segment and its data is unrecoverable, by design. Encryption is decided at a segment's first generation and cannot be switched.

See [encryption at rest](encryption.md).

### How do I erase a person?

`store.eraseSubject(id, scope)` finds the id in the segments in scope and rewrites each as a new generation without it and deletes the generations that held the id before the call returns, for each segment the call reports as `erased: true`; one that a racing writer overtook is reported as `erased: false` with a note. `store.subjectReport(id, scope)` answers what you hold about it. Backups, replicas and noncurrent object versions keep the old object until their own lifecycle removes it. For an erasure that reaches those, encrypt and crypto-shred a whole segment or namespace: a per-id shred is infeasible, because one key covers the whole segment.

See [subject access and erasure](erasure.md) and [PRIVACY](../../PRIVACY.md).

### What if someone puts bad bytes in my bucket?

Every byte read from storage is untrusted. An object's footer, index and chunks are length-checked and verified before any decoder sees them, a payload is decoded by the library's own bounds-checked decoder, and every decoded value is range-checked, so a hostile or damaged object is refused with an `IntegrityError` and cannot crash the process. A cleartext object has no secret, though, so someone who can write your storage can still forge what a read answers: encrypt a segment when not everyone who can write the bucket is trusted.

See [what the library guarantees](../../SECURITY.md#what-the-library-guarantees-and-the-limit-of-each) and [what is not authenticated, by design](../../SECURITY.md#what-is-not-authenticated-by-design).

### Does CloudBitmaps send my data anywhere?

No. It is an embedded library that runs in your process and talks to your storage accounts. It has no hosted backend, no telemetry and no phone-home, and its metrics and audit sinks are local and off by default.

See [the trust boundary, in PRIVACY](../../PRIVACY.md).

## Operations

### How soon does a reader see a new load?

Within `cache.genTtlMs`, 2,000 ms by default. After a load publishes, a reader may serve the previous generation for up to that long, then switches, with no restart. Lower the option for fresher reads, which costs more registry reads, or raise it for fewer; do not set it to zero for the freshest reads, because zero turns the timed refresh off.

See [how soon a reader sees a new load](reading.md#how-soon-a-reader-sees-a-new-load).

### What does the cache hold, and what happens when it is full?

By default it holds 1,024 decoded chunks and 1,024 open segment readers, with the readers' parsed indexes held to 67,108,864 bytes. When one is full, the least recently used entry is evicted. That is not an error: the segment opens again the next time it is read. `cache.maxChunks`, `cache.readerMax` and `cache.readerMaxBytes` change them.

See [what each reader holds](sizing.md#what-each-reader-holds) and [the limits page](limits.md#reads-and-budgets).

### How does a cold read behave?

A cold `count()` is one request and reads no payload, because the registry row records the id count; a row with no usable summary costs one more tail read. A cold intersect reads both pointers, then both indexes, then the ranges of the chunks the segments share, so it waits on object storage, request after request, where Redis answers from memory. A repeat served from the chunk cache makes no request within `cache.genTtlMs`.

See [what a read costs](reading.md#what-a-read-costs) and [where it loses](why-cloudbitmaps.md#where-it-loses).

### What happens when writers load at the same time?

A load never changes a stored object: it writes a new generation and moves the segment's pointer by compare-and-swap. A load that another writer beat is refused, not published, with `reason: 'superseded'`, and the previous generation stays current: re-run it. Each chunk a read returns comes from one whole generation, never a merge of two; a long call can span two generations, within a stated bound, and only a snapshot handle from `seg.pin()` gives one instant. A combine holds 32 range requests ahead for each operand by default, and `concurrency` changes it.

See [when a load is refused](correctness.md#when-a-load-is-refused), [how soon a reader sees a new load](reading.md#how-soon-a-reader-sees-a-new-load) and [reading one fixed point in time](reading.md#read-one-fixed-point-in-time).
