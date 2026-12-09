# Reading in depth

[Getting started](getting-started.md#read-it) shows the read verbs. This page covers what each one reads and costs,
how soon a reader sees a new load, how to read one fixed point in time, and how to page through a segment. Every
option of every verb is in the [segment verbs table](api-reference.md#the-segment-verbs-the-90-of-daily-use).

## Combine segments: intersect, union, andNot

`intersect`, `union` and `andNot` stream ids in ascending order, and each holds only a small window of ranges in
memory. What each one has to read is a property of the set operation, not of the implementation; how many requests it
takes to read it is not. Each operand's chunks are read as ranges of the object: chunks that sit within 256 KiB of each
other come in one request, up to 1 MiB, so two segments sharing 100 chunks that lie together are read in one request
each, where a request for every chunk would take a hundred:

| | chunks read | can skip? |
| --- | --- | --- |
| `intersect` | keys present in **every** operand | **yes**: the headline feature |
| `andNot` (`a \ s`) | every chunk of `a`; `s` **only where it overlaps `a`** | partly, on the suppression side |
| `union` | every chunk of **every** operand | no: an id in any operand belongs to the result |

All three are charged against the same per-op budget, so a wide `union` is refused rather than quietly billed.
`intersect` is commutative: `a.intersect([b])` gives the same ids as `b.intersect([a])`.

**To suppress the result of an intersection, pass `exclude`. Do not chain.** `a.intersect([b], { exclude: [s] })`
folds the subtraction into one pass and reads `s` only at the keys that survived. Writing the intersection to a
temporary segment and then calling `andNot` makes an intermediate nobody wants, and reads `s` in full.

**Every operand must have been loaded.** A combine refuses an operand that names no segment, `this` and every
`exclude` included, with a `ValidationError` that names it. Read directly, a segment that was never loaded is empty,
which is right. As an operand, a mistyped name or a missing `namespace` would contribute nothing and look correct,
and as an `exclude` it would suppress nobody and return the whole audience. Pass `allowAbsentOperands: true` when an
operand may legitimately not exist yet. A segment that was dropped, retired by its retention policy, crypto-shredded
or
destroyed in the clear is refused the same way, since no generation resolves through it. A segment loaded with no ids,
or one that only has a retention policy,
counts as existing.

A combine lists its operands' chunk keys at most 16 operands at a time, then asks the registry once about each operand
that holds no chunk, also at most 16 at a time; an operand that holds data costs no such request.

**Every operand, `exclude` and destination must come from the store the call runs on.** A combine resolves each
operand by name in its own store, so a handle of another store would be read as the receiver's segment of that name.
It refuses one instead, with a `ValidationError` before any request: a segment opened on another store, a second store
object over the same backend (the store object is the identity, not its storage), and a segment of another installed
copy of `@cloudbitmaps/roaring`, which always belongs to another store. A pin and a lease taken from this store are its
own. The message names the verb and whether an operand, an exclude or the destination was refused, and never the
segment, its namespace or a key. Open every operand with the `segment()` of the store that runs the call.

**An intersection names at least one operand.** `intersect([])` and `intersectInto(dest, [])` are refused with a
`ValidationError`: an intersection over nothing has no meaning, and an operand list built in a loop that came out empty
would otherwise turn a filter into no filter. To read every id of one segment, use `iterate()`. A union or an andNot of
nothing is the segment itself, so `union([])`, `andNot([])` and their `*Into` forms read or publish its ids, and the head
and tail of a list (`days[0].union(days.slice(1))`) works for a list of one.

**To keep a result, use the `*Into` verbs.** `intersectInto`, `unionInto` and `andNotInto` write the result as a new
generation of another segment. See [Loading in depth](loading.md#write-a-result-into-another-segment-the-into-verbs); to write many results from one pass, see [`materializeMany`](loading.md#many-outputs-from-one-pass-materializemany).

## Count a combine

`intersectCount`, `unionCount` and `andNotCount` return how many ids a combine holds,
the length of what `intersect`, `union` or `andNot` would stream, without streaming it. Each takes the options its
stream takes (the range, `concurrency`, `budget`, `allowAbsentOperands`, and `exclude` on the first two) and returns a
`Promise<number>`:

<!-- typecheck-skip: a fragment: the page leaves `shoppers` and `subscribers` to the reader -->
```ts
const both = await shoppers.intersectCount([subscribers]);
const either = await shoppers.unionCount([subscribers], { after: 0, through: 1_000_000 });
const shoppersOnly = await shoppers.andNotCount([subscribers]);
```

An intersection decodes every key all its operands hold, and a key only some of them hold is not read at all, so
`intersectCount` never answers from an index and is exact. In a union or a difference, a chunk key that only one operand
holds, that no `exclude` holds and that the range does not cut is answered from that operand's index: its chunk is not
read. Every other key is decoded and counted as the stream reads it, with the same plan and the same window, over those keys
alone. So the cost against the other ways to get the number:

- **`intersectCount` makes the requests `intersect` makes** and reads the same bytes, no id array being built.
- **`unionCount` and `andNotCount` make no more requests than their streams, and read fewer bytes where the operands
  share few chunks.** The packed layout (the shared chunks first in each object) is where it shows. The bench's record
  ([`bench/combine-counts-results.json`](../../bench/combine-counts-results.json), counted over the in-memory backend;
  the count verbs are also measured on S3, and the [benchmarks page](../benchmarks.md#counting-a-combine--counted-in-memory-and-measured-on-s3) has both, with the table) has two operands of 500,000 ids sharing 100 of 1,999 chunks reading 627,488 bytes for a
  union or a difference where the stream read 2,587,256 and 1,607,372, and two of 10,000,000 ids making 6 requests and
  reading 2,165,888 bytes where the stream made 36 and read 33,339,872 for the union. A 31-operand union of 500,000-id
  operands reads 9,726,064 bytes against 40,102,468 and makes the same 93 requests. On the spread layout a union's saving runs
  from under 1% (500,000 ids) to 14% (10,000,000 ids) of the bytes and a difference's to 8%, and the requests are the same or fewer.
- **`unionCount([])` and `andNotCount([])`**, with no `exclude` and no range, are `count()` of the receiver, answered from
  the registry row when it can be; a figure of 0 adds one registry read, which refuses a segment that does not exist as
  the stream does. `intersectCount([])` is refused with `ValidationError`, as `intersect([])` is: an intersection over nothing has no meaning.

**What it trusts:** `intersectCount` trusts no index: every key it counts is decoded, so it is exact. `unionCount` and
`andNotCount` trust the index for each key they answer without decoding, as [`count()` does](#what-count-trusts); where
that is not enough, `intersectCount` is exact and, for a union or a difference, you can stream the combine and add up
its `batches()`. A decoded key is exact, a source that reports no per-chunk counts decodes every key, and a segment whose
lone key the range cuts is decoded for that key.

**On a pinned or leased handle** the count answers for the pinned generation, and an operand's lease is checked when the
count starts and at each look. **Concurrent loads and erasures** are met as a combine's are. A union or a difference, and
an intersection with an `exclude`, looks at its operands' generations every `concurrency` keys (a key answered from the
index counts as one taken). An intersection with no `exclude` makes no such look: it decodes every key, so a move shows in
the chunks it decodes, as in its stream. Either way it plans again above the last key it took when one moved, so what it
serves of an earlier generation has the bound [a stream's has](#how-soon-a-reader-sees-a-new-load). A pinned operand's
object is looked up before the first key, and at each look where there is one, so an erasure of what it pinned fails the
count with `NotFoundError` there, even when the count has fewer keys than `concurrency`; a look that meets any other fault
than a transient one, which is retried, raises it. That lookup is one footer read per pinned operand at each of those
points (an intersection with no `exclude`: once, before the first key), which the streams do not make, so a pinned count
makes more requests than its stream by that many; `budget` does not charge them, as it charges no row or tail read of a stream either. A lone-operand
`unionCount` or `andNotCount` on a pinned handle is `count()` of the pin and makes no look. A count past its lease
throws `LeaseExpiredError`.

To keep the result rather than its size, use the [`*Into` verbs](loading.md#write-a-result-into-another-segment-the-into-verbs);
for many counts over the same segments in one pass, a dry-run [`materializeMany`](loading.md#many-outputs-from-one-pass-materializemany);
[the counting playbook](../playbooks/counting.md) compares the ways.

## What a read costs

- **`count()` is one request when cold, and reads no payload.** The registry row records the id count of the
  generation it names, so a cold count is the pointer read and nothing else: no read of the object, however wide its
  index, encrypted or not. A reader that already has the segment re-reads only the pointer, at most once each
  `cache.genTtlMs`, and a refresh that finds the same generation under a changed row (a `setRetention`) costs the count
  no re-open. So counting a ten-million-id segment makes the same requests as counting a thousand. A row with no
  summary it can use (one written without it, one that names another generation, one that does not open) sends the
  count to the `.crbm` index, which costs a tail read more. The row's word is what the count trusts: see
  [What `count()` trusts](#what-count-trusts).
- **`has()` comes from memory once warm.** A `has()` whose chunk is in the cache makes no request, beyond at most one
  pointer read per segment each `cache.genTtlMs` (2 s by default), and, on an encrypted segment whose reader the reader
  cache let go, a key unwrapped again through the keystore.
- **A pinned handle makes one row read per `cache.genTtlMs` per pinned segment.** Every pin, handle and combine of the
  segment in the store shares it, an idle pin makes none, and each invalidation of the segment in the store adds one more row read, and a pin whose generation is not in the row's
  ledger adds one footer read per interval. Between checks a pinned read makes no request of its own. A store with no timed refresh makes none.
- **`intersect` skips.** Two 2,000,000-id segments that share 100 of their 2,000 chunks intersect by fetching only the
  shared chunks. The [at-scale benchmark](../benchmarks.md#at-scale--measured-1k--10k--100k-segments) measured it at
  27.8 ms, on in-memory storage on an Apple M3 Pro, so that figure times the engine and not object storage.
- **A `has()` that misses the cache is a ranged GET against object storage.** Callers that miss the same chunk of the
  same generation while a request for it is open wait on that request, with or without a cache, so fifty concurrent
  cold `has()` calls of one chunk make one GET. A combine or `iterate` does not join those requests: it reads each
  operand as a stream of ranges, so concurrent identical cold combines each make their own few range requests. If you need sub-millisecond answers on
  a working set that fits a bounded cache, an in-process store is the right tool.

What a load costs is on the [benchmarks page](../benchmarks.md#real-cloud-calibration--aws), and
[what it costs at your size](sizing.md) prices whole deployments.

## What `count()` trusts

`count()` answers from the registry row's summary of the current generation when the row has one it can use, and from
the `.crbm` index otherwise. Neither decodes a payload, which is what makes it cheap.

**The row's summary** is used only for the generation it names, on an active row, in the shape the row's keys call
for: clear on a segment with no wrapped keys, sealed on one with them, and a sealed one is used only if it opens under
the segment's key with its generation as associated data. Anything else is no summary, and the count reads the index.
`requireEncryption` applies as it does to a read: a cleartext row is refused with `KeyUnavailableError`. The summary is
**not confirmed on the cold path**: someone who can write the registry row can edit it, and a count then answers what
the row says, as it answers a crafted but consistent index, and as that person could already repoint the generation.
Whenever a read opens the generation's object anyway (a `has`, an `iterate`, a combine, a `pin()`), the store holds the
row's id count, metadata and `tailBytes` against the object, at no extra request; a disagreement, including a row that has metadata
over an object that has none, stops that store from using that row's summary for that generation, so its counts then
read the object, and fails no read. `checkConsistency({ summaries: true })` finds the disagreement across a fleet. A
segment whose pointer names an object that is gone (a torn restore) still counts the row's number, which is true of
the generation the row names, while every read that opens the object throws: `checkConsistency()` is what finds it.

**The index**, which answers when the row has no summary it can use. Opening a generation checks the index once, and
refuses with `IntegrityError` an index that is not internally consistent:

- every chunk key in range and ascending;
- every cardinality in `1..65536`;
- every payload inside the payload region;
- on an unencrypted object, the footer's chunk count and total cardinality equal to what the index holds.

A corrupt index that is still internally consistent yields a wrong count, with no error. `iterate()` and the combines
decode the payloads, whose structure is checked. The same index supplies the chunk keys an `intersect` plans its
fetches from, and `load`'s `cardinalityBefore` when the row carries no summary of the generation. Where an exact answer matters more than the request count, `iterate()` the
segment and count what it yields.

**`unionCount` and `andNotCount` trust the index in the same way, for the keys they do not decode; `intersectCount` decodes
every key it counts and trusts none.** A key
only one operand holds, that no exclude holds and the range does not cut is counted from the index's figure for it, with
the same internal-consistency check at open and no more, so a corrupt but consistent index gives a wrong figure for that
key with no error; on an encrypted object the index is authenticated, so a wrong figure there needs the key. Every other
key is decoded, and a decode checks the payload's structure ([Count a combine](#count-a-combine)).

## `stat()`: the generation, its count, its metadata and its size

`seg.stat()` returns `{ generation, cardinality, metadata?, sizeBytes }`: the number of the generation the handle reads, its
id count, the metadata it was loaded with (absent when it has none), and `sizeBytes`, the bytes of the generation's object
in storage. All four come from one resolution of the segment, so they cannot straddle a publish and the size is never
another generation's: from the row's summary of its generation, as a `count()` answers, whose fingerprint of the object
carries its size. It is one registry read when cold, as a `count()` is, and none while the segment is resolved (inside
`cache.genTtlMs`, or after any read of it); no read of the object. On an encrypted segment the summary is sealed, and
the key is unwrapped to open it, as for a count. A row with no summary it can use (a rollback whose target is
encrypted and whose key was not at hand writes none) is answered from the object's footer and index instead, with no
payload read: a tail read more when cold, and a range read for an index longer than the tail read, on a segment of
tens of thousands of chunks; that `stat()` keeps the generation open in the reader cache, as a read does. A pinned
handle answers for the generation it pinned, and reads nothing while that generation is open, apart from its check
(a row read per interval on a store with a timed refresh). A segment with no
generation answers `{ generation: null, cardinality: 0, sizeBytes: null }`, and a store whose source cannot report a
size answers `sizeBytes: null`. On a source of your own without `stat`, the size comes from its `sizeOf`, a second
resolution that a publish between the two can make another generation's. Answered from the row, a `stat()` reports
the row's figures even after a torn restore, when the object under the generation's number is missing or is another
object: every read that opens the object refuses it, with `NotFoundError`, and
[`checkConsistency`](disaster-recovery.md) is what finds such a row.

The count is the index's sum, checked for internal consistency when the object is opened, and the opened object is
held against the row's summary, its count, metadata and `tailBytes`: a disagreement makes the store stop using that summary, so `count()` and `stat()` then
answer from the object. `sizeBytes` is what [`groundedReport()`](cost.md) prices a segment's storage from.

`store.generations(ref)` carries `cardinality` and `metadata` on its current entry from the row it already reads, with
no read of the object. Only the current entry has them: the other generations are not opened.

## How soon a reader sees a new load

**A reader sees a new generation within `cache.genTtlMs`, 2000 ms by default.** After a load publishes, a reader may
serve the previous generation for up to that long, then switches. No restart is needed. A read already running switches
too: an `iterate` or a combine reads the chunk keys of the new generation from the key it has reached, a chunk the
new generation added included ([a running read plans its keys again](#a-running-read-plans-its-keys-again-after-a-move)).
This is the one place the bound is stated; other pages link here.

- **Fresher reads:** lower `cache.genTtlMs`. It costs more registry reads.
- **Fewer registry reads:** raise it, and accept a little more staleness.
- **`cache.genTtlMs: 0` turns the timed refresh off.** The store then re-resolves a segment only when its reader
  cache evicts it, when a read has to fetch from a generation a sweep deleted, or when it is invalidated: by this
  store's own `load`, `rollback`, `eraseSubject` or `*Into` writes, or by `store.invalidate(ref)`. Another process's
  load then reaches it with no bound at all. Use `0` only for a store that never needs to see another process's
  loads.
- **An eviction moves nothing on a store with a timed refresh.** The store keeps each segment's resolution apart from
  its reader: the fields of its row a read resolves through (the generation, the `pointerId`, the wrapped keys and the
  summary), never an unwrapped key; the wrapped keys are in it. It keeps it for `cache.genTtlMs` from the instant the
  registry read that made it was sent. When the reader cache evicts a segment's reader, the next read builds on that
  resolution and reads no row. So a read under reader-cache pressure, as on a small Lambda, agrees on one generation
  until the TTL lapses, as any read does, unless one of these moves it first: an invalidation; a read of the segment,
  this one or another, that finds its generation swept or another object under its number, or whose open of it fails,
  since each makes the next read read the row again; and the resolution cache letting the resolution go. That cache is
  bounded apart from the readers, at 8 × `cache.readerMax` segments and `cache.readerMaxBytes` / 16 bytes (8,192 and
  4 MiB by default, [what they hold](sizing.md#what-each-reader-holds)). A resolution that found no generation (no row, a
  row with no generation yet, a destroyed one) is not kept: the next read asks the registry again.
- **What a read costs after an eviction.** It opens the object again, a tail read, when it needs the generation's index
  or a chunk the chunk cache does not hold: `iterate` and the combines always do, since they read the chunk keys from
  the index; a `has()` whose chunk is cached, a `count()` and a `stat()` answered from the row's summary do not. On an
  encrypted segment the key is unwrapped again through the keystore, one request to it, for the open or for the row's
  sealed summary, which names the object a cached chunk is checked against. An open that starts from the object
  (`iterate`, a combine, a pin) sends the tail read at once, beside the key request, rather than after it, so its wall
  time is the longer of the two, not their sum. The open still holds the footer to the row's summary and decrypts only
  once both have answered, and a keystore fault is the error you get even when the object is also missing. A `has()`
  asks for the segment's version first, so its first open waits for the key, which opens the row's sealed summary, and
  has nothing to overlap; an open it makes again after a failed one overlaps like the others. An open that sends its
  tail early sends it whether or not the key opens, so a keystore that fails bills a tail GET for each such attempt
  (with the default read retry, up to four for a keystore that keeps throwing `TransientError`), and its answer is
  dropped. While a cold open
  waits for the key it holds up to the reader's first tail read, a fixed 256 KiB, of the object's tail. A cleartext generation's tail
  read is sized from the row's summary, which records how many bytes of the object's end an open needs: a segment whose
  index is longer than 256 KiB (tens of thousands of chunks) comes in that one read, so its first `has()` is three requests
  (the row, the tail and the chunk), not four. The size is never below those 256 KiB, and, above them, never
  more than the object holds or the reader's fixed 8 MiB cap on an index plus 4,212 bytes; a summary this store has found
  to disagree with its object is not used again. A row with no summary the store can use opens with the default tail read.
  An encrypted generation's open is not sized, because its summary is sealed under the key and sizing from it would send the
  tail read after the key: it keeps its default tail read (beside the key for an open that starts from the object; a cold `has()` waits for the key first, as before), and a wide one reads its index with one range read more.
- **What it means for another store's erasure or crypto-shred.** After an eviction a store can serve a cached chunk of a
  generation another store erased from, up to the same `cache.genTtlMs`. It also reads with the wrapped keys it kept:
  a store whose reader was evicted unwraps the key from them again through the keystore, so a crypto-shred by another
  store reaches it once the resolution lapses, within `cache.genTtlMs` while the registry can be read. Both are within
  [the bound an erasure gives another store](erasure.md#who-stops-seeing-the-id-and-when).
- **Without a timed refresh, an eviction re-resolves.** A store with `cache.genTtlMs: 0`, no clock or no registry keeps
  no resolution apart from its reader, so when the reader cache evicts a segment's reader, the next read resolves the
  segment again: for such a store that is one of the few things that moves a read on.
- **The bound is timed on the store's clock**, the system clock unless `seams.clock` replaces it. A system clock
  stepped backwards keeps a generation fresh for longer by the size of the step.
- **An outage of the registry stretches the bound.** A refresh that fails with a transient fault (throttling, a 5xx, a
  dropped connection) keeps serving the generation of a segment still in the reader cache (its reader open, or its row
  resolved for a count), and retries 500 ms later (or after the TTL, if that is shorter). A read during the outage
  that needs the key, where none was unwrapped before it, unwraps it from that row's wrapped keys. The store converges
  within one retry of the registry answering. A segment the reader cache has let go is not served past its resolution's TTL:
  once that lapses, a read of it fails with the fault, as a cold read does. One let go while it rode the outage out
  fails at its next read, and at the next chunk of a stream already reading it. A refresh that fails with anything
  else, such as an access denial or a row that will not parse, is not ridden out: the call that meets it throws that
  error, and the next read resolves the segment afresh.
- **`store.invalidate(ref)` forgets what this store derived about a segment**: its kept resolution, its open reader
  and the key that reader unwrapped, its decoded chunks, and those of every pin of the segment, so its next read
  resolves the current generation afresh. It also drops the segment's open chunk reads: a caller already waiting on one still gets its
  answer, a call made after the invalidation starts its own read, and the dropped read is not written to the cache.
  That holds for every read of the segment running on the store, a pinned handle's and a combine's with a pinned
  operand included: a running `iterate` or combine caches nothing more of what it began reading before the
  invalidation. It does no I/O. The store remembers the latest invalidation of up to 1,024 segments for its running
  reads, so a sweep that invalidates more at once (a `retireExpired` or an `eraseSubject` over a large fleet) stops
  every stream open at the time caching what it reads, whatever its segment, without changing what any read returns. The store's own writes (`load`, `rollback`, the `*Into` verbs, `eraseSubject`,
  `dropSegment`, `retireExpired`) do this for themselves. Call it for what they cannot see: a `destroySegment` or
  `eraseNamespace` beside the store, or another process's publish, erasure or drop, when your own fan-out delivers
  the news.
- **A small generation's chunks come with its reader.** When a reader's first read returned a whole object and its
  chunks total at most the reader cache's share per reader (`cache.readerMaxBytes` over `cache.readerMax`, 64 KiB by
  default), the reader keeps them and serves them from memory, so a sweep of that generation is not met by a read it
  serves, as a chunk-cache hit does not meet one. Only a store with a timed refresh keeps them, and the refresh is what
  moves the read on: a store with `cache.genTtlMs: 0`, or with no registry, keeps nothing and heals off a swept
  generation as above.
- **Without a registry** (a store built on a bare storage driver, `IStorageDriver`, instead of a backend, which is read-only and cleartext), a store finds the generation by
  listing the bucket when it opens a segment, and keeps it until the reader cache evicts the segment, a read finds it
  swept, or it is invalidated.

**A long call can describe two instants.** Within one read, such as one `count` or one `intersect`, the generation is
resolved once, before any chunk is fetched, and every chunk is a whole, checksum-verified chunk of one generation. A
load landing mid-call never tears a chunk. A long call can still re-resolve: a `cache.genTtlMs` boundary after a publish,
the reader cache evicting the segment on a store with no timed refresh, the resolution cache letting its resolution go
on a store with one, a sweep that collects the generation it was reading or an object replaced under its number, met
by this read or by another read of the segment, another read's open of the segment failing, and an invalidation (the store's own `load`, `rollback`, `eraseSubject` and `*Into` writes, `dropSegment`,
`retireExpired`, and `invalidate()`) each move the rest of it to the generation that is current then. A combine or
`iterate` reads each operand's chunks as ranges of the object and does this before it serves each chunk, one held in the
store's chunk cache included, exactly where
a read of one chunk would, so a range it had already requested of the earlier generation is dropped, not served; an
`exclude` read after an AND of two or more includes, a point read and every read of a source that reads chunk by chunk
(a custom one) re-resolve the same way. What a read can still serve from the earlier generation is what it had already
taken: up to `concurrency` + 1 keys per operand (33 by default) for a combine, the key it is handing out and the
`concurrency` keys it had already requested, on a source that reads ranges or chunk by chunk; up to 32 chunks for
`iterate`, the one it is handing out included; and up to 32 chunk keys for `count` where it reads chunks. Its answer then describes two
instants. An `iterate` or a combine also lists the chunk keys of the generation it moved to and reads on from there, so
it reads a chunk that generation added ([a running read plans its keys
again](#a-running-read-plans-its-keys-again-after-a-move)). A running combine or `iterate` holds the reader of the generation it is reading (its parsed index, any chunk bytes it kept, and, on an
encrypted segment, the key it unwrapped) until it moves on or ends, outside the reader cache's `readerMax` and
`readerMaxBytes`: one reader per streamed operand, for as long as the read runs. A read its caller drops without
ending it (a stream pulled with `next()` and then let go, with no `break` or `return()`) is held by nothing in the
store, so the garbage collector frees it, and with it its hold on the reader.
[Pin the segment](#read-one-fixed-point-in-time) when that matters.

**A cached chunk is one object's.** The store caches each decoded chunk, and keeps each open reader, under the
generation's number and its registry row's `pointerId`: the token of the last write that named a field a read resolves
through (the pointer, the status, the keys or the summary), at any value, as a load's publish, a rollback, an erasure's
rewrite and a shred do, and a lease or a policy write does not. So a `setRetention`, or a lease taken or released, costs
a store reading the segment nothing more than the pointer read its refresh makes anyway: it keeps its open reader and
its cached chunks. It checks the object itself whenever it opens one for a row whose summary it can use, against the
fingerprint the summary names: the object's size and footer checksum, which the open reads anyway, so the check costs
no request. The check is needed because a number can be taken again once
its object is deleted, as after a `rollback`, an `eraseSubject` that deletes the generation above the pointer holding
the id, and a load, and because the store can open a generation some time after it read the row: a `count()` answered
from the row opens nothing, and the read after it opens whatever object is under the number by then. An object that is
not the one the row named is a move: the read resolves the row again and reads what it names now, and never serves
the other object, so a load that was refused, or whose publish
[got no answer](correctness.md#when-a-write-is-throttled-or-gets-no-answer), never has its object read while the row names an
earlier generation. A chunk cached from one object is never served for another, as far as their sizes and footer
checksums tell them apart, so a read does not mix the two. A segment reopened after the reader cache let it go is the
same object, and its cached chunks still answer; with a timed refresh it is reopened from the resolution the store
kept, with no row read. The version a cached chunk is looked up under comes from the row's summary, which names the
object, so a `has()` whose chunk is in the chunk cache opens nothing; a read that needs the generation's index, as
`iterate` and the combines do, opens it. An object under the number that is not the
one the row names is met by the first read that opens the generation, which refuses it and resolves the row again;
until then the cached chunks answer for the object the row named, as they would had the reader stayed open. A row
with no summary the store can use names no object, so there the version comes from the object, opened.

What the check does not cover:

- **A row with no summary it can use names no object**, and its generation's object is opened as it is: a row a
  rollback onto an encrypted target wrote when the store had no key to open the target, a row a registry of your own
  wrote without one, and a summary that does not open or names no object.
- **A reader already open is not checked again.** It answers from the object it opened until the row names another
  generation or `pointerId`, the reader cache lets it go, or `store.invalidate(ref)` drops it: a refresh that finds the
  row unchanged keeps it. After you put objects back under a
  segment from outside the library, restart the processes reading it or invalidate it.
- **A pin reads the object it pinned**, by that object's fingerprint, which `pinAt` takes from its caller: a pin is held
  to its own object, not to the row. A live `pin()` holds a reader it shares with an earlier pin to the row's summary
  first.

### A running read plans its keys again after a move

A read lists its segments' chunk keys before its first fetch: `iterate` its segment's, a combine each operand's, and the
keys a combine reads are the ones its includes share (any include's, for a union). When the read meets a move of one
of its segments, it lists that generation's keys again and goes on from there: it reads a chunk the new generation
added, and does not ask for one it dropped (whose ids it would not yield anyway, since the new generation holds none of
them). A segment that grows while an `iterate` or a combine runs is read to its new end, and an opt-out list that gains
an id in a chunk it did not hold when the combine began is subtracted from there on.

- **What it meets a move by.** A chunk it is served that comes from another generation than the one it listed its keys
  under: a chunk of its stream, which names the generation it was read from, or a chunk of the chunk cache that is no
  longer the segment's. Before the first key it takes after an invalidation in its store (this store's `load`,
  `rollback`, `eraseSubject`, `*Into`, `dropSegment`, `retireExpired` or `invalidate()`, for any segment), it looks at
  its segments' generations. A combine with an `exclude`, or a union, also looks every `concurrency` keys (32 by
  default), since the keys it has left may never read the operand that moved: an exclude whose keys the survivors do
  not reach, or an include of a union past its last key.
- **What it does then.** It looks at its segments' generations, and where one is no longer the one its keys were
  listed under, it lists every segment's keys again, above the key it last took and inside its range, and reads on
  from there through new streams. What the earlier listing had requested and not yet handed out is dropped, not
  served. So a move this store makes (an invalidation) is met before the next key, and the read serves nothing more of
  the earlier generation than the chunk or key it is handing out. A move this store makes while the read is still
  listing a segment's keys, on its first listing or a later one, makes it list them again before it takes a key, so
  the keys and the generation it reads them from always agree; another segment's invalidation costs a listing
  nothing.
- **What it costs.** Nothing on a read during which nothing moves, beyond a number compared at each key, and for a
  combine with an `exclude` or a union a look at each operand's generation every `concurrency` keys: the lookup a read
  of one cached chunk makes, which costs no request while the store holds the segment's resolution, and past
  `cache.genTtlMs` the pointer read a refresh makes, once per `cache.genTtlMs` for an operand the read no longer reads.
  A look waits for its lookups, so a combine's streams can group its chunks into ranges a little differently, a few
  range reads more or fewer in tens of thousands. A move costs the listing (from the index of the generation the read moved to: a tail read when the store has not
  opened it yet) and the ranges the earlier streams had in flight, which are requested again. The keys left are looked
  up in the chunk cache again, so the `cache` metric counts them twice.
- **What bounds it.** A read plans again at most once for each key it takes, and its keys only rise. A move this
  store makes of a segment while the read is listing that segment's keys makes it list them again, once for each such
  move, at a row read and a tail read the budget does not count. So once the segment stops moving, the read finishes:
  a segment that keeps growing while it runs keeps it reading to the segment's last chunk, or until the budget refuses
  it. The ranges a move requests again are not charged to the budget either, so across moves the chunk reads a read is
  charged are no bound on its requests: each move costs it a range request, a tail read and a row read more.
- **The budget.** The per-op budget is charged again when a read lists its keys again: the chunk reads it has already
  taken and those the new listing will make. A segment that grows past the budget while a read runs makes the read
  throw `BudgetExceededError` at that key.
- **What does not plan again.** A pinned read is one instant and keeps the keys it listed, and a combine with a pinned
  operand lists its live operands again and keeps the pin's. `everyNth` places its ranks from one generation's counts,
  so it reads only through a pin. A `count` that reads chunks, on a source of your own with no index, and a
  [`materializeMany`](loading.md#many-outputs-from-one-pass-materializemany) call with `pin: false` keep the keys they
  listed. A source of your own that reads chunk by chunk names no generation on a chunk it reads, so there a read meets
  a move only through a chunk of the chunk cache, an invalidation in its store, or a combine's look.

## Read one fixed point in time

`seg.pin()` returns a handle held at the generation that is current right now, for the life of the handle. A long
export, reconciliation or send then describes one instant instead of whichever generations happened to be current as
it ran. An ordinary handle re-resolves on `cache.genTtlMs`; a pinned one does not move, but every `cache.genTtlMs` it
checks its segment's row, and fails once the segment is destroyed or its generation erased.

<!-- typecheck: store -->
```ts
const audience = await store.segment('active-30d').pin();
for await (const id of audience.iterate()) {
  // every id of one generation, however long this takes
}
```

- **A pin covers one segment.** `snap.intersect([other])` reads `snap` at its pin and `other` live. Pin each segment to
  hold a whole query. A pinned handle used as an operand is still read at its pin.
- **A pin is a hold, and a lease makes it a bounded one.** Without a lease, nothing stops a collection (a load's
  `keep`, an erasure, the retention sweep) from deleting the generation underneath you. A pinned read deliberately does
  not heal forward, because silently serving a different generation is what a pin exists to prevent. It fails with
  `NotFoundError` instead, for any chunk it must fetch from a generation that has since been collected. Chunks it
  already cached still answer, and so does every chunk of a small generation whose reader kept its chunks, until the
  pin's next check on a store with a timed refresh, which fails the pin within `cache.genTtlMs` of the collection, and
  on a store with none for as long as the pin's reader stays in the reader cache; the reader's reopen after an
  eviction then fails the same way.
  [`pin({ leaseUntil })`](#hold-a-generation-for-a-job-a-lease) keeps the generation out of a load's collection until
  a time you choose.
- **Size `keep` for your longest pinned job:** keep more generations than the loads that can land on the segment while
  the job runs. See [Generations and `keep`](loading.md#generations-and-keep). An erasure collects the generation it rewrote whatever
  `keep` says.

### Reopen a pinned generation: `pinAt`

A pin records what it holds in `snap.pinnedAt`. `seg.pinAt({ generation, fingerprint })` reopens that generation later,
in another task or another process, as the same kind of pinned handle `pin()` returns.

<!-- typecheck: store -->
```ts
const first = await store.segment('active-30d').pin();
const at = first.pinnedAt!;
if (at.generation === null) throw new Error('the segment had no generation to pin');
// … hand `at` to the next task, which reopens the same instant:
const again = await store.segment('active-30d').pinAt(at);
```

`pinnedAt` is one of two shapes, told apart by `generation`: a pin of a generation holds a number, a `version` and a
`fingerprint`, and a pin of a segment that had no generation holds `null` in all three. Narrowing on `generation`
narrows the whole record, so `pinAt(at)` takes it as it is; `pinAt({ generation, fingerprint })` takes the two fields
alone, and `pinAt` does not read the `version`.

- **A pin of a segment with no generation has nothing to reopen.** Its `pinnedAt.generation` is `null`, it reads empty,
  and `pinAt` of it throws `ValidationError`.
- **The fingerprint is required.** A generation number is taken again once its object is deleted and the name is purged
  and loaded again, so a number alone does not name an object. A bare number, a fingerprint that is not one a pin
  recorded, or a key other than `generation`, `fingerprint` and `version` throws `ValidationError`.
- **A generation that is gone throws `NotFoundError`, and `pinAt` never reads empty.** Collected, purged, on a
  destroyed segment, or another object than the fingerprint names: each is `NotFoundError`, at the call. A
  generation above the pointer after a rollback is refused too. A rollback deletes nothing, though, so once a later load
  moves the pointer past it, a generation it rolled back from can be reopened while its object is still stored and
  the fingerprint matches.
- **A pin is identified by its `generation` and `fingerprint`.** The handle `pinAt` returns reads as a `pin()` handle does,
  but its `pinnedAt.version` can differ from the original pin's, since it names the row's `pointerId` as it is now,
  which a later load, rollback or erasure renews.
- **It costs one row read and one tail read** (the tail read alone without a registry), and a leased `pinAt` makes one
  conditional write to the row besides. The object it opens is the one its first read finds open. After that the handle
  reads exactly as a `pin()` handle does, including what it does once the generation is swept (see above).
- **It keeps nothing alive unless you lease it.** `pinAt` does not stop a collection, so how long a generation can be
  reopened is how long `keep` retains it, or how long a lease holds it: `pinAt(at, { leaseUntil })` takes a
  [lease](#hold-a-generation-for-a-job-a-lease) as `pin({ leaseUntil })` does, with the lease in the second argument
  (`at` still refuses any key but `generation` and `fingerprint`, and the options refuse any key but `leaseUntil`). The lease
  is written before the object is verified, and released if the verify fails. For a generation below the pointer one
  window remains: a collector that read the row before the lease landed can delete the generation inside its own round
  trip, and the handle then fails with `NotFoundError` like any swept pin. The handle is checked at every read site as a
  leased `pin()` is. Without a lease, with `keep` at 2 or more it stays reopenable while fewer than `keep` generation numbers have been
  taken above it by later loads: each load that lands, and each that is superseded or crashes before publishing. A load
  a guard refuses takes no number. Collection runs with the `keep` of whichever writer loads, so set the same `keep` on every
  writer of the segment. Each retained generation is a whole copy in storage. See
  [Generations and `keep`](loading.md#generations-and-keep) for the rule and what a larger `keep` costs in requests.

### Hold a generation for a job: a lease

A job with a known end, such as a send that runs for 72 hours while a refresh job keeps loading the segment, can ask
for its generation to be kept instead of sizing `keep` for it:

<!-- typecheck: store -->
```ts
const snap = await store.segment('active-30d').pin({ leaseUntil: Date.now() + 72 * 3_600_000 });
snap.lease;            // { holder, until }
// ... read snap for the length of the job ...
await snap.release();  // optional: lets a load's collection take the generation as soon as you are done
```

`leaseUntil` is an absolute instant in epoch **milliseconds**, after now and at most 14 days (1,209,600,000 ms) from it.
The lease is recorded in the segment's registry row, so every load that collects the segment, from any process, leaves the
leased generation in the bucket until the lease has ended. It is a hold on one named generation and on nothing else:
`keep` and the rest of collection are unchanged.

- **A read after the lease throws, and never reads empty.** Once the clock reaches `leaseUntil`, or after
  `release()`, every read of the handle throws `LeaseExpiredError`: `has`, `count`, `stat`, `iterate`, `batches()`,
  `everyNth`, and a call of another handle that takes this one as an operand or as an `exclude`, or as the target of an
  `*Into`. An opt-out list held through a lease that has ended is an error, never an empty list that suppresses nobody. It
  throws whether or not the object is still in the bucket, and a small generation's cached reader is not consulted.
  `pin()` or `pinAt()` from a leased handle past its lease throws too; before it, `pin()` takes the generation current now
  with no lease of its own.
- **A stream checks the lease before its first pull and each time it reads a chunk.** A stream built while the lease is
  live and first pulled after it ended throws, even when its result is empty. A read that is under way when the lease ends
  finishes the chunk it is on and throws at the next one, per id and per batch. Once a stream has thrown it is over, and
  a later `next()` is `done`, however many pulls were waiting. A read refused when it is called (a lease that has
  already ended) is a stream like any other, so its first `next()` rejects with `LeaseExpiredError`, and `return()` and
  `throw()` end a leased stream the way they end an unleased one, except that a pull already waiting when `return()` is
  called settles done on a leased stream, and with its item on an unleased one. `has`, `count` and `stat` check once, before they
  read, so one that starts before the lease ends may return after it.
- **Collection resumes after the lease.** The `keep` window is chosen without looking at leases. A leased generation the
  window leaves out takes none of it, and the row's ledger holds it beside the window while the lease lives, so it stays a
  rollback target; one the window holds anyway, such as the generation a load superseded, takes its place there as any
  other would, so at `keep: 1` the first load after a rollback onto a leased generation keeps that one alone. After the
  lease and a 60-second margin have ended, the first load after that publishes it out of the ledger and deletes it by
  name, unless the window holds it. A generation the ledger did not name when the lease ended (one a lease reached after
  a publish had left it out) waits for the next listing pass instead: every sixteenth generation of the segment, or any
  load that has to list, so within 16 later loads of the segment. A segment
  that is never loaded again keeps it until something else collects it. A number retaken after a rollback and an
  erasure can be spared by an entry that named the object before it: a different object is then kept for at most the
  lease's own length, and the pin's own fingerprint stops it being read as the leased one.
- **The longest lease is 14 days, and a segment holds at most 64 live leases.** The 65th is refused with
  `LeaseLimitError` before anything is written. A lease that has ended makes room. Take one lease per job and give the job's
  tasks the one handle: each lease is one write to the segment's row, and writers of one row take turns. The row is as
  trusted as the registry: whoever can write it can fill its 64 places for 14 days, as whoever can write it can delete
  the segment, and a job that crashes without releasing keeps its place until its lease ends.
- **The margin is 60 seconds, and covers clocks that differ by that much either way.** The handle ends the lease at
  `leaseUntil` by its own store's clock, and a collector holds it for 60 seconds (60,000 ms) longer by its own. A
  reader whose clock is behind a collector's by more than that, or a collector whose clock is ahead of the reader's by
  more, can find the generation collected inside the lease: a `NotFoundError` on a chunk it has not cached, never a wrong
  answer and never empty.
- **A lease is not an erasure shield.** `eraseSubject`, the engine's internal per-segment erasure, `destroySegment`, `dropSegment` and a
  retention expiry delete a leased generation and clear the lease. A lease keeps superseded generations in the bucket,
  including ids a newer load removed, until it ends: [Erasing a subject](erasure.md) says what that means for a
  deletion request.
- **What it costs.** A leased pin makes the row read, one conditional write to the row and the tail read: one PUT-class
  request more than a pin without a lease, and no tail read at all while another pin of the generation is open in the
  store, leased or not, since a lease changes nothing the row resolves to and the two share one open. The write moves
  the row's token, which a load, an erasure rewrite, a shred, a drop, a rollback and a retention write are fenced on.
  None of them is refused by it: a row that differs from the one the writer read only in its leases does not refuse the
  writer, which goes on against the row it finds, after a jittered wait and without redoing its work
  ([how a load stays correct](correctness.md#how-a-load-stays-correct)). A lease is one write per job, not per read, and its
  release is one more. Neither changes the row's `pointerId`, so a store reading the segment keeps its open reader and
  its cached chunks across both: its next pointer refresh reads the row and nothing else.
- **It needs a backend with a registry**: `UnsupportedError` on a bare `IStorageDriver`, and `NotFoundError` on a segment
  with no current generation. A failed pin releases the lease it took. A store built with no clock cannot judge a lease,
  and its loads read none: `CloudRoaring` always has one, and a core `loadSegment` is given one in `deps.clock`.

### How a pin stays correct

A pin [shares the store's bounded reader and chunk caches](correctness.md#pin-shares-the-caches), under keys of its own,
so it is never handed a chunk a live read fetched from another generation. [One call reads a segment at one
generation](correctness.md#one-generation-per-call): a combine that holds a segment at two generations is refused with
`ValidationError`. A pin [records its object's size and footer checksum](correctness.md#pin-safe-across-re-creation), so
it never reads a re-created segment's object, and where its object is gone or replaced a read that must fetch [fails
with `NotFoundError` rather than going empty part-way through a call](correctness.md#pin-answers-from-what-it-holds).
What invalidates a pin, what it answers from meanwhile, and what it needs are in [How a pin stays
correct](correctness.md#how-a-pin-stays-correct). Every `cache.genTtlMs` a pin also has its segment's row read, and
fails with `NotFoundError` once the segment is destroyed, gone or re-created, or its generation erased or collected, or recorded by its row as another object: the
[erasure guide](erasure.md#who-stops-seeing-the-id-and-when) states the bound.

## Read a chunk at a time: `batches()`

`iterate`, `intersect`, `union` and `andNot` return an `IdStream`: `for await` it for one id at a time, or
call `.batches()` on it for one `Uint32Array` per chunk.

<!-- typecheck -->
```ts
import type { Segment } from '@cloudbitmaps/roaring';

// Your segments and functions.
declare const audience: Segment;
declare const optOut: Segment;
declare function sendOne(id: number): void;
declare function sendMany(ids: Uint32Array): Promise<void>;

for await (const id of audience.iterate()) sendOne(id); // one id per await
for await (const ids of audience.iterate().batches()) await sendMany(ids); // one array per chunk
for await (const ids of audience.andNot([optOut]).batches()) await sendMany(ids);
```

- **When to use it.** A large scan spends its time on one `await` per id; `batches()` pays one per chunk. Measured
  locally on an in-memory segment of 10 million ids, `iterate()` ran at about 6 million ids per second and
  `.batches()` at about 90 million (the [changelog](../../CHANGELOG.md) has the run). Against real storage the round
  trips dominate either way, and the two read the same chunks. Use the per-id stream when you handle ids one at a time.
- **The same read.** The ids, their order, the chunks fetched, the budget charge, the read-ahead window and the
  generation rules are the per-id stream's. A range (`after`, `through`) is cut at its edges exactly as it is for the
  per-id stream, and a chunk with nothing in the range yields no array.
- **Ordering.** Each array is ascending, and the arrays arrive in ascending chunk order, so the arrays joined end to end
  are the per-id stream. No array is empty.
- **Memory.** One array per chunk: at most 65,536 ids, 256 KiB. It is allocated for that chunk and is yours to keep or
  change: the store keeps no reference to it, and changing it changes no later read.
- **Stopping.** Leaving the loop (`break`, `return`, a throw) ends the read, as for the per-id stream, with the same
  read-ahead already in flight.
- **Driving it by hand.** An `IdStream` is an iterator as well as an iterable, and its type declares it: it answers
  `next()`, `return()` and `throw()` as a generator does, and so does the stream of `batches()`, on a handle that holds a
  lease as on one that does not. `return()` ends the read and `throw(err)` throws into it. Iterating a stream gives the
  same stream back. A read that is refused when it is called (a bad option, a lease that has ended) has the same shape,
  and its first `next()` rejects with the refusal; an absent operand is refused at the first pull, as below.
- **`batches()` is its own read.** Each call starts a new read when it is called and fetches its chunks afresh, charged
  to the budget again, whether or not the per-id stream was read. The per-id stream is single-use:
  a second `for await` over it yields nothing. On a pinned handle a `batches()` read is of the pin's
  generation; two separate reads of a live handle can see different generations, as any two reads can. A call that
  throws when its stream is first read (a bad range, an absent operand, a budget refusal) throws the same error from
  `batches()`.
- **Each array owns exactly its ids.** It is a copy of just those ids, not a view into a larger buffer, so
  `ids.buffer` is the array's own and can be handed to a worker.
- **A custom codec** without the optional `toUint32Array` export is read through its iterator: the same arrays, slower.

## Page through a segment

`iterate` and every combine take a range: `after` and `through` yield only the ids in `(after, through]`, and fetch
only the chunks the range overlaps. That is keyset paging: each page asks for the ids after the last one the page
before it ended on, so no page walks from the first id. Give each page both bounds.

<!-- typecheck: store -->
```ts
// Your functions: each yields or consumes ids.
declare const activeIds: Iterable<number>;
declare const euIds: Iterable<number>;
declare const optOutIds: Iterable<number>;
declare function send(page: number[]): Promise<void>;

// All three are loaded segments: an operand that names no segment is refused.
await store.load({ segment: 'active-30d' }, activeIds);
await store.load({ segment: 'zone-eu' }, euIds);
await store.load({ namespace: 'suppression', segment: 'global-opt-out' }, optOutIds);

// The audience is held at one generation for the whole send; the zone and the opt-out list are read live, page by
// page, so an opt-out that lands mid-send applies to the pages after it.
const audience = await store.segment('active-30d').pin();
const zone = store.segment('zone-eu');
const optOut = store.segment('global-opt-out', { namespace: 'suppression' });

// One streamed pass finds the window ends: every 1,000th id, then the end of the id space. It reads a chunk at a
// time and steps through each chunk's array by index, so there is no `await` or loop turn per id.
const ends: number[] = [];
let seen = 0; // the ids passed so far
for await (const ids of audience.iterate().batches()) {
  for (let i = 999 - (seen % 1_000); i < ids.length; i += 1_000) ends.push(ids[i]!);
  seen += ids.length;
}
ends.push(4_294_967_295);

// Each window is an independent page, so workers can take them in any order. The first leaves `after` out, which
// is the only way to include id 0.
let after: number | undefined;
for (const through of ends) {
  const page: number[] = [];
  for await (const id of audience.intersect([zone], { after, through, exclude: [optOut] })) page.push(id);
  await send(page);
  after = through;
}
```

That pass reads every chunk of the audience. When the boundaries are all you want, a pinned handle's
[`everyNth`](#every-nth-id-of-a-pin-everynth) reads only the chunks that hold one.

The range applies to every operand and every `exclude`, and a pinned operand is read at its pin. Each bound is an
integer in `0..4294967295`, or the stream throws `ValidationError` when first read. `after >= through` reads nothing,
so a cursor that reaches the end of its window needs no special case.

**Cost.** The per-op budget is charged before the first fetch, for every chunk in the range, so a page with
`after` alone is charged to the end of the segment however early it stops; a read that
[lists its keys again after a move](#a-running-read-plans-its-keys-again-after-a-move) is charged again. It counts chunk reads, which, for a read
during which nothing moves, is an upper bound on the requests it makes: chunks that sit near each other are read in one
range request, so the requests are
fewer. A combine reads each operand as a stream of ranges and fetches ahead: it starts 4 ranges at once (or
`concurrency`, if that is lower), doubles with each range it takes until the window is `concurrency` wide (32 by
default), on every segment it reads. A page that stops early has already requested up to `concurrency` ranges per
operand past the one holding its last id: fewer when it stops in its first ranges, since the window opens narrow. Each is
up to 1 MiB, so a small page of a large segment can read up to a MiB where a request for its one chunk read a few hundred
bytes: free inside the region, transfer billed outside it. The chunks of those ranges that the read needed land in
the chunk cache, where the next page usually finds them. Pass a lower `concurrency` to ask for less ahead, at the price
of more round trips on a long read. `iterate` reads ahead too, through a stream that opens 1, 2, 4 and on up to 32 ranges
wide: a page that stops in its first range has requested that range alone. A full read keeps up to 32 ranges open, so a
segment too large for one range reads many times faster when the storage round trip dominates (a read that needs `n`
ranges of each operand takes about `n / 32` round trips in sequence), and a read that fits one range, as the calibration
shape does, is one round trip. An `andNot`, and a `union` with `exclude`, also read an exclude's chunks in the same round
as the include's. An `intersect` of two or more segments reads an exclude's chunk only once the intersection of that
chunk is known to be non-empty. A chunk the chunk cache holds, or another read has in flight, is read as a read of it alone is:
the cache's version check, or joining that read. A chunk that has to be requested is held with the others of its
exclude and read with them as one stream of coalesced ranges, so a window of survivors costs about the requests its chunks
span in the exclude's object, not one request each. Held chunks are read when half of `concurrency` of them are held (16 of
32 by default); when no key has asked for 16 turns of the microtask queue and the caller is waiting on a slot, or the oldest
held chunk is within half a window of the slot the caller is at (so a chunk is read at least that far ahead of a caller that
works between chunks); and when every key of the read has been started. A batch sends at most one request for each chunk it holds, each chunk is counted in
the cache's hits and misses, cached under the version it came from and checked against the segment's version as a chunk of
an include is, and a segment named twice as an `exclude` is one batch. A source with no `getChunks`, and an `exclude`
that has no generation, still read per key. A combine that stops sends no further batch, though the ranges of one already
sent finish and are billed. A range already requested is not cancelled when the caller stops: it finishes and
is billed, what it carries is dropped, and it is not retried, and the store reports a `storage.get` for it when it settles. On a source that reads chunk by chunk, a fetch already started finishes, lands in the chunk cache and is metered, and on one
that retries a transient failure, its retries run to their limit after the caller has gone.

## Every nth id of a pin: `everyNth`

`pin.everyNth(n, range?)` yields the ids at 1-based ranks `n`, `2n`, `3n` and so on, ascending, counted over the ids in
`(after, through]` when you pass a range: `everyNth(1_000)` yields the 1,000th id, then the 2,000th. It is the boundary
pass of [paging through a segment](#page-through-a-segment) without decoding every chunk.

<!-- typecheck: store -->
```ts
const audience = await store.segment('active-30d').pin();

const ends: number[] = [];
for await (const id of audience.everyNth(1_000)) ends.push(id);
ends.push(4_294_967_295); // the last, partial window yields nothing: close it yourself
```

- **It reads the chunks that hold a boundary and no others.** The object's index records each chunk's id count, which
  places every boundary without reading a payload. A chunk is read and decoded once however many boundaries fall in it,
  so a read makes at most one chunk read per boundary, and never more chunk reads than the object has chunks; the only
  exceptions are a range's cut first chunk and cut last chunk, below. When the chunks in range hold fewer than `n` ids, nothing is fetched.
  Chunks that sit near each other are still one range request, so on a sparse object it saves the decoding of the
  chunks that hold no boundary, not requests: the requests are those of the walk over the same chunks.
- **A range counts from `after`.** The first boundary is the `n`th id after `after`. When `after` falls inside a chunk,
  that chunk is read too, to count the ids at or below it, even if fewer than `n` ids turn out to remain above `after`.
  Nothing extra is read when `after + 1` is a multiple of 65,536, that is, when `after` is the last id a chunk can hold.
  No chunk past `through` is read, and no boundary past `through` is yielded; when `through` falls inside a chunk, that
  last chunk may be read and yield nothing, because the index counts its ids above `through` too. `after >= through` reads nothing.
- **Reads and window are `iterate`'s; the budget is charged first.** The chunks come through the same stream of coalesced
  ranges and the same read-ahead window. The per-op budget is charged before any fetch, with an upper bound on the chunks
  the read can take: the cut first chunk, if any, plus one chunk per boundary the counts allow, capped by the chunks in
  range. That can exceed the chunks actually read. A pinned read after the generation was collected throws
  `NotFoundError`, as every pinned read does.
- **On a leased handle it throws past the lease.** `everyNth` throws `LeaseExpiredError` once the lease has ended, before
  its first pull (so a stream built live and pulled late throws even when no rank falls in its range) and at each chunk
  it reads, as `iterate` does; see [leases](#hold-a-generation-for-a-job-a-lease).
- **Pinned handles only.** The ranks come from the index and the ids from the chunks, and the two must be one generation.
  A live handle can re-resolve between them and name the wrong id, so it throws `UnsupportedError` when first read. Pin it.
- **The ranks are only as good as the index, as with [`count()`](#what-count-trusts).** A chunk that is read must decode to
  the number of ids its index says, or the read throws `IntegrityError`. Opening the object has already checked that the
  index's counts add up to the footer's total (on an unencrypted object). A chunk that is not read is not checked: an
  index that is wrong about one, and still adds up, moves every boundary after it to the wrong rank, with no error. Where
  that matters, `iterate()` the segment and count what it yields.
- **`n` must be a positive integer**, and each bound an integer in `0..4294967295`, or the stream throws `ValidationError`
  when first read.
