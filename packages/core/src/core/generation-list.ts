/**
 * The generations a segment's bucket holds.
 */
import type { IStorageDriver, SegmentRef } from './ports';
import { ascending } from './order';

/** What one listing of a segment found: each generation once, in ascending order, and the versions it reported. */
interface GenerationListing {
  readonly generations: number[];
  /** The version the listing reported for a generation, where the driver reports one. */
  readonly versions: ReadonlyMap<number, string>;
}

/**
 * {@link generationsOf}, with the version each object had when it was listed. A loop that deletes what it listed
 * takes the versions here, from the listing itself and before anything else it reads, and passes them to its deletes.
 * A number the listing yields twice keeps the first version it saw: a delete of the other object is refused as a lost
 * race, which is the safe side.
 */
export async function listWithVersions(
  storage: IStorageDriver,
  ref: SegmentRef,
): Promise<GenerationListing> {
  const versions = new Map<number, string>();
  const present = new Set<number>();
  for await (const key of storage.list(ref)) {
    // A number whose first listed entry carries no version is deleted with none: only a driver that breaks the port's
    // rule (every entry carries a version when deletes are conditional) produces it.
    if (!present.has(key.generation) && key.version !== undefined) {
      versions.set(key.generation, key.version);
    }
    present.add(key.generation);
  }
  return { generations: [...present].sort(ascending), versions };
}

/**
 * The generations the bucket holds for `ref`, from one listing, each once and in ascending order. A listing that spans
 * a purge and a re-create can yield one number twice (the objects are re-created under the numbers just swept), so the
 * duplicates are dropped here rather than counted by each caller. A caller that stops at the first object it wants
 * reads the listing itself.
 */
export async function generationsOf(storage: IStorageDriver, ref: SegmentRef): Promise<number[]> {
  return (await listWithVersions(storage, ref)).generations;
}
