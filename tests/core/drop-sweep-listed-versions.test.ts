import { dropSegment } from '@cloudbitmaps/core';
import type { SegmentRef } from '@/index';
import type { GenKey, IStorageDriver, StorageDeleteOptions } from '@cloudbitmaps/core/driver-kit';
import { loadedStore } from '../helpers/loaded';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';

/**
 * `dropSegment`'s sweep holds each delete to the version its listing reported (invariant 2).
 *
 * The sweep lists the segment under a tombstone and deletes every object it names. A number can be taken again once
 * its object is deleted, so if the name is purged and created again between the listing and a delete, the object under
 * the number is a new one. On a storage driver that applies a delete's condition, that delete is refused and the new
 * object stays, as any other failed delete of the sweep leaves its object.
 */

const SEG: SegmentRef = { namespace: 'ns', segment: 's' };
const CONFIRM = { confirmSegment: SEG.segment };

describe('dropSegment sweep: a delete is held to the listed version (invariant 2)', () => {
  it('leaves an object stored under a listed number after the listing, and reports it remaining', async () => {
    const w = await loadedStore({}, { retry: false });
    await w.load(SEG, [1, 2, 3]);
    const deletes: Array<{ key: GenKey; options: StorageDeleteOptions | undefined }> = [];
    let replaced = false;
    const storage = new Proxy(w.storage, {
      get(target, prop, rx) {
        if (prop === 'list') {
          return async function* (ref: SegmentRef) {
            yield* target.list(ref);
            if (!replaced) {
              replaced = true;
              // The number is taken again: the listed object goes and another is stored under the same key.
              await target.delete({ ...SEG, generation: 0 });
              await bulkLoadCrbmGeneration(target, { ...SEG, generation: 0 }, [500], {});
            }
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

    const result = await dropSegment(SEG, { storage, registry: w.registry }, CONFIRM);

    expect(result.dropped).toBe(true);
    expect(result.generationsDeleted).toEqual([]);
    expect(result.generationsRemaining).toEqual([0]);
    expect(deletes.every((d) => typeof d.options?.ifVersion === 'string')).toBe(true);
    const kept: number[] = [];
    for await (const k of w.storage.list(SEG)) kept.push(k.generation);
    expect(kept).toEqual([0]);
  });

  it('a sweep nothing raced deletes every listed object, each by its version', async () => {
    const w = await loadedStore({}, { retry: false });
    await w.load(SEG, [1, 2, 3]);
    await w.load(SEG, [1, 2, 3, 4]);
    const deletes: Array<{ key: GenKey; options: StorageDeleteOptions | undefined }> = [];
    const storage = new Proxy(w.storage, {
      get(target, prop, rx) {
        if (prop !== 'delete') return Reflect.get(target, prop, rx) as unknown;
        return (key: GenKey, options?: StorageDeleteOptions) => {
          deletes.push({ key, options });
          return target.delete(key, options);
        };
      },
    }) as IStorageDriver;

    const result = await dropSegment(SEG, { storage, registry: w.registry }, CONFIRM);

    expect(result.generationsDeleted.length).toBeGreaterThan(0);
    expect(result.generationsRemaining).toEqual([]);
    expect(deletes.every((d) => typeof d.options?.ifVersion === 'string')).toBe(true);
  });
});
