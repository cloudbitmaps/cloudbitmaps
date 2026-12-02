import { nextGeneration } from '@/core/generation-gc';
import { randomBytes } from 'node:crypto';
import { CloudRoaring, destroySegment } from '@/index';
import { CrbmStorageChunkSource } from '@/core/crbm-storage-source';
import { MIN_EXPIRES_AT_MS } from '@/core/retention';
import { DEFAULT_RETIRE_LIMIT } from '@/core/retention-sweep';
import { InProcessKeystore } from '@/drivers/crypto';
import { BudgetExceededError, UnsupportedError, ValidationError } from '@/core/errors';
import type { RetireEntry, SegmentRef } from '@/index';
import type { IStorageDriver, IRegistryDriver } from '@/core/ports';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { retireExpired, clearSegmentRetention } from '@cloudbitmaps/core';
import type { DropDeps } from '@cloudbitmaps/core';
import { brandAsBackend } from '@/core/ports';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';

/**
 * The retention **sweep** — the piece that acts on the policies (`retention-policy.test.ts`).
 *
 * What these tests hold it to, in order of how much damage the alternative does:
 *
 *  - **It retires only what expired.** A segment with no policy, an unexpired one, and one whose policy is
 *    malformed are all left alone — and the malformed one is *reported*, because reading as "never expires" on a
 *    segment someone believes is expiring is the silence that costs a retention commitment.
 *  - **It delegates to `dropSegment`.** The registry → Storage ordering and the re-sweep are load-bearing; a second
 *    implementation of them in a loop is how a sweep loses data. The tests assert the *effects* that ordering
 *    produces (every generation gone, the tombstone in place).
 *  - **A fault is a ledger entry, not an exception.** One unreadable segment must not decide the fate of the
 *    other 99, and must not leave the caller unable to say which were retired.
 *  - **`limit` and `dryRun` actually bound it.** These are the two things standing between a bad `expiresAt`
 *    backfill and a deleted fleet.
 *  - **Purging a tombstone cannot strand storage.** Deleting the row makes the segment invisible to
 *    `gcOrphanGenerations`, and nothing else would ever collect a tombstoned segment's objects — so the storage
 *    must be provably gone before the row is.
 */

const DAY = 86_400_000;
const T0 = MIN_EXPIRES_AT_MS + 700 * DAY; // "now" in these tests
const EXPIRED = T0 - DAY;
const FUTURE = T0 + DAY;

function world() {
  const storage = new MemoryStorageDriver();
  // A fake clock on the registry too: `updatedAt` is what the tombstone-grace window is measured from, so a
  // real-time stamp against a synthetic `now` would make every grace comparison meaningless.
  const registry = new MemoryRegistryDriver({ now: () => T0 });
  const dropDeps: DropDeps = { registry, storage };
  const clock = { now: () => T0, sleep: (): Promise<void> => Promise.resolve() };
  const store = (): CloudRoaring =>
    new CloudRoaring({
      storage: brandAsBackend({ storage, registry }),
      retry: false,
      seams: { clock },
    });
  /**
   * Put `ids` in a segment the only way anything can: load them as its next generation and publish. A fresh
   * `store()` per read: the clock here never advances, so a store that had read a segment would not re-read its
   * pointer on a timer, and a load made beside it, as this one is, invalidates nothing in it.
   */
  const load = async (seg: string | SegmentRef, ids: readonly number[]): Promise<void> => {
    const ref = typeof seg === 'string' ? { segment: seg } : seg;
    const generation = await nextGeneration(ref, { storage, registry });
    await bulkLoadCrbmGeneration(storage, { ...ref, generation }, ids, { registry });
  };
  return { storage, registry, dropDeps, clock, store, load };
}

async function storageGenerations(storage: IStorageDriver, ref: SegmentRef): Promise<number[]> {
  const gens: number[] = [];
  for await (const key of storage.list(ref)) gens.push(key.generation);
  return gens.sort((a, b) => a - b);
}

/** A Storage driver that is up for everything except the one method a test wants to fail. */
function faultyStorage(base: IStorageDriver, overrides: Partial<IStorageDriver>): IStorageDriver {
  return {
    capabilities: () => base.capabilities(),
    putImmutable: (k, fn) => base.putImmutable(k, fn),
    getRange: (k, o, l) => base.getRange(k, o, l),
    getTail: (k, m) => base.getTail(k, m),
    delete: (k, o) => base.delete(k, o),
    list: (ref) => base.list(ref),
    ...overrides,
  };
}

/** An async iterable that rejects when drained — a storage tier that will not answer. */
const listUnavailable = (): AsyncIterable<never> => ({
  [Symbol.asyncIterator]: () => ({
    next: () => Promise.reject(new Error('storage list unavailable')),
  }),
});

const bySegment = (entries: readonly RetireEntry[]): Map<string, RetireEntry> =>
  new Map(entries.map((e) => [e.segment, e]));

describe('retireExpired — selection', () => {
  it('retires the expired segments and leaves everything else alone', async () => {
    const w = world();
    const store = w.store();
    // An expired segment on its first generation, an expired one that has been re-loaded, one not due yet, and
    // one with no policy at all.
    await w.load('gone-once', [1, 2, 100_000]);
    await store.setRetention({ segment: 'gone-once' }, { expiresAt: EXPIRED });

    await w.load('gone-twice', [3, 4]);
    await w.load('gone-twice', [3, 4, 5]);
    await store.setRetention({ segment: 'gone-twice' }, { expiresAt: EXPIRED });

    await w.load('later', [5]);
    await store.setRetention({ segment: 'later' }, { expiresAt: FUTURE });

    await w.load('forever', [6]);

    const res = await retireExpired(w.dropDeps, { now: T0 });
    expect(res).toMatchObject({
      scanned: 4,
      eligible: 2,
      retired: 2,
      limited: false,
      dryRun: false,
    });

    const entries = bySegment(res.entries);
    expect(entries.get('gone-once')).toMatchObject({ action: 'retired', expiresAt: EXPIRED });
    expect(entries.get('gone-twice')).toMatchObject({ action: 'retired', expiresAt: EXPIRED });
    expect(entries.has('later')).toBe(false); // not due — not in the ledger at all
    expect(entries.has('forever')).toBe(false); // no policy — not the sweep's business

    // The effects, not just the report: every generation of both retired segments is gone — including the
    // superseded one, which no reader could reach but the bucket was still billing for.
    expect(await storageGenerations(w.storage, { segment: 'gone-once' })).toEqual([]);
    expect(await storageGenerations(w.storage, { segment: 'gone-twice' })).toEqual([]);
    expect(await storageGenerations(w.storage, { segment: 'later' })).toEqual([0]);
    expect(await w.store().segment('gone-once').count()).toBe(0);
    expect(await w.store().segment('gone-twice').count()).toBe(0);
    expect(await w.store().segment('later').count()).toBe(1);
    expect(await w.store().segment('forever').count()).toBe(1);
  });

  it('treats an expiry exactly at `now` as due (>= , not >)', async () => {
    const w = world();
    await w.load('s', [1]);
    await w.store().setRetention({ segment: 's' }, { expiresAt: T0 });
    const res = await retireExpired(w.dropDeps, { now: T0 });
    expect(res.retired).toBe(1);
  });

  it('reports a malformed policy instead of silently treating it as "never expires"', async () => {
    const w = world();
    await w.registry.create(
      { segment: 'bad' },
      { currentGen: null, retention: { expiresAt: 'x' } },
    );
    await w.load('bad', [1]); // the load publishes gen 0 onto the row, policy and all

    const res = await retireExpired(w.dropDeps, { now: T0 });
    expect(res).toMatchObject({ scanned: 1, eligible: 0, retired: 0 });
    expect(res.entries).toEqual([
      { segment: 'bad', namespace: undefined, action: 'skipped', reason: 'invalid-policy' },
    ]);
    expect(await w.store().segment('bad').count()).toBe(1); // and nothing was deleted
  });

  it('scopes to one namespace', async () => {
    const w = world();
    for (const namespace of ['a', 'b']) {
      await w.load({ namespace, segment: 'day' }, [1]);
      await w.store().setRetention({ namespace, segment: 'day' }, { expiresAt: EXPIRED });
    }
    const res = await retireExpired(w.dropDeps, { now: T0, namespace: 'a' });
    expect(res.scanned).toBe(1);
    expect(res.retired).toBe(1);
    expect(await w.store().segment('day', { namespace: 'b' }).count()).toBe(1);
  });
});

describe('retireExpired — the guards that make it safe to point at a fleet', () => {
  it('dryRun reports what it would retire and deletes nothing', async () => {
    const w = world();
    await w.load('d', [1, 2]);
    await w.store().setRetention({ segment: 'd' }, { expiresAt: EXPIRED });

    const res = await retireExpired(w.dropDeps, { now: T0, dryRun: true });
    // `retired` counts DELETIONS, so it is 0 here; `wouldRetire` is the preview count. A single counter meaning
    // "deleted" in one mode and "would delete" in another puts phantom deletions on any dashboard that sums it,
    // and a dry run is the mode the docs tell you to start with.
    expect(res).toMatchObject({ eligible: 1, retired: 0, wouldRetire: 1, dryRun: true });
    const entry = res.entries[0]!;
    expect(entry.action).toBe('would-retire');
    // The preview goes through `dropSegment` itself, so the numbers are the real ones, not a guess — and it
    // surfaces the key-shred half (`wouldCryptoShred`), which a preview of the recoverable half only would not.
    expect(entry.action === 'would-retire' && entry.result.wouldDelete).toEqual([0]);
    expect(entry.action === 'would-retire' && entry.result.wouldCryptoShred).toBe(false);

    expect(await storageGenerations(w.storage, { segment: 'd' })).toEqual([0]);
    expect((await w.registry.get({ segment: 'd' }))!.status).toBe('active');
    expect(await w.store().segment('d').count()).toBe(2);
  });

  it('caps a cycle at `limit` and says so with `limited`, recording no entry per deferred segment', async () => {
    // The guard against a bad backfill or clock skew retiring the whole fleet in one pass.
    const w = world();
    for (const day of ['d1', 'd2', 'd3']) {
      await w.load(day, [1]);
      await w.store().setRetention({ segment: day }, { expiresAt: EXPIRED });
    }
    const res = await retireExpired(w.dropDeps, { now: T0, limit: 2 });
    expect(res).toMatchObject({ retired: 2, limited: true });
    // The sweep stops SCANNING at the cap rather than recording a deferral per remaining row: on a fleet behind a
    // bad backfill those entries would scale with the fleet instead of the batch (250k rows ≈ 15 MB of ledger the
    // caller never asked for, all of it in one result object). `limited` carries the signal.
    expect(res.entries.filter((e) => e.action === 'skipped')).toEqual([]);
    expect(res.entries).toHaveLength(2);
    // The ledger arithmetic an operator's re-run loop depends on for termination.
    expect(res.retired + res.wouldRetire).toBeLessThanOrEqual(2);
    expect(res.limited).toBe(res.eligible > res.retired);

    // Re-running finishes the job — the cap defers, it does not drop.
    const second = await retireExpired(w.dropDeps, { now: T0, limit: 2 });
    expect(second.retired).toBe(1);
    expect(second.limited).toBe(false);
  });

  it('isolates a per-segment fault into the ledger and keeps sweeping', async () => {
    const w = world();
    for (const day of ['ok1', 'boom', 'ok2']) {
      await w.load(day, [1]);
      await w.store().setRetention({ segment: day }, { expiresAt: EXPIRED });
    }
    // A Storage driver that cannot enumerate one segment — the shape of a partial outage mid-sweep.
    const storage = faultyStorage(w.storage, {
      list: (ref) => (ref.segment === 'boom' ? listUnavailable() : w.storage.list(ref)),
    });

    const res = await retireExpired({ ...w.dropDeps, storage }, { now: T0 });
    expect(res.scanned).toBe(3);
    expect(res.retired).toBe(3); // all three ARE retired — see below
    const entries = bySegment(res.entries);
    // `boom` faulted, but AFTER `dropSegment` wrote the tombstone — so the segment really is retired and reads
    // empty. Reporting it as `skipped` would say the opposite of the truth, and the ledger's own contract calls a
    // skipped entry "a segment that still holds data". It is a retirement carrying a `fault`.
    expect(entries.get('boom')).toMatchObject({
      action: 'retired',
      fault: 'failed: storage list unavailable',
    });
    expect(await w.store().segment('ok1').count()).toBe(0);
    expect(await w.store().segment('ok2').count()).toBe(0);
    // `boom`'s bytes are NOT gone, and that is `dropSegment`'s documented ordering rather than a sweep bug: the
    // tombstone is flipped BEFORE the Storage sweep, precisely so a failure part-way leaks bytes instead of leaving
    // a segment that still answers `true`. What the sweep owes the caller is the entry above.
    expect((await w.registry.get({ segment: 'boom' }))!.status).toBe('destroyed');
    expect(await storageGenerations(w.storage, { segment: 'boom' })).toEqual([0]);
    // And the leak is not silent on the next pass either: the tombstone carries the sweep's own retirement stamp,
    // so a later sweep re-examines it, cannot prove the storage is gone, and says so rather than purging the row.
    const followUp = await retireExpired({ ...w.dropDeps, storage }, { now: T0 + 2 * DAY });
    expect(bySegment(followUp.entries).get('boom')).toMatchObject({
      action: 'skipped',
      reason: 'failed: storage list unavailable',
    });
  });

  it('fails loudly rather than half-sweeping a fleet bigger than `maxScanSegments`', async () => {
    const w = world();
    for (const day of ['d1', 'd2', 'd3']) {
      await w.load(day, [1]);
      await w.store().setRetention({ segment: day }, { expiresAt: EXPIRED });
    }
    await expect(retireExpired(w.dropDeps, { now: T0, maxScanSegments: 2 })).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
    expect(await w.store().segment('d1').count()).toBe(1); // nothing was retired before the throw
  });

  it('validates its arguments', async () => {
    const w = world();
    for (const bad of [0, -1, 1.5]) {
      await expect(retireExpired(w.dropDeps, { now: T0, limit: bad })).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    await expect(retireExpired(w.dropDeps, { now: NaN })).rejects.toBeInstanceOf(ValidationError);
    await expect(
      retireExpired(w.dropDeps, { now: T0, tombstoneGraceMs: -1 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(retireExpired(w.dropDeps, { now: T0, maxScanSegments: 0 })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('refuses each bad number with one wording, and a limit past the safe range', async () => {
    const w = world();
    const refused = (options: Record<string, unknown>) =>
      retireExpired(w.dropDeps, { now: T0, ...options } as never);
    await expect(refused({ limit: 1e300 })).rejects.toThrow(
      'retireExpired: `limit` must be an integer of at least 1; got 1e+300',
    );
    await expect(refused({ limit: 1.5 })).rejects.toThrow(
      'retireExpired: `limit` must be an integer of at least 1; got 1.5',
    );
    await expect(refused({ maxScanSegments: 1.5 })).rejects.toThrow(
      'retireExpired: `maxScanSegments` must be an integer of at least 1; got 1.5',
    );
    await expect(refused({ tombstoneGraceMs: Infinity })).rejects.toThrow(
      'retireExpired: `tombstoneGraceMs` must be a finite number of at least 3600000 (one hour: the tombstone must outlast a create sent again after it got no answer); got Infinity',
    );
    await expect(retireExpired(w.dropDeps, { now: NaN })).rejects.toThrow(
      'retireExpired: `now` must be a finite number (epoch milliseconds); got NaN',
    );
    await expect(refused({ shards: [0] })).rejects.toThrow(
      'retireExpired: shards needs totalShards, which must be an integer of at least 1; got undefined',
    );
    await expect(refused({ shards: [2], totalShards: 2 })).rejects.toThrow(
      'retireExpired: a shard must be an integer from 0 to 1; got 2',
    );
  });

  it('defaults the per-cycle cap to a bounded batch', () => {
    // Named so a change to the default is a deliberate, reviewed edit rather than a silent widening.
    expect(DEFAULT_RETIRE_LIMIT).toBe(100);
  });
});

describe('retireExpired — faults, races and malformed input', () => {
  it('bounds destruction when every drop faults — the limit must charge ATTEMPTS', async () => {
    // The worst failure in the set. `dropSegment` writes the tombstone BEFORE sweeping Storage, so a fault in the
    // Storage phase is a segment that is already retired. A cap charged on *success* lets a partial storage outage
    // march through the entire fleet with the limit never engaging, reporting `retired: 0, limited: false` — a
    // "completed sweep that retired nothing" — while every segment in the namespace is tombstoned. For an
    // encrypted fleet each of those is a crypto-shred, so a transient S3 5xx could destroy keys
    // fleet-wide.
    const w = world();
    for (const day of ['d1', 'd2', 'd3', 'd4', 'd5']) {
      await w.load(day, [1]);
      await w.store().setRetention({ segment: day }, { expiresAt: EXPIRED });
    }
    const storage = faultyStorage(w.storage, { list: () => listUnavailable() });

    const res = await retireExpired({ ...w.dropDeps, storage }, { now: T0, limit: 2 });
    expect(res.limited).toBe(true); // …and it says so, rather than looking like a clean pass
    let destroyed = 0;
    for (const day of ['d1', 'd2', 'd3', 'd4', 'd5']) {
      if ((await w.registry.get({ segment: day }))?.status === 'destroyed') destroyed += 1;
    }
    expect(destroyed).toBe(2); // exactly the batch the caller authorised — not the fleet
  });

  it('never purges a GDPR crypto-shred tombstone, even one that carried a policy', async () => {
    // Attribution cannot be INFERRED from "destroyed + an expired policy", because that inference is false:
    // `shredSegment` never touches `retention`, so the ordinary ordering — set a 30-day policy, then a
    // right-to-erasure request arrives mid-window and you `destroySegment` — leaves a crypto-shred tombstone
    // carrying an expired policy. Deleting that row destroys the local attestation for an Art. 17 execution and
    // un-fences the name for every writer. The sweep purges only rows it stamped itself.
    const keystore = new InProcessKeystore({ keys: { k1: randomBytes(32) }, activeKeyId: 'k1' });
    const w = world();
    const minted = await keystore.createDek({ segment: 's' });
    await w.registry.create({ segment: 'gdpr' }, { currentGen: 0, wrappedDeks: minted.wrapped });
    await w.store().setRetention({ segment: 'gdpr' }, { expiresAt: EXPIRED });
    await destroySegment({ segment: 'gdpr' }, { registry: w.registry }, { confirmSegment: 'gdpr' });
    const shredded = (await w.registry.get({ segment: 'gdpr' }))!;
    expect(shredded.status).toBe('destroyed');
    expect(shredded.retention).toMatchObject({ expiresAt: EXPIRED }); // the policy really does survive a shred

    const res = await retireExpired(w.dropDeps, { now: T0 + 365 * DAY });
    expect(res.tombstonesPurged).toBe(0);
    expect((await w.registry.get({ segment: 'gdpr' }))!.status).toBe('destroyed'); // attestation intact
  });

  it('honours a clearRetention that lands mid-sweep', async () => {
    // The enumeration is a snapshot, and on a fleet the gap between drawing it and reaching a given segment is the
    // whole sweep — minutes. Cancelling an expiry is precisely the operator's recovery action for a bad backfill,
    // and it has to work while a sweep is already running, which retiring from the stale copy would not.
    const w = world();
    for (const day of ['a', 'b']) {
      await w.load(day, [1]);
      await w.store().setRetention({ segment: day }, { expiresAt: EXPIRED });
    }
    // Cancel `b`'s policy while the sweep is between segments — modelled by clearing it during `a`'s drop.
    const registry: IRegistryDriver = {
      capabilities: () => w.registry.capabilities(),
      get: (ref) => w.registry.get(ref),
      create: (ref, rec) => w.registry.create(ref, rec),
      compareAndSwap: async (ref, expected, patch) => {
        const res = await w.registry.compareAndSwap(ref, expected, patch);
        if (ref.segment === 'a' && patch.status === 'destroyed') {
          await clearSegmentRetention({ segment: 'b' }, { registry: w.registry });
        }
        return res;
      },
      list: (ns) => w.registry.list(ns),
      delete: (ref, expected) => w.registry.delete(ref, expected),
    };

    const res = await retireExpired({ ...w.dropDeps, registry }, { now: T0 });
    expect(res.retired).toBe(1);
    expect(bySegment(res.entries).get('b')).toMatchObject({
      action: 'skipped',
      reason: 'policy-changed',
    });
    expect(await w.store().segment('b').count()).toBe(1); // saved
  });

  it('does not brick a name whose segment never had any data', async () => {
    // `setRetention` mints a row for ANY name, including a typo'd or namespace-less one, and that row claims no
    // Storage generation. Left as a tombstone it fences the name against every writer — permanently, if tombstones
    // are kept. Nothing existed, so nothing a row delete could resurrect: the sweep removes the row instead of
    // bricking the name.
    const w = world();
    await w.store().setRetention({ segment: 'typo' }, { expiresAt: EXPIRED });

    const res = await retireExpired(w.dropDeps, { now: T0 });
    expect(res.retired).toBe(1);
    expect(await w.registry.get({ segment: 'typo' })).toBeNull(); // no tombstone left behind
    // And the name is loadable again, rather than refused forever by a fence for data that never existed.
    await w.load('typo', [1]);
    expect(await w.store().segment('typo').count()).toBe(1);
  });

  describe('with purgeTombstones: false, the row of a segment that held nothing stays too', () => {
    it('keeps the stamped tombstone, reports the retirement truthfully, and leaves the name fenced', async () => {
      const w = world();
      await w.store().setRetention({ segment: 'typo' }, { expiresAt: EXPIRED });

      const res = await retireExpired(w.dropDeps, { now: T0, purgeTombstones: false });
      expect(res.retired).toBe(1);
      expect(res.tombstonesPurged).toBe(0);
      expect(res.entries[0]).toMatchObject({ action: 'retired', segment: 'typo' });
      const entry = res.entries[0]!;
      if (!('result' in entry) || entry.result === undefined) throw new Error('no result');
      expect(entry.result).toMatchObject({
        dropped: true,
        generationsDeleted: [],
        generationsRemaining: [],
      });

      const row = await w.registry.get({ segment: 'typo' });
      expect(row!.status).toBe('destroyed');
      expect(row!.retention).toHaveProperty('retiredBySweepAt', T0); // ours, so a later purge may take it
      expect(await w.store().exists({ segment: 'typo' })).toBe(false);
      const listed: string[] = [];
      for await (const info of w.store().segments()) listed.push(info.segment);
      expect(listed).toEqual(['typo']); // discovery yields a tombstone as it always does
      // Like every kept tombstone, it fences the name.
      await expect(w.load('typo', [1])).rejects.toBeDefined();
    });

    it('is stable: later sweeps with purging off neither re-retire it nor count it', async () => {
      const w = world();
      await w.store().setRetention({ segment: 'typo' }, { expiresAt: EXPIRED });
      await retireExpired(w.dropDeps, { now: T0, purgeTombstones: false });
      const before = await w.registry.get({ segment: 'typo' });

      for (const now of [T0, T0 + 2 * DAY, T0 + 365 * DAY]) {
        const again = await retireExpired(w.dropDeps, { now, purgeTombstones: false });
        expect(again).toMatchObject({
          retired: 0,
          eligible: 0,
          tombstonesPurged: 0,
          limited: false,
        });
        expect(again.entries).toEqual([]);
      }
      expect(await w.registry.get({ segment: 'typo' })).toEqual(before);
      expect(await w.store().checkConsistency()).toMatchObject({
        checked: 1,
        inconsistent: [],
        errored: [],
      });
    });

    it('is purged by a later sweep with purging on, after the grace window, and the name works again', async () => {
      const w = world();
      await w.store().setRetention({ segment: 'typo' }, { expiresAt: EXPIRED });
      await retireExpired(w.dropDeps, { now: T0, purgeTombstones: false });

      const early = await retireExpired(w.dropDeps, { now: T0 + 1000 });
      expect(early.tombstonesPurged).toBe(0); // inside the grace window
      const late = await retireExpired(w.dropDeps, { now: T0 + 2 * DAY });
      expect(late.tombstonesPurged).toBe(1);
      expect(late.entries[0]).toMatchObject({ action: 'purged-tombstone', segment: 'typo' });
      expect(await w.registry.get({ segment: 'typo' })).toBeNull();
      await w.load('typo', [1]);
      expect(await w.store().segment('typo').count()).toBe(1);
    });

    it('a dry run writes nothing with purging on or off: the row stays active and unstamped', async () => {
      // A dry run never reaches the branch under test, so this guards only that the preview stays a preview.
      const w = world();
      await w.store().setRetention({ segment: 'typo' }, { expiresAt: EXPIRED });
      const before = await w.registry.get({ segment: 'typo' });
      for (const purgeTombstones of [false, true]) {
        const res = await retireExpired(w.dropDeps, { now: T0, purgeTombstones, dryRun: true });
        expect(res.wouldRetire).toBe(1);
        expect(res.retired).toBe(0);
        expect(await w.registry.get({ segment: 'typo' })).toEqual(before);
      }
      expect(before!.status).toBe('active');
    });
  });

  it('an empty segment whose row delete fails keeps a stamped tombstone, which a later sweep purges', async () => {
    // Unstamped, that row would read as a crypto-shred's tombstone, which no sweep ever deletes, so one
    // transient registry fault would keep the name fenced for good.
    const w = world();
    await w.store().setRetention({ segment: 'typo' }, { expiresAt: EXPIRED });
    const flaky: IRegistryDriver = {
      capabilities: () => w.registry.capabilities(),
      get: (ref) => w.registry.get(ref),
      create: (ref, rec) => w.registry.create(ref, rec),
      compareAndSwap: (ref, expected, patch) => w.registry.compareAndSwap(ref, expected, patch),
      list: (ns) => w.registry.list(ns),
      delete: () => Promise.reject(new Error('registry unavailable')),
    };

    const res = await retireExpired({ ...w.dropDeps, registry: flaky }, { now: T0 });
    expect(res.retired).toBe(1);
    const row = await w.registry.get({ segment: 'typo' });
    expect(row!.status).toBe('destroyed');
    expect(row!.retention).toHaveProperty('retiredBySweepAt', T0);

    const later = await retireExpired(w.dropDeps, { now: T0 + 2 * DAY });
    expect(later.tombstonesPurged).toBe(1);
    expect(await w.registry.get({ segment: 'typo' })).toBeNull();
  });

  it('does not tombstone a name re-created between an empty segment’s drop and the removal of its row', async () => {
    const w = world();
    await w.store().setRetention({ segment: 'typo' }, { expiresAt: EXPIRED });
    const registry: IRegistryDriver = {
      ...w.registry,
      capabilities: () => w.registry.capabilities(),
      get: (ref) => w.registry.get(ref),
      create: (ref, rec) => w.registry.create(ref, rec),
      list: (ns) => w.registry.list(ns),
      delete: (ref, expected) => w.registry.delete(ref, expected),
      compareAndSwap: async (ref, expected, patch) => {
        const res = await w.registry.compareAndSwap(ref, expected, patch);
        if (patch.status === 'destroyed') {
          // The drop's tombstone has landed; a rival removes it and a writer takes the name before the sweep
          // gets to remove the row it believes is still its own tombstone.
          await w.registry.delete(ref, res.token);
          await w.registry.create(ref, { currentGen: 0 });
        }
        return res;
      },
    };

    await retireExpired({ ...w.dropDeps, registry }, { now: T0 });
    expect(await w.registry.get({ segment: 'typo' })).toMatchObject({
      status: 'active',
      currentGen: 0,
    });
  });

  it('does not tombstone a name re-created between the sweep reading its tombstone and deleting it', async () => {
    const w = world();
    await w.store().setRetention({ segment: 'typo' }, { expiresAt: EXPIRED });
    let armed = false;
    const registry: IRegistryDriver = {
      capabilities: () => w.registry.capabilities(),
      create: (ref, rec) => w.registry.create(ref, rec),
      compareAndSwap: async (ref, expected, patch) => {
        const res = await w.registry.compareAndSwap(ref, expected, patch);
        if (patch.status === 'destroyed') armed = true; // the drop's tombstone has landed
        return res;
      },
      list: (ns) => w.registry.list(ns),
      delete: (ref, expected) => w.registry.delete(ref, expected),
      get: async (ref) => {
        const row = await w.registry.get(ref);
        if (armed && row?.status === 'destroyed') {
          // The sweep now holds the tombstone it read; a rival removes it and a writer takes the name.
          armed = false;
          await w.registry.delete(ref, row.token);
          await w.registry.create(ref, { currentGen: 0 });
        }
        return row;
      },
    };

    const res = await retireExpired({ ...w.dropDeps, registry }, { now: T0 });
    // The drop did tombstone the segment, so the entry is a retirement; the refused delete leaves the new row alone.
    expect(res.retired).toBe(1);
    expect(await w.registry.get({ segment: 'typo' })).toMatchObject({ status: 'active' });
  });

  it('survives a malformed retention blob without abandoning the sweep', async () => {
    // `readRetentionPolicy` is called outside the per-segment try, so a stored `retention: null` that threw an
    // untyped TypeError there would abort the fleet sweep, and the healthy expired segment beside it would never
    // be retired.
    const w = world();
    await w.registry.create({ segment: 'bad' }, { currentGen: null });
    // Bypass the (strict) write boundary the way a hand-edit or a foreign writer would.
    const rec = (await w.registry.get({ segment: 'bad' }))!;
    (rec as { retention?: unknown }).retention = null;
    await w.load('good', [1]);
    await w.store().setRetention({ segment: 'good' }, { expiresAt: EXPIRED });

    const res = await retireExpired(w.dropDeps, { now: T0 });
    expect(res.retired).toBe(1); // the healthy one still went
    expect(await w.store().segment('good').count()).toBe(0);
  });

  it('rejects a `now` that looks like epoch seconds', async () => {
    // The mirror of `MIN_EXPIRES_AT_MS` on the comparison side, and the dangerous direction: a clock in the wrong
    // units makes every policy in the fleet look expired.
    const w = world();
    await expect(retireExpired(w.dropDeps, { now: Math.floor(T0 / 1000) })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('forwards the audit sink, and an encrypted retirement is a real crypto-shred', async () => {
    // Retiring an encrypted segment discards its DEK wrappings, which the library cannot undo, and it must emit
    // `segment.erase` — the receipt a compliance dashboard reads — on top of `segment.dispose`. This asserts
    // both, so deleting the `audit:` forward fails here.
    const keystore = new InProcessKeystore({ keys: { k1: randomBytes(32) }, activeKeyId: 'k1' });
    const w = world();
    const events: Array<{ kind: string; segment?: string }> = [];
    const audit = { onEvent: (e: { kind: string; segment?: string }) => void events.push(e) };

    await w.load('plain', [1]);
    await w.store().setRetention({ segment: 'plain' }, { expiresAt: EXPIRED });
    const minted = await keystore.createDek({ segment: 's' });
    await w.registry.create({ segment: 'enc' }, { currentGen: null, wrappedDeks: minted.wrapped });
    await w.store().setRetention({ segment: 'enc' }, { expiresAt: EXPIRED });

    await retireExpired(w.dropDeps, { now: T0, dryRun: true, audit });
    expect(events).toEqual([]); // a preview attests to nothing

    await retireExpired(w.dropDeps, { now: T0, audit });
    expect(
      events
        .filter((e) => e.kind === 'segment.dispose')
        .map((e) => e.segment)
        .sort(),
    ).toEqual(['enc', 'plain']);
    // …and the key shred is distinguished, because `segment.erase` claims the objects are unreadable once no retained copy of the row holds the key.
    expect(events.filter((e) => e.kind === 'segment.erase').map((e) => e.segment)).toEqual(['enc']);
  });
});

describe('retireExpired — tombstone purge', () => {
  it('deletes its own retirement tombstone once the grace has passed', async () => {
    const w = world();
    await w.load('day', [1]);
    await w.store().setRetention({ segment: 'day' }, { expiresAt: EXPIRED });

    // Pass 1 retires it. The row stays as a `destroyed` fence so an in-flight writer cannot resurrect it.
    const first = await retireExpired(w.dropDeps, { now: T0 });
    expect(first.retired).toBe(1);
    expect(first.tombstonesPurged).toBe(0);
    expect((await w.registry.get({ segment: 'day' }))!.status).toBe('destroyed');

    // Still inside the grace window: the row is kept, and this is not ledger noise.
    const soon = await retireExpired(w.dropDeps, { now: T0 + 60_000 });
    expect(soon.tombstonesPurged).toBe(0);
    expect(soon.entries).toEqual([]);

    // Past it: the row goes, so a fleet of retired daily buckets does not accumulate dead rows forever.
    const later = await retireExpired(w.dropDeps, { now: T0 + 2 * DAY });
    expect(later.tombstonesPurged).toBe(1);
    expect(later.entries).toEqual([
      { segment: 'day', namespace: undefined, action: 'purged-tombstone' },
    ]);
    expect(await w.registry.get({ segment: 'day' })).toBeNull();
  });

  it('does not delete a row that was purged and re-created since the scan', async () => {
    // The purge decision (a sweep-written marker, past its grace) is made from the scanned row. A delete that
    // carries no token would tombstone whatever is under the name by the time it lands, including a segment
    // created after the purge decision, which is live data.
    const w = world();
    await w.load('day', [1]);
    await w.store().setRetention({ segment: 'day' }, { expiresAt: EXPIRED });
    await retireExpired(w.dropDeps, { now: T0 });

    let recreated = false;
    const storage = faultyStorage(w.storage, {
      list: (ref) => {
        // The first listing is the sweep proving the tombstone's storage is gone: a rival purges the row and a
        // writer creates the name anew before the sweep deletes.
        if (!recreated && ref.segment === 'day') {
          recreated = true;
          return (async function* () {
            const old = await w.registry.get(ref);
            await w.registry.delete(ref, old!.token);
            await w.registry.create(ref, { currentGen: 0 });
            yield* w.storage.list(ref);
          })();
        }
        return w.storage.list(ref);
      },
    });

    const res = await retireExpired({ ...w.dropDeps, storage }, { now: T0 + 2 * DAY });
    expect(res.tombstonesPurged).toBe(0);
    expect(res.entries).toEqual([
      { segment: 'day', namespace: undefined, action: 'skipped', reason: 'failed: contended' },
    ]);
    expect(await w.registry.get({ segment: 'day' })).toMatchObject({
      status: 'active',
      currentGen: 0,
    });
  });

  it('never touches a crypto-shred tombstone that carries no retention policy', async () => {
    // A `destroySegment` tombstone is a compliance artifact and the fence that stops the name being rewritten.
    // Purging is scoped to rows that still carry an EXPIRED policy, which makes them attributably ours.
    const keystore = new InProcessKeystore({ keys: { k1: randomBytes(32) }, activeKeyId: 'k1' });
    const w = world();
    const minted = await keystore.createDek({ segment: 's' });
    await w.registry.create({ segment: 'gdpr' }, { currentGen: 0, wrappedDeks: minted.wrapped });
    await destroySegment({ segment: 'gdpr' }, { registry: w.registry }, { confirmSegment: 'gdpr' });

    const res = await retireExpired(w.dropDeps, { now: T0 + 30 * DAY });
    expect(res.tombstonesPurged).toBe(0);
    expect((await w.registry.get({ segment: 'gdpr' }))!.status).toBe('destroyed');
  });

  it('collects a straggler Storage generation itself instead of reporting it forever', async () => {
    // NOTHING else would ever collect it. No load publishes onto a tombstone and the erasure rewrite refuses
    // one, so a generation staged after the tombstone landed — a load that was already writing its object when
    // the drop happened — would stay billed forever, and a sweep that only reported it would pay two list calls
    // per cycle to report the same thing again. The sweep collects it (the GC takes *every* generation of a
    // destroyed row) and then purges the row, so the state converges.
    const w = world();
    await w.load('day', [1]);
    await w.store().setRetention({ segment: 'day' }, { expiresAt: EXPIRED });
    await retireExpired(w.dropDeps, { now: T0 });
    await bulkLoadCrbmGeneration(w.storage, { segment: 'day', generation: 7 }, [1]); // a straggler object

    const res = await retireExpired(w.dropDeps, { now: T0 + 2 * DAY });
    expect(res.tombstonesPurged).toBe(1);
    expect(await storageGenerations(w.storage, { segment: 'day' })).toEqual([]); // the billing leak is gone
    expect(await w.registry.get({ segment: 'day' })).toBeNull();
  });

  it('keeps the row when the storage cannot be proven gone', async () => {
    // The residual after the self-heal above: a Storage tier that will not answer. Deleting the row here would make
    // the segment invisible to `gcOrphanGenerations` forever, stranding whatever is out there.
    const w = world();
    await w.load('day', [1]);
    await w.store().setRetention({ segment: 'day' }, { expiresAt: EXPIRED });
    await retireExpired(w.dropDeps, { now: T0 });
    const storage = faultyStorage(w.storage, { list: () => listUnavailable() });

    const res = await retireExpired({ ...w.dropDeps, storage }, { now: T0 + 2 * DAY });
    expect(res.tombstonesPurged).toBe(0);
    expect(res.entries[0]).toMatchObject({ action: 'skipped' });
    expect((await w.registry.get({ segment: 'day' }))!.status).toBe('destroyed');
  });

  it('keeps the row when the straggler survives the GC — the storage is still out there', async () => {
    // The other half of the self-heal: the tier answers, but the delete does not land (a denied lifecycle policy,
    // an object-lock retention window). The GC is best-effort, so the sweep must re-check rather than assume, and
    // report `tombstone-not-empty` rather than purge a row that is the only thing pointing at those bytes.
    const w = world();
    await w.load('day', [1]);
    await w.store().setRetention({ segment: 'day' }, { expiresAt: EXPIRED });
    await retireExpired(w.dropDeps, { now: T0 });
    await bulkLoadCrbmGeneration(w.storage, { segment: 'day', generation: 7 }, [1]); // a straggler object
    const storage = faultyStorage(w.storage, {
      delete: () => Promise.reject(new Error('object locked')),
    });

    const res = await retireExpired({ ...w.dropDeps, storage }, { now: T0 + 2 * DAY });
    expect(res.tombstonesPurged).toBe(0);
    expect(res.entries).toEqual([
      { segment: 'day', namespace: undefined, action: 'skipped', reason: 'tombstone-not-empty' },
    ]);
    expect((await w.registry.get({ segment: 'day' }))!.status).toBe('destroyed');
    expect(await storageGenerations(w.storage, { segment: 'day' })).toEqual([7]); // still there, still reported
  });

  it('a tombstone whose objects cannot be deleted is a refused purge: not charged, its cause reported', async () => {
    // A role without delete permission makes every retirement a stuck tombstone. Charged to `limit` like a purge that
    // happened, enough of them stopped every new retirement, and the collection's error was swallowed.
    const w = world();
    for (const s of ['a', 'b', 'c']) {
      await w.load(s, [1]);
      await w.store().setRetention({ segment: s }, { expiresAt: EXPIRED });
    }
    await retireExpired(w.dropDeps, { now: T0 });
    for (const s of ['a', 'b', 'c']) {
      await bulkLoadCrbmGeneration(w.storage, { segment: s, generation: 7 }, [1]); // a straggler object
    }
    await w.load('z', [1]);
    await w.store().setRetention({ segment: 'z' }, { expiresAt: T0 + DAY });
    const storage = faultyStorage(w.storage, {
      delete: () => Promise.reject(new Error('AccessDenied')),
    });

    const res = await retireExpired({ ...w.dropDeps, storage }, { now: T0 + 2 * DAY, limit: 3 });
    expect(
      res.entries.filter((e) => 'reason' in e && e.reason === 'tombstone-not-empty'),
    ).toHaveLength(3);
    expect(res.retired).toBe(1);
    expect((await w.registry.get({ segment: 'z' }))!.status).toBe('destroyed');
    expect(res.purgeFaults).toBeGreaterThan(0);
    expect(res.firstPurgeFault).toMatch(/AccessDenied/);
  });

  it('a tombstone the sweep did not write never carries its marker, even from a hand-edited row', async () => {
    // The marker is what lets a later sweep purge a row. A restored or hand-edited row could carry one, and a manual
    // drop kept `retention` as it found it, so the sweep would purge a tombstone it never wrote.
    const w = world();
    await w.load('day', [1]);
    const row = (await w.registry.get({ segment: 'day' }))!;
    await w.registry.compareAndSwap({ segment: 'day' }, row.token, {
      retention: { retiredBySweepAt: T0 - 9 * DAY, note: 'kept' },
    });
    await w.store().dropSegment({ segment: 'day' }, { confirmSegment: 'day' });
    const tomb = (await w.registry.get({ segment: 'day' }))!;
    expect(tomb.status).toBe('destroyed');
    expect(tomb.retention).toEqual({ note: 'kept' });
    const res = await retireExpired(w.dropDeps, { now: T0 + 2 * DAY });
    expect(res.tombstonesPurged).toBe(0);
    expect((await w.registry.get({ segment: 'day' }))!.status).toBe('destroyed');
  });

  it('a tombstone whose collection deleted nothing, and raised nothing, is a refused purge too', async () => {
    const w = world();
    for (const s of ['a', 'b', 'c']) {
      await w.load(s, [1]);
      await w.store().setRetention({ segment: s }, { expiresAt: EXPIRED });
    }
    await retireExpired(w.dropDeps, { now: T0 });
    for (const s of ['a', 'b', 'c']) {
      await bulkLoadCrbmGeneration(w.storage, { segment: s, generation: 7 }, [1]);
    }
    // A store that answers a delete and keeps the object.
    const storage = faultyStorage(w.storage, { delete: () => Promise.resolve() });

    const res = await retireExpired({ ...w.dropDeps, storage }, { now: T0 + 2 * DAY });
    expect(
      res.entries.filter((e) => 'reason' in e && e.reason === 'tombstone-not-empty'),
    ).toHaveLength(3);
    expect(res.purgeFaults).toBe(3);
    expect(res.firstPurgeFault).toMatch(/still there after/);
  });

  it('charges tombstone purges against the same per-cycle limit', async () => {
    // A purge branch outside the cap would let a sweep advertised as "one bounded batch" delete thousands of
    // rows and issue two list calls for each.
    const w = world();
    for (const day of ['d1', 'd2', 'd3']) {
      await w.load(day, [1]);
      await w.store().setRetention({ segment: day }, { expiresAt: EXPIRED });
    }
    await retireExpired(w.dropDeps, { now: T0 }); // all three retired + stamped
    const res = await retireExpired(w.dropDeps, { now: T0 + 2 * DAY, limit: 1 });
    expect(res.tombstonesPurged).toBe(1);
    expect(res.limited).toBe(true);
    // Re-running finishes the job, so the cap defers rather than dropping.
    const rest = await retireExpired(w.dropDeps, { now: T0 + 2 * DAY, limit: 10 });
    expect(rest.tombstonesPurged).toBe(2);
  });

  it('purgeTombstones: false keeps every tombstone', async () => {
    const w = world();
    await w.load('day', [1]);
    await w.store().setRetention({ segment: 'day' }, { expiresAt: EXPIRED });
    await retireExpired(w.dropDeps, { now: T0 });

    const res = await retireExpired(w.dropDeps, {
      now: T0 + 365 * DAY,
      purgeTombstones: false,
    });
    expect(res.tombstonesPurged).toBe(0);
    expect((await w.registry.get({ segment: 'day' }))!.status).toBe('destroyed');
  });

  it('reports a purge under dryRun without deleting the row', async () => {
    const w = world();
    await w.load('day', [1]);
    await w.store().setRetention({ segment: 'day' }, { expiresAt: EXPIRED });
    await retireExpired(w.dropDeps, { now: T0 });

    const res = await retireExpired(w.dropDeps, { now: T0 + 2 * DAY, dryRun: true });
    expect(res.tombstonesPurged).toBe(0); // counts deletions only; the entry carries the preview
    expect(res.entries[0]).toMatchObject({ action: 'would-purge-tombstone' });
    expect((await w.registry.get({ segment: 'day' }))!.status).toBe('destroyed');
  });
});

describe('store.retireExpired', () => {
  it('takes `now` from the store clock and needs a backend', async () => {
    const w = world();
    await w.load('day', [1]);
    await w.store().setRetention({ segment: 'day' }, { expiresAt: EXPIRED });

    const res = await w.store().retireExpired();
    expect(res.retired).toBe(1); // the store's clock reads T0, so the policy is due

    // A pre-built `StorageChunkSource` reads fine but cannot delete storage: the sweep needs the raw driver.
    const noDriver = new CloudRoaring({
      storage: new CrbmStorageChunkSource(new MemoryStorageDriver()),
      retry: false,
    });
    await expect(noDriver.retireExpired()).rejects.toBeInstanceOf(UnsupportedError);
    await expect(noDriver.retireExpired()).rejects.toThrow(
      /needs the store built with a storage backend/,
    );

    // …and with the driver but no registry there is nothing to enumerate policies from. Two distinct messages,
    // because "wire a registry" and "pass the driver, not a source" are two different fixes.
    const noRegistry = new CloudRoaring({ storage: new MemoryStorageDriver(), retry: false });
    await expect(noRegistry.retireExpired()).rejects.toBeInstanceOf(UnsupportedError);
    await expect(noRegistry.retireExpired()).rejects.toThrow(/`registry`/);
  });

  it('retires every generation of a re-loaded segment, not just the current one', async () => {
    // A re-load leaves the superseded object in the bucket until something collects it, so "retired" has to mean
    // the whole segment is gone — a drop that reclaimed only `currentGen` would leave readable bytes behind a
    // tombstone and keep billing for them.
    const w = world();
    await w.load('day', [1, 2, 100_000]);
    await w.load('day', [1, 2, 3, 100_000]);
    await w.store().setRetention({ segment: 'day' }, { expiresAt: EXPIRED });
    expect(await storageGenerations(w.storage, { segment: 'day' })).toEqual([0, 1]);

    const res = await w.store().retireExpired();
    expect(res.retired).toBe(1);
    const entry = res.entries[0]!;
    expect(entry.action === 'retired' && entry.result.generationsDeleted).toEqual([0, 1]);
    expect(entry.action === 'retired' && entry.result.generationsRemaining).toEqual([]);
    expect(await storageGenerations(w.storage, { segment: 'day' })).toEqual([]);
    expect(await w.store().segment('day').count()).toBe(0);
  });
});

describe('retireExpired — a policy that changes after the sweep re-read it', () => {
  /**
   * A registry that runs `afterGet` after the sweep's re-read of `s` (its first `get` of the row) and `beforeCas` just
   * before the shred's compare-and-swap of `s` into a tombstone: the two ends of the window in which an operator's
   * change must still stop the retirement.
   */
  function hooked(
    base: MemoryRegistryDriver,
    hooks: { afterGet?: () => Promise<void>; beforeCas?: () => Promise<void> },
  ): IRegistryDriver {
    let gets = 0;
    return {
      capabilities: () => base.capabilities(),
      get: async (ref) => {
        const row = await base.get(ref);
        if (ref.segment === 's' && ++gets === 1) await hooks.afterGet?.();
        return row;
      },
      create: (ref, rec) => base.create(ref, rec),
      compareAndSwap: async (ref, expected, patch) => {
        if (ref.segment === 's' && patch.status === 'destroyed') {
          const run = hooks.beforeCas;
          hooks.beforeCas = undefined;
          await run?.();
        }
        return base.compareAndSwap(ref, expected, patch);
      },
      list: (ns) => base.list(ns),
      delete: (ref, expected) => base.delete(ref, expected),
    };
  }

  async function expired() {
    const w = world();
    await w.load('s', [1, 2, 3]);
    await w.store().setRetention({ segment: 's' }, { expiresAt: EXPIRED });
    return w;
  }

  async function expectKept(w: Awaited<ReturnType<typeof expired>>) {
    expect((await w.registry.get({ segment: 's' }))!.status).toBe('active');
    expect(await storageGenerations(w.storage, { segment: 's' })).toEqual([0]);
  }

  it.each([
    [
      'cleared',
      (w: Awaited<ReturnType<typeof expired>>) =>
        clearSegmentRetention({ segment: 's' }, { registry: w.registry }),
    ],
    [
      'extended',
      (w: Awaited<ReturnType<typeof expired>>) =>
        w.store().setRetention({ segment: 's' }, { expiresAt: FUTURE }),
    ],
  ] as const)('%s before the shred reads the row: not retired', async (_name, change) => {
    const w = await expired();
    const registry = hooked(w.registry, { afterGet: async () => void (await change(w)) });
    const res = await retireExpired({ ...w.dropDeps, registry }, { now: T0 });
    expect(res.retired).toBe(0);
    expect(bySegment(res.entries).get('s')).toMatchObject({
      action: 'skipped',
      reason: 'policy-changed',
    });
    await expectKept(w);
  });

  it("cleared inside the shred's own write: the write loses, and the row read again is not retired", async () => {
    const w = await expired();
    const registry = hooked(w.registry, {
      beforeCas: async () =>
        void (await clearSegmentRetention({ segment: 's' }, { registry: w.registry })),
    });
    const res = await retireExpired({ ...w.dropDeps, registry }, { now: T0 });
    expect(res.retired).toBe(0);
    expect(bySegment(res.entries).get('s')).toMatchObject({
      action: 'skipped',
      reason: 'policy-changed',
    });
    await expectKept(w);
  });

  it('a tombstone someone else wrote in the window is not counted, not stamped, and never purged by a sweep', async () => {
    const w = await expired();
    const registry = hooked(w.registry, {
      afterGet: async () =>
        void (await destroySegment(
          { segment: 's' },
          { registry: w.registry },
          { confirmSegment: 's', allowCleartext: true },
        )),
    });
    const res = await retireExpired({ ...w.dropDeps, registry }, { now: T0 });
    expect(res.retired).toBe(0);
    expect(bySegment(res.entries).get('s')).toMatchObject({
      action: 'skipped',
      reason: 'policy-changed',
    });
    const tombstone = (await w.registry.get({ segment: 's' }))!;
    expect(tombstone.status).toBe('destroyed');
    expect(tombstone.retention).not.toHaveProperty('retiredBySweepAt');
    // A later sweep, long past any grace window, leaves the attestation where it is.
    const later = await retireExpired(w.dropDeps, { now: T0 + 30 * DAY });
    expect(later.tombstonesPurged).toBe(0);
    expect((await w.registry.get({ segment: 's' }))?.status).toBe('destroyed');
  });
});
