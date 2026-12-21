# Segmenting millions to billions of users

Segment millions of users with what is measured today, see what the format gives you at one billion ids per segment, and go past 4,294,967,295 people by splitting the id space.

A segment is a set of user ids, and a campaign is a combine of segments. This page is about how big those sets can get.
It keeps three things apart on every figure: what was **measured** (a run, with its id), what is **derived** (arithmetic
from the format or the code, shown in full), and what is **by design** (a bound the code enforces). It also says what is
**not measured yet**. The code blocks run on `MemoryStorage` with invented ids, so they show what the calls do and say
nothing about time or cost. For every number a limit can hit, see [the limits page](../guide/limits.md); the common questions are answered in [the FAQ](../guide/faq.md).

Use it when your audiences pass a few million people, when you want to know what a billion ids per segment would mean
before you build for it, or when you have more than 4,294,967,295 people.

## The job

An audience segment is a set of integer user ids. A job loads each one, and everything after is reading. Each step has a
page of its own, and this page does not repeat them:

- **Load and combine** (AND, OR, AND NOT) to build a target: [audience segments](audience-segments.md).
- **Count** a combine for its size without streaming it: [counting](counting.md).
- **Check** one id at serve time: [a membership service](membership-service.md).
- **Subtract** opt-outs and bounces: [suppression](suppression.md).
- **Pin** one generation so a send and its count agree: [the audience as it was on the send date](reproducible-audiences.md).
- **Map** emails and UUIDs to integers: [id mapping](id-mapping.md).

## Millions: what is measured

The table below holds the largest figures that more than one run measured, each run on a different release: operands of 10,000,000 ids read and combined on S3 in three in-region runs, and segments of 12,582,912 ids loaded on S3 in eight in-region runs. The larger runs, of a billion ids a segment, are single runs, one [on S3, from AWS CloudShell in the same region](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc) and one [on local disk](../benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7), so they stand beside the table and not in it.

| What | Largest | How we know |
|---|---|---|
| Operands read and combined on S3 | 10,000,000 ids | measured, run `2026-11-03-fbbb8`: [large operands](../benchmarks.md#large-operands--run-2026-11-03-fbbb8) |
| A segment loaded with `store.load()` on S3 | 12,582,912 ids, written by the calibration run and not read back | measured, run `2026-11-03-56b81`: [the in-region run](../benchmarks.md#the-in-region-run--run-2026-11-03-56b81) |
| A load onto in-memory storage, from the load-input bench | 14,450,718 ids | measured on a laptop, not on a bucket: [how fast a bitmap loads](../guide/loading.md) |
| Segments in one store | about 100,000, each of 256 ids, on local disk. The retained heap stayed at 12 to 13 MiB while peak RSS rose from 83.7 to 185.3 MiB. | measured: [at scale](../benchmarks.md#at-scale--measured-1k--10k--100k-segments) |
| A segment of 65,536 chunks, loaded locally | 12,058,624 ids, a 25,821,296-byte object, the sparse shape of the load-input bench | measured on a laptop with in-memory storage |

The first two rows are the ones the roadmap's [validated envelope](../ROADMAP.md#the-validated-envelope--whats-proven-and-what-isnt)
calls "the largest measured in more than one run". The 10,000,000-id operands hold 1,374 chunks, and the widest object read on S3
in the runs the table rests on holds 3,899 (the in-region run's cold intersect over 2,000 shared chunks), far from the 65,536 a
segment can have. A 65,536-chunk object has been loaded and read on S3 in one run, by the [billion-id run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc), which is not in the table because it is one session of one client. A segment of ten million ids is well inside what more than one run measured: three
in-region runs read operands of that size on S3, and eight in-region runs loaded segments past it. Past it, the rest of this page is arithmetic, not measurement, except where it says a run measured it: [the benchmarks](../benchmarks.md) hold the
[S3 run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc) and the [local run](../benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7).

## One billion ids per segment: what the format gives you

A segment is up to 65,536 chunks, and a chunk is up to 65,536 ids that share their upper 16 bits. One billion ids spread
over the whole 32-bit space put about 15,259 ids in each chunk. That is more than 4,096, so each chunk is stored as a
bitset.

<!-- not-run: a figure of the object's layout, not code -->
```text
ids 0 .. 4,294,967,295  =  65,536 chunks (keys 0 .. 65,535)  x  up to 65,536 ids each

one .crbm object, 1,000,000,000 ids spread over every chunk (derived):

  [8 B preamble][65,536 chunk payloads, 8,208 B each][index, 10 B per chunk][104 B footer]
   8            537,919,488                            655,360              104
                                                  = 538,574,960 B  (513.6 MiB)
```

**The object (derived from the format, cleartext).** A bitset payload is a 16-byte header and 8,192 bytes of bits, 8,208 bytes. An
index entry is four varints and a 4-byte checksum: with a chunk key step of 1, a gap of 0, a length of 8,208 and a count
of 15,259, that is 1 + 1 + 2 + 2 + 4 = 10 bytes. So the object is 8 + 65,536 x 8,208 + 65,536 x 10 + 104 =
**538,574,960 bytes**. At the S3 driver's default part size of 8 MiB (8,388,608 bytes) that is 64.2 parts, so **65 parts**.
A multipart load of it makes 68 PUT-class requests (one to start the upload, 65 parts, one to complete it and the pointer write),
and 3 GETs, following the measured pattern of a first multipart load, 5 PUT-class and 3 GET for two parts. The object is far
under the S3 driver's default ceiling of 78.125 GiB. An encrypted segment is larger: each chunk carries a 12-byte nonce
and a 16-byte tag, 28 bytes more (8,236 bytes a chunk), so the same object is 540,409,968 bytes, with 65 parts as well.

**The same count in a smaller id space (derived).** One billion ids in a dense space of 1.2 billion (a base of 1.2 billion
customers numbered from 0) span 18,311 chunks at a density of about 83%, so each chunk holds about 54,600 ids, a bitset
again. The object is 150,498,221 bytes (143.5 MiB), with 11-byte index entries because a count above 16,383 takes three
bytes.

**A contiguous range is the cheap case (derived).** Ids 0 to 999,999,999 with no gaps are stored as runs, one small
payload per chunk, so the object is about 0.36 MiB. It is a control, not a stress.

**What a load holds.** An unsorted load keeps one bitmap per chunk until it writes the object, so the load holds the whole
generation: 65,536 x 8,192 bytes is 512 MiB of bitset words, plus the buffer of at most 1,048,576 ids (about 28 MB, measured)
and up to 16 MiB of upload buffering, about **0.54 GiB** (derived, not measured at this size). With `sorted: true`
the load holds one chunk and the writer's index, up to about **7 MiB** of its own heap (about 8 MiB encrypted), and the
backend's upload buffer comes on top, up to 16 MiB on S3 at the default part size ([memory, and where a load
runs](../guide/loading.md#memory-and-where-a-load-runs)). The 7 MiB comes from one hand run at 65,536 chunks with
4,000,000 ids, which read 6.76 MiB, and from the writer's code ([what a sorted load holds](../benchmarks.md#what-a-sorted-load-holds-in-memory)). Pass a generator or a
cursor either way, never an array: one billion numbers in an array is the one way to make a load expensive before it starts.
`sorted: true` needs ids in ascending order, as an `ORDER BY` returns them.

**A cold intersect of two wide billion-id segments, derived (cleartext, with a usable row summary).** Chunk-skipping saves nothing here, because every chunk
key is in both operands, so all 65,536 chunks of each are read. The read planner joins chunks whose gap is at most 256 KiB
into one range of at most 1 MiB. Adjacent 8,208-byte payloads fit 127 to a range (1,042,416 bytes; 128 would be 1,050,624).

| Per call | Two wide segments, 65,536 chunks each | Two segments in the 1.2 billion space, 18,311 chunks each |
|---|---|---|
| Ranges per operand | 517 | 145 |
| GETs, each operand: pointer, tail and its ranges | 1,038 for two | 294 for two |
| Chunk bytes read | 1,075,838,976 | 300,593,376 |
| Memory held by the streams, at most | 32 ranges of 1 MiB per operand, 64 MiB for two | the same |

An encrypted segment reads its index with 1 more range read for each operand, because its tail read is not sized from
the row, so the same intersect makes 1,040 GETs. Its chunks are 8,236 bytes, still 127 to a range and 517 ranges, and the
chunk bytes read are 1,079,508,992.

All of it is **derived** from the planner's rule and the object's layout, and the [S3 run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc) measured the same counts: each cold `intersect` of the wide pair and of the dense pair made the GET-class requests the table gives, read for read (the local run's call counts match them too). The most any other single combine has been
measured to read is 22,555,584 bytes (a union of two 10,000,000-id operands), so an intersect at this size reads about 48
times that. A `materializeMany` call over 100 operands has read up to 156,515,808 bytes of ranges at the defaults. The parsed index each
reader holds is 20 bytes a chunk, 1.25 MiB at 65,536 chunks.

**Latency, requests, the bill and the load rate at this size are measured on S3; the peak memory per phase is measured on local disk.** [The S3 run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc) holds the cold `intersect` and `intersectCount` latency of each shape, the requests of each read and of the loads, the load rates (the median of the multipart loads and of the single-part loads), the bill and a whole-process high-water mark, from one CloudShell session in the same region. [The local run](../benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7) holds the load time and the per-phase peak memory, on one machine's disk and CPU, which says nothing about S3's latency, throughput or bill. This page quotes neither run's figures: it derives what the format gives you.

## Settings that matter at this size

| Option | Default | At 65,536 chunks |
|---|---|---|
| `cache.maxChunks` | 1,024 | 1.6% of the chunks. A warm random `has` needs 65,536, which holds at least 512 MiB of bitset words (derived). |
| `cache.readerMaxBytes` | 64 MiB | holds the 1.25 MiB index with room to spare. |
| `readTimeoutMs`, on each storage driver | `0`, no timeout | set it if a hung read matters: [before production](../guide/production.md). |
| `sorted: true`, on `store.load` | off | keeps a load at about 7 MiB and needs ascending ids. |
| `budget.maxRequests` | 1,000,000 | an intersect of two operands counts 131,072 chunk fetches at most (65,536 keys x 2), so the default does not refuse it. |

On S3 the rate matters too. AWS documents
[at least 5,500 GET requests a second per partitioned prefix](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html),
and [the sizing guide](../guide/sizing.md) cites it. One such intersect makes 1,038 GETs, so about 5.3 of them a second
reach that rate on one prefix (derived: 5,500 / 1,038).

## More than 4,294,967,295 people

An id above 4,294,967,295 is refused with `ValidationError`, naming its position and never the value:

<!-- typecheck -->
```ts
import { CloudRoaring, MemoryStorage } from '@cloudbitmaps/roaring';

const store = new CloudRoaring({ storage: new MemoryStorage() });

try {
  await store.load({ segment: 'too-big' }, [7, 4_294_967_296]);
} catch (error) {
  console.log((error as Error).message);
}
console.log(await store.segment('too-big').count());
```

Output:

<!-- output -->
```text
ids[1]: an id must be an integer from 0 to 4294967295; got a number above 4294967295 (ids are 32-bit)
0
```

An unsorted load refuses before anything is uploaded. A sorted load reads its ids during the upload, so it aborts part way:
no object is committed and the registry is untouched, but parts already sent may be billed ([ids that already
ascend](../guide/loading.md#loading-in-depth)). There are three ways past the limit.

**1. Map to dense integers.** This works while you have at most 2^32 distinct people, whatever the keys look like. Ids you
hand out from a counter from 0 stay inside the range and keep the chunks few: [id mapping](id-mapping.md). It cannot hold
more distinct people than 2^32.

**2. Split the id space by range.** Keep one segment for each range of 2^32 ids, and inside segment `k` store `id - k * 2^32`.
The library does not do this for you. The router below is yours: a segment name for each range, a combine run once per range,
counts added up, and the offset added back when ids come out.

<!-- typecheck -->
```ts
const RANGE = 2 ** 32; // the ids one segment can hold

// One audience whose ids may pass 4,294,967,295: one segment for each range of 2^32 ids.
class RangedAudience {
  readonly store: CloudRoaring;
  readonly name: string;

  constructor(storeOf: CloudRoaring, nameOf: string) {
    this.store = storeOf;
    this.name = nameOf;
  }

  segment(range: number) {
    return this.store.segment(`${this.name}:${range}`);
  }

  // Loads the ids of one range, which your query selected with a WHERE on that range. Inside the segment an id is its offset.
  async load(range: number, ids: Iterable<number>): Promise<void> {
    const start = range * RANGE;
    const offsets = (function* () {
      for (const id of ids) {
        if (id < start || id >= start + RANGE) throw new Error(`an id outside range ${range}`);
        yield id - start;
      }
    })();
    await this.store.load({ segment: `${this.name}:${range}` }, offsets);
  }
}

const buyers = new RangedAudience(store, 'buyers');
const newsletter = new RangedAudience(store, 'newsletter');
await buyers.load(0, [10, 99]);
await buyers.load(1, [4_294_967_300, 4_294_967_400]); // ids 4 and 104 of range 1
await buyers.load(2, [8_589_934_600]);
await newsletter.load(0, [10, 11]);
await newsletter.load(1, [4_294_967_300, 4_294_967_999]);
await newsletter.load(2, [8_589_934_600]);

// A combine is one combine for each range: ids come back with the range's offset added.
async function* intersect(a: RangedAudience, b: RangedAudience, ranges: number[]): AsyncGenerator<number> {
  for (const range of ranges) {
    for await (const offset of a.segment(range).intersect([b.segment(range)], { allowAbsentOperands: true })) {
      yield range * RANGE + offset;
    }
  }
}

// A count is the sum of the counts of the ranges.
async function intersectCount(a: RangedAudience, b: RangedAudience, ranges: number[]): Promise<number> {
  let total = 0;
  for (const range of ranges) {
    total += await a.segment(range).intersectCount([b.segment(range)], { allowAbsentOperands: true });
  }
  return total;
}

const ranges = [0, 1, 2];
const ids: number[] = [];
for await (const id of intersect(buyers, newsletter, ranges)) ids.push(id);
console.log(ids);
console.log(await intersectCount(buyers, newsletter, ranges));
```

Output:

<!-- output -->
```text
[ 10, 4294967300, 8589934600 ]
3
```

The cost of this is the router's. **Requests multiply by the number of ranges**, since each range is a combine of its own
with its own pointer reads. Ranges are separate segments, so **no single instant covers them on its own**. Pin every segment and read through the pins,
and each range answers for the generation it had when it was pinned. The pins are taken one after another, though, so a
load that lands between two of them is seen by the later range and not by the earlier one: stop loads while you pin if you
need one instant across all the ranges. Pass `leaseUntil` so the pinned generations outlive a load's collection for the
job ([leases](../guide/reading.md#hold-a-generation-for-a-job-a-lease)); a pin without a lease holds only while `keep` leaves
the generation in place. And the code is yours to test and keep.

<!-- typecheck -->
```ts
// One pin for each segment, taken one after another, each held by a lease for an hour.
async function pinAll(a: RangedAudience, b: RangedAudience, over: number[]) {
  const until = Date.now() + 60 * 60 * 1000;
  const pins = [];
  for (const range of over) {
    pins.push([
      await a.segment(range).pin({ leaseUntil: until }),
      await b.segment(range).pin({ leaseUntil: until }),
    ] as const);
  }
  return pins;
}

const pins = await pinAll(buyers, newsletter, ranges);
try {
  // A refresh lands after the pins were taken: both audiences gain id 8,589,934,700.
  await buyers.load(2, [8_589_934_600, 8_589_934_700]);
  await newsletter.load(2, [8_589_934_600, 8_589_934_700]);

  let pinned = 0;
  for (const [left, right] of pins) pinned += await left.intersectCount([right]);
  console.log(pinned); // the pinned count has not moved
  console.log(await intersectCount(buyers, newsletter, ranges)); // the live count has
} finally {
  await Promise.all(pins.flatMap((pair) => pair.map((pin) => pin.release())));
}
```

Output:

<!-- output -->
```text
3
4
```

**3. 64-bit ids.** The format reserves the field: a generation records an element width, 32 today, and a reader refuses
any other width with `UnsupportedError`. A 64-bit generation is not designed and not built, and there is no API for it. It
is on [the roadmap](../ROADMAP.md) without a date. Until then, use the first two ways.

## What is not measured yet

- Any segment above 12,582,912 ids on S3 for a load, or above 10,000,000 ids for a read or a combine, in more than one run. One [S3 run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc) loaded segments of a billion ids and read them cold, from one client in one session.
- Any segment above 3,899 chunks on S3 in more than one run (that one run loaded and read objects of 65,536 chunks), and any combine over more than ten operands.
- A peak memory of a read, a load or an intersect at one billion ids on S3. The [S3 run](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc) measured the latency, the requests and the bill of the loads and the cold reads, and recorded only a whole-process high-water mark; the figures above are derived. A [local run](../benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7) measured peak memory on local disk, which says nothing about S3.
- `iterate` over a wide segment on S3.
- The sorted load's throughput on S3 beyond that one run's loads from a generator, which were of the wide, dense and run shapes only.
- A `count()` over a segment above 2^31 ids. The summary tests round-trip a count of 2^32 through a row summary and the
  registry, but no run counts such a segment in a store.
- A range-split audience, its router and its cost.
- A store of millions of segments.

[What is still owed](../benchmarks.md#what-is-still-owed) lists the rest.

## What goes wrong

| You see | What to do |
|---|---|
| `ValidationError` from a load, with "ids are 32-bit" | An id is past 4,294,967,295: map to dense integers, or split the id space by range. |
| `BudgetExceededError` from a combine | The call would fetch more chunks than `budget.maxRequests`. Raise it with room to spare, or narrow the range with `after` and `through`. |
| `TransientError` from a read on S3 at a high rate | Throttling past what a prefix serves: spread the reads, or lower `concurrency`. |
| Memory grows during a load | The load is unsorted. Pass ids in ascending order with `sorted: true`, from a generator. |

## Limits

- **Billions is the design ceiling, measured in one run on S3 and one on local disk.** The format holds up to 4,294,967,296 ids in one segment; the largest
  figures are in the table above, and [one run on S3](../benchmarks.md#one-billion-ids-per-segment-s3-run-2026-12-20-b21fc) and [one on local disk](../benchmarks.md#one-billion-ids-per-segment-local-run-2026-12-06-eeaa7) loaded, read and combined segments of a billion ids. Neither measured a store of many such segments.
- **This page ran on `MemoryStorage`**, so it says nothing about latency or cost. For those, see
  [the benchmarks](../benchmarks.md) and [the cost guide](../guide/cost.md).
