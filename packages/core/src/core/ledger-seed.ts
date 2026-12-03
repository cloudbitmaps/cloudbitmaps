/**
 * A ledger's first window. A row with no usable ledger does not say which generations below its pointer are kept, and a
 * ledger once written cannot say "not known": a publish that wrote the new generation alone would be read by the next
 * one as a complete, empty window, and its collection would delete what a count by `keep` keeps. So a publish that
 * makes a generation current over such a row seeds the ledger from the bucket with the window that count keeps: the
 * generation the row named as current first, when it is there, then the newest by number within 1,024 of what the row
 * names ({@link keptWindow}), each
 * with the footer checksum its object stores, and the new generation last. The publish then collects by that count,
 * which keeps the seed, and a walked object past the margin the seed left out when it is short of `keep`.
 *
 * It seeds at a ledger's birth only: the first publish over a pointed row with no usable ledger, whatever `keep` (a
 * written ledger cannot be "not known"); and a publish with a
 * small `keep` over a ledger that names more than {@link MAX_KEPT_GENERATIONS} generations below the pointer that no live
 * lease holds (carried through publishes with a larger `keep`, so not a window a small `keep` extends). Every other
 * publish takes its window from the ledger ({@link nextKnown}). A generation a live lease holds, that is listed below the
 * new one, is seeded beside the window, so it stays a rollback target as it does when the ledger carries it.
 */
import { mapWithConcurrency } from './concurrency';
import { generationsOf } from './generation-list';
import { ascending } from './order';
import { footerIdentityUnder } from './crbm-open';
import { fingerprintParts, sameIdentity } from './crbm/fingerprint';
import { isOldEncryptedFormat } from './crbm/version';
import { isIntegrityError, isNotFoundError } from './errors';
import { KNOWN_SPAN, keptWindow, usableKnownGens } from './known-generations';
import { type ReadRetry, retryRead } from './retry';
import type { IStorageDriver, KnownGeneration, RegistryRecord, SegmentRef } from './ports';

/** The most leased generations a seed names beside its window: the most live leases this build writes. */
const SEED_LEASED = 64;

/**
 * Whether a publish over `row` seeds its ledger: only at a birth, over an active row that has a pointer and no usable
 * ledger. A usable ledger is never seeded again, however wide it is.
 */
export function wantsSeed(row: RegistryRecord | null): boolean {
  // An incarnation's first publish: no row, or a row with no pointer.
  // Nothing below an incarnation's first publish was made current by it, so a seed could only name objects no load of it
  // published, which a rollback would take for published ones: its ledger is the new generation alone.
  if (row === null || row.currentGen === null) return false;
  if (row.status !== 'active') return false;
  return usableKnownGens(row) === undefined;
}

/** How many footer reads a seed has in flight at once. */
const SEED_READS = 8;

/**
 * The entries a seed names: the listed generations below the new one that a live lease holds and the window does not
 * keep, then the window oldest first by number with the generation the row named as current last. `listed` is the
 * listing the load's numbering made, when it made one (without its strays, see `generation-floor.ts`); otherwise the
 * bucket is listed once, and a number above the new generation is no candidate for the window. Every entry's checksum is
 * read from its object's footer (a 104-byte read, under the store's read retry, {@link SEED_READS} at a time), the
 * superseded generation's too: when a clear summary describes it with another checksum, the row and the bucket
 * disagree about that number and it is left out. A generation gone from the bucket, or whose footer fails its own
 * checks, is left out; any other failed read throws, before anything is published.
 */
export async function readSeed(
  storage: IStorageDriver,
  ref: SegmentRef,
  row: RegistryRecord | null,
  generation: number,
  keep: number,
  listed: readonly number[] | undefined,
  leased: ReadonlySet<number>,
  readRetry?: ReadRetry,
): Promise<KnownGeneration[]> {
  const present = listed ?? (await retryRead(() => generationsOf(storage, ref), readRetry));
  const superseded = row?.currentGen ?? undefined;
  const below = present.filter((g) => g < generation);
  const { kept } = keptWindow(below, superseded, Math.min(keep, KNOWN_SPAN));
  const inWindow = new Set(kept);
  // A generation a live lease holds is named wherever it is numbered, above the new generation too.
  const leasedOnly = present
    .filter((g) => g !== generation && leased.has(g) && !inWindow.has(g))
    .sort(ascending)
    .slice(-SEED_LEASED);
  const order = [
    ...leasedOnly,
    ...kept.filter((g) => g !== superseded),
    ...kept.filter((g) => g === superseded),
  ];
  const summary = row?.summary;
  const described =
    summary !== undefined && 'fingerprint' in summary
      ? { generation: summary.generation, parts: fingerprintParts(summary.fingerprint) }
      : undefined;
  // A footer of the other posture than the row's is no entry of its ledger: a registry refuses an entry that carries a
  // write id on a cleartext row, or that has none on an encrypted one, so recording it would fail the publish.
  const keyed = (row?.wrappedDeks?.length ?? 0) > 0;
  const read = await mapWithConcurrency(order, SEED_READS, async (g) => {
    try {
      const identity = await retryRead(
        () => footerIdentityUnder(storage, { ...ref, generation: g }),
        readRetry,
      );
      if (
        g === superseded &&
        described?.generation === g &&
        (described.parts === undefined || !sameIdentity(described.parts, identity))
      ) {
        return undefined;
      }
      if ((identity.writeId !== undefined) !== keyed) return undefined;
      return { generation: g, ...identity };
    } catch (err) {
      if (isOldEncryptedFormat(err)) return undefined;
      if (!isNotFoundError(err) && !isIntegrityError(err)) throw err;
      return undefined;
    }
  });
  return read.filter((e): e is KnownGeneration => e !== undefined);
}
