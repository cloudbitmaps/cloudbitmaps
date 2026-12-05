# Retention

How to expire and delete data: what exists, and what does not.

## Retention, TTL and pruning — what exists and what doesn't

**Retention is per segment, and there is no per-id TTL.**

- **A segment can expire.** `store.setRetention(ref, { expiresAt })` records when it becomes eligible for retirement,
  and `store.retireExpired()` is the sweep that acts on it. Both are below.
- **An individual id cannot.** There is no `expireAfter` and no per-id age. That follows from the data model, not from
  a missing feature: a bitmap stores ids, not `(id, timestamp)` pairs. [Why not](#there-is-no-per-id-ttl) is below.
- **You schedule the sweep.** The policy is configuration; the heartbeat is yours, because this library starts no
  background timer. It has to behave the same in a Lambda, an edge isolate and a long-lived server.

If you arrived here asking "does it support TTL?": for a segment, yes; for an id, no, by design.

**The usual setup is two calls.** Record an expiry when you create each segment, and run the sweep on a schedule:

<!-- typecheck: store -->
```ts
// Your values: today's date as the segment name, and the ids seen today.
declare const today: string;
declare const idsSeenToday: Iterable<number>;

const DAY = 86_400_000;
const ref = { namespace: 'active-daily', segment: today };
await store.setRetention(ref, { expiresAt: Date.now() + 30 * DAY }); // once, when you first record the segment
await store.load(ref, idsSeenToday);

// Elsewhere, on a schedule (once a day is enough for daily segments):
const swept = await store.retireExpired({ namespace: 'active-daily' });
```

The rest of this page explains each call, then the manual alternative (`dropSegment`), then why there is no per-id TTL.

## Record when a segment expires: `store.setRetention`

The loop in [retire a segment by hand](#retire-a-segment-by-hand-storedropsegment) works, and it hard-codes your
retention rule in the sweeper: whoever writes the sweep has to know that `active-daily` keeps 30 days and
`dedup-wave` keeps 3. **`store.setRetention` moves that decision to the writer**, who is the only one who knows what
the segment means:

<!-- typecheck: store -->
```ts
// Your values: today is the segment name for this run, idsSeenToday yields the ids to load.
declare const today: string;
declare const idsSeenToday: Iterable<number>;

const DAY = 86_400_000;
const ref = { namespace: 'active-daily', segment: today };

await store.setRetention(ref, { expiresAt: Date.now() + 30 * DAY }); // before or after the load: either works
await store.load(ref, idsSeenToday);
```

That is one policy write, plus a best-effort write of its due-index pointer (and removal of the old pointer when the
expiry day moves). No data is deleted and no timer starts. Call it once, when you first record the segment, not on
every load. It is idempotent, so re-running is harmless, but it is a write.

- **`expiresAt` is an absolute instant in epoch milliseconds**, which you compute. A duration would have to be measured
  from something, and every anchor the library could use is wrong. `updatedAt` and `currentGen` are rewritten by every
  load, so "expire 30 days after the last write" would push a daily-reloaded segment's expiry forward on every refresh.
  The segment would stay alive because it is being kept fresh. The library stores your instant verbatim and never
  moves it.
- **A value that looks like epoch seconds is rejected.** `Date.now() / 1000 + 30 * 86400` is a natural thing to type
  and lands in 1970, already expired. Without the check it would not be an error, it would be a deletion on the next
  sweep. The floor is `1_000_000_000_000` epoch milliseconds (2001-09-09): `setRetention` throws `ValidationError` for
  an `expiresAt` below it, and `retireExpired` for a `now` below it.
- **A past instant is legal** and means "eligible on the next sweep". Backfilling a policy onto segments that already
  exist is a normal migration.
- **A tombstone is refused.** A crypto-shredded, cleartext-destroyed, dropped or retired segment throws
  `ValidationError`, so use a new segment name. A drop or a retirement deleted its objects (drop again
  while `generationsRemaining` is not empty). A destroy left its objects in the bucket (readable after a cleartext
  destroy), and `dropSegment` on the tombstone deletes them.
- **`indexed` says whether the due-index pointer was written.** `indexed: false` is a degradation, not a failure: the
  policy is committed, and the fleet scan still retires the segment.
- **It works before the first load.** A segment with no registry row yet gets one (the result says
  `createdRow: true`) with no storage generation (`currentGen: null`). A create that gets no answer is read back, and
  `createdRow` stays `true` when the row carries the call's own write, even after a later policy or lease write. It
  turns `false` only when a later load's publish moved the row's pointer before the read-back, since the call then
  decides again from the row and sets the policy on it. with no storage generation (`currentGen: null`). The policy is recorded ahead of the data, the
  sweep can already see the segment, and the first load publishes onto that row. A load already running when
  `setRetention` creates the row found none, so it is refused `superseded`, guarded or not: re-run it, and it
  publishes onto that row. Reads are unaffected: a pointer-less row resolves exactly like a segment with no row.

Reading and cancelling:

<!-- typecheck: store -->
```ts
const ref = { namespace: 'active-daily', segment: '2026-08-05' };
await store.getRetention(ref); // → { expiresAt } | null | 'invalid'
await store.clearRetention(ref); // → true if this call removed a policy
```

`getRetention` returns the string `'invalid'` for a row whose `expiresAt` is present but unusable, such as a
hand-edited one. That is deliberately not folded into `null`: a malformed policy reading as "never expires" on a
segment someone believes is expiring is the kind of silence that costs a compliance commitment. Cancelling is its own
verb, because "never expire" passed into the setter as a magic value is how a typo becomes a deletion.

### When `clearRetention` answers `false`

A clear whose write gets no answer [reads the row back](correctness.md#row-write-settled) and counts the clear as landed when the row carries its own
write token: it answers `true` and removes the pointer of the expiry it read. When a later write hides that token
(a lease write, or another writer's), the row cannot say whose write removed the expiry. The call then decides again
from the row, on every backend:

- The row holds no expiry: the call answers `false`. The expiry is gone, and the pointer of the expiry it read is
  removed.
- The later write set an expiry: the call removes that one too, and answers `true`.

A `setRetention` that moves an expiry removes the old day's pointer the same way. On a registry that does not report
write tokens, a write that gets no answer throws `TransientError`, and the pointer stays until the call is run again.

### A deadline on a set

A handle carries no deadline of its own (`expiresAt` among `store.segment`'s options throws
`ValidationError`). For a set that must stop being served after a deadline, use one of two shapes:

- **Durable, for every reader:** record it with `setRetention` (above) and run `retireExpired` on a schedule. The sweep
  drops the segment once the instant passes, so every process stops reading it and its bytes are reclaimed. Reads go on
  until the sweep has run and each reader has re-resolved the segment (within its `cache.genTtlMs`, or longer for a
  pinned handle), so the cut-off is as exact as the schedule.
- **One reader's cut-off:** check the deadline where you read, against the same clock you would hand the store:

  <!-- typecheck-skip: a fragment: the page leaves `id` to the reader -->
  ```ts
  const deadline = Date.parse('2026-12-31T18:00:00Z');
  const promo = store.segment('promo');
  const served = Date.now() < deadline ? await promo.has(id) : false;
  ```

  Use this where the cut-off must be exact. Keep the check beside an exclusion too: an opt-out list that should stop applying is a decision to make where it
  is used, not a list that quietly reads as empty.

## Run the sweep: `store.retireExpired()`

A policy is inert until something acts on it. `retireExpired` lists the registry, selects the segments whose
`expiresAt` has passed, and retires each one **through `dropSegment`**. The registry-then-storage order, the re-sweep
for an object a load was still writing, and the `generationsRemaining` report all come from one implementation.

<!-- typecheck: store -->
```ts
const swept = await store.retireExpired({ namespace: 'active-daily' });
// → { scanned, eligible, retired, wouldRetire, tombstonesPurged, limited, purgeFaults, firstPurgeFault?, dryRun, entries }
```

A bad argument throws `ValidationError`, before the registry is listed: an unknown `scan` (a misspelt `'index'` would otherwise run the fleet sweep), a `lookbackBuckets` that is not an integer from 0 to 3,660 (checked on either scan), a `null` where a number is taken, or a bad `shards` (below). `tombstoneGraceMs` has a floor of one hour (3,600,000 ms), and a smaller number throws `ValidationError`: a tombstone purged sooner could let a first load's create, sent again after it got no answer, create the row again over the purged name, wrapped key included. A test that needs a short grace advances an injected clock instead. A per-segment fault is an `entries` row, never a throw.

**It is a call, not a daemon.** Nothing in this library schedules itself, and that is deliberate: the same code has
to behave identically in a Lambda, an edge isolate and a long-lived server, and a timer that only works in one of
those is worse than none. **You own the heartbeat.** Any of these is a correct answer:

| Where you already run things | How to run the sweep |
|---|---|
| **AWS Lambda** | an EventBridge (CloudWatch Events) schedule, calling a handler that builds the store and runs `retireExpired` |
| **Kubernetes** | a `CronJob` |
| **ECS / Fargate** | a scheduled task |
| **A plain VM / container** | `cron` calling a one-shot script |
| **A job queue you already have** | a recurring job; the one that runs your loads is a natural home |

> ⚠️ **Run the sweep from one process, or shard it.** N replicas each running the full sweep would contend over the
> same segments. Either call `retireExpired` from a job that runs once (a `CronJob`), or give each replica a
> disjoint slice with `shards` and `totalShards`, its shard numbers from `0` to `totalShards - 1` (any other, `shards`
> without `totalShards`, an empty `shards` and a number listed twice are each a `ValidationError`). The slice is a stable hash of the segment key, so a worker owns the
> same slice across restarts. Two sweeps that overlap each count a purge they both saw happen, so `tombstonesPurged` is
> what this sweep saw gone, not a total across sweeps.

**Once a day is enough** for daily segments: retention windows are measured in days, so an hourly sweep just re-scans
the same registry 24 times. Match the cadence to the granularity of your policies, not to how fast you want the
deletion to feel.

- A fleet scan is a billed `LIST` over the registry prefix plus one read per row it lists. The default `'fleet'` scan
  costs what the prefix holds: the live segments; every tombstone not purged yet (a retirement inside its grace, or one
  whose storage is not proven gone); [every tombstone a crypto-shred, a cleartext destroy or a hand-run `dropSegment`
  left, which the
  library never purges](correctness.md#tombstones-purged-narrowly); on an unscoped scan, every due-index pointer;
  and, where the registry does not report
  `conditionalDelete` (GCS and Azure Blob by default, an S3-compatible store), every row it ever deleted, kept as a marker the scan
  reads each cycle (see [what the purge removes](correctness.md#how-retention-stays-correct)).
- `scan: 'index'` reads only the due days of the due index and costs what is expiring, and what is due to be purged.
- The index is a fast path, not the source of truth. Each candidate's live row is re-read before anything is decided,
  and a policy whose pointer write failed has no index entry. So run the `'fleet'` scan periodically as the repair
  pass. Two stores writing the retention of one segment within a few round trips can remove each other's pointer (a
  call that decides again removes the pointer of every expiry it read): the sweep with `scan: 'index'` then does not
  see that segment, and it is retired by the next `'fleet'` scan. `lookbackBuckets` (default 7) is how many past days a fast scan also reads, so a sweep that did not run leaves
  nothing stranded.

**Start with `dryRun`.** `dropSegment`'s `confirmSegment` guard protects nothing in a loop, because it is the same
variable twice, so the sweep-level preview is the real safety net. A retention bug you can read in a log is worth more
than one you find in a bucket:

<!-- typecheck: store -->
```ts
const preview = await store.retireExpired({ namespace: 'active-daily', dryRun: true });
// `wouldRetire`, not `retired`: `retired` counts actual deletions and is 0 in a dry run, deliberately, so a
// dashboard summing it can never report phantom deletions.
console.log(`would retire ${preview.wouldRetire} of ${preview.scanned} scanned`);
```

**Read the ledger.** A per-segment fault is an entry, never an exception. A throw from the middle of a fleet sweep
would leave you unable to say which segments were retired, having already retired some:

<!-- typecheck: store -->
```ts
// Your function: schedule another run of the sweep soon.
declare function scheduleAnotherPassSoon(): void;

const swept = await store.retireExpired({ namespace: 'active-daily' });
for (const e of swept.entries) {
  if (e.action === 'skipped') console.warn(`${e.segment}: ${e.reason}`);
  if (e.action === 'retired' && (e.fault !== undefined || e.result.generationsRemaining.length > 0)) {
    console.warn(`${e.segment}: storage not fully reclaimed, re-run dropSegment`);
  }
}
if (swept.limited) scheduleAnotherPassSoon(); // more work (retirements or purges) remains
if (swept.purgeFaults > 0) console.error(`the registry refused ${swept.purgeFaults} delete(s): ${swept.firstPurgeFault}`);
```

**Check `purgeFaults`: a delete the registry refuses holds nothing else up, and says so only there.** A purge or a pointer
removal that fails for a reason other than a lost race (a policy that denies `s3:DeleteObject`, an Azure blob with a
snapshot, any raw provider error) leaves its row or pointer in place and is counted in `purgeFaults`, with the first
one's reason in `firstPurgeFault`. So is a tombstone whose objects are still there after a collection that raised
nothing, such as a store that acknowledges a delete it did not make. A delete whose response was lost, or whose resend
met its own landing, is not a refusal: the sweep reads the row, and a row that is gone is a delete that happened,
reported as the purge it was. A refused purge is `skipped` in the ledger, with the provider's message, and is not
charged to `limit`, and the sweep goes on to retire what is eligible, so a tombstone that cannot be purged never holds
the segments behind it past their expiry. **Purging stops for the rest of the call after three refused purges in a
row**, and a purge that succeeds starts the count again. A blanket refusal (a policy that denies delete) costs three
attempts a call and no more. A refusal particular to one row (one blob with a snapshot, one object under a legal hold)
holds nothing behind it: the purges after it still go through, and the row is counted every call until it is cleared.
The next call tries again. A lost race (`failed: contended`) is not a fault: it is the fence working,
it is charged to `limit`, and the purges go on.

**Three bounds to set deliberately.**

- `limit` (default 100; a whole number of at least 1, and `Number.MAX_SAFE_INTEGER` for no practical cap) caps the
  retirements and tombstone purges one call attempts, together, and `limited: true` means the cap cut the pass short
  and more work (retirements or purges) remains: re-run. Retirements are sequential, with several round trips each, so the default is comfortably inside a Lambda. `limit` is a time knob
  as much as a safety one. Raising it by orders of magnitude after a backlog will time out mid-sweep, harmlessly:
  re-run.
- `maxScanSegments` (default 250,000; a whole number of at least 1) caps how many registry rows one sweep holds
  resident. Past it the call throws `BudgetExceededError` instead of half-sweeping, because a scan that cannot fit is
  not a partial result to be mistaken for a complete one. On `scan: 'index'` the check runs before each pointer's row
  is read, so live indexed rows equal to the cap followed by a pointer whose row is gone are refused too: size it above
  the live rows. Narrow with `namespace` (and, for an index scan, a smaller `lookbackBuckets`) before raising it.
- `tombstoneGraceMs` (default 86,400,000, 24 h) is how long a retirement's tombstone fences the name before a later
  sweep may purge it, at least one hour (3,600,000 ms; a smaller number throws `ValidationError`). On Azure Blob, S3 and GCS the grace is judged by the storage service's clock, through the registry's `rowAgeMs`, so a sweeper whose own clock is ahead cannot end it early ([the window](correctness.md#service-clock-s3-gcs)). Keep it well above the longest time a first load's registry write can still arrive: seconds on S3
  and GCS, over a minute on Azure Blob at the SDK's default retry schedule
  ([the Azure driver](../../packages/azure-blob/README.md)). A first load whose create landed and lost its answer sends
  it again when it finds no row, so a purge inside that window lets the create make the segment again, pointing at a
  generation the retirement deleted and, on an encrypted segment, holding the key it removed. An hour is far
  above both, and so is the default.

`namespace` scopes the sweep to one namespace; omit it to sweep every namespace, segments loaded with no `namespace`
included. `'_default'`, the label the export tool and the disaster-recovery samples print, and the bucket's object keys use, for those segments, is an
ordinary namespace name here: passing it sweeps a namespace of that name, not them.

**Every `skipped` reason is worth an alert, for a different reason:**

- **`invalid-policy`**: the row's `expiresAt` cannot be used. That segment is not expiring, and someone probably
  believes it is.
- **`policy-changed`**: the live row no longer says "expired": a `clearRetention`, a new `expiresAt`, or someone else's
  drop landed between the listing and this segment's turn. This is not an error. The sweep re-reads the authoritative
  row immediately before every deletion, precisely so cancelling an expiry works on a sweep that is already running.
- **`tombstone-not-empty`**: see [Tombstones are purged, narrowly](correctness.md#how-retention-stays-correct).
- **`failed: ...`**: that one segment's retirement threw, or, on a tombstone, its purge did, and a purge the registry
  refuses is also counted in `purgeFaults` (above). `dropSegment` writes the tombstone before the storage sweep,
  deliberately, so a fault there leaks bytes, not correctness. A fault after the tombstone landed is reported as
  `retired` with a `fault`, because that segment really is retired (when the row cannot be read afterwards either, the
  entry is `skipped` with a reason that says the tombstone may have landed), and its `generationsRemaining` lists what a
  listing of the bucket then found (the generations its row named when that listing failed too). A sweep's re-run does
  not collect them at once: it skips a tombstone until `tombstoneGraceMs` has passed, and its purge then collects the
  bytes with no `segment.dispose`. Run `store.dropSegment(ref, { confirmSegment })` on that segment, which sweeps at
  once and emits `segment.dispose`.

**A segment the cap deferred gets no ledger entry**: the cap shows only as `limited: true`, which is what to alert on.
That cap is what stands between a bad `expiresAt` backfill (or clock skew) and a retired fleet, so it defers instead
of dropping: re-run to continue. The cap is charged on attempts, not successes, so a partial storage outage cannot
march through the fleet with the cap never engaging.

## Retire a segment by hand: `store.dropSegment`

**`store.dropSegment` is the one you want for a one-off**, and `retireExpired` calls it for you once you have recorded
a policy. Four levers exist, and they answer different questions:

| | what it does | when |
|---|---|---|
| **`store.retireExpired({ … })`** | lists the registry and retires every segment whose recorded `expiresAt` has passed, **through `dropSegment`**. Bounded, previewable, returns a per-segment ledger. You schedule it | **a policy-driven rolling window**: the usual answer, [above](#run-the-sweep-storeretireexpired) |
| **`store.dropSegment(ref, { confirmSegment })`** | tombstones the segment, then deletes its storage generations (re-swept, with any residual reported in `generationsRemaining`). Works on a cleartext segment; on an encrypted one it also discards the key, so it is a strict superset there. Afterwards the segment **reads as empty** | **retiring a bucket and reclaiming the storage** |
| `destroySegment(ref, { registry }, { confirmSegment })` | **crypto-shred**: removes the key from the segment's current registry row, so the storage bytes, backups and WORM copies included, are unreadable once no retained copy of that row holds it, or once every KEK that wrapped it is destroyed; the objects stay in your bucket, still billed. **Requires encryption**: a cleartext segment has no key to shred, and the call leaves it as it is and returns `reason: 'cleartext'`, unless `allowCleartext` writes the tombstone and leaves the bytes readable | erasure that must reach immutable copies of the objects |
| `store.load(ref, ids, { keep })`, or an `*Into` given `keep` | the write's own collection: deletes only **superseded** generations, keeping `keep` as a reader grace window | reclaiming what loads leave behind ([generations and `keep`](loading.md#generations-and-keep)), not live data |

Deleting an object does not reach a noncurrent version, a cross-region replica, or a point-in-time snapshot. Removing
the key reaches them, once no retained copy of the registry row holds it
([disaster recovery](disaster-recovery.md#encryption--dr)). So if your requirement is "the data must become unreadable" rather than "stop paying for it",
[encryption at rest](encryption.md) is a prerequisite, and `dropSegment` on an encrypted segment gives you both at
once.

`store.dropSegment` needs a store built on a **backend**, because it has to list and delete generations, which a
pre-built `StorageChunkSource` cannot do, and to update the registry row, which a bare `IStorageDriver` lacks. Without one you get an `UnsupportedError`.

<!-- typecheck: store -->
```ts
// Your value: the name of the daily segment you want to retire.
declare const oldDay: string;

// The namespace is part of the identity. Omit it and you address a DIFFERENT segment, and the call is a
// silent no-op returning { dropped: false, reason: 'absent' }, with no throw. Check `reason` in a sweep.
const ref = { namespace: 'active-daily', segment: oldDay };

// Look before you leap: reports the generations it WOULD delete, changes nothing.
const preview = await store.dropSegment(ref, { confirmSegment: ref.segment, dryRun: true });
// `wouldDelete` is unbounded: it lists every generation still in storage, and a segment written daily by an `*Into`
// that is never given `keep` accumulates them. Log the count and a sample, not the whole array.
const gens = preview.wouldDelete ?? [];
console.log(`would delete ${gens.length} generation(s): ${gens.slice(0, 10).join(', ')}${gens.length > 10 ? ' …' : ''}`);

// Then do it.
const result = await store.dropSegment(ref, { confirmSegment: ref.segment });
// → { dropped: true, generationsDeleted: [0, 1], generationsRemaining: [], cryptoShredded: false }
```

**Reading the result.** Branch on `dropped`, and use `reason` to understand how:

| `dropped` | `reason` | Meaning |
|---|---|---|
| `true` | `undefined` | An ordinary drop: tombstone written, storage generations swept |
| `true` | `'already'` | Already tombstoned. **Not** a no-op: it re-sweeps storage, so it is how a residual in `generationsRemaining` is collected |
| `true` | any | On an encrypted segment the result also says `cryptoShredded: true`, because the drop discards the key. `dryRun` previews `wouldDelete` and `wouldCryptoShred` without touching anything |
| `false` | `'absent'` | **Nothing existed**: no row and no objects. The one case to alert on, usually a mistyped name or an omitted `namespace`, both of which address a different segment than you meant |

A whole retention job by hand is a loop. If the cutoff is a property of the segment rather than of your code,
[`setRetention` and `retireExpired`](#record-when-a-segment-expires-storesetretention) are this loop with the decision
moved to the writer and the bounds, preview and ledger already built:

<!-- typecheck: store -->
```ts
// Your value: ISO dates before this one are retired.
declare const cutoffDay: string;

// Names first, drops after: a drop writes the row, and a paged listing may or may not see its own writes.
const old: string[] = [];
for await (const s of store.segments({ namespace: 'active-daily' })) {
  if (s.status === 'active' && s.segment < cutoffDay) old.push(s.segment); // ISO dates sort lexicographically
}
for (const segment of old) {
  const ref = { namespace: 'active-daily', segment };
  const res = await store.dropSegment(ref, { confirmSegment: ref.segment });
  // Non-empty means bytes survived: a load that had read the segment before the tombstone landed finished its
  // object. The segment reads as empty either way, so this is a billing leak, not a correctness one; re-run the
  // drop to collect it. The retention sweep will not: it purges only the tombstones it wrote itself.
  if (res.generationsRemaining.length > 0) {
    console.warn(`${ref.segment}: ${res.generationsRemaining.length} generation(s) not reclaimed`);
  }
}
```

**`confirmSegment` is a typo guard, not an authorization.** In the loop the same value appears twice, so it protects
nothing. That is what `dryRun` is for: run with `dryRun: true` first and log what would be taken.

Two limits to know before you automate it:

- **A drop is final for the name.** The tombstone fences every later load of that segment (refused with
  `ValidationError`), which is what makes the storage sweep converge. To reuse a name, use a fresh dated name, which
  is the pattern anyway, or retire the segment through `retireExpired`, which purges the tombstones it wrote itself
  once their grace period has passed and their storage is empty, and on a registry with a conditional delete removes
  them for good. [A tombstone a hand-run `dropSegment` or a `destroySegment` wrote is never
  purged by the library](correctness.md#tombstones-purged-narrowly); the
  [disaster-recovery runbook](disaster-recovery.md#repair-an-unstamped-tombstone-after-a-hard-kill) shows how to
  delete such a row by hand once its storage is empty.
- **"Reads as empty" depends on a timed refresh.** See [how soon a reader sees a change](reading.md#how-soon-a-reader-sees-a-new-load).
  A reader with no timed refresh (no registry, or `cache: { genTtlMs: 0 }`) notices the drop only when a read has to
  fetch from a deleted generation or its reader cache evicts the segment. It can answer `true` from its cache for a
  dropped segment indefinitely: call `store.invalidate(ref)` on it, or restart it. Such a reader keeps no chunk bytes of
  a small generation, so a sweep is never hidden from it; a store with a timed refresh does serve a small generation's
  chunks from memory, and notices a drop within `cache.genTtlMs`.

> ⚠️ **The tempting shortcut breaks reads: an object-store lifecycle rule alone.** It deletes the bytes while the
> registry still points at them. That is exactly the state [`checkConsistency()`](disaster-recovery.md) reports as
> **`missing-storage-generation`**, the torn-restore failure the disaster-recovery guide says not to serve traffic on.
>
> **And it presents intermittently.** A read checks the cache before storage, so cached chunks answer correctly while
> uncached or evicted ones raise `NotFoundError`. It passes a warm-process test and starts failing after a restart or a
> deploy, looking like a transient cloud fault rather than a misconfiguration.
>
> A lifecycle rule is still a fine backstop for orphans left by a failed `dropSegment`. Set its expiry window
> comfortably longer than your retention window, so it can never get there first.

<a id="remove-the-deleted-rows-a-release-before-012-left"></a>

## Registry rows of another schema

The registry reads rows stamped `schemaVersion` 5 and 6. A row stamped 1 to 4, a deleted one included, is refused with
`UnsupportedError` naming its key, by every read and write of its segment and by every listing that reaches it, so the
library can neither delete, drop nor retire one, and a sweep of a namespace that holds one fails. A deleted row is kept
as a `{ deleted: true }` envelope, and a segment name that was personal data survives in its record. Remove such rows
with your storage's own tools, or move the store's segments to a new prefix by the steps in the [changelog](../../CHANGELOG.md)'s Breaking entry for registry schema 5 and then delete the old prefix, its noncurrent versions included.

## There is no per-id TTL

A bitmap stores ids, not `(id, timestamp)` pairs. Expiring individual ids means keeping a timestamp per id, 4 to 8
bytes each, which destroys the compression the whole design exists for. A contiguous range of a million ids is a few
bytes as a Roaring run; the same million with per-id timestamps is megabytes, and worse than a plain list. So per-id
aging is not deferred work. It is incompatible with the data model.

### The pattern that gives you the same outcome

Put time in the name instead of in the data, and let set algebra do the window. Use a **namespace per family and the
date as the segment**, not one long name, and load one segment per day:

<!-- typecheck: store -->
```ts
// Your values: today's date as a string, the last seven dates, and the ids seen today.
declare const today: string;
declare const last7Days: string[];
declare const idsSeenToday: Iterable<number>;

const daily = (day: string) => store.segment(day, { namespace: 'active-daily' });

// Load today's segment: a generation, from wherever today's ids come from.
const ref = { namespace: 'active-daily', segment: today };
await store.load(ref, idsSeenToday);

// "Active in the last 7 days" is a union over the daily segments you still keep. A day whose segment was never loaded (a
// job that did not run) names no segment, which a combine refuses; `allowAbsentOperands` reads it as empty instead.
// Leave it out to be told.
const days = last7Days.map(daily);
for await (const id of days[0]!.union(days.slice(1), { allowAbsentOperands: true })) {
  /* ... */
}

// Retention is dropping whole daily segments, not aging bits.
```

`union` reads every chunk of every operand and cannot skip. If a 7-way union per read is too much, materialize the
window with `unionInto`, into a dated target or into one rolling target. Either is correct, because an `*Into` verb
supersedes its destination rather than adding to it, so a rolling `active-7d` re-materialized each day holds exactly
that day's window:

<!-- typecheck: store -->
```ts
// last7Days and daily are as in the example above.
declare const last7Days: string[];
declare const daily: (day: string) => ReturnType<typeof store.segment>;

const window = store.segment('active-7d', { namespace: 'windows' });
const days = last7Days.map(daily);
// window's previous generation is superseded, not merged into
await days[0]!.unionInto(window, days.slice(1), { allowAbsentOperands: true });
```

Loading a segment a day is the natural shape for a "seen this period" set: today's segment is a different, empty set
until you load it, and the union is your window. A genuine rolling window, such as "seen in the last 4 hours",
exactly, is a shorter period's segment loaded more often. There is no per-id write to age individual ids out with.

**A name is any non-empty string.** `dedup:2026-08-01`, `orders/2026`, `user@example.com`, `日本語` and `100%` are all
legal. There is no character allowlist, because each storage layer escapes what it cannot take literally, which is the
library's problem rather than yours. The refusals are:

- an empty name;
- a name with an unpaired surrogate, which has no UTF-8 encoding;
- a name that is too long: the limit is 256 characters once encoded, measured on the longer of the object-key form and
  the filesystem-path form. Letters, digits, `.`, `_` and `-` are kept as they are (a leading `_` excepted), so a name
  of those gets all 256, except that the filesystem-path form also escapes a trailing `.` and the first character of a
  Windows device name (`con`, `nul`, `com1`), each to three characters, so such a name gets two fewer for each. Every
  other character, ASCII included (a space, `/`, `@`, `%`), is escaped to three characters
  per byte, and so is `:`, which a filesystem path escapes though an object key does not. One emoji is twelve encoded
  characters, so such names reach the limit sooner;
- a namespace that starts with `cbm.due.`, which the library keeps its own bookkeeping rows in.

**The prefix `cbm.due.` is reserved for namespaces.** The retention index stores one pointer row per expiring segment
in `cbm.due.<day>`, and every fleet-wide scan skips that namespace as bookkeeping, so a segment of yours there would be
invisible to an erasure, a consistency check, an export, `segments()` and a retention sweep. Every call that takes a
namespace, in a ref or as an option, throws `ValidationError` for one starting with `cbm.due.`. Only that exact prefix
is reserved: `cbm.dueX`, `cbm.due` and `cbmdue.eu` are ordinary namespaces, and so is any segment name, `cbm.due.x`
included.

The namespace split is still the better shape for a family: `store.segments({ namespace: 'active-daily' })` lists
exactly that family's daily segments, and `eraseNamespace` can retire the whole family at once. With one flat name, finding
"every daily segment" means string-matching.

## How it stays correct

[`dropSegment` writes the tombstone first and sweeps storage second](correctness.md#drop-registry-first), so no reader
can reach bytes about to disappear and no load can publish onto the segment, and a failure part-way through leaks bytes,
not correctness: check `generationsRemaining`, and drop again while it is not empty. The sweep [purges a tombstone only
when the row carries the sweep's own retirement stamp](correctness.md#tombstones-purged-narrowly), its grace period has
passed, and storage is provably empty for it, so a tombstone a crypto-shred, a cleartext destroy or a hand-run drop
wrote is never purged.
What a purge removes on each backend, the due index's pointers and the race the fleet scan repairs, what each step
costs, and `purgeTombstones: false` are in [How retention stays correct](correctness.md#how-retention-stays-correct).
