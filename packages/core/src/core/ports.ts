/**
 * Storage-driver contracts the engine depends on.
 *
 * Two tiers and one pointer. **Storage** is immutable object storage holding `.crbm` generations (`IStorageDriver`,
 * read by the engine through the per-chunk `StorageChunkSource` view the `.crbm` reader implements); the
 * **registry** is the authoritative per-segment record — which generation is current, the wrapped DEKs, the
 * governance metadata — under optimistic concurrency (`IRegistryDriver`). Drivers move opaque bytes and OCC
 * tokens; they never understand roaring or the `.crbm` layout.
 */

import { UnsupportedError, ValidationError } from './errors';
import type { BlobSink } from './blob';
import type { WrappedDek } from './crypto';
import type { IMetricsSink } from './metrics';

/**
 * Opaque optimistic-concurrency token — unique per write with overwhelming probability, since it carries random parts
 * (see {@link RegistryRecord.token}), and compared by equality only.
 */
export type Token = string;

/**
 * The address of one segment: a `namespace` and a `segment` name, both any non-empty string of at most 256
 * characters once encoded for storage. Omitting the namespace addresses a different segment from one that names it.
 *
 * **A namespace starting with `cbm.due.` is reserved**, and every call of the store, and of the free functions
 * behind it, that takes a ref or a `namespace` option throws `ValidationError` for one. The library keeps the due
 * index there (one pointer row per expiring segment), and every fleet-wide scan skips those rows as bookkeeping, so a
 * segment in such a namespace would be invisible to an erasure, a consistency check, an export and a retention sweep.
 * A driver takes the prefix, since the due index's own rows go through it. Only that exact prefix is reserved:
 * `cbm.dueX` and `cbmdue.eu` are ordinary namespaces, and a segment name is never restricted.
 *
 * **A key other than `segment` and `namespace` throws `ValidationError`**, in every call of the store and of the free
 * functions behind it that takes a ref, and at a driver port (which also takes a `generation`, a `chunkKey` and a
 * registry row's own fields): a misspelt `namespace` would otherwise address the segment of that name in the default
 * namespace. A `segments()` row is the one exception at the store: its `currentGen` and `status` are taken and read for
 * nothing. A segment handle, a registry row from `registry.get()` or `list()` (a driver port takes one, a store call does
 * not), and a result row such as a consistency issue, a ledger entry, an export manifest entry or an audit event, is not
 * a ref at the store: pass `{ segment, namespace }`.
 */
export interface SegmentRef {
  /** The segment's namespace, or `undefined` for the default one. */
  readonly namespace?: string;
  /** The segment's name. */
  readonly segment: string;
}

/** One chunk of a segment: the segment, and the chunk's key. */
export interface ChunkRef extends SegmentRef {
  /** The chunk's key: an integer from 0 to 65,535, the high 16 bits of the ids the chunk holds. */
  readonly chunkKey: number;
}

/** Identifies one immutable `.crbm` object — a single generation of a segment. */
export interface GenKey extends SegmentRef {
  /** The generation number of the object. */
  readonly generation: number;
}

/**
 * A segment's on-disk footprint — the current generation's Storage object bytes, read cheaply from the `.crbm`
 * footer/index (no payload reads). It is the `sizeBytes` a segment's `stat()` reports, and what bounds the bytes a combine
 * holds for an operand's stream.
 */
export interface SegmentSize {
  /** The size of the current generation's object, in bytes. */
  readonly sizeBytes: number;
}

/**
 * One chunk of a {@link StorageChunkSource.getChunks} stream: the key asked for, its bytes (`null` where the generation
 * holds none), and the version of the generation the bytes were read from, or `null` when the segment has no
 * generation. The version is what {@link StorageChunkSource.currentVersion} reports for that generation, so a caller
 * can key what it keeps by the generation the bytes came from rather than the one it resolved earlier.
 */
export interface ChunkRead {
  /** The chunk key that was asked for. */
  readonly key: number;
  /** The chunk's bytes, or `null` where the generation holds none. */
  readonly bytes: Uint8Array | null;
  /** The version of the generation the bytes were read from, or `null` when the segment has no generation. */
  readonly version: string | null;
}

/** Options of {@link StorageChunkSource.getChunks}. */
export interface ReadChunksOptions {
  /**
   * Runs one storage request, and may run it again if it fails. A source passes each request it makes through
   * this, so a caller that retries transient faults repeats the one request that failed, not the ones that landed.
   * Absent, each request runs once.
   */
  readonly retry?: <T>(request: () => Promise<T>) => Promise<T>;
  /**
   * How many range requests the stream holds ahead of its consumer, in flight or landed and not yet taken: a positive
   * integer, 32 by default. It bounds the requests in flight, and the memory the stream holds, at this many times the
   * largest range (1 MiB, 1 MiB + 28 B for one encrypted chunk).
   */
  readonly concurrency?: number;
  /**
   * Open the window 1, 2, 4 … ranges wide up to `concurrency` instead of at full width, so a reader that stops early
   * has asked for little; a number starts it that wide instead of at 1 (a positive integer), and it doubles from there.
   */
  readonly ramp?: boolean | number;
  /**
   * Called once for every range request the stream sends, when it settles: a request the consumer took, one that was
   * still in flight when the consumer stopped, and one that failed. `bytes` is what the request moved, the gaps between
   * the chunks it carried included (0 when it failed), and `ms` how long it took, retries included (0 when the source
   * has no clock). It is how a caller counts what it is billed for, since several chunks can share a request and
   * a stopped stream leaves some in flight. A throw from it is ignored.
   */
  readonly onRequest?: (request: { readonly bytes: number; readonly ms: number }) => void;
}

/** Per-chunk read view of the immutable Storage tier (implemented by the `.crbm` reader). */
export interface StorageChunkSource {
  /** Read-only bytes for the chunk, or `null` if absent. Callers must not mutate the buffer. */
  getChunk(ref: ChunkRef): Promise<Uint8Array | null>;
  /** The chunk keys the segment's current generation holds, or an empty list when it has none. */
  listChunkKeys(ref: SegmentRef): Promise<number[]>;
  /**
   * Optional: several chunks of one segment as a stream, read **from one generation** with fewer storage requests than
   * one per chunk where the chunks sit near each other in the object. `keys` are chunk keys in ascending order (a key
   * may repeat; any other order is a `ValidationError`). The stream yields one {@link ChunkRead} per position of
   * `keys`, in that order, as the requests that carry them land; a key the generation does not hold yields `null`
   * bytes, as {@link StorageChunkSource.getChunk} answers. Each chunk is checked as a read of it alone is.
   *
   * **Nothing is resolved or read until the first chunk is asked for**, and the source holds at most
   * {@link ReadChunksOptions.concurrency} ranges at a time (in flight, or landed and not yet taken), however many keys
   * there are: a consumer that is slow holds the stream back, and one that stops early (`break`, or `return()`) stops
   * the reads, so the requests it had already started (at most that many) finish and are dropped, and are not retried.
   * A stream that fails raises at once and sends nothing further, and the requests it left in flight finish in the
   * background and never raise. A plain chunk may be a view into a buffer of up to 1 MiB that it shares with its
   * neighbours (and the same view at two positions for a key asked twice), so do not write to it, and copy a chunk to
   * keep it.
   *
   * One stream reads one generation. If that generation is swept, or its object replaced, while the stream runs, a
   * source may re-resolve the segment and continue with the keys not yet yielded from the generation that is current
   * then; each chunk says which version it came from, and each is whole and verified either way. Before it does, it
   * waits for the requests the failed stream left in flight, so a heal never opens a second window beside them: a
   * request that never answers delays a heal, as it would hang a read of one chunk, until the driver's read timeout (if
   * it has one) ends it, and never delays an error. A source that reads a pinned generation never heals.
   *
   * A source that cannot read a range of an object omits this, and a caller reads chunk by chunk; the `.crbm`
   * source, which is what the stores the library ships read through, implements it.
   */
  getChunks?(
    ref: SegmentRef,
    keys: readonly number[],
    options?: ReadChunksOptions,
  ): AsyncIterable<ChunkRead>;
  /**
   * Optional: the current generation's size, cheaply (from the already-parsed `.crbm` index — no payload reads), or
   * `null` if the segment has no Storage generation.
   */
  sizeOf?(ref: SegmentRef): Promise<SegmentSize | null>;
  /**
   * Optional: the current generation's **per-chunk cardinality** (`chunkKey → count`), read from the
   * already-parsed `.crbm` index with **no payload reads**, or `null` if the segment has no Storage generation.
   * Powers the free `count()` of a source with no {@link StorageChunkSource.summary} — the engine sums the index
   * instead of fetching a single chunk. A source with no
   * index (e.g. the in-memory source) omits this, and `count()` falls back to fetching every chunk. A count of a
   * combine also asks for it, and takes its keys to be the ones `listChunkKeys` names for the same generation (an emptied
   * chunk is named by both or by neither), listing again when they differ and refusing a source that keeps disagreeing.
   */
  cardinalities?(ref: SegmentRef): Promise<ReadonlyMap<number, number> | null>;
  /**
   * Optional: the current generation's number, id count and metadata, or `null` if the segment has no Storage
   * generation. The `.crbm` source answers from the registry row's summary when it can use it, which is one
   * registry read and no read of the object, and from the opened generation when it cannot. A source with no
   * summary omits this, and `count()` keeps its other paths.
   */
  summary?(ref: SegmentRef): Promise<GenerationSummary | null>;
  /**
   * Optional: what {@link summary} answers, with the size of the generation's object, both from **one** resolution of
   * the segment, so the size is the size of the generation described; `null` if the segment has no Storage
   * generation. The `.crbm` source answers from the registry row's summary when it can use it, whose fingerprint
   * carries the object's size: one registry read and no read of the object. When it cannot, it opens the generation
   * (one tail read of the object when it is not open already, and a range read for an index longer than the tail) and
   * answers from its footer and index, with no payload read. For a source that omits it, `stat()` asks
   * {@link summary} and {@link sizeOf}, two resolutions that can straddle a publish, and reports no size when
   * there is no `sizeOf` either.
   */
  stat?(ref: SegmentRef): Promise<(GenerationSummary & SegmentSize) | null>;
  /**
   * Optional: the segment's **current generation number** as this source resolves it right now (registry
   * `currentGen`, or the highest storage generation), or `null` if the segment has no Storage generation. The engine
   * keys its chunk cache by this so a generation bump (a load's publish) is observed — a new generation
   * misses the cache instead of serving a stale decoded chunk, and an erased id can't resurrect from a cached
   * superseded chunk. Cheap: served from the source's own (short-TTL-refreshed) snapshot, **not** a fresh
   * backend read per call. A source that only ever serves one immutable generation may omit this — the engine
   * then keys the cache without a generation.
   */
  currentGeneration?(ref: SegmentRef): Promise<number | null>;
  /**
   * Optional: forget everything this source has derived from `ref` — its resolved snapshot, its open reader,
   * and any key material that reader captured — so the next read resolves from the registry again.
   *
   * The TTL refresh and the generation-keyed chunk cache are both built for **a publish that advances
   * `currentGen`**. Neither covers an event that *destroys* what the cache was derived from: an erasure that
   * deletes the generation holding the bit, a `dropSegment`, a crypto-shred, a retirement. After one of those
   * a source that had already resolved the segment keeps answering from memory — with no backend read at all,
   * so no storage-side control can close the window — until its TTL lapses, and with no bound at all if it has
   * no registry, no clock or `cache.genTtlMs: 0`.
   *
   * Callers that destroy or retire a segment must call this. It is synchronous and best-effort: dropping
   * memoized state cannot fail, and a source that memoizes nothing may omit the method entirely.
   */
  invalidate?(ref: SegmentRef): void;
  /**
   * Optional: does this segment **exist as a registered name**, as distinct from resolving to no generation?
   *
   * `currentGeneration` collapses two very different states into `null`: a name nobody ever created, and a
   * segment that exists and is legitimately empty. For a *read* that distinction does not matter — both answer
   * empty. For an **operand of a combine** it is the difference between a suppression list with nobody on it
   * yet and a suppression list you misspelled, and those must not look alike: the first correctly suppresses
   * nothing, the second silently suppresses nothing while you believe it is working.
   *
   * Consulted **only** when an operand resolved to no chunks at all, so a normal combine never calls it.
   */
  exists?(ref: SegmentRef): Promise<boolean>;
  /**
   * Optional: an opaque token identifying **which bytes** a read of this segment will see right now —
   * the generation *and* the incarnation of the name it belongs to.
   *
   * {@link StorageChunkSource.currentGeneration} is not enough to key a decoded-chunk cache, and the gap is not
   * theoretical: a load numbers its generation from the row's pointer and what is in the bucket, so the number
   * **restarts at 0** once a registry row is purged and the bucket emptied. A retired, re-created name therefore
   * serves different data at the same `currentGen`, and a cache keyed on `(segment, chunk, generation)` hands back
   * the previous incarnation's ids — an erased id reappearing, with no read to intercept.
   *
   * Note that putting the incarnation in the *object key* would not fix this: the new incarnation still starts
   * at generation 0, so the cache key collides either way. The identity has to reach the cache.
   *
   * Within one incarnation a number can be taken again once its object is deleted, so two objects must never share
   * a version either, however long after its pointer read a source opens the object: the `.crbm` source's version
   * ends with the fingerprint of the object it opened.
   *
   * Returns `null` when the segment resolves to no generation. A source that only ever serves one immutable
   * generation may omit this, and the engine falls back to the generation alone.
   */
  currentVersion?(ref: SegmentRef): Promise<string | null>;
}

/**
 * What a source that reads pinned generations also offers the engine, apart from {@link StorageChunkSource}: a lookup of
 * the object a pin holds. Not part of the port a source implements; the engine asks for it when it is there.
 */
export interface HeldObjectLookup {
  /**
   * Resolves when the segment is not pinned here, or when the object its pin holds is still under its key; rejects with
   * the pin's `NotFoundError` when it is gone or is another object, and with the fault itself when the footer cannot be
   * read or is not a generation object's (a transient fault is for the caller's retries). One footer read for a pinned
   * segment, none for any other.
   */
  verifyPinned(ref: SegmentRef): Promise<void>;
}

/** Capabilities a Storage driver advertises; validated at wiring time, fail-fast. */
export interface StorageCaps {
  /** REQUIRED — the format relies on byte-range reads. */
  readonly rangeRead: true;
  /** Largest single object the backend accepts (informs single-object-vs-shard — future). */
  readonly maxObjectBytes: number;
  /** Optional: enables the pure-object `LATEST`-pointer registry variant (S3 conditional put). */
  readonly conditionalPut?: boolean;
  /**
   * Optional: `true` when `delete` applies {@link StorageDeleteOptions.ifVersion}. The driver then removes an object
   * only while it is still the one that version names, by a check the backend applies in the same step as the removal
   * (a precondition on the request, or a check and a removal with nothing between them), refuses another object under
   * the key with {@link WriteConflictError}, and reports a `version` on every {@link IStorageDriver.getTail} of an
   * object. `false` or absent: `delete` ignores `ifVersion` and removes whatever is under the key, and a caller that
   * decided to delete one object can remove another stored under the key since.
   *
   * A driver that learns this from its client may report `false` until its first delete given `ifVersion`; what the
   * delete does is what it states. The S3 driver does: it reads where the client sends its requests, and whether the
   * SDK sends the header, on its first such delete, and reports `false` for good when that cannot be found out.
   */
  readonly conditionalDelete?: boolean;
}

/** What {@link IStorageDriver.getTail} read. */
export interface TailRead {
  /** The last `min(maxBytes, size)` bytes of the object. */
  readonly bytes: Uint8Array;
  /** The object's true total size, not the number of bytes returned. */
  readonly size: number;
  /**
   * Optional: which object the read saw, as the backend names it (an S3 or Azure Blob ETag, a GCS object generation),
   * taken from the response that carried `bytes`, or from the metadata read when no bytes were asked for. Opaque, and
   * compared by equality only, by the driver that reported it. It names the object, not the key: two objects stored
   * one after the other under one key carry different versions, except where the backend's version is computed from
   * the bytes (an S3 ETag of an object stored without SSE-KMS or SSE-C is), where two objects with the same bytes, each
   * stored whole in one request, or each in parts of the same sizes, share one. A driver that reports
   * `conditionalDelete: true` reports it on every read; another may omit it.
   */
  readonly version?: string;
}

/** Options of {@link IStorageDriver.delete}. */
export interface StorageDeleteOptions {
  /**
   * Delete the object only while it is the one this version names: the `version` a {@link IStorageDriver.getTail} of
   * it reported. Pass the one read when the decision to delete was made, never one read after it, or the condition
   * names whatever is under the key by then. Applied only by a driver that reports
   * {@link StorageCaps.conditionalDelete}; ignored by any other, and absent, the delete is unconditional.
   */
  readonly ifVersion?: string;
}

/**
 * Immutable object storage for `.crbm` generations. A "dumb byte mover": it
 * understands neither roaring nor the `.crbm` layout, only opaque bytes addressed by a {@link GenKey}.
 * The core never reuses a key, so puts are write-once.
 *
 * **What a driver must do** — callers rely on each of these, and the storage conformance suite holds every
 * shipped driver to them:
 *
 * - **`putImmutable` is write-once and reports a collision as {@link WriteConflictError}.** It never overwrites a
 *   stored object, two concurrent writes of one key included: exactly one lands. `load` reads that error as a lost
 *   race for the generation number (`superseded`), so a driver that threw anything else for an existing key would
 *   surface as a failed load. A write whose writer fails stores nothing, and the key can be written after.
 * - **Keys keep every name apart.** One segment in two namespaces, two names an encoding could fold into one (`a/b`
 *   and `a_b`), and a name that extends another (`s` and `s.1`) are separate objects, each listed and deleted alone;
 *   generations are listed and deleted by number, never by a prefix of one.
 * - **A bucket or container that does not exist is not a missing object**: it fails with an error that is neither
 *   {@link NotFoundError}, which would read as an empty segment, nor a {@link TransientError}, which a retry cannot fix.
 * - **A missing object makes `getRange` and `getTail` throw {@link NotFoundError}** — never an empty or short
 *   result. Heal-forward (a read whose generation a sweep collected re-resolves), the erasure's holder probe and
 *   its verify of the rewrite, and a pin's replaced-object check all branch on that one error. (A zero-length
 *   `getRange` may answer empty without reaching the backend, so it proves neither that the object exists nor
 *   that the offset lies inside it: the cloud drivers answer it empty, the memory and local-filesystem drivers
 *   throw for a missing object or an offset past the end.)
 * - **A deleted object is missing to the next read**: once `delete(key)` has resolved, `getTail` and a non-empty `getRange`
 *   of that key throw {@link NotFoundError} (a zero-length `getRange` is the exemption above), with no stale answer from a
 *   cache or a replica. A rollback reads its target's footer once
 *   after moving the pointer, in place of listing the bucket, and takes a read that succeeds as proof that the object is
 *   there.
 * - **An out-of-range read throws {@link ValidationError}**: a range that runs past the end of the object, or a
 *   negative or non-integer offset or length. Never a clamped, short or adjacent read. A pin whose object
 *   was purged and loaded again as a smaller one asks for a range past its end, and this error is what sends it
 *   to check that the object is still the one it pinned.
 * - **`getTail` reports the object's true total size**, not the number of bytes it returned, and, where the driver has
 *   one, the object's `version` ({@link TailRead.version}) from the same response as the bytes. Its length is a safe
 *   integer, zero or less for an empty tail; any other length throws {@link ValidationError} before anything is read.
 * - **`delete` is idempotent.** Deleting an absent key is a no-op, not an error: collection passes race each
 *   other and retry. That holds with `ifVersion` too: an absent object is a no-op whatever version is given.
 * - **`delete` with `ifVersion` does what {@link StorageCaps.conditionalDelete} says.** A driver that reports `true`
 *   removes the object only while it is the one the version names, by a check the backend applies in the same step as
 *   the removal (S3 `If-Match`, GCS `ifGenerationMatch`, Azure Blob `ifMatch`; in memory, the check and the removal with
 *   no await between them), and for another object under the key throws {@link WriteConflictError} and leaves it. A
 *   check made by reading the object first and deleting after is not one step, and does not qualify. Where the service
 *   answers a failed precondition for a key with no object, the driver looks again before it reports a conflict, so an
 *   absent object stays a no-op. A driver that reports `false`, or omits it, ignores `ifVersion` and deletes whatever is
 *   under the key. A number can be taken again once its object is deleted, so this is what keeps a delete decided from
 *   one read, and delayed, from removing an object stored under the number since: the erasure's delete of a holder
 *   above the pointer passes the version it read when it searched that object, and a refused load's delete of an
 *   object whose footer, read once, matched what it wrote passes the version of that read.
 * - **A driver that wraps another forwards `ifVersion` and the `version` of a tail read, or reports
 *   `conditionalDelete: false`.** A wrapper that hands `delete` the key alone, and reports the inner driver's
 *   capability, makes every conditional delete through it unconditional without a word.
 * - **A conditional delete may be sent again**, by the backend client's retry, after a lost response: a copy that meets
 *   its own landed delete finds the object absent, which is its success, and one that meets an object stored since is
 *   refused. It can remove nothing the first copy could not.
 * - **`list` reports each object's `version` when `conditionalDelete` is `true`.** The string is the one `getTail` of
 *   the same object reports, read from the listing itself, so it costs no request. The collection loops list a
 *   segment, re-prove its row, and delete by number; they capture the versions with the listing, before the re-proof,
 *   and pass each to its delete. A driver that reports `conditionalDelete: true` and lists without a `version`
 *   leaves those deletes unconditional, so the conformance suite fails it. A wrapper forwards the entry as it came.
 * - **`list` is strongly consistent, read-after-delete.** Once `delete` has resolved, `list` no longer yields
 *   that generation, and once `putImmutable` has resolved it does. The erasure's re-check for a generation still
 *   holding the id, `dropSegment`'s `generationsRemaining`, the retention sweep's check that a tombstone's storage
 *   is gone, and rollback's post-move check prove a deletion or a presence by listing, so a listing that lags
 *   reports an erasure as incomplete or a stale object as gone.
 * - **`list` yields every generation, however many pages the service splits it into.** One that stops after its
 *   first page drops generations from every collection and every check above.
 * - **Never replay a conditional write without telling the replay apart.** A `putImmutable` that lands and then
 *   loses its response, sent again, finds its own object and would report a collision. Either send each write
 *   once, with the backend client's retry off for that request, or recognise your own write when the
 *   precondition fails by reading an id you stored with it back, and treat a match as success. The first is
 *   what the registry writes of every shipped driver do; the second is what the Azure Blob driver and the
 *   resumable GCS upload do, and what the S3 driver and the single-request GCS upload do when they send an object
 *   again after a throttle, which is the one replay a driver may make on purpose.
 * - **Raise a transient fault as {@link TransientError}** (throttling, a 5xx, a dropped connection), so the read
 *   retry can ride it out and a write's caller can tell it from a deterministic failure.
 */
export interface IStorageDriver {
  /** What this driver can do. Range reads and `maxObjectBytes` are required; the other capabilities are optional. */
  capabilities(): StorageCaps;
  /**
   * Stream a new immutable generation. The driver opens a destination, hands `write` a {@link BlobSink},
   * then atomically commits (and computes the content hash). Throws {@link WriteConflictError} if the key
   * already exists (write-once). Call `write` once: the object committed is the bytes that one call wrote, because
   * the caller records the write identity of that call's object (its footer) for every later proof; a driver that
   * runs `write` again after a failed attempt must commit only the last run's bytes.
   *
   * What a second run of `write` does depends on what is written. A load of ids, of a bitmap or of a combine's chunks
   * holds its chunks in memory, so each run writes the whole object again, under a write identity of its own, and the
   * load records the run that was committed. A write that streams its chunks, a load with `sorted: true` and an
   * erasure's rewrite, reads them once, so its second run throws {@link IntegrityError} before writing a byte: commit
   * nothing then, and the call throws that error, with the first run's error as its `cause`.
   */
  putImmutable(
    key: GenKey,
    write: (sink: BlobSink) => Promise<void>,
  ): Promise<{ size: number; sha256: string }>;
  /**
   * Range read; the caller bounds-checks. Out-of-range throws {@link ValidationError}, never a short/adjacent
   * read, and a missing object throws {@link NotFoundError}.
   */
  getRange(key: GenKey, offset: number, length: number): Promise<Uint8Array>;
  /**
   * Speculative tail read: the last `min(maxBytes, size)` bytes + the object's **true total size**, and its `version`
   * where the driver has one ({@link TailRead}). `maxBytes` must be a safe integer: zero or less answers an empty tail
   * with the size, and one past the size the whole object. Any other `maxBytes` (`NaN`, a fraction, a negative one
   * included, an infinity of either sign, a whole number past the safe range (2^53 or more, or -2^53 or less)) throws
   * {@link ValidationError} before anything is read. A missing object throws {@link NotFoundError}.
   */
  getTail(key: GenKey, maxBytes: number): Promise<TailRead>;
  /**
   * Idempotent: deleting an absent key is a no-op, not an error. With `options.ifVersion`, on a driver that reports
   * {@link StorageCaps.conditionalDelete}, the object is removed only while it is the one that version names, and
   * another object under the key is left and the delete throws {@link WriteConflictError}; any other driver ignores it.
   */
  delete(key: GenKey, options?: StorageDeleteOptions): Promise<void>;
  /**
   * Enumerate the generations present for a segment (orphan sweep / latest-gen resolution). Strongly
   * consistent, read-after-delete and read-after-put.
   *
   * Each entry carries the object's `version` where the driver has one: the string a {@link IStorageDriver.getTail} of
   * that object reports ({@link TailRead.version}), taken from the listing itself. A driver that reports
   * {@link StorageCaps.conditionalDelete} must fill it on every entry. A loop that lists and later deletes by number
   * holds the versions from its one listing and passes each as `ifVersion`, so a delete cannot remove an object
   * stored under the number since.
   */
  list(ref: SegmentRef): AsyncIterable<GenKey & { readonly version?: string }>;
}

/**
 * Lifecycle status of a segment. `active` is the steady state; `destroyed` is the tombstone left by a crypto-shred, a
 * cleartext destroy or a drop (the row is kept for audit but the segment is logically gone: no read resolves a
 * generation through it).
 */
export type RegistryStatus = 'active' | 'destroyed';

/**
 * Free-form, JSON-serializable governance metadata — a **plain object** (both registry boundaries reject `null`,
 * an array or a primitive, because a reader that tests `'key' in meta` would throw an untyped `TypeError`).
 *
 * `retention` has one **reserved key with defined semantics**: `expiresAt`, an absolute epoch-ms after which a
 * retention sweep may retire the segment — written by `setSegmentRetention`, parsed by `readRetentionPolicy`. Any
 * other key is yours (a legal hold, a note, an owner) and is preserved across policy writes. `residency` is still
 * shape-later: stored and round-tripped, no semantics attached.
 */
export type GovernanceMeta = Record<string, unknown>;

/**
 * A cached description of one generation, carried on the registry row: how many ids it holds, the metadata it was
 * loaded with, and the fingerprint of its object (its size and footer checksum). The generation's `.crbm` object stays
 * the truth; this is a copy, written by the same write that moves the pointer, and it names the generation it describes
 * so a copy left behind by a writer that did not carry it can never be taken for another generation's. The fingerprint
 * names the object too: a reader checks every object it opens for the row's generation against it, and refuses one
 * that is another object under that number.
 *
 * Two shapes. On a cleartext segment the values are in the clear. On an encrypted segment (a row with
 * `wrappedDeks`) they are sealed under a key derived from the segment's data key (the summary key), as the generation's
 * index is under its object's own key, so the row reveals
 * neither the count nor the metadata. A shipped registry refuses a write whose summary disagrees with the row's
 * keys. It still reads a stored row that disagrees, so that one such row cannot stop every listing: a reader must not
 * use that row's summary.
 */
export type RegistrySummary = ClearRegistrySummary | SealedRegistrySummary;

/**
 * A generation's metadata: string keys, string or finite-number values, no nesting, at most 1 KiB as canonical JSON.
 * The rules are in `core/metadata.ts`.
 */
export type GenerationMetadata = Readonly<Record<string, string | number>>;

/** What a generation is, as one read answers it: its number, its id count and the metadata it was written with. */
export interface GenerationSummary {
  /** The generation's number. */
  readonly generation: number;
  /** The number of ids the generation holds. */
  readonly cardinality: number;
  /** Absent when the generation has none. */
  readonly metadata?: GenerationMetadata;
}

/** {@link RegistrySummary} on a cleartext segment. */
export interface ClearRegistrySummary {
  /** The generation this describes. A non-negative safe integer. */
  readonly generation: number;
  /** How many ids the generation holds: an integer from 0 to 2^32. */
  readonly cardinality: number;
  /**
   * The fingerprint of the generation's object, `<size>:<footer checksum>` in decimal, as a pin's `pinnedAt.fingerprint`
   * spells it: the object's size in bytes, which `stat()` reports, and the CRC32C its footer stores.
   */
  readonly fingerprint: string;
  /**
   * The bytes from the end of the last chunk payload to the end of the object: the extension block, if any, the index and
   * the footer. A cold open reads this many bytes from the object's end to open it in one request. An integer from 104,
   * the footer's size, to the object's size less its 8-byte preamble, and at most 8,392,820.
   */
  readonly tailBytes: number;
  /** The generation's metadata, when it has any. Never the empty object. */
  readonly metadata?: GenerationMetadata;
}

/** {@link RegistrySummary} on an encrypted segment. */
export interface SealedRegistrySummary {
  /** The generation this describes. A non-negative safe integer. */
  readonly generation: number;
  /**
   * Base64 of `nonce(12) ‖ ciphertext ‖ tag(16)`, sealing the cardinality as a little-endian u64, the object's size as a
   * little-endian u64 and its footer checksum as a little-endian u32 (its fingerprint), its `tailBytes` as a
   * little-endian u32, then the metadata's canonical JSON, if any. The numbers are fixed-width, so the length reveals only
   * the metadata's size.
   */
  readonly sealed: string;
}

/**
 * A generation a row knows it published: its number, and the checksum its object's footer stores. A rollback moves only
 * onto a generation the row knows, and an object whose footer carries another checksum is another object under that
 * number. The footer's checksum covers the index's checksum, which covers each chunk's, so it commits to the object's ids
 * and shape; for a cleartext object it does not cover the extension block's bytes.
 */
export interface KnownGeneration {
  /** A non-negative safe integer. */
  readonly generation: number;
  /** The object's footer CRC32C (the second part of its fingerprint), an integer from 0 to 2^32 - 1. */
  readonly footerCrc: number;
  /**
   * An encrypted object's write id (the third part of its fingerprint): 32 lower-case hex digits, not all zero. Absent for a
   * cleartext object. An object whose footer carries another write id is another object under that number, whatever its
   * checksum.
   */
  readonly writeId?: string;
}

/**
 * One lease on a generation. It names no fingerprint: a collector spares a generation by number and cannot compare an
 * object without reading it, and a purge and re-create drops the whole list with the row. A pin's own fingerprint,
 * which its reads check, stops a number retaken after a rollback being read as the leased object; the entry then spares a
 * different object from collection until it ends, at most the longest lease.
 */
export interface LeaseEntry {
  /** 16 lowercase hex digits drawn once per pin call; names the holder, so a retried write is idempotent. */
  readonly holder: string;
  /** The generation held. */
  readonly generation: number;
  /** Epoch-ms the lease runs to on the holder's clock; a collector holds it for the skew margin longer. */
  readonly until: number;
}

/**
 * One registry row — the authoritative per-segment record. Exactly one per segment.
 */
export interface RegistryRecord extends SegmentRef {
  /**
   * **The** authoritative LATEST pointer: which immutable Storage generation is current — or **`null` for a segment
   * that has no Storage generation yet.**
   *
   * `null` is not "unknown", it is a positive statement: *this segment exists and has no Storage data.* It is what
   * lets a segment have a registry row **before its first load** — `setSegmentRetention` mints one so a policy
   * can be recorded ahead of the data, and so the segment is reachable by `registry.list()` and therefore by
   * retention sweeps, `checkConsistency` and every other fleet-wide operation. The alternative — a row with
   * `currentGen: 0` and no object behind it — is the forbidden `missing-storage-generation` state, which fails per
   * read with `NotFoundError`. Generation resolution maps `null` onto the same path a segment with **no row**
   * takes: every read answers empty, and the first publish advances the pointer.
   */
  readonly currentGen: number | null;
  /**
   * Per-segment data-key (DEK) wrappings for encryption-at-rest: the DEK envelope-wrapped under one or more KEKs
   * (active + optional recovery). Reading unwraps with any held KEK; **crypto-shred deletes this whole list** from
   * the current row, so the segment's at-rest bytes are unrecoverable once no retained copy of the row (a noncurrent
   * version, a backup) still holds it, or every KEK that wrapped it is destroyed. Absent ⇒ the segment is cleartext.
   */
  readonly wrappedDeks?: readonly WrappedDek[];
  /**
   * The marker of an encrypted row written by a build that binds each wrapped key to its store, namespace and segment:
   * the integer `1`. Set once, by the write that mints the wrappings, and carried unchanged by every later write; no
   * write adds it to a row that lacks it. A row with wrappings and no `sealVersion` was written by an earlier release,
   * and a build that unwraps or opens through it refuses with `UnsupportedError` naming the steps to export and reload.
   * A row that carries it is stamped schema 6, so a build that reads schema 5 only refuses it as a newer schema
   * (`UnsupportedError`), before it reads any field.
   */
  readonly sealVersion?: number;
  /**
   * Optional **external** key reference (reserved) — e.g. a KMS key ARN for a future KMS keystore adapter that
   * keeps wrapped material in the KMS rather than in-band {@link wrappedDeks}. Unused by the in-process BYOK
   * keystore. Clearable on crypto-shred.
   */
  readonly keyId?: string;
  /**
   * `'active'`, or `'destroyed'` for the tombstone of a segment that was crypto-shredded, destroyed in the clear or
   * dropped.
   */
  readonly status: RegistryStatus;
  /**
   * Governance policy. `retention.expiresAt` drives the retention sweep (see {@link GovernanceMeta}); `residency`
   * is stored and round-tripped with no semantics yet. Both must be plain objects, and both must survive a
   * `list()` projection — a fleet sweep reads the policy from the enumeration rather than per-segment.
   */
  readonly retention?: GovernanceMeta;
  /** Residency metadata, a plain object. It is stored and returned as given; nothing reads it yet. */
  readonly residency?: GovernanceMeta;
  /**
   * A cached description of the current generation (see {@link RegistrySummary}). Optional: a row without one is
   * correct, and a reader then opens the generation instead. Trusted only for the generation it names.
   */
  readonly summary?: RegistrySummary;
  /**
   * The generations this row knows and has not decided to delete, the current one included, with each object's footer
   * checksum: the ones it made current, in the order they were made current, oldest first and the current one last, and,
   * when a publish over a row with no usable ledger seeds one, the ones a count by `keep` keeps in the bucket, which can
   * include an object no load published (an orphan or a stray). An entry says the library knows the generation and its
   * footer checksum, not that a load published it. A generation appears once,
   * at its most recent time current (a rollback onto it moves it to the end). The entries before the last are the kept
   * window, the generations a live lease holds, and what a rollback left; those numbered above `currentGen` are what a
   * rollback left. In the clear on every
   * row, an encrypted one included: a footer checksum of an encrypted object covers a random nonce and says nothing about
   * its count, size or content, but the entries above the pointer show anyone who reads the registry that a rollback
   * happened, and from which generation.
   *
   * Optional: absent means the row does not know, and a load then lists the bucket to collect. A shipped registry stores
   * the list in the order given, at most 192 entries written and 384 read, and refuses a list that repeats a
   * generation, one whose last entry is not the row's `currentGen`, and one whose current entry's checksum disagrees with
   * a clear `summary`'s fingerprint. A stored list that disagrees with its row is read and not used. A patch that moves
   * `currentGen` without naming it drops it.
   */
  readonly knownGens?: readonly KnownGeneration[];
  /**
   * The leases on this segment's generations: each keeps one generation out of a load's collection until it ends.
   * Optional; absent means none. Unlike {@link knownGens} it does not follow the pointer: a patch that moves
   * `currentGen` leaves it as it was, and only a patch that names it, or the row going away, changes it. Entries
   * past their end are ignored by every collector and pruned by the next write that names the list. A row's identity
   * is its token, so a purged and re-created segment starts with none.
   */
  readonly leases?: readonly LeaseEntry[];
  /** Epoch-ms of creation / last mutation (from the driver's injected clock). */
  readonly createdAt: number;
  /** Epoch-ms of the row's last write, from the driver's clock. */
  readonly updatedAt: number;
  /**
   * Opaque OCC token — compare-by-equality, ABA-safe. A shipped registry gives no two writes under one name the same
   * token: not two writes of this row, not a write of an earlier row under the name, and not a write after this row is
   * restored from a backup. It holds with overwhelming probability rather than by construction, since the token carries random parts: a
   * 128-bit incarnation id drawn when the row is created, and a 64-bit part drawn for each write. Two incarnations of one
   * name meet with probability 2^-128 for any pair (about n^2 / 2^129 among n of them), and two writes at one counter,
   * after a restore, with probability 2^-64.
   */
  readonly token: Token;
  /**
   * The token of the most recent write that named a field a read resolves through: the row's create, or a compare-and-swap
   * whose patch named `currentGen`, `status`, `wrappedDeks`, `keyId` or `summary` (the resolved fields), at any value,
   * the one the field already had included. A write that names only `leases`, `retention`, `residency` or `knownGens`
   * leaves it. The registry sets it; a caller never does. Compared by equality only, and never reused under one name,
   * since a token is not: a reader keys what it caches on a generation with it, so a lease or a policy write leaves a
   * warm reader's cache standing, and a write that changes the resolution never does.
   */
  readonly pointerId: Token;
}

/**
 * The caller-settable fields at {@link IRegistryDriver.create} (audit, `token` and `pointerId` are driver-managed: the new
 * row's `pointerId` is the token the create returns).
 */
export interface NewRegistryRecord {
  /** `null` ⇒ the segment has no Storage generation yet — see {@link RegistryRecord.currentGen}. */
  readonly currentGen: number | null;
  /** The segment's wrapped data keys, which make it an encrypted segment. Absent for a cleartext one. */
  readonly wrappedDeks?: readonly WrappedDek[];
  /** `1` when `wrappedDeks` are freshly minted wrappings; see {@link RegistryRecord.sealVersion}. Absent for a cleartext row. */
  readonly sealVersion?: number;
  /** An external key reference. Reserved: the in-process keystore does not use it. */
  readonly keyId?: string;
  /** Defaults to `'active'`. */
  readonly status?: RegistryStatus;
  /** The retention policy, a plain object; its `expiresAt` is what the retention sweep reads. */
  readonly retention?: GovernanceMeta;
  /** Residency metadata, a plain object. It is stored and returned as given; nothing reads it yet. */
  readonly residency?: GovernanceMeta;
  /** Must name `currentGen` when given. */
  readonly summary?: RegistrySummary;
  /** In the order made current, the last entry the new row's `currentGen`; see {@link RegistryRecord.knownGens}. */
  readonly knownGens?: readonly KnownGeneration[];
}

/**
 * Fields a {@link IRegistryDriver.compareAndSwap} may mutate (identity, audit, `token` and `pointerId` are
 * off-limits).
 *
 * Presence-based: a field the patch does not mention is left as it was. `summary` is the one exception, because it
 * describes the current generation: a patch that moves `currentGen` and does not mention `summary` drops the old
 * one rather than keep a description of another generation. A `summary` the patch gives must name the
 * `currentGen` the row will have. `knownGens` follows the pointer the same way: a patch that moves `currentGen` and does
 * not mention it drops it, and one that gives it must end with the `currentGen` the row will have.
 * "Moves" means changes value: a patch that names `currentGen` at the value it has keeps both.
 *
 * A patch that names a resolved field (`currentGen`, `status`, `wrappedDeks`, `keyId`, `summary`), by presence and at any
 * value, sets the row's {@link RegistryRecord.pointerId} to the token the write returns; any other patch leaves it.
 */
export type RegistryPatch = Partial<
  Pick<
    RegistryRecord,
    | 'currentGen'
    | 'wrappedDeks'
    | 'sealVersion'
    | 'keyId'
    | 'status'
    | 'retention'
    | 'residency'
    | 'summary'
    | 'knownGens'
    | 'leases'
  >
>;

/**
 * What a caller passes {@link IRegistryDriver.create} or {@link IRegistryDriver.compareAndSwap} besides the write itself.
 */
export interface RegistryWriteOptions {
  /**
   * The row the caller read, and is writing against: the record a {@link IRegistryDriver.get} of this registry returned
   * to it, or `null` when that read found no row. A driver that would read the row to learn the version its conditional
   * write is fenced on can use the one it observed then, and send the write at once.
   *
   * It is a hint, and never the fence: the write is still conditioned on the store's own version of the row, so a row
   * that has changed since makes it fail as a lost race does, with {@link WriteConflictError}. A driver reads the row
   * as it does without a hint when it does not recognise the record (one it did not return, or one that is not of
   * this row), or when `held` and the `expected` token of a `compareAndSwap` disagree. A write that gets no answer is
   * settled by reading the row, never by this record. A driver that ignores the option reads the row.
   */
  readonly held?: RegistryRecord | null;
  /**
   * Called with the token this write carries, before the write is sent. A write sent again with a new token reports
   * it; one that repeats the same body repeats the token already reported. The token is the one the write records:
   * when the write lands, the row's {@link RegistryRecord.token} is it, and so is its {@link RegistryRecord.pointerId}
   * when the write names a resolved field. A write that does not land leaves no row carrying it. A call refused before
   * it has a token to send, on a conflict its own read finds, reports none.
   *
   * A publish relies on the report coming first, both ways. A write that faults after its report may have landed, and
   * is settled by reading the row. A `TransientError` before any report is taken for a fault before sending, such as
   * the driver's own read of the row: the publish throws it at once, with no read of the row and no fresh write. So
   * nothing that can land is sent before the report, a client's own resend included.
   *
   * The token is unique to that write attempt, also against another writer racing the same version: two writers that
   * send a write against the same row version never carry the same token, so a version counter alone is not enough.
   * Otherwise a loser's write would pass for the winner's.
   *
   * It tells a writer which row writes are its own, whatever became of its request: a write that failed, or got no
   * answer, may still have landed, and the row's `pointerId` names its writer when no later write has renewed it: it is
   * then one of the tokens the writer was told. Only a registry that reports {@link IRegistryDriver.reportsWriteTokens}
   * calls it; one that does not ignores it, and a writer then settles such a write by reading the object it published.
   * A registry that wraps or extends another and overrides `create` or `compareAndSwap` passes this option through to
   * the write it forwards, or sets the flag to `false`.
   */
  readonly onToken?: (token: Token) => void;
}

/** Capabilities a registry driver advertises; validated fail-fast at wiring time. */
export interface RegCaps {
  /** REQUIRED — `currentGen` feeds read correctness + the publish CAS, so reads must be strongly consistent. */
  readonly strongRead: true;
  /**
   * `false` when this registry cannot write a row in this runtime, though it reads: a shipped registry draws random
   * bytes for every token it issues, and on a runtime with no Web Crypto it has none to draw. A write path that
   * writes an object before its row (a load, an erasure rewrite) checks it first and refuses with `UnsupportedError`
   * before it writes anything, rather than leave an object no row names. Absent means the registry can write.
   */
  readonly canWrite?: false;
  /**
   * `true` when this registry's `delete` removes a row from its backend for good, so that no later `list` reads it, and
   * removes it only while it is still the exact version the delete read: by a delete the backend applies under a
   * precondition (an S3 or Azure Blob ETag, a GCS object generation), or under a lock no other writer of the backend
   * can take.
   *
   * `false` or absent: every `delete` leaves a tombstone, which every later full `list` still reads. A shipped registry
   * says which it is.
   */
  readonly conditionalDelete?: boolean;
}

/**
 * Refuse, with `UnsupportedError`, a write that would write an object before its row when the registry reports it
 * cannot write a row (see {@link RegCaps.canWrite}). Called before the write's first request.
 */
export function assertRegistryCanWrite(registry: IRegistryDriver, what: string): void {
  if (registry.capabilities().canWrite === false) {
    throw new UnsupportedError(
      `${what}: the registry reports it cannot write a row in this runtime (capabilities().canWrite is false), ` +
        'so nothing is written',
    );
  }
}

/**
 * Brand for {@link StorageBackend}.
 *
 * `Symbol.for` rather than a class check, for the same reason the error brands are: a class object is only
 * shared while one copy of core is loaded, so a backend built from one copy and checked by another — after a
 * version skew, or behind a duplicating bundler — would fail an `instanceof`. A registered symbol is
 * identity-stable across all of them, and across realms.
 *
 * A brand string is part of that identity contract, so once a release carries one it never changes: a changed
 * string would stop matching the copies already installed.
 */
const STORAGE_BACKEND_BRAND: unique symbol = Symbol.for('cloudbitmaps.storage-backend');

/**
 * Where a store keeps everything: the generations, and the pointer saying which one is current.
 *
 * **Branded on purpose.** The two fields alone are not enough to qualify, and that is the whole point. This
 * same two fields are the heart of the deps core's standalone functions take, so without the brand any `{ storage, registry }`
 * object literal would satisfy it — including one assembling halves from two *unrelated* stores, which the store
 * accepted and then answered **empty** for a segment that holds data, because it read a pointer from a place
 * nothing had ever been written. That is the exact silent-empty failure one-class-per-backend exists to
 * remove, and it was reachable in five lines.
 *
 * So a backend comes from `MemoryStorage`, `LocalFsStorage`, `S3Storage`, `GcsStorage` or
 * `AzureBlobStorage` — each deriving both halves from one bucket and one prefix. A driver author composing halves
 * of their own says so on purpose, with {@link brandAsBackend}. The halves stay readable as `.storage` /
 * `.registry`, because the free functions genuinely need them.
 *
 * **What this stops is the accident, not a determined caller.** The brand is a registered symbol, so it can
 * be written by hand; nothing here is a security boundary. It stops the two spellings people reach for
 * without deciding to — an object literal, and a spread of a real backend.
 */
export interface StorageBackend {
  /** Cross-bundle brand. Set by the backend classes; not part of the public surface. */
  readonly [STORAGE_BACKEND_BRAND]: true;
  /** Where the immutable `.crbm` generations live. */
  readonly storage: IStorageDriver;
  /** Where the `currentGen` pointer, the discovery index and the wrapped DEKs live. */
  readonly registry: IRegistryDriver;
  /**
   * Optional. A store with a metrics sink calls this once, as it is built, with that sink (already safe to call: it
   * never throws back). A backend that has something to say about its own setup, such as a pool it can read and finds
   * small, keeps the sink and emits an `advisory` event to it later. A backend without it is simply never told. One backend
   * may be handed to several stores, and is called once by each, with each store's own sink. It must not throw: an
   * exception propagates from the store's constructor, so a backend's bug fails fast rather than going unseen.
   */
  attachMetrics?(sink: IMetricsSink): void;
  /**
   * Optional. Reads the setup the backend cannot change but can be broken by, and says whether it will delete or
   * archive what the store keeps: today, the bucket's lifecycle rules over the generation objects and the
   * `<prefix>registry/` rows. It is meant for a check run by hand or at deploy time, not for the read or write path, and
   * costs one request, plus the SDK's own retries. It never rejects: a check that could not be made resolves to `unchecked` with the
   * reason in `detail`. A backend without it, a third-party one or a {@link brandAsBackend} wrapper that does not
   * forward it, offers no lifecycle check, and `store.preflight()` reads that as `unchecked`.
   *
   * The cloud rules stay in the driver. A `detail` is for a person, carries no credential, and never changes what a
   * caller does: act on `status`.
   */
  checkLifecycle?(): Promise<LifecycleVerdict>;
}

/**
 * What {@link StorageBackend.checkLifecycle} found.
 *
 * - `ok`: no rule that could delete or archive the store's objects. `detail` may still carry advice, such as a missing
 *   rule that cleans up abandoned multipart uploads, which is never a `problem` by itself.
 * - `problem`: a rule that deletes or archives the store's current objects, or one that cannot be told apart from it.
 *   Where a rule is unclear, the check reports a `problem`: a condition it does not interpret, or a value it does not
 *   recognise (a storage class, an action).
 * - `unchecked`: the check could not be made (no permission to read the configuration, an error, or a backend whose
 *   rules are out of the data plane's reach). `detail` says what to grant or how to check by hand.
 */
export interface LifecycleVerdict {
  /**
   * `'ok'` when no rule would delete or archive the store's objects, `'problem'` when one would or may, `'unchecked'`
   * when the check could not be made.
   */
  readonly status: 'ok' | 'problem' | 'unchecked';
  /** A sentence or two for a person. Never a credential. */
  readonly detail: string;
}

/**
 * The brand key, for the type-only `declare` field a backend class carries.
 *
 * Exported from `@cloudbitmaps/core/driver-kit` and part of the driver contract: a third-party storage
 * package needs it to declare the field that {@link brandAsBackend} then stamps at runtime.
 */
export const STORAGE_BACKEND: typeof STORAGE_BACKEND_BRAND = STORAGE_BACKEND_BRAND;

/**
 * Stamp the brand on a backend, **non-enumerably**, after checking both halves are drivers. Returns `target`.
 *
 * This is the driver author's door, and it works on a backend class (`brandAsBackend(this)` as the last line of
 * its constructor) and on a plain `{ storage, registry }` object alike — the latter is how a backend of your
 * own halves is built: a driver wrapped for auditing, metrics, tenant scoping or client-side encryption, or
 * paired with a registry in a database you already run. An application does not need it: it gets both halves
 * from one backend class, which derives them from one bucket and one prefix so they cannot disagree.
 *
 * It throws {@link ValidationError} when `storage` has no `putImmutable` or `registry` has no `compareAndSwap`,
 * so a half that is not a driver is refused here rather than at its first write, and when `target` is frozen or
 * non-extensible, since the brand is stamped on it in place.
 *
 * It cannot check that the halves agree: `IStorageDriver` and `IRegistryDriver` do not expose a location, so
 * nothing here can compare one. Branding two unrelated halves is you taking that on — the plain
 * `{ storage, registry }` literal is refused by the store precisely because it let the two halves come from
 * unrelated places by accident, and answer **empty** rather than fail.
 *
 * Non-enumerable is load-bearing, not tidiness. A class field (`readonly [BRAND] = true`) emits an
 * *enumerable* own property, and spread and `Object.assign` copy exactly those — so
 * `{ ...backend, registry: other.registry }` carried the brand and was accepted, reproducing the silent-empty
 * bug the brand exists to close. This does not make the brand unforgeable — the symbol is registered, so anyone
 * who wants it can write `Symbol.for('cloudbitmaps.storage-backend')`. That is deliberate effort equivalent to
 * calling this function, and it is not what the check is for. The check is for the accident.
 */
export function brandAsBackend<T extends { storage: IStorageDriver; registry: IRegistryDriver }>(
  target: T,
): T & StorageBackend {
  if (target === null || typeof target !== 'object') {
    throw new ValidationError('brandAsBackend needs `{ storage, registry }`');
  }
  const { storage, registry } = target;
  if (
    storage === null ||
    typeof storage !== 'object' ||
    typeof storage.putImmutable !== 'function'
  ) {
    throw new ValidationError(
      'brandAsBackend: `storage` must be an IStorageDriver (it has no `putImmutable`)',
    );
  }
  if (
    registry === null ||
    typeof registry !== 'object' ||
    typeof registry.compareAndSwap !== 'function'
  ) {
    throw new ValidationError(
      'brandAsBackend: `registry` must be an IRegistryDriver (it has no `compareAndSwap`)',
    );
  }
  try {
    Object.defineProperty(target, STORAGE_BACKEND_BRAND, {
      value: true,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  } catch {
    // A frozen, sealed or non-extensible object cannot take the brand, and the brand is stamped in place.
    throw new ValidationError(
      'brandAsBackend: cannot brand a frozen or non-extensible object — pass a plain object or a class instance',
    );
  }
  return target as T & StorageBackend;
}

/**
 * Is this a branded backend — from a backend class or from {@link brandAsBackend}?
 *
 * Checks the brand, not the shape — see {@link StorageBackend} for why the shape alone is not enough.
 */
export function isStorageBackend(value: unknown): value is StorageBackend {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[STORAGE_BACKEND_BRAND] === true
  );
}

/**
 * Per-segment registry — the authoritative source of `currentGen`, the discovery index, and the wrapped-DEK
 * holder. One row per segment under OCC: an equality-compared {@link Token} that is never reused, with overwhelming
 * probability (ABA-safe across delete→recreate).
 *
 * **What a driver must do** — callers rely on each of these, and the registry conformance suite holds every
 * shipped driver to them, except the rule on `unsettledConflict`, which the suite does not test:
 *
 * - **`create` and `compareAndSwap` are atomic conditional writes.** A `create` over a live row, and a
 *   `compareAndSwap` whose token is not the stored one, throw {@link WriteConflictError} and change nothing.
 *   Two racing writers have exactly one winner.
 * - **A token is not reused, not even across `delete` then `create`**, short of a collision of probability 2^-128 for
 *   any two incarnations of one name: a recreated row carries a token no earlier incarnation held, so a stale holder
 *   cannot swap into it. The shipped drivers draw a random 128-bit incarnation id into the token of every row they
 *   create and a random 64-bit part into the token of every write, beside a counter a tombstone (or a global counter)
 *   keeps going; where nothing of the earlier row is left, or the row is restored from a backup to an older counter, the
 *   random parts alone keep the tokens apart: with probability 1 - 2^-128 per pair of incarnations, and 1 - 2^-64 per
 *   pair of writes at one counter.
 * - **Every row carries its `pointerId`** ({@link RegistryRecord.pointerId}): `create` sets it to the token it returns,
 *   a `compareAndSwap` whose patch names a resolved field (`renewsPointer` in `@cloudbitmaps/core/driver-kit`) sets it
 *   to the token that write returns, and every other write leaves it. `get` and `list` return it. A caller's write
 *   never sets it. A row returned without one fails every read of the segment with {@link UnsupportedError}.
 * - **Store `sealVersion` and keep its rule** ({@link RegistryRecord.sealVersion}). `get` and `list` return it as written,
 *   and a patch that does not name it keeps it, a crypto-shred's included. Refuse with {@link ValidationError}, changing
 *   nothing: a create that carries it without `wrappedDeks` or with any value but `1`, and a patch that names it as
 *   `undefined`, adds it to a row without it other than with the new `wrappedDeks` it marks, changes it, sets new
 *   `wrappedDeks` without it, or replaces the `wrappedDeks` a row holds. A registry that drops it makes every encrypted
 *   segment this release writes read as one an earlier release wrote, which a read refuses.
 * - **`delete` is idempotent** without an `expected` token: deleting an absent row is a no-op, not an error.
 *   **With `expected` it is fenced**: it lands only while the row still carries that token, and otherwise throws
 *   {@link WriteConflictError} and leaves the row.
 * - **Reads are strongly consistent** (`RegCaps.strongRead`), and `list` yields every existing row,
 *   `destroyed` tombstones included, with every field (see {@link IRegistryDriver.list}), however many pages the
 *   service splits the listing into.
 * - **A bucket or container that does not exist is not an absent row**: a read, a listing and a write fail with an
 *   error that is neither {@link NotFoundError} nor a {@link TransientError}, and a read never answers `null`, which would
 *   read as a segment with no generation.
 * - **Never replay a conditional write without telling the replay apart.** A `create` or `compareAndSwap`
 *   that lands and then loses its response, sent again, finds its own write and would report a conflict.
 *   Either send each write once, with the backend client's retry off for that request, or recognise your own
 *   write when the precondition fails by reading an id you stored with it back. The shipped registries do
 *   one or the other.
 * - **Raise a conflict that may follow your own write's landing with `unsettledConflict`** (from the driver kit). A
 *   driver whose client may have sent the write more than once cannot say, after a conflict, that this write did not
 *   land first: a row is overwritten, so another writer's write found on the read-back may have gone over this one, and
 *   a row that is gone may have been removed after it landed. Raise every conflict it cannot rule that out for (another
 *   writer's write on the read-back, a compare-and-swap that finds the row gone, a read-back that finds nothing) as
 *   `unsettledConflict`, so a load refused after it reports `unanswered: true`. A conflict that proves the write did
 *   not land (a write sent once, a check made before sending anything) is a plain {@link WriteConflictError}. A
 *   registry that wraps another rethrows the conflict it was given, unchanged: the check that reads the mark is
 *   internal, so a conflict built anew loses it.
 * - **Raise a transient fault as {@link TransientError}.**
 */
export interface IRegistryDriver {
  /** What this registry can do. Strongly consistent reads are required; the other capabilities are optional. */
  capabilities(): RegCaps;
  /**
   * `true` when every `create` and `compareAndSwap` of this registry reports the token its write carries to
   * {@link RegistryWriteOptions.onToken} before sending it, a resend included. A load, an erasure's rewrite and every
   * other publish then knows whether a write that conflicted or got no answer landed by whether the row's `pointerId`
   * is a token it was told, which names the writer and not only the bytes. Absent or `false`: the registry reports
   * none, and such a write is settled by reading the object the publish wrote. A shipped registry says which it is.
   *
   * The flag may be a getter or a field. A registry that wraps or extends another and overrides `create` or
   * `compareAndSwap` either passes `options` through to the write it forwards, or sets `reportsWriteTokens` to
   * `false`. One that does neither reads a write of its own that landed and then met a conflict as not its own
   * (`superseded`), and takes every `TransientError` of its writes, a throttle and a lost answer alike, for a fault
   * before sending: the publish throws it at once, with no read of the row and no fresh write. Either way it deletes
   * nothing.
   *
   * A publish relies on the report coming first, both ways. A write that faults after its report may have landed, and
   * is settled by reading the row. A `TransientError` before any report is taken for a fault before sending, such as
   * the driver's own read of the row: the publish throws it at once, with no read of the row and no fresh write. So
   * nothing that can land is sent before the report, a client's own resend included.
   */
  readonly reportsWriteTokens?: boolean;
  /**
   * The segment's record, or `null` if it doesn't exist (or was deleted). Throw {@link TransientError} for a fault
   * worth riding out (throttling, a 5xx, a dropped connection): a reader whose pointer refresh meets one keeps
   * serving what it holds and asks again shortly, while any other error reaches the read that met it.
   */
  get(ref: SegmentRef): Promise<RegistryRecord | null>;
  /**
   * Create the row; throws {@link WriteConflictError} if it already exists (use CAS to mutate). With
   * `options.held` of `null`, the caller found no row: a driver may send the create-only write without reading first,
   * and one that then loses it reads the row, as it does without the hint.
   */
  create(
    ref: SegmentRef,
    record: NewRegistryRecord,
    options?: RegistryWriteOptions,
  ): Promise<{ token: Token }>;
  /**
   * Server-side compare-and-set: apply `patch` iff the stored token equals `expected`, else `WriteConflictError`.
   * `options.held` is the row the caller read, which a driver may use to skip its own read; see
   * {@link RegistryWriteOptions}.
   */
  compareAndSwap(
    ref: SegmentRef,
    expected: Token,
    patch: RegistryPatch,
    options?: RegistryWriteOptions,
  ): Promise<{ token: Token }>;
  /**
   * Discovery: every **existing** record, optionally scoped to one namespace. Order is unspecified.
   *
   * "Existing" means not `delete`d. A **`destroyed` tombstone is still a record and must be yielded** — a driver
   * that filters by `status` breaks callers silently, and two already depend on seeing them: `runConsistencyCheck`
   * skips them itself, and the retention sweep can only clean up a tombstone row it can see (filtering it makes
   * the cleanup a permanent no-op, indistinguishable from having nothing to do, while dead rows accumulate). Same
   * rule for every other field: a row with **`currentGen: null`** must be yielded like any other, and `retention`
   * must survive the projection — a fleet sweep reads the policy straight out of this enumeration rather than
   * paying a `get()` per segment, so a `list()` that drops the field means nothing ever expires, silently.
   */
  list(namespace?: string): AsyncIterable<RegistryRecord>;
  /**
   * Remove the row. A registry whose {@link RegCaps.conditionalDelete} is `true` removes it from its backend; any other
   * tombstones it. Either way a later `create` gets a token no
   * earlier incarnation of the name held, but for a collision of probability 2^-128 per pair of incarnations.
   *
   * Without `expected`, idempotent: deleting an absent row is a no-op.
   *
   * With `expected`, the delete is **fenced like a {@link IRegistryDriver.compareAndSwap}**: it lands only while
   * the row still carries exactly that token, and otherwise — the token differs, or the row is absent or already
   * deleted — throws {@link WriteConflictError} and leaves the row. Pass the token of the row you read when you
   * decided to delete it, so a delete that is delayed, replayed, or racing a re-create cannot tombstone a row
   * created after the decision. A third-party driver that ignores `expected` keeps the unfenced behaviour.
   */
  delete(ref: SegmentRef, expected?: Token): Promise<void>;
  /**
   * Optional: how long ago the row of `ref`, a tombstone included, was last written, in milliseconds, by the **backend's**
   * clock rather than this process's, or `null` when the backend holds no row. A registry that can say offers it, and
   * the retention sweep then judges a tombstone's grace by it before it purges the row, whether the purge removes the
   * row for good or leaves a tombstone: a sweeper whose clock runs ahead of the clock of the process that retired the
   * segment cannot shorten the grace. A registry without it is judged by the sweep's own clock, and so is one wrapped
   * by a registry that does not forward it. A call that cannot produce an age throws; the sweep leaves the row.
   */
  rowAgeMs?(ref: SegmentRef): Promise<number | null>;
}
