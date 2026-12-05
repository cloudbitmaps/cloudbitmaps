/**
 * The retention sweep's purge judges a tombstone's grace by the backend's own clock where the registry has one.
 *
 * The stamp a retirement leaves comes from the process that retired the segment, and the sweep's `now` from the one
 * that purges. Where the purge removes the row for good, a retried create that arrives after it writes the row
 * again, so a sweeper whose clock runs ahead of the service's must not end the window early. A registry that can say
 * how old a row is by the service's clock (`rowAgeMs`) is asked before the row is removed; the local judgement only
 * ever delays the purge from there.
 */
import { describe, expect, it } from 'vitest';
import { retireExpired } from '@/core/retention-sweep';
import { setSegmentRetention } from '@/core/retention';
import type { IRegistryDriver, SegmentRef } from '@/core/ports';
import { ObjectStoreRegistry } from '@/drivers/_shared/object-registry';
import { registryListPrefix } from '@/drivers/_shared/object-registry-keys';
import { MemoryStorageDriver } from '@/drivers/memory';
import { CountingObjectStore } from '../helpers/counting';

const DAY = 86_400_000;
const T0 = 1_790_000_000_000;
const RETENTION = 2 * DAY;
const GRACE = 10 * DAY;
const ref: SegmentRef = { namespace: 'ns', segment: 'copy' };

interface Options {
  conditionalDelete: boolean;
  /** The answer of `rowAgeMs`; `undefined` leaves the registry without one. */
  age?: () => Promise<number | null>;
}

function world(options: Options) {
  const store = new CountingObjectStore(0, { conditionalDelete: options.conditionalDelete });
  let asked = 0;
  let t = T0;
  const base = new ObjectStoreRegistry(store, undefined, () => t);
  // A registry with a service clock: the object store registry, whose `rowAgeMs` is the test's.
  const registry: IRegistryDriver =
    options.age === undefined
      ? base
      : Object.assign(Object.create(base) as IRegistryDriver, {
          rowAgeMs: async (): Promise<number | null> => {
            asked += 1;
            return options.age!();
          },
        });
  const storage = new MemoryStorageDriver();
  return {
    store,
    registry,
    deps: { registry, storage },
    asked: (): number => asked,
    advance: (ms: number): number => (t += ms),
    now: (): number => t,
    rows: (): number => store.size(registryListPrefix(undefined)),
    /** Two segments, retired in one sweep. */
    async seedAndRetireTwo(): Promise<void> {
      const refs: SegmentRef[] = [ref, { namespace: 'ns', segment: 'copy2' }];
      for (const r of refs) {
        await setSegmentRetention(r, { registry }, { expiresAt: T0 + RETENTION });
        await storage.putImmutable({ ...r, generation: 0 }, (sink) =>
          sink.write(new Uint8Array([1])),
        );
        const row = await registry.get(r);
        await registry.compareAndSwap(r, row!.token, { currentGen: 0 });
      }
      t += RETENTION + 1;
      const retired = await retireExpired(
        { registry, storage },
        { now: t, tombstoneGraceMs: GRACE },
      );
      expect(retired.retired).toBe(2);
    },
    async seedAndRetire(): Promise<void> {
      await setSegmentRetention(ref, { registry }, { expiresAt: T0 + RETENTION });
      await storage.putImmutable({ ...ref, generation: 0 }, (sink) =>
        sink.write(new Uint8Array([1])),
      );
      const row = await registry.get(ref);
      await registry.compareAndSwap(ref, row!.token, { currentGen: 0 });
      t += RETENTION + 1;
      const retired = await retireExpired(
        { registry, storage },
        { now: t, tombstoneGraceMs: GRACE },
      );
      expect(retired.retired).toBe(1);
    },
  };
}

const sweep = (w: ReturnType<typeof world>) =>
  retireExpired(w.deps, { now: w.now(), tombstoneGraceMs: GRACE });

describe('a purge on a registry that removes rows and has a service clock', () => {
  it('leaves a tombstone the service says is inside its grace, though the sweeper thinks the grace has passed', async () => {
    let age = GRACE / 2;
    const w = world({ conditionalDelete: true, age: async () => age });
    await w.seedAndRetire();
    w.advance(GRACE + 1); // the sweeper's clock: well past the grace
    const early = await sweep(w);
    expect(early.tombstonesPurged).toBe(0);
    expect(early.entries.filter((e) => e.action === 'purged-tombstone')).toEqual([]);
    expect(w.asked()).toBe(1);
    const rowsBefore = w.rows();
    expect(rowsBefore).toBeGreaterThan(0);

    age = GRACE + 1; // the service now agrees
    const later = await sweep(w);
    expect(later.tombstonesPurged).toBe(1);
    expect(later.entries).toContainEqual({ ...ref, action: 'purged-tombstone' });
    expect(w.rows()).toBeLessThan(rowsBefore);
  });

  it('purges at the boundary: a service age equal to the grace is old enough', async () => {
    const w = world({ conditionalDelete: true, age: async () => GRACE });
    await w.seedAndRetire();
    w.advance(GRACE + 1);
    expect((await sweep(w)).tombstonesPurged).toBe(1);
  });

  it('does not charge a refused judgement to the limit, so a purge behind it still runs', async () => {
    // Two tombstones are due and `limit` is 1: the service refuses the first and agrees for the second. The second is
    // purged only if the refusal cost nothing.
    let calls = 0;
    const w = world({
      conditionalDelete: true,
      age: async () => ((calls += 1) === 1 ? 0 : GRACE + 1),
    });
    await w.seedAndRetireTwo();
    w.advance(GRACE + 1);
    const rowsBefore = w.rows();
    const res = await retireExpired(w.deps, { now: w.now(), limit: 1, tombstoneGraceMs: GRACE });
    expect(w.asked()).toBe(2);
    expect(res.tombstonesPurged).toBe(1);
    expect(res.limited).toBeFalsy();
    expect(w.rows()).toBeLessThan(rowsBefore);
  });

  it('leaves the row when the registry has none, or cannot say', async () => {
    const gone = world({ conditionalDelete: true, age: async () => null });
    await gone.seedAndRetire();
    gone.advance(GRACE + 1);
    expect((await sweep(gone)).tombstonesPurged).toBe(0);

    const fails = world({
      conditionalDelete: true,
      age: async () => {
        throw new Error('no Date in the answer');
      },
    });
    await fails.seedAndRetire();
    fails.advance(GRACE + 1);
    const res = await sweep(fails);
    expect(res.tombstonesPurged).toBe(0);
    expect(res.entries).toContainEqual(expect.objectContaining({ ...ref, action: 'skipped' }));
    expect(res.purgeFaults).toBe(1);
    expect(res.firstPurgeFault).toBe('failed: no Date in the answer');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'refuses an age of %s as a fault and leaves the row',
    async (bad) => {
      const w = world({ conditionalDelete: true, age: async () => bad });
      await w.seedAndRetire();
      w.advance(GRACE + 1);
      const rowsBefore = w.rows();
      const res = await sweep(w);
      expect(res.tombstonesPurged).toBe(0);
      expect(res.purgeFaults).toBe(1);
      expect(res.entries).toContainEqual(expect.objectContaining({ ...ref, action: 'skipped' }));
      expect(w.rows()).toBe(rowsBefore);
    },
  );

  it('asks nothing of the service while the sweeper itself says the grace has not passed', async () => {
    const w = world({ conditionalDelete: true, age: async () => GRACE * 2 });
    await w.seedAndRetire();
    w.advance(GRACE / 2);
    expect((await sweep(w)).tombstonesPurged).toBe(0);
    expect(w.asked()).toBe(0);
  });
});

describe('a purge on a registry that keeps tombstones, or has no service clock', () => {
  it('a registry that only tombstones asks the service too, and leaves a row the service says is inside its grace', async () => {
    let age = GRACE / 2;
    const w = world({ conditionalDelete: false, age: async () => age });
    await w.seedAndRetire();
    w.advance(GRACE + 1); // the sweeper's clock: well past the grace
    const early = await sweep(w);
    expect(early.tombstonesPurged).toBe(0);
    expect(w.asked()).toBe(1);
    age = GRACE + 1; // the service now agrees
    expect((await sweep(w)).tombstonesPurged).toBe(1);
    expect(w.asked()).toBe(2);
  });

  it('a registry with no service clock is judged by the sweeper, as before', async () => {
    const w = world({ conditionalDelete: true });
    await w.seedAndRetire();
    w.advance(GRACE + 1);
    expect((await sweep(w)).tombstonesPurged).toBe(1);
  });
});
