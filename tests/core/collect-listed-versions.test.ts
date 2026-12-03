import { loadSegment } from '@/core/load';
import {
  collectAfterLoad,
  collectBelowPointer,
  gcOrphanGenerations,
  listingPass,
  nextGeneration,
} from '@/core/generation-gc';
import { WriteConflictError } from '@/index';
import type { SegmentRef } from '@/index';
import type { GenKey, IStorageDriver, StorageDeleteOptions } from '@cloudbitmaps/core/driver-kit';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { storeCodec } from '../helpers/store-codec';
import { testEntropy } from '../helpers/entropy';

/**
 * A delete decided from a listing is conditioned on the version the listing reported.
 *
 * A number can be taken again once its object is deleted, so between the listing of a segment and a delete by number
 * the name can be purged, created again and loaded, and the object under the number is then a new one. Each loop that
 * lists and then deletes (the tombstone pass, the ordinary collection, the erasure's collection on an active row)
 * captures every object's version with the listing, before it re-proves the row, and passes it to the delete: the
 * backend refuses a delete whose version no longer names the object, and the new object stays.
 *
 * Two windows, each driven by a hook on a real memory backend: after the listing and before the re-proof of the row,
 * and after the re-proof and before the delete. A version taken after the re-proof would name the new object in the
 * second window and delete it, so the second hook is what holds the order.
 */

const SEG: SegmentRef = { namespace: 'ns', segment: 's' };

interface Hooks {
  /** Runs once the listing has been read to its end, before the pass re-reads the row. */
  afterList?: () => Promise<void>;
  /**
   * Runs once, right after the re-proof's read of the row (the second read after the listing) has returned, so the
   * pass holds a row that was true a moment ago and has not yet issued its delete or anything else.
   */
  afterReproof?: () => Promise<void>;
  /** Runs once, as the first delete reaches the backend. */
  beforeDelete?: () => Promise<void>;
  deletes: { key: GenKey; options: StorageDeleteOptions | undefined }[];
}

/** The two ports the pass runs over, with the hooks on the moments the tests need. */
function rigged(
  w: { storage: MemoryStorageDriver; registry: MemoryRegistryDriver },
  hooks: Hooks,
): { storage: IStorageDriver; registry: MemoryRegistryDriver } {
  let listed = false;
  let reads = 0;
  let ranBefore = false;
  let ranAfter = false;
  const storage = new Proxy(w.storage, {
    get(target, prop, rx) {
      if (prop === 'list') {
        return async function* (ref: SegmentRef) {
          yield* target.list(ref);
          listed = true;
          if (!ranAfter && hooks.afterList !== undefined) {
            ranAfter = true;
            await hooks.afterList();
          }
        };
      }
      if (prop === 'delete') {
        return async (key: GenKey, options?: StorageDeleteOptions) => {
          hooks.deletes.push({ key, options });
          if (!ranBefore && hooks.beforeDelete !== undefined) {
            ranBefore = true;
            await hooks.beforeDelete();
          }
          return target.delete(key, options);
        };
      }
      return Reflect.get(target, prop, rx) as unknown;
    },
  }) as IStorageDriver;
  const registry = new Proxy(w.registry, {
    get(target, prop, rx) {
      if (prop !== 'get') return Reflect.get(target, prop, rx) as unknown;
      return async (ref: SegmentRef) => {
        const row = await target.get(ref);
        if (listed && ++reads === 2 && hooks.afterReproof !== undefined) {
          await hooks.afterReproof();
        }
        return row;
      };
    },
  }) as MemoryRegistryDriver;
  return { storage, registry };
}

function world() {
  const storage = new MemoryStorageDriver();
  const registry = new MemoryRegistryDriver();
  const seed = async (ids: number[]): Promise<number> => {
    const generation = await nextGeneration(SEG, { storage, registry });
    await bulkLoadCrbmGeneration(storage, { ...SEG, generation }, ids, { registry });
    return generation;
  };
  const present = async (): Promise<number[]> => {
    const out: number[] = [];
    for await (const k of storage.list(SEG)) out.push(k.generation);
    return out.sort((a, b) => a - b);
  };
  /** The segment is purged, its bucket emptied, and created again with `count` new generations (0 up). */
  const reborn = async (count: number): Promise<void> => {
    for (const g of await present()) await storage.delete({ ...SEG, generation: g });
    await registry.delete(SEG);
    for (let i = 0; i < count; i++) await seed([100 + i]);
  };
  const retire = async (): Promise<void> => {
    const row = (await registry.get(SEG))!;
    await registry.compareAndSwap(SEG, row.token, { status: 'destroyed' });
  };
  return { storage, registry, seed, present, reborn, retire };
}

describe('a delete decided from a listing is conditioned on the listed version (invariant 2)', () => {
  it('memory lists the version its tail read reports', async () => {
    const { storage, seed } = world();
    await seed([1]);
    await seed([2]);
    for await (const key of storage.list(SEG)) {
      const tail = await storage.getTail({ ...SEG, generation: key.generation }, 0);
      expect(key.version).toEqual(expect.any(String));
      expect(key.version).toBe(tail.version);
    }
  });

  describe('tombstone pass', () => {
    it('after the listing, before the re-proof: the new incarnation is refused and its object stays', async () => {
      const w = world();
      await w.seed([1]);
      await w.seed([2]);
      await w.retire();
      const hooks: Hooks = { deletes: [], afterList: () => w.reborn(1) };
      await expect(gcOrphanGenerations(SEG, rigged(w, hooks))).rejects.toBeInstanceOf(
        WriteConflictError,
      );
      expect(await w.present()).toEqual([0]);
      expect(hooks.deletes).toEqual([]);
    });

    it('after the re-proof, before the delete: the delete names the listed object and the new one stays', async () => {
      const w = world();
      await w.seed([1]);
      await w.seed([2]);
      await w.retire();
      const hooks: Hooks = { deletes: [], afterReproof: () => w.reborn(1) };
      await expect(gcOrphanGenerations(SEG, rigged(w, hooks))).rejects.toBeInstanceOf(
        WriteConflictError,
      );
      expect(await w.present()).toEqual([0]);
      expect((await w.registry.get(SEG))!.status).toBe('active');
      expect(hooks.deletes[0]!.options?.ifVersion).toEqual(expect.any(String));
    });
  });

  describe('ordinary collection', () => {
    it('after the listing, before the re-proof: the new incarnation keeps its objects', async () => {
      const w = world();
      for (let i = 0; i < 3; i++) await w.seed([i]);
      const hooks: Hooks = { deletes: [], afterList: () => w.reborn(2) };
      await expect(gcOrphanGenerations(SEG, rigged(w, hooks), { keep: 0 })).rejects.toBeInstanceOf(
        WriteConflictError,
      );
      expect(await w.present()).toEqual([0, 1]);
    });

    it('after the re-proof, before the delete: the new incarnation keeps its objects', async () => {
      const w = world();
      for (let i = 0; i < 3; i++) await w.seed([i]);
      const hooks: Hooks = { deletes: [], afterReproof: () => w.reborn(2) };
      await expect(gcOrphanGenerations(SEG, rigged(w, hooks), { keep: 0 })).rejects.toBeInstanceOf(
        WriteConflictError,
      );
      expect(await w.present()).toEqual([0, 1]);
      expect(hooks.deletes[0]!.options?.ifVersion).toEqual(expect.any(String));
    });

    it('a pass nothing raced deletes every listed object it chose, each by its version', async () => {
      const w = world();
      for (let i = 0; i < 4; i++) await w.seed([i]);
      const hooks: Hooks = { deletes: [] };
      const deleted = await gcOrphanGenerations(SEG, rigged(w, hooks), { keep: 1 });
      expect(deleted.sort()).toEqual([0, 1]);
      expect(hooks.deletes.every((d) => typeof d.options?.ifVersion === 'string')).toBe(true);
      expect(await w.present()).toEqual([2, 3]);
    });
  });

  describe("an erasure's collection on an active row", () => {
    it('after the re-proof, before the delete: the new incarnation keeps its objects', async () => {
      const w = world();
      for (let i = 0; i < 3; i++) await w.seed([i]);
      // A row that names nothing, so the pass has nothing to spare and goes on to delete.
      const row = (await w.registry.get(SEG))!;
      await w.registry.compareAndSwap(SEG, row.token, { knownGens: undefined });
      const hooks: Hooks = { deletes: [], afterReproof: () => w.reborn(2) };
      await expect(
        collectBelowPointer(SEG, rigged(w, hooks), { keep: 0, skipKnown: true }),
      ).rejects.toBeInstanceOf(WriteConflictError);
      expect(await w.present()).toEqual([0, 1]);
      expect(hooks.deletes[0]!.options?.ifVersion).toEqual(expect.any(String));
    });
  });

  describe("an erasure's collection on an active row, after the listing", () => {
    it('before the re-proof: the new incarnation keeps its objects', async () => {
      const w = world();
      for (let i = 0; i < 3; i++) await w.seed([i]);
      const hooks: Hooks = {
        deletes: [],
        afterList: async () => {
          await w.reborn(2);
          // A row that names nothing, so the pass has nothing to spare and goes on to delete.
          const row = (await w.registry.get(SEG))!;
          await w.registry.compareAndSwap(SEG, row.token, { knownGens: undefined });
        },
      };
      await expect(
        collectBelowPointer(SEG, rigged(w, hooks), { keep: 0, skipKnown: true }),
      ).rejects.toBeInstanceOf(WriteConflictError);
      expect(await w.present()).toEqual([0, 1]);
      expect(hooks.deletes[0]!.options?.ifVersion).toEqual(expect.any(String));
    });
  });

  describe('a number the listing yields twice', () => {
    it('is held to the first version it carried, so a stale first entry refuses the delete and the object stays', async () => {
      const w = world();
      for (let i = 0; i < 3; i++) await w.seed([i]);
      const deletes: Hooks['deletes'] = [];
      const storage = new Proxy(w.storage, {
        get(target, prop, rx) {
          if (prop === 'list') {
            return async function* (ref: SegmentRef) {
              // A listing that spans a purge and a re-create: generation 0 as it was, then as it is stored.
              yield { generation: 0, version: 'stale' };
              yield* target.list(ref);
            };
          }
          if (prop === 'delete') {
            return (key: GenKey, options?: StorageDeleteOptions) => {
              deletes.push({ key, options });
              return target.delete(key, options);
            };
          }
          return Reflect.get(target, prop, rx) as unknown;
        },
      }) as IStorageDriver;
      await expect(
        gcOrphanGenerations(SEG, { storage, registry: w.registry }, { keep: 0 }),
      ).rejects.toBeInstanceOf(WriteConflictError);
      expect(await w.present()).toContain(0);
      expect(deletes.find((d) => d.key.generation === 0)?.options?.ifVersion).toBe('stale');
    });
  });

  describe("a load's collection", () => {
    /** A storage whose delete of `generation` finds another object stored under that number first. */
    function replacingOnDelete(
      w: ReturnType<typeof world>,
      generation: number,
      hit: { replaced: boolean } = { replaced: false },
    ): IStorageDriver {
      let done = false;
      return new Proxy(w.storage, {
        get(target, prop, rx) {
          if (prop !== 'delete') return Reflect.get(target, prop, rx) as unknown;
          return async (key: GenKey, options?: StorageDeleteOptions) => {
            if (!done && key.generation === generation) {
              done = true;
              hit.replaced = true;
              const stored = { ...key };
              await target.delete(stored);
              await bulkLoadCrbmGeneration(target, key, [77]);
            }
            return target.delete(key, options);
          };
        },
      }) as IStorageDriver;
    }

    const depsOf = (w: ReturnType<typeof world>, storage: IStorageDriver = w.storage) => ({
      storage,
      registry: w.registry,
      entropy: testEntropy,
      codec: storeCodec,
    });

    it('by the periodic listing meets a replaced object: the load still resolves and the object stays', async () => {
      const w = world();
      // Sixteen loads, so the next load's number is a multiple of the listing cadence.
      for (let g = 0; g < 16; g++) {
        await loadSegment(
          SEG,
          Array.from({ length: g + 1 }, (_, i) => i),
          depsOf(w),
          {},
        );
      }
      const storage = replacingOnDelete(w, 14);
      const r = await loadSegment(
        SEG,
        Array.from({ length: 17 }, (_, i) => i),
        depsOf(w, storage),
        {},
      );
      expect(r).toMatchObject({ generation: 16, published: true });
      expect(await w.present()).toContain(14);
      expect(await w.storage.getRange({ ...SEG, generation: 14 }, 0, 1)).toHaveLength(1);
    });

    it('with no ledger to go by, reconciles by a listing, meets a replaced object, and still resolves', async () => {
      const w = world();
      // An object no row names, below the pointer: the reconciling pass collects it.
      await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 0 }, [9]);
      for (let i = 0; i < 3; i++) await w.seed([i]);
      const hit = { replaced: false };
      const storage = replacingOnDelete(w, 0, hit);
      const deleted = await collectAfterLoad(SEG, depsOf(w, storage), {
        generation: 3,
        keep: 1,
        byName: false,
        kept: undefined,
        previous: 2,
      });
      expect(hit.replaced).toBe(true);
      expect(deleted).toEqual([]);
      expect(await w.present()).toContain(0);
      expect(await w.storage.getRange({ ...SEG, generation: 0 }, 0, 1)).toHaveLength(1);
    });

    it('by the reconciling listing meets a replaced object: the load still resolves and the object stays', async () => {
      const w = world();
      for (let g = 0; g < 3; g++) {
        await loadSegment(
          SEG,
          Array.from({ length: g + 1 }, (_, i) => i),
          depsOf(w),
          {},
        );
      }
      // A crashed load's object above the pointer: the next load lists, numbers past it, and its collection is by a listing.
      await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 3 }, [7]);
      const storage = replacingOnDelete(w, 3);
      const r = await loadSegment(SEG, [1, 2, 3, 4, 5], depsOf(w, storage), {});
      expect(r).toMatchObject({ generation: 4, published: true });
      expect(await w.present()).toContain(3);
    });
  });

  describe('a delete that meets another object under its number', () => {
    // Only the object under the number changed; the row is the one the pass read. The new object is not the pass's to
    // delete: it stays, and the pass stops on the lost race, as it stops when the row changed.
    const replaceTwo = (w: ReturnType<typeof world>): Hooks => ({
      deletes: [],
      beforeDelete: async () => {
        // Number 2's object is replaced by another, as a delete and a write-once put under the same key would.
        await w.storage.delete({ ...SEG, generation: 2 });
        await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 2 }, [77]);
      },
    });

    it('is thrown as WriteConflictError by a pass that is not quiet, and the new object stays', async () => {
      const w = world();
      for (let i = 0; i < 4; i++) await w.seed([i]);
      await expect(
        gcOrphanGenerations(SEG, rigged(w, replaceTwo(w)), { keep: 0 }),
      ).rejects.toBeInstanceOf(WriteConflictError);
      expect(await w.present()).toEqual([0, 1, 2, 3]);
      expect(await w.storage.getRange({ ...SEG, generation: 2 }, 0, 1)).toHaveLength(1);
    });

    it('stops a quiet pass (a load that already published) without failing it', async () => {
      const w = world();
      for (let i = 0; i < 4; i++) await w.seed([i]);
      const result = await listingPass(SEG, rigged(w, replaceTwo(w)), { keep: 0, quiet: true });
      expect(result.deleted).toEqual([]);
      expect(await w.present()).toEqual([0, 1, 2, 3]);
    });
  });
});
