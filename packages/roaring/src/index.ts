/**
 * CloudRoaring — distributed, cloud-native Roaring Bitmaps, read from object storage.
 *
 * The `CloudRoaring` class is the read engine over **loaded** segments: write-once `.crbm` generations in an
 * object store, behind one registry pointer per segment. You wire storage **once**, as a single config object:
 * pass a **backend** as `storage` — `S3Storage`, `GcsStorage`, `AzureBlobStorage`, `LocalFsStorage` or
 * `MemoryStorage` — and it carries both halves, the generations and the pointer, from one bucket and one
 * prefix. Add `encryption: { keystore }` for encryption-at-rest / crypto-shred.
 *
 * Two narrower shapes are also accepted for `storage`: a bare {@link IStorageDriver}, which has no pointer and
 * so resolves generations by list-scanning storage (**cleartext and read-only**), and a {@link StorageChunkSource}
 * of your own, a read source the store uses as it is (both ports are in `@cloudbitmaps/core/driver-kit`).
 *
 * **Data gets in by loading a generation**, never by mutating one: `store.load()` streams a set of ids into one
 * immutable object and advances the segment's pointer to it. The pointer only moves forward, so a load out-raced by
 * a newer generation reports `superseded` instead of landing, and so does one that read the row when the row has
 * changed since. Every other write in the library is a load in
 * disguise — `intersectInto`/`unionInto`/`andNotInto` write a new generation of their destination, and
 * `eraseSubject` rewrites a generation without one id. Reads (`has`/`count`/`iterate`/`intersect`/`union`/`andNot`)
 * see whole, checksum-verified generations and nothing else.
 *
 * In-process lifecycle helpers — `eraseSubject`, `subjectReport`, `dropSegment`, `retireExpired`,
 * `checkConsistency`, `exportSegments` — reuse the store's own drivers, so you never re-pass them (they need the
 * store built with a backend). See the README and the getting-started guide.
 */

import {
  BoundedLru,
  PinnedStorageChunkSource,
  segmentKey,
  CrbmStorageChunkSource,
  DEFAULT_BUDGET,
  DEFAULT_RETRY_POLICY,
  withRetry,
  NOOP_METRICS,
  RetryingStorageChunkSource,
  SegmentEngine,
  LEASE_SKEW_MS,
  BudgetExceededError,
  LeaseExpiredError,
  MAX_LEASE_MS,
  NotFoundError,
  UnsupportedError,
  ValidationError,
  errorKind,
  WriteConflictError,
  checkBudget,
  collectWithinBudget,
  excludingReservedRows,
  dropSegment,
  eraseIdFromSegment,
  findIdUnderTombstone,
  judgeLoad,
  loadSegment,
  loadSegmentChunks,
  compileCombineMany,
  rebindCombineMany,
  runCombineMany,
  mapWithConcurrency,
  resolveBudget,
  resolvePerOpBudget,
  retireExpired,
  runConsistencyCheck,
  runExport,
  setSegmentRetention,
  clearSegmentRetention,
  getSegmentRetention,
  releaseLease,
  safeMetrics,
  splitId,
  takeLease,
} from '@cloudbitmaps/core';
import {
  pointerIdOf,
  requireBool,
  requirePositiveInt,
  validateSegmentRef,
} from '@cloudbitmaps/core/driver-kit';
import type { PinLease } from '@cloudbitmaps/core';
import type {
  Budget,
  BudgetOption,
  GenerationEntry,
  GenerationMetadata,
  LoadGuard,
  LoadInput,
  LoadOptions,
  LoadRefusal,
  LoadResult,
  RollbackResult,
  Clock,
  Entropy,
  CodecBitmap,
  CodecInterface,
  ConsistencyReport,
  EngineDeps,
  DropResult,
  ExportManifest,
  ExportOptions,
  ExportSink,
  IAuditSink,
  IMetricsSink,
  MetricOpName,
  RetentionPolicy,
  RetireExpiredOptions,
  RetireExpiredResult,
  RetryPolicy,
  RetryingOptions,
  Rng,
  SetRetentionResult,
  PinnedAt,
  SegmentRef,
} from '@cloudbitmaps/core';
import type {
  IKeystore,
  IRegistryDriver,
  IStorageDriver,
  StorageBackend,
  StorageChunkSource,
} from '@cloudbitmaps/core/driver-kit';
import { OpenChargingStorage } from './open-charging-storage';
// This package's reason to exist: the roaring codec the facade injects into the codec-agnostic engine.
import { listGenerations, rollbackSegment } from '@cloudbitmaps/core';
import {
  destroySegment as coreDestroySegment,
  eraseNamespace as coreEraseNamespace,
} from '@cloudbitmaps/core';
import type { DestroyResult, EraseDeps } from '@cloudbitmaps/core';
import { listSegments, refuseUnknownRefKeys, segmentExists } from '@cloudbitmaps/core';
import type { SegmentInfo } from '@cloudbitmaps/core';
import { runPreflight } from '@cloudbitmaps/core';
import type { PreflightResult } from '@cloudbitmaps/core';
import type {
  CombineManyFeed,
  CombineManyOperand,
  Expr,
  MaterializeManyFeedRecord,
  MaterializeManyStats,
} from '@cloudbitmaps/core';
import { refuseReservedNamespace } from './reserved-namespace';
import { bitmapAsLoadInput, flagshipCodec } from './roaring-codec';
import { SystemClock } from './system-clock';
import { systemEntropy } from './system-entropy';
import { OPTION_KEYS, type OptionGroup } from './option-keys';
import { guardIdIterable, guardIds, guardItems } from './lease-guards';
import { wireStore } from './wire-store';
import { checkOptions, keysOf, kindOf, optionsError, picked } from './options';

/** Default randomness for backoff jitter — lives outside `core/`, so `Math.random()` is allowed here. */
class SystemRng implements Rng {
  /** A float in `[0, 1)`. Jitter only — never key material, never anything a caller can observe. */
  next(): number {
    return Math.random();
  }
}

/**
 * What an erasure call waits with when its write gets no answer and it reads the row back: the caller's `clock` and
 * `rng`, else the real ones, so a call made with `{ registry }` alone waits between its reads. Deps that are not an
 * object are passed on as they are, for the call to refuse with a `ValidationError`.
 */
function withWaits(deps: EraseDeps): EraseDeps {
  if (deps === null || typeof deps !== 'object') return deps;
  return { ...deps, clock: deps.clock ?? new SystemClock(), rng: deps.rng ?? new SystemRng() };
}

/**
 * Crypto-shred one segment. It cannot be undone through the library (a registry restore to a point before it can).
 * `confirmSegment` must equal `ref.segment` (a guard against an accidental destroy). A non-encrypted segment is
 * rejected unless you opt in via `allowCleartext`: it has no key to shred, its Storage bytes stay readable, and the
 * call emits a `segment.tombstone` audit event instead of `segment.erase`. A write that gets no answer is settled by
 * reading the row back, waiting between reads on `deps.clock` (the system clock by default).
 */
export function destroySegment(
  ref: SegmentRef,
  deps: EraseDeps,
  options: { confirmSegment: string; allowCleartext?: boolean; audit?: IAuditSink },
): Promise<DestroyResult> {
  return coreDestroySegment(ref, withWaits(deps), options);
}

/**
 * Crypto-shred every segment in a namespace. It cannot be undone through the library. `confirmNamespace` must equal
 * `namespace`. Returns a per-segment result, in the order the registry listed the segments, which is unspecified. A
 * write that gets no answer is settled as {@link destroySegment}'s is.
 */
export function eraseNamespace(
  namespace: string,
  deps: EraseDeps,
  options: {
    confirmNamespace: string;
    allowCleartext?: boolean;
    audit?: IAuditSink;
    maxScanSegments?: number;
  },
): Promise<{ destroyed: DestroyResult[] }> {
  return coreEraseNamespace(namespace, withWaits(deps), options);
}

/** Validate a segment ref a caller passes to a store method, and return its address alone; a bare name is the common slip, and the hint says so. */
function validateRef(ref: SegmentRef, verb: string): SegmentRef {
  if (typeof ref !== 'object' || ref === null) {
    throw new ValidationError(
      "a segment ref is an object such as { segment: 'name' }; store.segment() takes the bare name",
    );
  }
  refuseUnknownRefKeys(ref, verb);
  validateSegmentRef(ref);
  // Only the address goes on: a passed-back listing row's other fields are read for nothing.
  return { segment: ref.segment, namespace: ref.namespace };
}

const DEFAULT_CACHE_MAX_CHUNKS = 1024;
/** Default in-flight fan-out for the admin scans (`subjectReport`/`eraseSubject`) — bounded, no thundering herd. */
const DEFAULT_ADMIN_CONCURRENCY = 8;
/**
 * The row version a live version from a `CrbmStorageChunkSource` names: the version up to its last `#`, which starts
 * the opened object's fingerprint, a part with no `#` of its own, so the cut is exact for every `pointerId`. It is
 * core's `rowVersionOf` for this one caller, which is handed only that source's versions; core keeps that function
 * off its public entry.
 */
function rowVersionOfLive(version: string | null): string | null {
  if (version === null) return null;
  const cut = version.lastIndexOf('#');
  return cut < 0 ? version : version.slice(0, cut);
}

/** Fail fast on a bad admin `concurrency` BEFORE the (potentially huge) registry scan, not after. */
function validateConcurrency(concurrency: number | undefined): void {
  requirePositiveInt('concurrency', concurrency);
}

/**
 * Tenancy guard for the global-scope admin scans (`subjectReport`/`eraseSubject`). Ids live in ONE global
 * `[0, 2³²)` space shared across namespaces, so a namespace-less scan reaches into *every* tenant's segments.
 * Require an explicit `namespace`, or a deliberate `{ allNamespaces: true }` ack, so a fleet-wide sweep is never
 * the accidental default on a shared store.
 */
function requireScope(options: { namespace?: string; allNamespaces?: boolean }, op: string): void {
  // A scope names a namespace like a ref does, and these two scans read the registry themselves rather than
  // through a core function that refuses it. `''` or a namespace that is not a string scanned nothing and read as a
  // clean erasure.
  if (options.namespace !== undefined) {
    if (typeof options.namespace !== 'string') {
      throw new ValidationError(
        `${op}: namespace must be a string; got ${kindOf(options.namespace)}`,
      );
    }
    validateSegmentRef({ segment: 'x', namespace: options.namespace });
  }
  refuseReservedNamespace(options.namespace);
  // The two are alternatives. Read as both, a call written to reach every tenant scanned one and reported it erased
  // there, while the others kept the id.
  if (options.namespace !== undefined && options.allNamespaces === true) {
    throw new ValidationError(
      `${op}: pass a namespace or { allNamespaces: true }, not both: with both, it is unclear whether to scan ` +
        `one namespace or every one`,
    );
  }
  if (options.namespace === undefined && options.allNamespaces !== true) {
    throw new ValidationError(
      `${op} scans the global id space across all namespaces — pass an explicit \`namespace\`, ` +
        `or \`{ allNamespaces: true }\` to intentionally sweep the whole fleet`,
    );
  }
}

/** The options of {@link CombineOptions} that decide what an `*Into` verb publishes: a read verb refuses them. */
type WriteOption = 'audit' | 'allowEmpty' | 'guard' | 'metadata' | 'keep';
/** The range of a read: all that `iterate` and `everyNth` take. */
type RangeOptions = Pick<CombineOptions, 'after' | 'through'>;
/** How a combine reads its operands: what `andNot` takes, and what the engine is handed beside the `exclude` refs. */
type ReadOptions = Omit<CombineOptions, 'exclude' | WriteOption>;
/** What `intersect` and `union` take: a read that can also subtract. */
type StreamOptions = Omit<CombineOptions, WriteOption>;
/** What `andNotInto` takes: every option but `exclude`, since its `excludes` argument is the subtraction. */
type AndNotIntoKeys = Omit<CombineOptions, 'exclude'>;

/**
 * What each call that takes options takes. Each table is held in both directions to the type of what the call takes: a
 * key the type does not have, or one it has and the table leaves out, fails to compile. The combines and the reads
 * share one public options type, {@link CombineOptions}, and each takes part of it, so their tables are held to the
 * parts above; a key outside a call's part type-checks and is refused here, at run time.
 */
const CALL_KEYS = {
  range: keysOf<RangeOptions>()(['after', 'through']),
  andNot: keysOf<ReadOptions>()([
    'after',
    'through',
    'concurrency',
    'budget',
    'allowAbsentOperands',
  ]),
  combine: keysOf<StreamOptions>()([
    'after',
    'through',
    'concurrency',
    'budget',
    'allowAbsentOperands',
    'exclude',
  ]),
  intersectCount: keysOf<StreamOptions>()([
    'after',
    'through',
    'concurrency',
    'budget',
    'allowAbsentOperands',
    'exclude',
  ]),
  unionCount: keysOf<StreamOptions>()([
    'after',
    'through',
    'concurrency',
    'budget',
    'allowAbsentOperands',
    'exclude',
  ]),
  andNotCount: keysOf<ReadOptions>()([
    'after',
    'through',
    'concurrency',
    'budget',
    'allowAbsentOperands',
  ]),
  into: keysOf<CombineOptions>()([
    'after',
    'through',
    'concurrency',
    'budget',
    'allowAbsentOperands',
    'exclude',
    'audit',
    'allowEmpty',
    'guard',
    'metadata',
    'keep',
  ]),
  andNotInto: keysOf<AndNotIntoKeys>()([
    'after',
    'through',
    'concurrency',
    'budget',
    'allowAbsentOperands',
    'audit',
    'allowEmpty',
    'guard',
    'metadata',
    'keep',
  ]),
  load: keysOf<LoadOptions>()(['allowEmpty', 'guard', 'keep', 'metadata', 'audit', 'sorted']),
  segments: keysOf<NonNullable<Parameters<CloudRoaring['segments']>[0]>>()(['namespace']),
  subjectReport: keysOf<NonNullable<Parameters<CloudRoaring['subjectReport']>[1]>>()([
    'namespace',
    'allNamespaces',
    'concurrency',
    'budget',
  ]),
  eraseSubject: keysOf<NonNullable<Parameters<CloudRoaring['eraseSubject']>[1]>>()([
    'namespace',
    'allNamespaces',
    'audit',
    'concurrency',
    'budget',
  ]),
  rollback: keysOf<NonNullable<Parameters<CloudRoaring['rollback']>[2]>>()([
    'audit',
    'allowUnknown',
  ]),
  dropSegment: keysOf<Parameters<CloudRoaring['dropSegment']>[1]>()([
    'confirmSegment',
    'dryRun',
    'audit',
  ]),
  retireExpired: keysOf<NonNullable<Parameters<CloudRoaring['retireExpired']>[0]>>()([
    'namespace',
    'now',
    'limit',
    'dryRun',
    'audit',
    'maxScanSegments',
    'scan',
    'shards',
    'totalShards',
    'lookbackBuckets',
    'purgeTombstones',
    'tombstoneGraceMs',
  ]),
  checkConsistency: keysOf<NonNullable<Parameters<CloudRoaring['checkConsistency']>[0]>>()([
    'namespace',
    'concurrency',
    'maxScanSegments',
    'summaries',
    'generations',
  ]),
  exportSegments: keysOf<ExportOptions>()(['format', 'namespace', 'ndjsonBatchBytes']),
} as const;

/** The keys of `wider` that `known` does not list. */
const outside = (wider: readonly string[], known: readonly string[]): readonly string[] =>
  wider.filter((k) => !known.includes(k));

/**
 * The fields of {@link CombineOptions} each read and combine does not take. A call reads each by name and refuses it
 * (see `optionsError`), so one inherited from a prototype or held in a getter is refused as an own key is, not dropped:
 * an `exclude` so held on `andNot` was skipped, and the stream was wider than asked. `intersectInto` and `unionInto`
 * take every field. `exportSegments` refuses `codec` the same way: the store exports with its own codec.
 */
const MISPLACED = {
  range: outside(CALL_KEYS.into, CALL_KEYS.range),
  andNot: outside(CALL_KEYS.into, CALL_KEYS.andNot),
  combine: outside(CALL_KEYS.into, CALL_KEYS.combine),
  intersectCount: outside(CALL_KEYS.into, CALL_KEYS.intersectCount),
  unionCount: outside(CALL_KEYS.into, CALL_KEYS.unionCount),
  andNotCount: outside(CALL_KEYS.into, CALL_KEYS.andNotCount),
  andNotInto: outside(CALL_KEYS.into, CALL_KEYS.andNotInto),
  exportSegments: ['codec'],
} as const;

/**
 * Wiring for a {@link CloudRoaring} store. **Only `storage` is required** — the minimal call is
 * `new CloudRoaring({ storage: backend })`. A backend resolves generations with one strong read, reads
 * encrypted segments, and unlocks every lifecycle helper; the narrower shapes `storage` also accepts are
 * described on the option itself. Everything else is **optional
 * tuning with sensible defaults** — resilience/retries are already on, the cache is bounded, metrics are a
 * no-op — so reach for them only when you need to.
 */
export interface CloudRoaringOptions {
  /**
   * Where the store keeps everything. **The only required option.**
   *
   * Pass a {@link StorageBackend} — `S3Storage`, `GcsStorage`, `AzureBlobStorage`, `LocalFsStorage`,
   * `MemoryStorage` — and you are done: it carries both halves, the generations and the `currentGen` pointer,
   * configured from one bucket and one prefix. That is the whole wiring, and it is the shape to reach for.
   *
   * **Pass the backend itself, not `backend.storage`.** They differ by one property access and the mistake is
   * silent: `storage: backend` is the store, while `storage: backend.storage` hands over the *driver half*
   * alone, which constructs without complaint and gives you a cleartext, read-only store that fails later on
   * the first write or lifecycle call. `destroySegment` and `eraseNamespace` take `backend.registry`; the store takes `backend`.
   *
   * Two lower-level shapes stay accepted for wiring the facade does not cover:
   *
   * - a **raw {@link IStorageDriver}**, which the store reads through its own `.crbm` reader. There is no
   *   registry in this shape, so the store resolves generations by list-scanning storage: **cleartext and
   *   read-only**. Encrypted segments, the `*Into` verbs and every lifecycle helper need a backend.
   * - a {@link StorageChunkSource} of your own, a read source used as it is: read-only, like the raw driver.
   *
   * The two port types are exported by `@cloudbitmaps/core/driver-kit`, not by this package; to name the option's
   * type without importing them, write `CloudRoaringOptions['storage']`.
   */
  readonly storage: StorageBackend | IStorageDriver | StorageChunkSource;

  /**
   * Memory and staleness bounds for the read path. Every key is optional and every default is already sane;
   * reach for these when a deployment's shape differs from "a long-running server with room to breathe".
   */
  readonly cache?: CacheOptions;

  /**
   * Encryption at rest. Omit it entirely for a cleartext store — encryption is opt-in, and a segment's
   * encryption is decided at its **first** generation.
   */
  readonly encryption?: EncryptionOptions;

  /**
   * Resilience: by default every read that answers a query retries **transient** faults (throttling, 5xx, dropped
   * connections) with bounded, jittered exponential backoff (by default 4 attempts, a 50 ms base delay doubling each
   * attempt, capped at 2 s, with full jitter): `has`, `count`,
   * `iterate` and the combines, the `*Into` verbs' reads of their operands included, a pinned handle's reads and
   * `pin()` itself, and the reads a write makes along the way: a load's guard read of the current generation, and an
   * erasure's reads of the generation it rewrites, of the one it wrote and of any other that may still hold the id, and
   * the search `subjectReport` and `eraseSubject` make under a destroyed segment (its listing of the bucket included).
   * This option does not govern writes, nor the calls that read the registry or list the bucket directly (`exists`,
   * `segments`, `generations`, `getRetention`, and the registry scan `subjectReport`, `exportSegments` and
   * `checkConsistency` start from): they report a transient fault to their caller, because a conditional write that
   * lands and then loses its response would, replayed blindly, report its own write as a conflict. A write is
   * retried only where that is safe: a load's registry write that gets no answer is settled by reading the row,
   * and a throttled write-once object is sent again by the S3 and GCS drivers. Pass a partial policy to tune it — anything you leave out keeps its
   * default, except an omitted `maxDelayMs`, which is `baseDelayMs` when that is larger than 2000 ms — or `false` to turn the read retry off (e.g. if your injected client already retries). A GCS download is retried by
   * the GCS driver whatever this says.
   * Deterministic errors (`ValidationError`/`IntegrityError`/`WriteConflictError`/…) are never retried by this
   * layer.
   */
  readonly retry?: RetryOptions | false;

  /**
   * Observability sink: receives typed metric events (storage GET/bytes, cache hit/miss, retries, intersection
   * efficiency, op latency). Defaults to a no-op — emission is skipped entirely when unused (near-zero
   * overhead). Any exception the sink throws is swallowed — metrics can never break a read.
   */
  readonly metrics?: IMetricsSink;

  /**
   * Per-op **denial-of-wallet** budget: the max backend requests a single
   * `count`/`iterate`/`intersect`/`union`/`andNot`/`subjectReport`/`eraseSubject` may fan out into before it's
   * refused with {@link BudgetExceededError} (`eraseSubject` reports an over-budget segment in its ledger instead,
   * see {@link CloudRoaring.eraseSubject}) — so one runaway op can't drive unbounded GET cost on a shared
   * backend. **On by default, generous** (1,000,000 requests — a normal op never hits it).
   * Tune with `{ maxRequests }`, override per op (on the combines / `subjectReport` / `eraseSubject`), or set
   * `false` to disable. The check is O(1) (before fan-out), so the hot path is untouched; per-request bytes are
   * separately size-capped, so bounding requests transitively bounds bytes.
   */
  readonly budget?: BudgetOption;

  /**
   * Determinism seams, for tests and replayable jobs. Production stores leave this out and get a system clock
   * and a `Math.random`-backed source.
   */
  readonly seams?: SeamOptions;
}

/** {@link CloudRoaringOptions.cache} — the memory and staleness bounds. */
export interface CacheOptions {
  /** Ceiling on decoded Storage chunks held in RAM (default 1024): an integer of at least 1, else `ValidationError`. */
  readonly maxChunks?: number;
  /**
   * Optional TTL on cached chunks (ms): a finite number above 0, else `ValidationError`. Omit to keep a chunk until it is
   * evicted by the count bound.
   */
  readonly ttlMs?: number;
  /**
   * How long (ms) the store trusts a segment's resolved `currentGen` before re-resolving it on the next read
   * (default 2000) — the bound on read staleness after a load publishes a new generation. Applies when
   * `storage` is a **backend**, whose registry supplies the cheap `currentGen` read the refresh needs. Lazy — no
   * timer; ≤ one registry read per segment per window, opening a new reader only when the row's pointer was
   * renewed (a publish, a rollback, an erasure's rewrite, a status or key change); a lease or retention write does not.
   *
   * **While the registry cannot be read, the bound stretches.** A refresh that fails with a
   * {@link TransientError} keeps serving the generation of a segment still in the reader cache, and the key its reader
   * unwrapped (a read that needs the key, where none was unwrapped before it, unwraps it from that segment's row as
   * resolved before the outage), and is tried again 500 ms later (or after this TTL, if shorter), so the store converges
   * within one retry of the registry answering. A segment the reader cache has let go is not served past its resolution's TTL: once that
   * lapses, a read of it fails with the fault, as a cold read does. A refresh that fails with anything else, an access denial or a row that will not parse, is not
   * ridden out: the read that meets it throws that error, and the reader is dropped.
   *
   * **A pinned handle is checked on the same interval.** It never moves to another generation, but at most every
   * `genTtlMs` (counted on access) its segment's row is read, one read shared by every pin of the segment, and the
   * pin fails with `NotFoundError` once the segment is destroyed, gone or re-created, or its generation erased or
   * collected, or recorded by its row as another object, even when its reader and chunks are still cached. A transient
   * fault of the registry, or of the footer read an erasure's check makes, keeps it serving.
   *
   * `0` turns this timed refresh off, and the pinned handles' check with it, and so does wiring a bare `IStorageDriver`, which has no registry. That is
   * all it does. The store still moves a segment on to whatever generation is current when its reader cache
   * evicts the segment, when a read has to fetch from a generation a sweep deleted, and when it is invalidated,
   * as its own `load`, `rollback`, `eraseSubject` and `*Into` writes do and {@link CloudRoaring.invalidate} does.
   * A read its caches can answer touches no storage, so a sweep alone moves nothing. What `0` gives up is the bound:
   * the store notices another process's publish, erasure or drop only through one of those, whenever that happens. To read
   * one generation for as long as you need it, take a {@link Segment.pin}.
   */
  readonly genTtlMs?: number;
  /**
   * Ceiling on how many segments' `.crbm` readers (each holding a parsed index) the store keeps open at once
   * (default 1024; an integer of at least 1, else `ValidationError`) — the steady-state memory bound for a long-running
   * server that reads across many segments.
   * Past it the least-recently-used segment's reader is evicted; re-opening it later is one cheap tail GET. With a
   * timed refresh ({@link CacheOptions.genTtlMs} above 0, and a backend) the store also keeps up to 8 times this many
   * segments' resolutions (what it read of each segment's row: never an unwrapped key, though the wrapped keys are in
   * it) for `genTtlMs`, apart from their readers. An evicted segment is then reopened with no registry read, on the
   * generation it had resolved, when a read needs its index or a chunk the chunk cache does not hold: `iterate` and the
   * combines always do, and a `has()` of a cached chunk, a `count()` and a `stat()` do not, where the row has a summary
   * the store can use. A reader of a small generation, one whose whole object came with its tail read,
   * also holds its chunk bytes, so a read of it makes no chunk request until the reader is evicted or the pointer refresh
   * moves it on; a store with no timed refresh (`genTtlMs: 0`, or no registry) keeps none.
   * Applies whenever the store builds its own read path — a backend or a bare `IStorageDriver`. A pre-built
   * `StorageChunkSource` manages its own reader cache.
   */
  readonly readerMax?: number;
  /**
   * Aggregate byte ceiling on what the open readers hold: their parsed `.crbm` indices, the metadata a
   * generation carries, a fixed 3.75 KiB for the objects each open reader holds around its index, and the chunk bytes a reader keeps when its tail read returned a whole object whose chunks
   * total at most this ceiling divided by {@link CacheOptions.readerMax} (default 64 MiB) — the byte half
   * of the memory bound, complementing the {@link CacheOptions.readerMax} *count* bound. A wide/dense segment's
   * parsed index can reach about 1.3 MB, so a count-only bound could let the open readers pin over a GB and blow a small
   * heap (e.g. a 128 MB Lambda); this evicts the least-recently-used reader once the summed weight
   * would exceed the ceiling — whichever of the count/byte bounds binds first. A sixteenth of it (4 MiB by default)
   * bounds the segments' resolutions a store with a timed refresh keeps besides. Lower it for memory-tight
   * deployments that read across wide segments. An integer of at least 1, else `ValidationError`. A ceiling below two readers' weight (about 7.7 KB for tiny ones) keeps one reader open at a time. Applies whenever the store builds its own read path.
   */
  readonly readerMaxBytes?: number;
}

/** {@link CloudRoaringOptions.encryption} — encryption at rest and crypto-shred. */
export interface EncryptionOptions {
  /**
   * The keystore that mints and unwraps per-segment DEKs. Needs a **backend**: the wrapped DEK lives in the
   * registry, so there is nowhere to put it on a store wired with a bare driver, and that is refused at
   * construction rather than at the first read.
   */
  readonly keystore?: IKeystore;
  /**
   * Refuse to touch a **cleartext** segment — a guard against silently reading, or writing, data that should be
   * encrypted. Needs a backend, for the same reason as {@link EncryptionOptions.keystore}. Off by default. Exactly a
   * boolean: any other value, a truthy string included, throws `ValidationError`.
   *
   * It refuses **writes** as well as reads, which is easy to miss: the `*Into` verbs and `eraseSubject` both
   * carry it into their write path, so on a cleartext segment a materialisation throws and an erasure records
   * `note: 'error: KeyUnavailableError: requireEncryption: …'` in its ledger rather than erasing, whatever id it erases and
   * whether or not the id is in the segment: it does not read the segment. And since a segment's encryption is
   * decided at its **first** generation, this cannot be switched on for a segment that already has one — load
   * into a new encrypted segment and drop the old one.
   */
  readonly required?: boolean;
}

/**
 * {@link CloudRoaringOptions.retry} — a partial {@link RetryPolicy} plus the retry callback.
 *
 * Partial on purpose, so tuning one field does not mean restating all five. Anything omitted here keeps its default
 * (`maxAttempts` 4, `baseDelayMs` 50, `maxDelayMs` 2000, `backoffFactor` 2, `jitter` `'full'`), except that an
 * omitted `maxDelayMs` is the `baseDelayMs` when that is larger than the default cap.
 */
export interface RetryOptions extends Partial<RetryPolicy> {
  /**
   * Observability: called before each transient-retry backoff wait. Best-effort: an error it throws is
   * swallowed, so it can neither stop the retry nor change the error a read fails with.
   */
  readonly onRetry?: (info: { attempt: number; delayMs: number; err: unknown }) => void;
}

/** {@link CloudRoaringOptions.seams} — injected for deterministic tests and replayable jobs. */
export interface SeamOptions {
  /** Defaults to a system clock. */
  readonly clock?: Clock;
  /** Defaults to `Math.random`-backed. Drives transient-retry jitter. */
  readonly rng?: Rng;
  /**
   * Defaults to the platform's Web Crypto. The source of every written generation's identity. A cleartext generation
   * draws 12 bytes from it, once, into its footer's `indexNonce` slot. An encrypted generation draws 16 bytes from it,
   * exclusive-or'd with the cipher's own `newWriteId`, into the write id its footer carries. So two loads of the same
   * ids are two objects. Inject a deterministic one to replay a run or pin bytes in a test; never inject a constant in
   * production, since a source that repeats makes the objects it writes alike again.
   */
  readonly entropy?: Entropy;
}

/**
 * What {@link CloudRoaring.segment} takes besides the name. A handle carries no deadline: check one where you read,
 * or record it with {@link CloudRoaring.setRetention} and run {@link CloudRoaring.retireExpired}. An `expiresAt`
 * passed here is refused with {@link ValidationError}.
 */
export interface SegmentOptions {
  /** The segment's namespace, or `undefined` for the default one. */
  readonly namespace?: string;
}

/** A segment reference in a subject report / erasure ledger. */
export interface SubjectSegmentRef {
  /** The segment's name. */
  readonly segment: string;
  /** The segment's namespace, or `undefined` for the default one. */
  readonly namespace?: string;
}

/** Result of {@link CloudRoaring.subjectReport}: the segments an id is a member of, and the destroyed segments whose leftover objects hold it. */
export interface SubjectReport {
  /** The id the report is about. */
  readonly id: number;
  /** The registered segments the id is currently a member of. */
  readonly segments: SubjectSegmentRef[];
  /**
   * The destroyed segments whose leftover objects still hold the id in the clear: one destroyed with `allowCleartext`,
   * dropped while a load wrote an object its sweep did not catch, or crypto-shredded over an object a cleartext writer
   * left. No read resolves them, so the id is a member of none, but its bytes are in the bucket, and `eraseSubject`
   * deletes them. A crypto-shredded segment's own objects are sealed under a key no row holds and are never a holder,
   * so it is listed only when an object left under it in the clear holds the id. A destroyed segment with no
   * object left is not listed either. `[]` when none.
   */
  readonly tombstones: SubjectSegmentRef[];
  /** How many registered segments were scanned (the completeness denominator). */
  readonly scannedSegments: number;
}

/** One segment's entry in an erasure ledger (see {@link EraseSubjectResult}). */
export interface SubjectErasureEntry {
  /** The segment's name. */
  readonly segment: string;
  /** The segment's namespace, or `undefined` for the default one. */
  readonly namespace?: string;
  /**
   * True iff the id **was** in the segment and **no generation of it holds the id now** — not the current one, not
   * one below the pointer, and not one above it, where a rollback leaves the generations it rolled back from. The
   * current generation is one without it, every generation that held it has been deleted from the bucket, and the
   * call listed the bucket and read what was left before this entry was returned (see
   * {@link CloudRoaring.eraseSubject}).
   */
  readonly erased: boolean;
  /**
   * The generation the id was found in (present whenever the segment was read) — the newest of them, when the
   * current generation did not hold it and several others did.
   */
  readonly fromGeneration?: number;
  /** The generation written without the id (present whenever one was written). */
  readonly generation?: number;
  /**
   * Why the id was NOT erased from this segment, when `erased` is false. `'superseded'` — another writer (a load,
   * another erasure or a rollback) moved the pointer, replaced an object the call meant to delete, or left the row with
   * no pointer (a purge and re-creation, or a hand-made write), while the call was in flight, so **this call** did
   * not erase the id;
   * re-run against the new generation, which erases it if it is still there and reports nothing for the segment
   * if the racing writer already removed it. `` `error: <class>: <message>` `` — an isolated per-segment fault, named by its error's class
   * (per-segment faults are recorded so one segment can't discard the whole ledger); re-run after fixing the
   * fault. A budget refusal is one of these: the segment's generations did not fit `budget`, so it was not finished;
   * re-run with a higher `budget`. A fault that landed once part of the work was already done — a Storage `delete` fault, a collect that
   * could not prove the segment was still the same one, or a generation still holding the id when the bucket was
   * listed at the end, whether or not a rewrite was published first — also re-runs, but **read what the re-run
   * says**: it usually reports `erased: true` against the generation it found the id in, it reports
   * nothing at all if a racing collector took that generation first, or this call's own delete of it landed after a
   * fault the call could not settle (the bit is gone, but no run holds a receipt for it; the failed call's own
   * `segment.collect` names only what it knew it had deleted), and if the segment's row has since been purged it is
   * no longer scanned at all — anything
   * left in its bucket is an orphan, which `store.generations(ref)` lists and `store.dropSegment(ref, {
   * confirmSegment })` deletes; `checkConsistency` and the collection a load runs read rows, so neither reaches it.
   * **Segments the id is not in
   * are not listed, and neither are segments that no longer have a registry row** — an empty ledger is not by
   * itself proof the id is gone.
   */
  readonly note?: string;
}

/**
 * The erasure ledger returned by {@link CloudRoaring.eraseSubject} — your proof-of-deletion artifact. It is a
 * return value only (no library-side persistence): persist it / route it to your audit sink as you see fit.
 */
export interface EraseSubjectResult {
  /** The id that was erased. */
  readonly id: number;
  /** Per-segment records for the segments the id was found in (absent segments are not listed). */
  readonly erasedFrom: SubjectErasureEntry[];
  /** How many registered segments were scanned. */
  readonly scannedSegments: number;
}

/**
 * Why a materialisation did not become current.
 *
 * {@link LoadRefusal} minus `'superseded'`: that one is a lost race, and the `*Into` verbs throw
 * {@link WriteConflictError} for it rather than reporting it. Narrowing the type rather than saying so only
 * in prose means the compiler enforces it, and a caller's exhaustive `switch` has no dead branch.
 */
export type MaterializeRefusal = Exclude<LoadRefusal, 'superseded'>;

/** One output of a {@link CloudRoaring.materializeMany} call. */
export interface MaterializeManyOutput {
  /** The segment this output becomes a new generation of. Not an operand of the call, and named by no other output. */
  readonly dest: Segment;
  /** What to compute. */
  readonly expr: Expr;
  /** Subtracted from the result, as the entries of an `andNot` after the first are. Pinned operands it names are re-checked before the publish. */
  readonly exclude?: Expr[];
  /** As {@link CombineOptions.guard} on an `*Into` verb. */
  readonly guard?: LoadGuard;
  /** As {@link CombineOptions.allowEmpty} on an `*Into` verb. */
  readonly allowEmpty?: boolean;
  /** As {@link CombineOptions.metadata} on an `*Into` verb. */
  readonly metadata?: GenerationMetadata;
  /** As {@link CombineOptions.audit} on an `*Into` verb. */
  readonly audit?: IAuditSink;
  /** Generations to keep below the new one, as {@link CombineOptions.keep} on an `*Into` verb; overrides the call's `keep`. */
  readonly keep?: number;
}

/**
 * Operands that arrive as records in chunk-key order instead of being stored, for {@link MaterializeManyOptions.feed}.
 * Outputs name a fed operand as they name a stored one.
 */
export interface MaterializeManyFeed {
  /** The fed operand names, declared up front. A name is either stored or fed, never both. */
  readonly names: string[];
  /** The records, read once, in key order. */
  readonly records: AsyncIterable<MaterializeManyFeedRecord>;
  /**
   * How many ids each fed operand holds over the whole feed, **required**: an object keyed by exactly `names`, or a
   * function returning one (or a promise of one), called once after the last record and before any fed output is
   * published. A feed whose count of ids for any operand differs (one that ended early, or skipped a key) refuses every
   * fed output; so does a count that is missing, extra, thrown or rejected.
   */
  readonly counts:
    (() => Record<string, number> | Promise<Record<string, number>>) | Record<string, number>;
}

/** The options of {@link CloudRoaring.materializeMany}. */
export interface MaterializeManyOptions extends Pick<CombineOptions, 'after' | 'through'> {
  /**
   * The stored segments the expressions name. A set the caller holds in memory arrives as a {@link MaterializeManyOptions.feed}.
   */
  readonly operands: Record<string, Segment>;
  /** The outputs, in the order their results come back. */
  readonly outputs: ReadonlyArray<MaterializeManyOutput>;
  /**
   * Generations to keep below each new one: a non-negative integer, **required**, since a materialisation otherwise keeps
   * every generation and a call of a thousand outputs would leave a thousand uncollected destinations on every refresh.
   * An output's own `keep` overrides it.
   */
  readonly keep: number;
  /**
   * Read every stored operand at the generation it has when the call starts, for the whole call (default `true`): the call
   * pins each one that is not already pinned. It is one generation per operand, **not one instant across operands**.
   * `false` reads each live, as a combine does, which can describe two generations of one operand and break its pruning, and runs
   * **no re-check** of an operand an output subtracts: an opt-out list can move during the call and the outputs that subtract it are
   * published (`stats.operands` still reports, from one read at the end, that it moved).
   * An operand passed already pinned is used as it is whatever this says.
   */
  readonly pin?: boolean;
  /**
   * The most resident bytes the call counts at once, default 256 MiB: the buffered outputs, the operand streams, the
   * chunks being evaluated and the plan, counted as resident memory. Past it, outputs run in groups and the operands are read
   * again for each group. Process memory is more than the count (measured 1.6 to 5 times; see the guide).
   */
  readonly maxBufferedBytes?: number;
  /**
   * The most chunk reads the call may make, counted over all its groups. Default: the store's own `budget` when it was built
   * with one (a ceiling below the plan throws `BudgetExceededError` before any chunk is read), else what the plan needs,
   * with headroom. `false` lifts it. The budget used is in the result's stats.
   */
  readonly budget?: BudgetOption;
  /** Outputs published at once, default 8. */
  readonly publishConcurrency?: number;
  /** Range requests held ahead per operand, default 1. */
  readonly concurrency?: number;
  /** As on every combine. */
  readonly allowAbsentOperands?: boolean;
  /**
   * Operands fed as records in chunk-key order, beside the stored ones; an output names a fed operand as it names a stored
   * one. **A feed is read once, so a call with one runs its outputs as one group, and `maxBufferedBytes` is then required**:
   * the feed's records and the fed outputs are counted against it as they arrive, and a fed call fails as soon as the count
   * passes it. A fed output is published only after the whole feed was read and every end-of-feed check passed.
   */
  readonly feed?: MaterializeManyFeed;
  /**
   * Fed operand names allowed to hold no id. A declared fed name that appears in no record is refused at the end of the
   * feed, because an operand that is empty is usually an upstream query that failed quietly. Naming something that is not
   * a fed operand is a {@link ValidationError}.
   */
  readonly mayBeEmpty?: readonly string[];
}

/**
 * What one output of {@link CloudRoaring.materializeMany} came to: exactly what its `*Into` would have returned (a
 * {@link MaterializeResult}, published or refused with its `reason`), or `{ published: false, error }` for what it would
 * have thrown, or for what stopped it: a lost race ({@link WriteConflictError}), a publish whose outcome is unknown
 * ({@link TransientError}), a damaged operand ({@link IntegrityError}), a lapsed lease ({@link LeaseExpiredError}), a
 * pinned exclude that moved ({@link StaleOperandError}), memory ({@link BudgetExceededError}), or, for an output that names a
 * fed operand, a bad feed ({@link ValidationError}) or an erasure in this store while the call ran ({@link StaleOperandError}
 * with `reason: 'erased'`).
 */
export type MaterializeManyOutcome =
  MaterializeResult | { readonly published: false; readonly error: Error };

/** The result of {@link CloudRoaring.materializeMany}. */
export interface MaterializeManyRun {
  /** One per output, in the order given: one output's refusal or error never stops another. */
  readonly outputs: MaterializeManyOutcome[];
  /**
   * What the call did: the groups it ran, its requests by class, its budget and memory, and the figures of each operand
   * and output.
   */
  readonly stats: MaterializeManyStats;
}

/**
 * {@link MaterializeManyOptions} for a **dry run**: every output is computed exactly as the call would compute it, and
 * judged against its `dest` as its publish would be, and nothing is written. See {@link CloudRoaring.materializeMany}.
 */
export interface MaterializeManyDryRunOptions extends MaterializeManyOptions {
  /** `true` makes the call a dry run: every output is computed and judged, and nothing is written. */
  readonly dryRun: true;
}

/**
 * What one output of a dry run would come to, with nothing written: its size, what its `dest` holds now, and the bound
 * its publish would be refused for now. `published` is always `false`, so code that branches on it never takes a dry
 * run for a publish.
 */
export interface MaterializeDryRunResult {
  /** Always `true`: the output was computed and judged, not published. */
  readonly dryRun: true;
  /** Always `false`: nothing was written. */
  readonly published: false;
  /** Distinct ids the output would hold. */
  readonly cardinality: number;
  /** What `dest` holds now: `null` when it has no current generation, or its object is gone. Always read. */
  readonly cardinalityBefore: number | null;
  /** The bound a publish of the output would be refused for, judged now; absent when it would publish. */
  readonly wouldRefuse?: MaterializeRefusal;
}

/**
 * What one output of a dry run came to: a {@link MaterializeDryRunResult}, or `{ published: false, error }` for what its
 * publish would have thrown or what stopped it, as on a call that publishes.
 */
export type MaterializeManyDryRunOutcome =
  MaterializeDryRunResult | { readonly published: false; readonly error: Error };

/** The result of {@link CloudRoaring.materializeMany} with `dryRun: true`. */
export interface MaterializeManyDryRun {
  /** One per output, in the order given. */
  readonly outputs: MaterializeManyDryRunOutcome[];
  /**
   * What the dry run did: the groups it ran, its requests by class, its budget and memory, and the figures of each
   * operand and output.
   */
  readonly stats: MaterializeManyStats;
}

/** A dry run's value inside the call, with the requests its judgement made. */
interface DryRunValue extends MaterializeDryRunResult {
  readonly reads: number;
}

/** What a handle shows the store that it does not show a caller. */
interface HandleView {
  readonly ref: SegmentRef;
  readonly pinnedAt: PinnedAt | undefined;
  /** The lease error a read of the handle must throw now, or `undefined`. */
  readonly leaseError: () => LeaseExpiredError | undefined;
}

/**
 * Marks a segment so one from another copy of this package is recognised; `Symbol.for` is the same symbol in every
 * copy. The mark is read only to name the refusal: a store belongs to one copy, so a segment of another copy always
 * comes from another store and is refused with a message that says so. The number at the end of the key is raised
 * if the mark changes meaning.
 */
const SEGMENT_BRAND: unique symbol = Symbol.for('cloudbitmaps.roaring.segment/1');

/** Set by the `Segment` class, whose private state it reads. */
let viewOf: (segment: Segment) => HandleView;
/** The store that made a segment: one reference compare per handle per call. Set by the `Segment` class. */
let originOf: (segment: Segment) => object;

/** What a refused handle was in the call: its role, or where it sits in a `materializeMany` call. */
type HandleRole = string;

/**
 * Refuse, with a {@link ValidationError} and before any request, a handle that the store `origin` did not make: a
 * value that is not a segment, a segment of another store, or a segment of another installed copy of this package.
 * The messages never name the segment, the namespace or a key.
 */
function assertOneStore(
  verb: string,
  role: HandleRole,
  h: unknown,
  origin: object,
): asserts h is Segment {
  if (h instanceof Segment) {
    if (originOf(h) === origin) return;
    throw new ValidationError(
      `${verb}: ${role} belongs to another store; combine segments of one store: open each with this store's segment()`,
    );
  }
  if (
    typeof h === 'object' &&
    h !== null &&
    (h as Record<symbol, unknown>)[SEGMENT_BRAND] === true
  ) {
    throw new ValidationError(
      `${verb}: ${role} comes from another installed copy of @cloudbitmaps/roaring, so it belongs to another store; install one copy and combine segments of one store`,
    );
  }
  throw new ValidationError(`${verb}: ${role} must be a segment from this store's segment()`);
}

const MATERIALIZE_MANY_KEYS = [
  'operands',
  'dryRun',
  'outputs',
  'keep',
  'pin',
  'maxBufferedBytes',
  'budget',
  'publishConcurrency',
  'concurrency',
  'allowAbsentOperands',
  'after',
  'through',
  'feed',
  'mayBeEmpty',
] as const;
/**
 * The fields of {@link CombineOptions} a `materializeMany` call does not take at its top level (an output takes the
 * write options), read by name as a read or combine reads its own, so one inherited or held in a getter is refused.
 */
const MATERIALIZE_MANY_MISPLACED = outside(CALL_KEYS.into, MATERIALIZE_MANY_KEYS);

/** The keys of a `materializeMany` call's options it does not take: every own one it does not list, and the misplaced. */
function unknownManyKeys(options: object): string[] {
  const unknown = Object.keys(options).filter(
    (k) => !(MATERIALIZE_MANY_KEYS as readonly string[]).includes(k),
  );
  const bag = options as Record<string, unknown>;
  for (const k of MATERIALIZE_MANY_MISPLACED) {
    if (!unknown.includes(k) && bag[k] !== undefined) unknown.push(k);
  }
  return unknown;
}
const MATERIALIZE_MANY_OUTPUT_KEYS = [
  'dest',
  'expr',
  'exclude',
  'guard',
  'allowEmpty',
  'metadata',
  'audit',
  'keep',
] as const;

/** The default of `maxBufferedBytes`: 256 MiB. */
const DEFAULT_MAX_BUFFERED_BYTES = 256 * 1024 * 1024;
const DEFAULT_PUBLISH_CONCURRENCY = 8;
const DEFAULT_BATCH_CONCURRENCY = 1;
/** Pins taken at once. */
const PIN_PARALLELISM = 16;

/** What an `*Into` verb wrote: the new generation of the destination, and whether it became current. */
export interface MaterializeResult {
  /**
   * The generation written. Present even when refused: the refusal deleted that object, unless the destination's
   * row changed while it was writing, which leaves it in the bucket, an orphan a later load's collection takes; until
   * then a rollback onto it needs `allowUnknown`.
   */
  readonly generation: number;
  /**
   * Whether this generation is now the destination's current one.
   *
   * `false` when the guard refused the result: an empty one over a non-empty destination, or one outside
   * `guard`'s bounds. Branch on it: a refusal is reported, not thrown, so a caller that ignores it sees a
   * successful-looking result for a write that deliberately did not happen.
   */
  readonly published: boolean;
  /** Set only when `published` is false. A lost race throws {@link WriteConflictError} rather than appearing here. */
  readonly reason?: MaterializeRefusal;
  /** Ids in the generation. */
  readonly cardinality: number;
  /**
   * What the destination held when the guard judged it — `null` when it had no current generation, **or when
   * no bound needed it**. It is taken only when a bound will use it: `allowEmpty: true` with neither
   * `guard.minRetained` nor `guard.maxGrowth` skips it, and this is `null` even though `dest` was non-empty. When the destination's row
   * carries a summary of its current generation the count comes from the row and the object is not read; a row with
   * none (one a rollback left when it could not open the key, one a registry of your own stores without one, or one this store cannot use) costs
   * one object-header fetch.
   */
  readonly cardinalityBefore: number | null;
  /** Non-empty chunks in the generation. */
  readonly chunkCount: number;
  /** Bytes of the written object. */
  readonly size: number;
  /**
   * The superseded generations collected after publishing. Empty when nothing was published — and **also
   * empty on a successful publish** unless you passed `keep`, because a materialisation collects nothing by
   * default. See {@link CombineOptions.keep}.
   */
  readonly collected: readonly number[];
}

/**
 * The deps every write-side helper on the store shares: raw storage + registry + the store's codec/crypto/clock, and
 * the store's read retry for the reads a write makes along the way (undefined when the store's retry is off).
 */
interface LifecycleDeps {
  readonly storage: IStorageDriver;
  readonly registry: IRegistryDriver;
  readonly codec: CodecInterface;
  readonly clock: Clock;
  /** The store's random source, which spreads a publish's waits between fresh writes whether or not reads retry. */
  readonly rng: Rng;
  /** The source of each written generation's identity. */
  readonly entropy: Entropy;
  readonly keystore?: IKeystore;
  readonly requireEncryption?: boolean;
  readonly readRetry?: RetryingOptions;
}

/** How the store names a group value that is an object to `typeof` but configures nothing, by its built-in tag. */
const NOT_A_GROUP: Readonly<Record<string, string>> = {
  Null: 'null',
  Array: 'an array',
  Map: 'a Map',
  Set: 'a Set',
  Boolean: 'a boxed boolean',
  Number: 'a boxed number',
  String: 'a boxed string',
};

/** The three fields a pinned batch operand carries, from what the pin holds. */
function wholePin(at: PinnedAt): {
  readonly pinnedGeneration: number | null;
  readonly pinnedVersion: string | null;
  readonly pinnedFingerprint: string | null;
} {
  return {
    pinnedGeneration: at.generation,
    pinnedVersion: at.version,
    pinnedFingerprint: at.fingerprint,
  };
}

/**
 * The store: Roaring bitmap segments kept as write-once `.crbm` generations in the storage you give it, read through
 * a bounded in-memory cache. Build one per process from a backend,
 * `new CloudRoaring({ storage: new S3Storage({ bucket }) })`; building does no I/O. `store.segment(name)` is a handle
 * for `has`, `count`, `iterate` and the combines, and `store.load(ref, ids)` replaces a segment's contents with a new
 * generation.
 */
export class CloudRoaring {
  private readonly engine: SegmentEngine;
  /** This store's identity: every handle it makes carries this object, and a combine compares it by reference. */
  private readonly origin: object = Object.freeze({});
  private readonly cache: BoundedLru<string, CodecBitmap>;
  /** The store's retry options, for a pinned engine to read through as the store's own does; undefined when off. */
  private readonly retryOptions: RetryingOptions | undefined;
  private readonly crbmSource: CrbmStorageChunkSource | undefined;
  private readonly clock: Clock;
  private readonly rng: Rng;
  private readonly entropy: Entropy;
  private readonly metrics: IMetricsSink;
  // The store's own drivers, kept so the lifecycle helpers and the `*Into` verbs reuse them instead of making
  // you re-pass deps. `storageDriver` is set only when `storage` was a raw IStorageDriver (a pre-built StorageChunkSource has
  // no underlying driver to write through).
  private readonly storageDriver: IStorageDriver | undefined;
  private readonly registry: IRegistryDriver | undefined;
  // The backend itself, for its optional `checkLifecycle`; `undefined` for a bare driver or a source.
  private readonly backend: StorageBackend | undefined;
  private readonly keystore: IKeystore | undefined;
  private readonly requireEncryption: boolean;
  /** Resolved store-level per-op budget (null = disabled); the admin scans use it, with a per-op override. */
  private readonly budget: Budget | null;
  /**
   * Moved at the start and at the end of each `eraseSubject` this store runs. A `materializeMany` call with a feed records
   * it when it begins and is refused once it has moved: it reads caller memory, which no erasure can reach.
   */
  private erasureEpoch = 0;
  /** How many `eraseSubject` calls of this store are running: while any is, every check of the counter counts as moved. */
  private erasuresRunning = 0;

  /**
   * Refuse any option key the store does not take, at the top level or inside a group, naming each one.
   *
   * An option the store ignored would do nothing and look as if it had — a typo'd `cache.maxChunk`, a key from
   * another library's config spread into this one — so every key is checked against {@link OPTION_KEYS}.
   */
  private static rejectUnknownOptions(options: CloudRoaringOptions): void {
    // A nullish or non-object bag never reaches `resolveStorageSource` — the constructor reads
    // `options.seams?.clock` first and would throw a raw TypeError. Report it here, typed, instead.
    if (options === null || options === undefined || typeof options !== 'object') {
      throw new ValidationError(
        'CloudRoaring needs an options object with a `storage` key — got ' +
          (options === null ? 'null' : typeof options),
      );
    }
    const bag = options as unknown as Record<string, unknown>;
    const unknown: Array<{ group: OptionGroup | null; key: string }> = [];
    for (const key of Object.keys(bag)) {
      if (!(OPTION_KEYS.top as readonly string[]).includes(key)) unknown.push({ group: null, key });
    }
    const groups = Object.keys(OPTION_KEYS).filter((g): g is OptionGroup => g !== 'top');
    for (const group of groups) {
      const value = bag[group];
      if (value === undefined) continue;
      const offOk = group === 'retry' || group === 'budget';
      if (value === false && offOk) continue;
      // A group that is not an object configures nothing: `encryption: true` would build a cleartext store. The
      // built-in tag, not `instanceof`, so a boxed `new Boolean(true)` and a Map from another realm are caught.
      const tag = Object.prototype.toString.call(value).slice(8, -1);
      if (typeof value !== 'object' || value === null || NOT_A_GROUP[tag] !== undefined) {
        const got = typeof value !== 'object' ? typeof value : NOT_A_GROUP[tag];
        throw new ValidationError(
          `CloudRoaring's \`${group}\` must be an object${offOk ? ' or `false`' : ''} — got ${got}`,
        );
      }
      const known = OPTION_KEYS[group] as readonly string[];
      for (const key of Object.keys(value)) if (!known.includes(key)) unknown.push({ group, key });
    }
    if (unknown.length === 0) return;
    const takes = (keys: readonly string[]): string => keys.map((k) => `\`${k}\``).join(', ');
    const named = [...new Set(unknown.map((u) => u.group))];
    throw new ValidationError(
      `CloudRoaring does not take ${takes(unknown.map((u) => (u.group === null ? u.key : `${u.group}.${u.key}`)))}. ` +
        named
          .map((g) =>
            g === null
              ? `The store takes ${takes(OPTION_KEYS.top)}.`
              : `\`${g}\` takes ${takes(OPTION_KEYS[g])}.`,
          )
          .join(' ') +
        ' https://github.com/cloudbitmaps/cloudbitmaps/blob/main/docs/guide/api-reference.md#build-a-store--new-cloudroaringoptions',
    );
  }

  /**
   * A seam the store calls through must have the methods it calls. Without this a `clock` with no `now`, an `rng` with
   * no `next` or a keystore with no `createDek` builds a store that throws a raw `TypeError` at its first load or read.
   */
  private static rejectHollowSeams(options: CloudRoaringOptions): void {
    const seams: Array<[unknown, string, readonly string[]]> = [
      [options.seams?.clock, 'seams.clock', ['now', 'sleep']],
      [options.seams?.rng, 'seams.rng', ['next']],
      [options.encryption?.keystore, 'encryption.keystore', ['createDek', 'openDek']],
    ];
    const entropy: unknown = options.seams?.entropy;
    if (entropy !== undefined && typeof entropy !== 'function') {
      throw new ValidationError(
        "CloudRoaring's `seams.entropy` must be a function `(length) => Uint8Array` returning that many random bytes",
      );
    }
    for (const [seam, name, needs] of seams) {
      if (seam === undefined) continue;
      const has = (m: string): boolean =>
        seam !== null && typeof (seam as Record<string, unknown>)[m] === 'function';
      if (seam === null || typeof seam !== 'object' || !needs.every(has)) {
        throw new ValidationError(
          `CloudRoaring's \`${name}\` must be an object with ${needs.map((m) => `\`${m}()\``).join(' and ')}`,
        );
      }
    }
  }

  /**
   * Refuse a `cache` or `encryption` value that can never be honoured, by the name the caller wrote. The sizes reach
   * the caches under their own internal names, so left to them an error would name `maxEntries` or `maxBytes`; and
   * `encryption.required` must be exactly a boolean, since the read path took a truthy string for `true` while every
   * write path did not, which refused cleartext reads and still wrote cleartext.
   */
  private static rejectBadValues(options: CloudRoaringOptions): void {
    const cache = options.cache;
    if (cache !== undefined) {
      requirePositiveInt('cache.maxChunks', cache.maxChunks);
      requirePositiveInt('cache.readerMax', cache.readerMax);
      requirePositiveInt('cache.readerMaxBytes', cache.readerMaxBytes);
      const ttl: unknown = cache.ttlMs;
      if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0)) {
        throw new ValidationError(
          `cache.ttlMs must be a finite number above 0 (milliseconds); got ${typeof ttl === 'string' ? JSON.stringify(ttl) : String(ttl)}`,
        );
      }
    }
    requireBool("CloudRoaring's `encryption.required`", options.encryption?.required);
  }

  /**
   * Builds a store. Only `storage` is required: pass a backend such as `S3Storage` or `MemoryStorage`. `cache`,
   * `encryption`, `retry`, `metrics`, `budget` and `seams` tune it. An option it does not take, a `cache` size or `ttlMs`
   * that is not a usable number, an `encryption.required` that is not a boolean, or a seam missing a method the store
   * calls, throws `ValidationError`.
   */
  constructor(options: CloudRoaringOptions) {
    CloudRoaring.rejectUnknownOptions(options);
    CloudRoaring.rejectHollowSeams(options);
    CloudRoaring.rejectBadValues(options);
    const clock = options.seams?.clock ?? new SystemClock();
    const rng = options.seams?.rng ?? new SystemRng();
    const entropy = options.seams?.entropy ?? systemEntropy;
    // Wrap the user sink so a throwing/buggy sink can never break I/O (observability is best-effort).
    const metrics = safeMetrics(options.metrics ?? NOOP_METRICS);
    const cache = new BoundedLru<string, CodecBitmap>({
      maxEntries: options.cache?.maxChunks ?? DEFAULT_CACHE_MAX_CHUNKS,
      ttlMs: options.cache?.ttlMs,
      clock,
    });
    // Resolve the storage seam, hand a backend the metrics sink, and wrap the source in the read retry: `wireStore`.
    const wired = wireStore(options, clock, rng, metrics);
    this.retryOptions = wired.retryOptions;
    // Resolve the denial-of-wallet budget once (validates; `false` ⇒ null = disabled) and share it between the
    // engine (count/iterate/combines) and the facade's admin scans (subjectReport/eraseSubject).
    this.budget = resolveBudget(options.budget, DEFAULT_BUDGET);
    const deps: EngineDeps = {
      storage: wired.storage,
      cache,
      codec: flagshipCodec(), // the facade injects the flagship codec; core stays codec-agnostic
      clock,
      metrics,
      budget: this.budget,
    };
    this.engine = new SegmentEngine(deps);
    this.cache = cache;
    // The UNWRAPPED `.crbm` source, kept for `pin()` — the only reader that resolves a specific generation.
    // `undefined` when the caller supplied a pre-built source, which has nothing to pin.
    this.crbmSource = wired.source instanceof CrbmStorageChunkSource ? wired.source : undefined;
    this.clock = clock;
    this.rng = rng;
    this.entropy = entropy;
    this.metrics = metrics;
    // Keep the raw drivers for the lifecycle helpers (see the fields above). They use the raw drivers directly —
    // a one-shot admin op surfaces a transient fault to the caller rather than retrying under the hood — except for
    // the reads a load's guard and an erasure make along the way, which take the store's read retry (`readRetry`),
    // since a read is safe to repeat and one fault there would otherwise fail the whole write.
    this.storageDriver = wired.driver;
    this.registry = wired.registry;
    if (this.registry !== undefined) REGISTRY_OF.set(this.origin, this.registry);
    this.backend = wired.backend;
    this.keystore = options.encryption?.keystore;
    this.requireEncryption = options.encryption?.required ?? false;
  }

  /**
   * The write-side deps, from the store's own drivers, for the lifecycle helpers and the `*Into` verbs. Requires
   * the store to have been constructed with a **backend**, which supplies both halves: an `IStorageDriver` to
   * write generations through (a pre-built `StorageChunkSource` has none) and the registry holding the pointer
   * every write publishes.
   */
  private lifecycleDeps(op: string): LifecycleDeps {
    if (this.storageDriver === undefined) {
      throw new UnsupportedError(
        `${op} needs the store built with a storage backend — S3Storage, GcsStorage, AzureBlobStorage, ` +
          `LocalFsStorage or MemoryStorage. A pre-built StorageChunkSource is read-only: it has no ` +
          `IStorageDriver underneath to write generations through. Build the store on one of those backend ` +
          `classes to write.`,
      );
    }
    if (this.registry === undefined) {
      throw new UnsupportedError(
        `${op} needs a storage backend — S3Storage, GcsStorage, AzureBlobStorage, LocalFsStorage or ` +
          `MemoryStorage. A bare IStorageDriver has no generation pointer to publish through, and there is ` +
          `no separate \`registry\` option: a backend carries it.`,
      );
    }
    return {
      storage: this.storageDriver,
      registry: this.registry,
      clock: this.clock,
      rng: this.rng,
      entropy: this.entropy,
      codec: flagshipCodec(), // facade injects the flagship codec
      keystore: this.keystore,
      requireEncryption: this.requireEncryption,
      readRetry: this.retryOptions,
    };
  }

  /**
   * Get a handle to a segment. Validates the name (non-empty, well-formed, within the encoded-length cap). The options
   * are a plain object holding `{ namespace }` and nothing else: any other own key, enumerable or not, is refused with
   * {@link ValidationError}, by name, since a misspelt `namespace` would otherwise address the default namespace, and a
   * deadline such as `expiresAt` would be left unread. A class instance, or an object built on another, is refused too,
   * since it can carry an option no scan of its own keys sees. A key whose value is `undefined` is read as absent, so a
   * spread of options keeps working.
   */
  segment(name: string, options?: SegmentOptions): Segment {
    if (typeof name === 'object' && name !== null) {
      throw new ValidationError(
        Array.isArray(name)
          ? "segment: the name is a string, store.segment('name'), not an array"
          : 'segment: the name is a string, not a ref: for a ref, call store.segment(ref.segment, { namespace: ref.namespace })',
      );
    }
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        throw new ValidationError('segment: options must be an object such as { namespace }');
      }
      // A plain object of any realm has a prototype whose own prototype is null.
      const proto = Object.getPrototypeOf(options) as object | null;
      if (proto !== null && Object.getPrototypeOf(proto) !== null) {
        throw new ValidationError(
          'segment: options must be a plain object such as { namespace }, not a class instance or an object built on another',
        );
      }
      const unknown = Object.getOwnPropertyNames(options).filter(
        (k) => k !== 'namespace' && (options as Record<string, unknown>)[k] !== undefined,
      );
      if (unknown.length > 0) {
        throw new ValidationError(
          `segment: unknown option${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}; ` +
            'a handle takes { namespace } only',
        );
      }
    }
    const ref: SegmentRef = { segment: name, namespace: options?.namespace };
    validateSegmentRef(ref);
    refuseReservedNamespace(ref.namespace);
    return makeSegment({
      engine: this.engine,
      origin: this.origin,
      ref,
      clock: this.clock,
      metrics: this.metrics,
      materialize: (dest, ids, op, options) => this.materialize(dest, ids, op, options),
      pinned: (r, l, at) => this.pinSegment(r, l, at),
      combineEngine: (handles) => this.engineForCombine(handles),
    });
  }

  /**
   * Write `ids` as a **new generation of `dest`** and publish it — the shared body of the `*Into` verbs. An `*Into`
   * materialisation is a load, and publishes the same way (hard invariant 1): every load that finds a row fences its
   * publish on the row's token, and every load that finds none on that absence, guarded or not; a guarded load (the
   * default, since the empty refusal needs the size of the current generation) also fences on the pointer it judged
   * (`expectFrom`). The destination's previous generation stays readable until the publish lands (readers re-resolve
   * within `cache.genTtlMs`).
   *
   * This routes through `loadSegment` rather than writing the generation itself, and that is the whole point
   * of it. A materialisation is a load whose ids happen to come from a combine instead of from upstream, so
   * everything `load()` learned the hard way applies unchanged: the generation is written UNPUBLISHED, the
   * guard runs while the old generation is still authoritative, the publish is fenced as above, and a refused
   * object is reclaimed only when a re-read finds the row unchanged (the same token, or one that differs only in
   * its leases), `destroyed`, or gone, or finds key material on it when the load wrote cleartext; under any other
   * row it is kept (hard invariant 1: deleting it after a purge-and-recreate would put a live row over a missing
   * generation).
   *
   * Where the row is gone, or keyed over a cleartext write, the object's footer must match what the load wrote, and
   * the delete passes the version that read reported, so on a storage driver that reports `conditionalDelete` an
   * object put under the number since is kept. Where the row is unchanged or `destroyed`, the check narrows the
   * window rather than closing it: the row read and the delete are two round trips, and the delete is by number,
   * since the write reports no version of the object it made. The other deletes a load leads to are by number too: its
   * collection deletes what a listing, or the row's list of kept generations, names below the pointer, and a drop's
   * sweep and a tombstoned segment's collection delete what a listing names under a `destroyed` row. The failure the
   * checks leave when they refuse is an orphan object, which costs storage until something collects it —
   * deliberately the cheaper side of the trade.
   *
   * Written and published in one step, with no guard, an empty combine — a typo'd operand, an `exclude` that
   * swallowed everything, an operand that had not loaded yet — would silently replace `dest` with an empty
   * generation: the same failure `load()`'s guard exists to prevent, on the same data, reachable without passing
   * any option at all.
   *
   * **A lost race throws.** `loadSegment` reports one as `reason: 'superseded'`; the `*Into` verbs throw
   * {@link WriteConflictError} for it, so a caller can `catch (WriteConflictError)`. That one refusal is
   * translated into the throw, and `MaterializeResult.reason` never carries it.
   *
   * **A `WriteConflictError` does not by itself mean nothing was published**, and that is worth knowing
   * before you write the retry. `'superseded'` covers five different causes — the write-once PUT collided,
   * the pointer moved, a row appeared where the load found none, the row's token changed, the row was purged —
   * and only the first two are always the "somebody beat us" the name suggests. A row can appear, and a token can
   * change, on a write that is not a supersession at all: a `setRetention` on the destination creates its row when it
   * has none, and rewrites it when it has one. On top of that, the collection pass that runs AFTER a successful
   * publish can raise the same error. So: treat it as "re-read the destination and decide",
   * never as "the write did not happen".
   *
   * **And by default it collects nothing**, unlike `load()`. See the `keep` default below.
   */
  private async materialize(
    dest: SegmentRef,
    ids: LoadInput | CombineChunks,
    op: string,
    options?: CombineOptions,
  ): Promise<MaterializeResult> {
    // A materialisation's `keep` collects every generation below the new one beyond it, which a destination that
    // earlier materialisations kept in full needs a listing for.
    const deps = { ...this.lifecycleDeps(op), collectByListing: true };
    // Read once, here: a getter or a proxy answering twice would otherwise be checked as one value and stored as another.
    const metadata = options?.metadata;
    let result: Awaited<ReturnType<typeof loadSegment>>;
    try {
      const loadOptions = {
        ...(options?.allowEmpty === undefined ? {} : { allowEmpty: options.allowEmpty }),
        ...(options?.guard === undefined ? {} : { guard: options.guard }),
        ...(metadata === undefined ? {} : { metadata }),
        // COLLECT NOTHING by default, which `loadSegment` does not — it keeps a grace window of 1 and deletes
        // the rest. By default a materialisation collects nothing: the guide states "**It deletes nothing**,
        // unlike `load()`. The destination's previous generations stay in the bucket until you collect them", and
        // the ownership table
        // puts that call on the operator. Inheriting `load()`'s collection would silently delete the
        // generations an operator's recovery story depends on — `rollbackSegment` refuses a collected target —
        // as a side effect of adding a guard whose entire purpose is preventing data loss. Opt in with `keep`.
        keep: options?.keep === undefined ? KEEP_EVERY_GENERATION : options.keep,
        ...(options?.audit === undefined ? {} : { audit: options.audit }),
      };
      result =
        ids instanceof CombineChunks
          ? await loadSegmentChunks(dest, ids.chunks, deps, loadOptions)
          : await loadSegment(dest, ids, deps, loadOptions);
    } finally {
      // As `load()` does: this store's view of `dest` is behind whatever just happened, and a throw can still have
      // published first. Left alone, the store read its own write's predecessor: indefinitely, with no timed refresh.
      this.engine.invalidate(dest);
    }
    // Checked on `reason` alone, not `published && reason`: the compiler narrows a const through an equality
    // test, so after this throw `reason` is provably a `MaterializeRefusal` and the return below type-checks
    // without an assertion. `'superseded'` only ever accompanies `published: false` anyway.
    const reason = result.reason;
    if (reason === 'superseded') {
      // The object is durable, but this call's write may not be the one that made it current: a concurrent writer
      // published a higher generation of `dest` between our numbering and our publish, or a write that renewed the
      // row over ours left us unable to tell it from another writer's. Ours may then be an orphan no reader will
      // resolve. Returning it here would name `generation` as "the destination's new current generation" — which is
      // what `MaterializeResult` documents it to be, and it could be false. The destination may hold someone else's
      // content.
      //
      // A throw rather than a flag: every other write path in the library reports a lost race loudly, and a
      // materialisation that silently did not take effect is the one outcome a caller cannot detect on its
      // own.
      // `size > 0` distinguishes the two ways a materialisation loses the race, and the operator needs them
      // apart: the object either exists (an orphan, collected by the first load that collects once a generation
      // above it is current or deleted by the refusal itself when the destination was dropped meanwhile; or current
      // but not provably this call's, when a write renewed the row's `pointerId` over it) or was never written at all,
      // because the write-once PUT itself collided. Telling someone to look for an
      // orphan that does not exist is a wasted investigation.
      // Deliberately does NOT assert which of the four causes it was. "A newer generation was published first"
      // is wrong for two of them: a `setRetention` on the
      // destination bumps the row's token without publishing anything, and a purge leaves no row at all.
      // Telling an operator to go looking for a newer generation that does not exist costs a real
      // investigation. `size > 0` is the one thing this path can state as fact.
      const wrote =
        result.size > 0
          ? `generation ${result.generation} was written and may not be current`
          : `nothing was written — another writer took generation ${result.generation} first`;
      throw new WriteConflictError(
        `${op}: the destination "${dest.segment}" changed while this materialisation was in flight, so its ` +
          `result may not be the destination's current generation: ${wrote}. The pointer may have moved, the row may have been created or rewritten ` +
          `(a retention policy does either), dropped or purged. Re-read the destination and re-run.`,
      );
    }
    return {
      generation: result.generation,
      published: result.published,
      ...(reason === undefined ? {} : { reason }),
      cardinality: result.cardinality,
      cardinalityBefore: result.cardinalityBefore,
      chunkCount: result.chunkCount,
      size: result.size,
      collected: result.collected,
    };
  }

  /**
   * **A dry run:** every output computed exactly as the call would compute it, and judged against its `dest` as its
   * publish would be, with nothing written: no object, no pointer, no audit event. Each output's result says how many ids
   * it would hold, what its `dest` holds now, and the bound its publish would be refused for now (`wouldRefuse`). The
   * call reads its operands as a publishing call does, takes its feed if it has one, and fails an output for what would
   * fail its publish (a `dest` whose lease has ended, a destroyed one, a moved exclude, an erasure). It reads the operands as
   * the publishing call does, and for each output the reads a publish's guard makes: one registry read for `dest`'s size,
   * or two where its row has no usable summary. It holds the memory a publish would, so it fails for memory where one
   * would, and reports to the metrics sink as the same `materializeMany` op.
   *
   * What it reports holds for now only: a publish made later reads the operands and judges each `dest` as they are then.
   * To publish what was reviewed, call again without `dryRun`, on the same pinned handles or with the same feed (the
   * guide's recipe).
   */
  materializeMany(options: MaterializeManyDryRunOptions): Promise<MaterializeManyDryRun>;
  /**
   * The call with `dryRun` a switch held in a variable, optional or not: a {@link MaterializeManyDryRun} when it is
   * `true` and a {@link MaterializeManyRun} when it is `false` or absent, so with a `boolean` (or `boolean | undefined`)
   * the result is typed as either, and the flag passed says which. A literal `true` or `false`, and a call without
   * `dryRun`, are typed exactly, as by the forms either side of this one.
   */
  materializeMany<D extends boolean | undefined = undefined>(
    options: MaterializeManyOptions & { readonly dryRun?: D },
  ): Promise<D extends true ? MaterializeManyDryRun : MaterializeManyRun>;
  /**
   * **Many outputs, each operand read once per group.** Each output is an expression over named stored operands (`and`, `or`, `andNot`, nested
   * to depth 64) published as a new generation of its own `dest`, exactly as an `*Into` would publish it, but computed
   * together: each operand's chunks are read once for all the outputs that use them, instead of once per output and
   * once more for every scratch segment a nested expression would otherwise need.
   *
   * ```ts
   * const run = await store.materializeMany({
   *   operands: { us: store.segment('us'), engaged: store.segment('engaged'), optOut: store.segment('opt-out') },
   *   outputs: [
   *     { dest: store.segment('send-1'), expr: { and: ['us', 'engaged'] }, exclude: ['optOut'] },
   *     { dest: store.segment('send-2'), expr: { andNot: ['us', 'engaged'] } },
   *   ],
   *   keep: 3,
   * });
   * run.outputs[0]; // a MaterializeResult, or { published: false, error }
   * ```
   *
   * **Results.** `run.outputs[i]` is index-aligned with `outputs` and is exactly what output `i`'s `*Into` would have
   * returned (a {@link MaterializeResult}: published, or refused with its `reason`), or `{ published: false, error }` for
   * what it would have thrown. One output's refusal or error never stops another. The call itself throws only for bad
   * input ({@link ValidationError} naming the output index and path, before any request), an operand that names no
   * segment (unless `allowAbsentOperands`), and a `budget` its own plan exceeds, the last two before any chunk is read.
   *
   * **One generation per operand.** By default every stored operand is pinned for the call: read at the generation it had
   * when the call started, however long the call runs and whatever loads land meanwhile. That is one generation per
   * operand, not one instant across operands (two pins are two registry reads). `pin: false` reads live, as a combine does.
   *
   * **Every pinned operand an output subtracts is re-checked.** An output subtracts an operand when it is in its `exclude`
   * or under any entry of an `andNot` after the first, at any depth. Immediately before the publishes the call re-reads the
   * registry row of each such operand and compares its generation and incarnation, and the fingerprint of the current
   * object, with what was pinned (a name deleted and created again is a replacement though it is generation 0 again, and
   * an operand destroyed since it was pinned is replaced). If one was replaced, each output that subtracts it is
   * not published and carries {@link StaleOperandError}; the others publish. It costs one registry read per such operand per
   * group, and `stats.operands` carries every operand's pinned, start and end generation and whether it moved.
   *
   * **Memory.** Everything the pass holds resident is counted against `maxBufferedBytes` (default 256 MiB): each output's
   * buffered chunks, the operand streams' ranges, the chunks being evaluated, and the plan itself, and a call whose plan alone
   * passes it is refused before any chunk is read. When the outputs do not fit, they run in groups, each reading its operands
   * once (so the operand reads grow with the total output size over the budget), and a group's buffers are released only as
   * its publishes settle. A chunk count the index understated does not grow a group past the budget: the largest buffer is
   * dropped and that output re-runs alone. An output that cannot fit alone has `BudgetExceededError` as its result. The count
   * is the pass's own: process memory is more, measured at 1.6 times the ledger's high water on Linux and 2.5 to 5 times on
   * macOS on the in-memory backend (the guide has the shapes and what is not counted).
   *
   * **Untrusted bytes.** Every operand chunk is decoded through the checks on untrusted tier data. A key an operand's index
   * lists whose bytes are missing is an error for the outputs that read the operand, never an empty chunk.
   *
   * **Handles.** A handle anywhere in the call (an operand or a `dest`) whose lease has ended or was released is refused
   * before any request, as on the `*Into` verbs. A leased operand's lease is checked before each chunk key is read: a
   * lapse fails only the outputs that read that operand, never reads empty. Each `dest`'s lease is checked again just
   * before its publish.
   *
   * **The chunk cache is bypassed:** the pass reads through the storage source and never writes the decoded-chunk cache, so
   * a batch does not evict other readers' hot chunks. Each publish still invalidates its `dest` as an `*Into` does.
   *
   * **A limit of the form.** An output cannot name another output of the same call: a `dest` that is also an operand is
   * refused. Chain two calls.
   *
   * **A feed.** `feed: { names, records, counts }` adds operands that arrive as records in chunk-key order, for conditions
   * too many to hold or store. Each record is checked before the pass sees it (see {@link MaterializeManyFeedRecord}): a bad
   * feed is refused, never read as fewer members, and **a fed output is published only after the whole feed was read and every
   * end-of-feed check passed**, so a bad feed refuses every fed output and publishes none of them; outputs that name only
   * stored operands are unaffected. At the end of the feed `counts` must equal the ids the feed held for each name, and a
   * name that appeared in no record is refused unless it is in `mayBeEmpty`. A feed is read once, so the call runs its outputs
   * as one group and **`maxBufferedBytes` is required**: each record is converted to compressed bitmaps as it arrives, the key
   * in hand and its fed outputs are counted against the budget, and the call fails as soon as the count passes it, with
   * {@link BudgetExceededError} for every fed output. **Erasure:** a fed call is refused at its next record, and before each
   * fed publish, once `eraseSubject` has started in this store ({@link StaleOperandError}, `reason: 'erased'`).
   *
   * ```ts
   * await store.materializeMany({
   *   operands: { unsub: store.segment('global-unsub') },
   *   feed: {
   *     names: ['us', 'engaged'],
   *     records: warehouseRecords(), // yields { key, operands: { us: Uint32Array, engaged: Uint32Array } } by key
   *     counts: () => warehouseCounts(),
   *   },
   *   maxBufferedBytes: 512 * 1024 * 1024,
   *   outputs: [{ dest: store.segment('send-1'), expr: { and: ['us', 'engaged'] }, exclude: ['unsub'] }],
   *   keep: 12,
   * });
   * ```
   */
  materializeMany(
    options: MaterializeManyOptions & { readonly dryRun?: false },
  ): Promise<MaterializeManyRun>;
  /** The one body of the forms above. */
  async materializeMany(
    options: MaterializeManyOptions & { readonly dryRun?: boolean },
  ): Promise<MaterializeManyRun | MaterializeManyDryRun> {
    if (typeof options !== 'object' || options === null) {
      throw new ValidationError(
        'materializeMany needs an options object with `operands`, `outputs` and `keep`',
      );
    }
    // The erasure counter as the call begins: a fed call is refused once it has moved.
    const epochAt = options.feed === undefined ? 0 : this.epochNow();
    const unknown = unknownManyKeys(options);
    if (unknown.length > 0) {
      throw new ValidationError(
        `materializeMany: unknown option${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}`,
      );
    }
    // Read once, here: a getter or a proxy answering twice would be checked as one value and used as another.
    const dryRunIn: unknown = options.dryRun;
    if (dryRunIn !== undefined && typeof dryRunIn !== 'boolean') {
      throw new ValidationError('materializeMany: dryRun must be a boolean');
    }
    const dryRun = dryRunIn === true;
    const operandsIn: unknown = options.operands;
    const outputsIn: unknown = options.outputs;
    const keep = options.keep;
    const after = options.after;
    const through = options.through;
    // `null` is not the default: a switch is `true` or `false`, as on every call.
    const pinOption: unknown = options.pin === undefined ? true : options.pin;
    const feedIn: unknown = options.feed;
    const mayBeEmptyIn: unknown = options.mayBeEmpty;
    if (feedIn !== undefined && options.maxBufferedBytes === undefined) {
      throw new ValidationError(
        'materializeMany: maxBufferedBytes is required with a feed: the feed is read once, so the call runs as one group and the budget is what bounds it',
      );
    }
    const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    const publishConcurrency = options.publishConcurrency ?? DEFAULT_PUBLISH_CONCURRENCY;
    const concurrency = options.concurrency ?? DEFAULT_BATCH_CONCURRENCY;
    const budgetOption = options.budget;
    const allowAbsentOperands = options.allowAbsentOperands;
    if (typeof pinOption !== 'boolean')
      throw new ValidationError('materializeMany: pin must be a boolean');
    if (allowAbsentOperands !== undefined && typeof allowAbsentOperands !== 'boolean') {
      throw new ValidationError('materializeMany: allowAbsentOperands must be a boolean');
    }
    if (typeof operandsIn !== 'object' || operandsIn === null || Array.isArray(operandsIn)) {
      throw new ValidationError('materializeMany: operands must be an object of name to segment');
    }
    if (!Array.isArray(outputsIn) || outputsIn.length === 0) {
      throw new ValidationError('materializeMany: outputs must be a non-empty array');
    }
    const names = Object.keys(operandsIn);
    const handles = new Map<string, Segment>();
    for (const name of names) {
      const handle = (operandsIn as Record<string, unknown>)[name];
      assertOneStore('materializeMany', `operands["${name}"]`, handle, this.origin);
      handles.set(name, handle);
    }
    // `mayBeEmpty` names fed operands, which the feed checks; without a feed it can name nothing.
    if (mayBeEmptyIn !== undefined && feedIn === undefined) {
      if (!Array.isArray(mayBeEmptyIn)) {
        throw new ValidationError(
          'materializeMany: mayBeEmpty must be an array of fed operand names',
        );
      }
      if (mayBeEmptyIn.length > 0) {
        const first: unknown = mayBeEmptyIn[0];
        const what =
          typeof first !== 'string'
            ? 'something that is not a name'
            : handles.has(first)
              ? `"${first}", a stored operand`
              : `"${first}", which is not an operand of this call`;
        throw new ValidationError(
          `materializeMany: mayBeEmpty names ${what}; it names fed operands, and this call has no feed`,
        );
      }
    }
    const operandKeys = new Set([...handles.values()].map((h) => h.key()));
    const outputs: Array<{ spec: MaterializeManyOutput; dest: Segment }> = [];
    const destKeys = new Set<string>();
    (outputsIn as unknown[]).forEach((raw, i) => {
      if (typeof raw !== 'object' || raw === null) {
        throw new ValidationError(`outputs[${i}] must be an object`);
      }
      const bad = Object.keys(raw).filter(
        (k) => !(MATERIALIZE_MANY_OUTPUT_KEYS as readonly string[]).includes(k),
      );
      if (bad.length > 0) {
        throw new ValidationError(
          `outputs[${i}]: unknown option${bad.length > 1 ? 's' : ''} ${bad.map((k) => `"${k}"`).join(', ')}`,
        );
      }
      const spec = raw as MaterializeManyOutput;
      const dest: unknown = spec.dest;
      assertOneStore('materializeMany', `outputs[${i}].dest`, dest, this.origin);
      if (operandKeys.has(dest.key())) {
        throw new ValidationError(
          `outputs[${i}].dest is also an operand of the call: one call is one pass over operands that do not change under it, so chain two calls`,
        );
      }
      if (destKeys.has(dest.key())) {
        throw new ValidationError(
          `outputs[${i}].dest names a segment another output of the call writes`,
        );
      }
      destKeys.add(dest.key());
      outputs.push({ spec, dest });
    });
    // A ceiling the store was built with applies to a call that names none, as it does to every other operation; only a
    // store left on the library default lets the call size its own from its plan.
    const storeCeiling =
      this.budget === null || this.budget.maxRequests !== DEFAULT_BUDGET.maxRequests
        ? this.budget
        : undefined;
    const budget =
      budgetOption === undefined ? storeCeiling : resolvePerOpBudget(budgetOption, this.budget);
    // Every expression and option is checked here, with no operand pinned and no request made.
    const operandSpecs = (pins: ReadonlyMap<string, PinnedAt | undefined>): CombineManyOperand[] =>
      names.map((name) => {
        const handle = handles.get(name)!;
        const seg = viewOf(handle);
        const pinnedAt = pins.get(handle.key());
        const operand = {
          name,
          ref: seg.ref,
          ...(handle.lease === undefined ? {} : { check: () => this.assertLease(handle) }),
          current: (read?: { readonly fingerprint?: boolean }) =>
            this.currentRowOf(seg.ref, read?.fingerprint === true),
        };
        return pinnedAt === undefined ? operand : { ...operand, ...wholePin(pinnedAt) };
      });
    const request = (pins: ReadonlyMap<string, PinnedAt | undefined>) => ({
      operands: operandSpecs(pins),
      outputs: outputs.map(({ spec, dest }) => ({
        expr: spec.expr,
        ...(spec.exclude === undefined ? {} : { exclude: spec.exclude }),
        ...(spec.allowEmpty === undefined ? {} : { allowEmpty: spec.allowEmpty }),
        ...(spec.guard === undefined ? {} : { guard: spec.guard }),
        ...(spec.metadata === undefined ? {} : { metadata: spec.metadata }),
        ...(spec.keep === undefined ? {} : { keep: spec.keep }),
        beforePublish: () => this.assertLease(dest),
        // What a settled publish proves it sent: a published one wrote its object and moved the pointer, a refused one
        // wrote its object and deleted it. A dry run's judgement wrote nothing, and read the row and maybe the object.
        requestsOf: (result: MaterializeResult | DryRunValue) =>
          'dryRun' in result
            ? { get: result.reads, put: 0 }
            : { get: 0, put: result.published ? 2 : 1 },
        publish: (
          chunks: AsyncIterable<{ readonly chunkKey: number; readonly bitmap: CodecBitmap }>,
          write: {
            readonly keep: number;
            readonly allowEmpty?: boolean;
            readonly guard?: LoadGuard;
            readonly metadata?: GenerationMetadata;
          },
        ): Promise<MaterializeResult | DryRunValue> =>
          dryRun
            ? this.judgeOutput(viewOf(dest).ref, chunks, write)
            : this.materialize(viewOf(dest).ref, new CombineChunks(chunks), 'materializeMany', {
                ...write,
                ...(spec.audit === undefined ? {} : { audit: spec.audit }),
              }),
      })),
      keep: keep as number,
      ...(after === undefined ? {} : { after }),
      ...(through === undefined ? {} : { through }),
      maxBufferedBytes,
      publishConcurrency,
      concurrency,
      ...(budget === undefined ? {} : { budget }),
      ...(allowAbsentOperands === undefined ? {} : { allowAbsentOperands }),
      ...(feedIn === undefined ? {} : { feed: this.feedOf(feedIn, mayBeEmptyIn, epochAt) }),
      ...(dryRun ? { dryRun: true } : {}),
    });
    const compiled = compileCombineMany(request(new Map()));
    // A handle anywhere whose lease has ended or was released is refused before any request, as the `*Into` verbs refuse one.
    for (const { dest } of outputs) this.assertLease(dest);
    for (const handle of handles.values()) this.assertLease(handle);
    this.lifecycleDeps('materializeMany');
    const crbm = this.crbmSource;
    if (crbm === undefined) {
      throw new UnsupportedError(
        'materializeMany needs the `.crbm` storage source — pass a backend or a raw IStorageDriver as `storage`',
      );
    }
    // One pin per segment, shared by every name that holds it. A handle passed already pinned is used as it is.
    const held = new Map<string, { at: PinnedAt | undefined; handle: Segment }>();
    for (const [name, handle] of handles) {
      const key = handle.key();
      const at = handle.pinnedAt;
      const prior = held.get(key);
      if (prior === undefined) {
        held.set(key, { at, handle });
      } else if (prior.at !== undefined && at !== undefined) {
        if (!samePin(prior.at, at)) {
          throw new ValidationError(
            `materializeMany: operand "${name}" holds a segment another operand holds, ${twoPins(prior.at, at)}: one call reads a segment at one generation`,
          );
        }
      } else if (prior.at !== undefined || at !== undefined) {
        if (!pinOption) {
          throw new ValidationError(
            `materializeMany: operand "${name}" holds a segment another operand holds, ${twoPins(prior.at, at)}: one call reads a segment at one generation`,
          );
        }
        if (at !== undefined) held.set(key, { at, handle });
      }
    }
    const pins = new Map<string, PinnedAt | undefined>();
    const toPin: Array<[string, Segment]> = [];
    for (const [key, { at, handle }] of held) {
      if (at !== undefined) pins.set(key, at);
      else if (pinOption) toPin.push([key, handle]);
      else pins.set(key, undefined);
    }
    // Timed from the first request, the pins, to the last publish, as an `*Into` call is timed around its read and write.
    const metricsOn = this.metrics !== NOOP_METRICS;
    const work = async () => {
      const taken = await mapWithConcurrency(
        toPin,
        PIN_PARALLELISM,
        async ([key, handle]) => [key, (await handle.pin()).pinnedAt] as const,
      );
      for (const [key, at] of taken) pins.set(key, at);
      const live = new Map([...pins].filter((e): e is [string, PinnedAt] => e[1] !== undefined));
      const pinnedSource = new PinnedStorageChunkSource(crbm, live);
      const source =
        this.retryOptions === undefined
          ? pinnedSource
          : new RetryingStorageChunkSource(pinnedSource, this.retryOptions);
      const final = rebindCombineMany(compiled, operandSpecs(pins));
      return runCombineMany(final, {
        source,
        codec: flagshipCodec(),
        clock: this.clock,
        ...(metricsOn ? { metrics: this.metrics } : {}),
      });
    };
    const run = metricsOn
      ? await timeOp(this.metrics, this.clock, 'materializeMany', work)
      : await work();
    const results = run.outputs.map((o) => {
      if (!o.ok) {
        return {
          published: false as const,
          error: o.error instanceof Error ? o.error : new Error(String(o.error)),
        };
      }
      if (!('dryRun' in o.value)) return o.value;
      const v = o.value;
      const judged: MaterializeDryRunResult = {
        dryRun: true,
        published: false,
        cardinality: v.cardinality,
        cardinalityBefore: v.cardinalityBefore,
        ...(v.wouldRefuse === undefined ? {} : { wouldRefuse: v.wouldRefuse }),
      };
      return judged;
    });
    return dryRun
      ? { outputs: results as MaterializeManyDryRunOutcome[], stats: run.stats }
      : { outputs: results as MaterializeManyOutcome[], stats: run.stats };
  }

  /**
   * A dry run's publish of one output: count what the finished chunks hold, and judge that size against `dest` as a
   * load would, writing nothing.
   */
  private async judgeOutput(
    dest: SegmentRef,
    chunks: AsyncIterable<{ readonly chunkKey: number; readonly bitmap: CodecBitmap }>,
    write: { readonly allowEmpty?: boolean; readonly guard?: LoadGuard },
  ): Promise<DryRunValue> {
    let cardinality = 0;
    for await (const chunk of chunks) cardinality += chunk.bitmap.size;
    const judged = await judgeLoad(dest, cardinality, this.lifecycleDeps('materializeMany'), {
      ...(write.allowEmpty === undefined ? {} : { allowEmpty: write.allowEmpty }),
      ...(write.guard === undefined ? {} : { guard: write.guard }),
    });
    return {
      dryRun: true,
      published: false,
      cardinality,
      cardinalityBefore: judged.cardinalityBefore,
      ...(judged.wouldRefuse === undefined ? {} : { wouldRefuse: judged.wouldRefuse }),
      reads: judged.reads,
    };
  }

  private epochNow(): number {
    return this.erasureEpoch;
  }

  /**
   * Whether an erasure has started in this store since `at` was read, or was running when it was: one that is still
   * running is seen by the count of those running, and one that has ended since by the counter, which its end moved.
   * The one check every call that reads caller memory uses.
   */
  private epochMoved(at: number): boolean {
    return this.erasuresRunning > 0 || this.epochNow() !== at;
  }

  /** A call's feed with the store's erasure counter: read once here, checked by the combine before any record is read. */
  private feedOf(feed: unknown, mayBeEmpty: unknown, epochAt: number): CombineManyFeed {
    if (typeof feed !== 'object' || feed === null || Array.isArray(feed)) {
      throw new ValidationError(
        'materializeMany: feed must be an object with names, records and counts',
      );
    }
    const f = feed as Record<string, unknown>;
    return {
      names: f.names as string[],
      records: f.records as AsyncIterable<MaterializeManyFeedRecord>,
      counts: f.counts as CombineManyFeed['counts'],
      ...(mayBeEmpty === undefined ? {} : { mayBeEmpty: mayBeEmpty as string[] }),
      epoch: { moved: () => this.epochMoved(epochAt) },
    };
  }

  /**
   * The registry row of `ref`, read straight from the registry, not from a snapshot: a re-check must see a move. With
   * `fingerprint`, the current generation's object is opened too (one tail read, as a pin of it makes), and its
   * fingerprint is returned beside the row: a generation's number is identified by its row and its object, since a number
   * can be taken again once its object is gone.
   */
  private async currentRowOf(
    ref: SegmentRef,
    fingerprint: boolean,
  ): Promise<{ generation: number | null; token: string; fingerprint?: string | null } | null> {
    const registry = this.requireRegistry('materializeMany');
    if (fingerprint && this.crbmSource !== undefined) {
      const crbm = this.crbmSource;
      const at = await this.withRetries(() => crbm.pinGeneration(ref));
      const colon = at?.version.indexOf(':') ?? -1;
      if (at !== null && colon >= 0) {
        return {
          generation: at.generation,
          token: at.version.slice(colon + 1),
          fingerprint: at.fingerprint,
        };
      }
    }
    const row = await this.withRetries(() => registry.get(ref));
    if (row === null) return null;
    // A row that resolves no generation holds none, whatever number a tombstone keeps; a row with no current
    // generation reports none already.
    return {
      generation: row.status === 'destroyed' ? null : row.currentGen,
      token: pointerIdOf(row),
    };
  }

  /** Throw what a read of, or a publish to, `handle` must throw now: its lease error, if it has one. */
  private assertLease(handle: Segment): void {
    const lease = viewOf(handle).leaseError();
    if (lease !== undefined) throw lease;
  }

  /**
   * **Subject access (GDPR Art. 15 / CCPA right-to-know): which segments is this id a member of?**
   *
   * Enumerates the **registered** segments (via the store's own `registry`) and does a `has(id)` on each — no
   * drivers to re-pass. Complete only over registered segments (every loaded segment has a row, so build the
   * store on the backend the loads used). There is deliberately **no `id → segments` reverse index** — that would
   * tax every load for a rare request; this admin scan is `O(registered segments)` and touches no hot path. Needs
   * a storage backend (throws {@link UnsupportedError} otherwise).
   *
   * **Scope: one `namespace`, or `{ allNamespaces: true }`, never both** (both throws `ValidationError`, as does
   * neither). A segment loaded with no `namespace` is in no namespace you can name: only `{ allNamespaces: true }`
   * reaches it. `'_default'`, the label the export tool and the disaster-recovery samples print, and the bucket's
   * object keys use, for such a segment, is an ordinary namespace name here, and passing it scans a namespace of that name, not those segments.
   *
   * **Current as of the registry row, not as of the reader's cache.** Each segment's resolved generation is
   * compared with the row the scan listed, and a segment whose cached generation differs is re-resolved before the
   * read, so a load or an erasure from another process shows at once — whatever `cache.genTtlMs` is, `0` included.
   * The comparison is on the generation **and** the row's token, so a segment retired, purged and loaded again from
   * generation 0 while this store held its old generation 0 is told apart too.
   *
   * **A destroyed segment is searched as {@link CloudRoaring.eraseSubject} searches it.** No read resolves a
   * tombstone, so the id is a member of none, but a cleartext `destroySegment` (`allowCleartext`), or a `dropSegment`
   * whose sweep missed an object a load was still writing, leaves objects anyone with bucket access can read. Each
   * object left under the tombstone is opened newest first until one holds the id, and the segment is then listed in
   * `tombstones`, never in `segments`. A crypto-shredded segment's own objects are sealed under a key no row holds and are
   * never a holder: it is listed only when an object left under it in the clear holds the id. The cost is one listing per destroyed segment in scope (1 request when nothing is left), and for each
   * object opened a tail read and, where its index lists the id's chunk, a chunk read (two tail reads for an encrypted
   * object, which never holds the id): 7 requests for a cleartext destroy with 3 objects, 21 for 10. The budget is
   * charged one unit for each object opened past the one the row names, as `eraseSubject` charges. A report that runs
   * out, or whose listing or read fails after the store's retry, rejects rather than under-reporting, so one leftover
   * object that cannot be opened makes every report over its scope reject until it is removed (`generations(ref)` lists
   * what is left, `dropSegment` deletes it). A report refused for budget while it searches a destroyed segment reports
   * `spent` as `limit + 1`, a lower bound.
   */
  async subjectReport(
    id: number,
    options: { concurrency?: number; budget?: BudgetOption } & (
      { namespace: string; allNamespaces?: false } | { allNamespaces: true; namespace?: undefined }
    ),
  ): Promise<SubjectReport> {
    checkOptions(options, 'subjectReport', CALL_KEYS.subjectReport, ['allNamespaces']);
    options ??= {} as typeof options; // plain JS: no options reads as no scope, which requireScope refuses
    const registry = this.requireRegistry('subjectReport');
    requireScope(options, 'subjectReport'); // tenancy: explicit namespace, or an { allNamespaces: true } ack
    validateConcurrency(options.concurrency); // fail fast before the (possibly huge) registry scan
    const budget = resolvePerOpBudget(options.budget, this.budget); // partial override inherits the store's tightening
    splitId(id); // fail fast on a non-u32 id even when no segments are registered
    // Bounded INCREMENTALLY: draining the whole registry and only then checking the budget would refuse the
    // work after paying for the list — measured at 20,000 records buffered under `maxRequests: 2`. This is a
    // GDPR Art. 15 entry point plausibly wired to end-user traffic, so resident memory must be O(budget), not
    // O(fleet size).
    const recs = await collectWithinBudget(
      // A subject cannot be in a due-index row, and charging this request's budget for them would refuse a
      // GDPR Art. 15 report for a reason unrelated to the subject.
      excludingReservedRows(registry.list(options.namespace)),
      budget,
      'subjectReport',
    );
    // The scan charged one unit a segment; each object opened under a tombstone past the one its row names is
    // charged too, to the same call-wide count, as `eraseSubject` charges them.
    let opens = 0;
    const charge = (): void => {
      opens += 1;
      // A refusal part-way through the search does not know what the whole search needs, so it says "more than"
      // and reports the bound plus one, a lower bound, as an enumeration stopped at its bound does.
      if (budget !== null && recs.length + opens > budget.maxRequests) {
        throw new BudgetExceededError(
          `subjectReport would fan out to more than ${budget.maxRequests} units, over the per-op budget: the search ` +
            `under a destroyed segment was abandoned at that point, so no exact total is available. Raise ` +
            `\`budget.maxRequests\`, override it per-op, or set \`budget: false\``,
          {
            option: 'budget.maxRequests',
            limit: budget.maxRequests,
            spent: budget.maxRequests + 1,
          },
        );
      }
    };
    // Bounded fan-out of `has()` across registered segments. Order-preserving ⇒ deterministic result. A has()
    // fault propagates (a report that can't read a segment must fail loud, not silently under-report).
    const membership = await mapWithConcurrency(
      recs,
      options.concurrency ?? DEFAULT_ADMIN_CONCURRENCY,
      async (rec): Promise<{ tombstone: boolean; ref: SubjectSegmentRef } | null> => {
        const ref: SegmentRef = { segment: rec.segment, namespace: rec.namespace };
        if (rec.status === 'destroyed') {
          // No read resolves a destroyed row, so the id is a member of none. A cleartext destroy, or a drop whose
          // sweep left an object, leaves objects anyone with bucket access reads, which `eraseSubject` searches and
          // deletes: search them the same way, charged as it charges them.
          const deps = this.lifecycleDeps('subjectReport');
          const storage =
            budget === null
              ? deps.storage
              : new OpenChargingStorage(deps.storage, rec.currentGen, charge);
          const held = await findIdUnderTombstone(ref, id, { ...deps, storage });
          return held === null ? null : { tombstone: true, ref };
        }
        // The row this scan just listed is authoritative; the reader's snapshot may be up to `cache.genTtlMs` behind
        // it, or have no timed refresh (`genTtlMs: 0`). An access report must not lag another process's load or
        // erasure, so a segment whose snapshot is not the listed row's is forgotten before the read. The snapshot's
        // version is `<generation>:<pointerId>` (invariant 2: the number restarts at 0 once a row is purged, and is taken
        // again once its object is deleted, and every write that leads there renews the row's pointerId), so a retired
        // name loaded again is told apart too, followed by `#` and the fingerprint of the object its reader opened, which
        // is left out here. Only a segment whose resolution differs is re-resolved: one whose row has not moved, or has
        // moved only by a lease or a policy write, keeps its snapshot and costs no extra read.
        if (this.crbmSource !== undefined) {
          const held = await this.crbmSource.currentVersion(ref);
          const listed = rec.currentGen === null ? null : `${rec.currentGen}:${pointerIdOf(rec)}`;
          if (rowVersionOfLive(held) !== listed) this.engine.invalidate(ref);
        }
        return (await this.engine.has(ref, id)) ? { tombstone: false, ref } : null;
      },
    );
    const listed = membership.filter((m) => m !== null);
    const segments = listed.filter((m) => !m.tombstone).map((m) => m.ref);
    const tombstones = listed.filter((m) => m.tombstone).map((m) => m.ref);
    return { id, segments, tombstones, scannedSegments: recs.length };
  }

  /**
   * **Subject erasure (GDPR Art. 17): remove an id from every segment it's in, with the bit physically gone
   * from the bucket on return for each segment the ledger reports `erased: true`.** A noncurrent version, a replica
   * or a backup keeps the old object until its own lifecycle removes it.
   *
   * **Scope: one `namespace`, or `{ allNamespaces: true }`, never both** (both throws `ValidationError`, as does
   * neither). A segment loaded with no `namespace` is in no namespace you can name: only `{ allNamespaces: true }`
   * reaches it. `'_default'`, the label the export tool and the disaster-recovery samples print, and the bucket's
   * object keys use, for such a segment, is an ordinary namespace name here, and passing it scans a namespace of that name, not those segments.
   *
   * For each **registered** segment the id is a member of, `eraseIdFromSegment` rewrites the current generation
   * without the id — every chunk streamed through, one bit cleared — publishes the rewrite **fenced on the
   * generation it was derived from**, and collects the generation that held the bit. A segment whose current
   * generation does not hold the id is searched anyway, every generation in its bucket: a retained superseded one
   * can still hold it, and so can one above the pointer after a {@link CloudRoaring.rollback}, which the rollback
   * could make current again. Each holder is deleted — below the pointer by a `keep: 0` collection, above it one
   * by one, re-proved against the row first — and the generations above the pointer that never held the id stay
   * as rollback targets, but for any object no read of the segment can open, which goes whatever the id. An entry
   * says `erased: true` only once the call has listed the bucket and read what is left: **no generation of the
   * segment holds the id**. The returned per-segment record is your **erasure ledger** —
   * persist it / route it to your audit sink as the proof of deletion (when you pass `audit`, an audit event is also
   * emitted per segment erased: `segment.rewrite` for a rewrite, `segment.collect` where only other generations held
   * the id and nothing was rewritten). A segment where the erasure deleted only objects no read of it can open (a first
   * load's sealed under a key no row holds) found the id in none, so the ledger does not list it; the audit sink gets
   * `segment.collect` for it with no `fromGeneration`, which is the only record of that deletion. A segment whose call
   * deleted a generation and then did not finish (`erased: false`, or a throw) also gets a `segment.collect` for the
   * generations it deleted (or found already deleted while deleting), with no `fromGeneration`; a delete whose
   * outcome it
   * could not learn is in no event. The ledger's `erased`, not the event, says whether it finished.
   *
   * Uses the backend's **own** two halves, so the membership check and the rewrite provably run
   * over the same generation. Requires the store built with a **backend** (throws
   * {@link UnsupportedError} otherwise; a pre-built `StorageChunkSource` store has no `IStorageDriver` to write
   * through; build the store on a backend instead).
   *
   * **One contract remains** (an integrator obligation the library cannot check): **do not load the segment
   * while erasing from it.** A load that lands after the rewrite carries whatever its source held, and the
   * library cannot know that source was meant to exclude the id. Quiesce loads of the affected segments for the
   * duration, or fix the source first and load after. A writer that lands *during* the rewrite is caught: the
   * rewrite's publish is refused **by the fence** — the publish lands its compare-and-swap only
   * while the pointer is still on the generation the rewrite streamed — and the entry says `note: 'superseded'`,
   * so re-run. Forward-only alone would NOT refuse it: the rewrite's number goes above everything listed near the row's own numbers,
   * so the rewrite would out-rank the newer generation and then collect it.
   *
   * A racing **erasure** is caught before that, and reported the same way. It collects with `keep: 0`, taking
   * every generation below its new pointer — the one this rewrite is streaming, and the object this rewrite
   * just wrote — so the loser can find its own inputs deleted mid-flight. That surfaces as an outcome rather than
   * an error, read off the row: a moved pointer is a `'superseded'` entry, which a re-run settles, and a segment
   * that a concurrent `dropSegment` tombstoned or a retention sweep purged is left out of the ledger. A tombstoned
   * segment is still searched: a cleartext object left under it that holds the id is deleted, with everything under
   * the tombstone, and the entry reads `erased: true`. So is a segment whose row names no generation yet (a retention
   * policy set before its first load): a first load's object that holds the id is deleted, once the row's `pointerId`
   * is renewed so that the load, if still running, is refused at its publish, and the entry reads `erased: true`. An
   * encrypted first load's object there cannot be searched, so it is deleted whatever the id: on an encrypted store,
   * an erasure of any id refuses an encrypted first load in flight that has written its object onto a segment made
   * ahead of its data. Each such delete, and each of a holder above the pointer, names the object the erasure read:
   * on a storage driver that reports `conditionalDelete`, another erasure of the id that deletes it first, followed by
   * a load that takes the number freed and publishes, does not lose that load's generation to this erasure's delete,
   * which is refused, and the entry says what the row says; on one that does not, it can.
   *
   * **Read `note` on any `erased: false` entry — the two reasons mean different things.** `'superseded'` means
   * another writer (a load, another erasure, or a rollback) moved the pointer, or replaced an object the call meant to
   * delete, mid-call, so **this call** did not erase the id. Re-run: it erases the id if it is still there, and lists
   * nothing for the segment if a racing erasure of the same id already removed it. Do not read `'superseded'` as
   * "the id is still present" — read it as "not done by this call, and the re-run settles it".
   * `` `error: …` `` is a per-segment fault (caught so one segment can't discard the whole ledger) and it can land
   * on either side of the publish: if the rewrite had not published, the id is still there and a re-run erases
   * it; if the publish succeeded and only the **collection** of the old generation failed, the id is already
   * absent from every read and what remains is an object in the bucket that still contains the bit. The same
   * note, after a publish, can mean a rollback moved the pointer back onto a generation that still holds the id
   * while the collection ran — then the id is served again, and the entry says so rather than `erased: true`. A
   * re-run searches every generation in the bucket, so it rewrites or collects what is left and usually reports
   * `erased: true`; {@link SubjectErasureEntry.note} says what else a re-run can report. Re-running is otherwise safe
   * and idempotent: a segment the id is no longer in is not listed. Admin-only path;
   * `O(registered segments + superseded generations)`, no hot-path cost: a segment whose current generation lacks
   * the id is searched generation by generation, one open for each other generation in its bucket, and with the
   * keep-everything default of the `*Into` verbs that is one per generation the segment ever had. The per-op
   * `budget` is charged one unit for each segment and one for each generation opened beyond the one its row names, so
   * a fleet with long histories can exhaust it where the segment count alone would not. A generation is charged at its
   * first open only: a later open of it in the call, a retry of a failed read included, costs no more units. A segment
   * that exhausts the budget is
   * reported `erased: false` with an `error:` note, before it deletes anything (the one refusal that can come after a
   * rewrite is the last check for a generation a concurrent writer left behind), and the
   * rest of the scan continues: the call itself does not throw for it. Per-subject crypto-shred is infeasible (a subject's bit is
   * co-mingled in a shared container), so this is the single-subject erasure route; whole-segment/tenant erasure
   * is `dropSegment` / the `destroySegment`/`eraseNamespace` free functions.
   */
  async eraseSubject(
    id: number,
    options: { audit?: IAuditSink; concurrency?: number; budget?: BudgetOption } & (
      { namespace: string; allNamespaces?: false } | { allNamespaces: true; namespace?: undefined }
    ),
  ): Promise<EraseSubjectResult> {
    // An erasure in progress counts as one that moved: a call feeding on caller memory is refused from the start. One refused
    // for its options still moves the counter: conservative, so an erasure is never missed.
    this.erasureEpoch++;
    checkOptions(options, 'eraseSubject', CALL_KEYS.eraseSubject, ['allNamespaces']);
    options ??= {} as typeof options; // plain JS: no options reads as no scope, which requireScope refuses
    this.erasuresRunning++;
    try {
      return await this.eraseSubjectRun(id, options);
    } finally {
      this.erasuresRunning--;
      this.erasureEpoch++;
    }
  }

  private async eraseSubjectRun(
    id: number,
    options: NonNullable<Parameters<CloudRoaring['eraseSubject']>[1]>,
  ): Promise<EraseSubjectResult> {
    const deps = this.lifecycleDeps('eraseSubject');
    requireScope(options, 'eraseSubject'); // tenancy: explicit namespace, or an { allNamespaces: true } ack
    validateConcurrency(options.concurrency); // fail fast before the (possibly huge) registry scan
    const budget = resolvePerOpBudget(options.budget, this.budget); // partial override inherits the store's tightening
    splitId(id); // fail fast on a non-u32 id even when nothing is registered
    // Bounded incrementally — see subjectReport above. Art. 17 erasure is likewise reachable from ordinary
    // "delete my account" traffic, so the enumeration itself has to respect the budget.
    const recs = await collectWithinBudget(
      excludingReservedRows(deps.registry.list(options.namespace)),
      budget,
      'eraseSubject',
    );
    // The scan charged one unit a segment. A segment whose current generation lacks the id is searched generation by
    // generation, and each open past the current one is charged too, to the same call-wide count. With no budget
    // there is nothing to charge and the drivers are used as they are.
    let opens = 0;
    const charge = (): void => {
      opens += 1;
      checkBudget(budget, recs.length + opens, 'eraseSubject');
    };
    // Bounded fan-out. Each segment is an independent generation, so rewriting distinct segments concurrently is
    // safe. Per-segment faults stay isolated INSIDE each task — one failure never aborts the ledger — and the
    // pool preserves input order, so the ledger stays deterministic.
    const entries = await mapWithConcurrency(
      recs,
      options.concurrency ?? DEFAULT_ADMIN_CONCURRENCY,
      async (rec): Promise<SubjectErasureEntry | null> => {
        const ref: SegmentRef = { segment: rec.segment, namespace: rec.namespace };
        try {
          // The rewrite does its own membership check against the CURRENT registry generation — not the
          // engine's cached view, which may lag a load by up to `cache.genTtlMs`. An Art. 17 erasure must never
          // skip a segment because a read cache hasn't caught up yet.
          const result = await eraseIdFromSegment(
            ref,
            id,
            budget === null
              ? deps
              : { ...deps, storage: new OpenChargingStorage(deps.storage, rec.currentGen, charge) },
            { audit: options.audit },
          );
          if (result.reason === 'not-member' || result.reason === 'absent') return null;
          if (result.reason === 'no-generation') return null; // a row with no data yet holds no id
          if (result.reason === 'destroyed') return null;
          return {
            segment: rec.segment,
            namespace: rec.namespace,
            erased: result.erased,
            fromGeneration: result.fromGeneration,
            generation: result.generation,
            note: result.erased ? undefined : result.reason,
          };
        } catch (err) {
          return {
            segment: rec.segment,
            namespace: rec.namespace,
            erased: false,
            note: `error: ${errorKind(err) ?? (err instanceof Error ? err.name : 'Error')}: ${
              err instanceof Error ? err.message : String(err)
            }`, // the class lets a note be matched to the guide's table
          };
        } finally {
          // Whatever the outcome, this process's own view of the segment is now suspect: a landed rewrite
          // deleted the generation our caches were built on, and a refused one means somebody else's did.
          // Without this the erasing store keeps answering `true` for the id it just reported erased — out of
          // RAM, with no storage read for any control to intercept. `finally`, not the happy path: a rewrite
          // that published and then THREW on its collect is precisely the case where this view is stale, and
          // it is reachable from an ordinary retirement landing mid-call.
          //
          // Swallowed, because a `finally` that throws replaces the outcome above it: it would escape the
          // per-segment catch, abort the whole ledger, and discard the error it was masking — breaking the
          // isolation this fan-out promises. Dropping cache entries cannot fail today; this keeps that from
          // becoming a whole-run failure if it ever can.
          try {
            this.engine.invalidate(ref);
          } catch {
            /* best-effort: never let cache bookkeeping discard a segment's result */
          }
        }
      },
    );
    const erasedFrom = entries.filter((e): e is SubjectErasureEntry => e !== null);
    return { id, erasedFrom, scannedSegments: recs.length };
  }

  /**
   * Every generation still in the bucket for this segment, ascending, with the current one marked.
   *
   * What the bucket holds, not what the segment has ever been — collection deletes superseded objects, so this is
   * the grace window plus whatever has not been collected yet. It is the set {@link CloudRoaring.rollback} can
   * choose from, which is the reason to look at it. One registry read and one listing; it does not open the objects.
   * Each entry says whether the row knows the generation (`known`): a known generation needs no `allowUnknown`; an unknown
   * one does, except below a row's pointer when the row has no usable record or the target is older than a full one reaches.
   * No entry is `current` on a destroyed segment: its row keeps the pointer it had, but no read resolves through it.
   *
   * Needs a backend.
   */
  async generations(ref: SegmentRef): Promise<GenerationEntry[]> {
    ref = validateRef(ref, 'generations');
    return listGenerations(ref, this.lifecycleDeps('generations'));
  }

  /**
   * Whether a read of this segment would find anything — the "do I already have this?" question, as one
   * registry point read.
   *
   * There is no `create` in this library: {@link CloudRoaring.segment} is a validated address and does no I/O,
   * so naming a segment can never collide with an existing one. A segment starts existing when something is
   * first loaded into it, and this is how you ask whether that has happened.
   *
   * **Not the same as `count() > 0`.** A segment loaded with no ids exists and counts zero. Distinguishing
   * "never loaded" from "loaded, and genuinely empty" is the thing `count()` cannot do and the reason this
   * exists. It is `false` for a segment whose row was minted ahead of its first load (by `setRetention`) and
   * for a `destroyed` tombstone, because a read answers empty in both cases.
   *
   * One state answers `true` where a read still gives you nothing: a torn restore (a live pointer whose object
   * was deleted) makes reads of the object *throw* rather than answer empty, while a cold `count()` answers the number
   * its row records — `checkConsistency` is the call for that.
   *
   * Not a lock: the answer can change the moment it returns. If it has to hold, use the fence built for that —
   * `load`'s `guard`, or `expectFrom`/`expectToken` on a publish. Needs a storage backend.
   *
   * ```ts
   * if (!(await store.exists({ segment: 'users' }))) {
   *   await store.load({ segment: 'users' }, idsFromUpstream);
   * }
   * ```
   */
  async exists(ref: SegmentRef): Promise<boolean> {
    ref = validateRef(ref, 'exists');
    return segmentExists(ref, this.requireRegistry('exists'));
  }

  /**
   * Every segment the registry knows about, streamed — optionally scoped to one namespace.
   *
   * The registry is already the list of your segments, which is why you should not keep a second one beside it:
   * a hand-maintained list is a source of truth that drifts from this one the first time a load fails halfway.
   *
   * **An admin/discovery call, not a request-path one.** This is the registry's own enumeration — a paged
   * LIST over the `registry/` prefix — so its cost grows with the size of the fleet rather than with what you
   * are looking for.
   *
   * Scoping to a namespace narrows the LIST prefix, so it really is the difference between reading one tenant
   * and reading all of them.
   *
   * It streams, and stopping the iteration stops the scan. It reads the registry directly and is not retried: a
   * transient fault part-way through ends the loop with that error, and calling `segments()` again scans from the
   * start.
   *
   * Yields `destroyed` tombstones and rows with `currentGen: null`, because a filtered enumeration that looks
   * complete is worse than an honest one — filter on `status`/`currentGen` yourself, or ask
   * {@link CloudRoaring.exists} the narrower question. Needs a storage backend.
   *
   * ```ts
   * for await (const s of store.segments({ namespace: 'active-daily' })) {
   *   console.log(s.segment, s.currentGen, s.status);
   * }
   * ```
   */
  segments(options: { namespace?: string } = {}): AsyncIterable<SegmentInfo> {
    checkOptions(options, 'segments', CALL_KEYS.segments);
    options ??= {};
    if (options.namespace !== undefined) {
      // Synchronously, at the call, where `listSegments` (an async generator, which refuses the reserved
      // namespace too for a direct caller) would only throw at the first iteration.
      validateSegmentRef({ segment: 'x', namespace: options.namespace });
      refuseReservedNamespace(options.namespace);
    }
    return listSegments(this.requireRegistry('segments'), options);
  }

  /**
   * Move this segment's pointer **back** to a generation still in the bucket — the one write in the library that
   * is not forward-only.
   *
   * Forward-only is right for a writer: a load whose ids came from upstream loses nothing by being out-raced, and
   * letting it regress would let a slow loader silently undo a fast one. It is wrong for an operator who has
   * looked at the segment, decided the current generation is wrong, and knows which one they want. So this is
   * reachable only by asking for it by name — no sweep, retry or reconciliation calls it — and it is audited
   * (`segment.rollback`), because every other pointer move can be reconstructed from "a load happened" and this
   * one cannot.
   *
   * It refuses rather than guesses. The row records, in `knownGens`, the generations its loads and rollbacks made
   * current, each with the footer checksum of its object, and a rollback moves only onto one of those: a generation the
   * row does not know (a load that wrote its object and died before the publish, a refused load's object, an object
   * sealed under a key no row holds, a load published after the point a registry was restored to) throws
   * {@link ValidationError} before any request to storage, and a known one whose object carries another checksum than
   * the recorded one throws {@link IntegrityError}, with or without a keystore, since the footer is in the clear. A
   * generation not in the bucket (collected, or never written) throws `NotFoundError` naming what *is* available, a
   * destroyed segment (crypto-shredded, destroyed in the clear or dropped) throws {@link ValidationError}, because no
   * generation resolves through a destroyed row, and a target that is cleartext under an encrypted segment, or
   * encrypted under a cleartext one, throws {@link IntegrityError} from
   * one tail read of it, because every read would refuse it. Rolling to the generation already current is a no-op that
   * reports itself, once one footer read finds its object in the bucket (and the one the row recorded); when the object is
   * gone it throws `NotFoundError` naming what is.
   *
   * The same tail read (and a range read when the target's index is longer than it) gives the target's id count and
   * metadata, which the rollback writes into the row with the pointer, so a reader that sees the target as current sees
   * what describes it. The store's keystore opens an encrypted target for this; without it, or when it cannot open the
   * key (it holds none of the key's KEKs, one it holds does not unwrap it, or it throws `TransientError` or times out
   * as `AbortSignal.timeout()` and the AWS SDK report a timeout), a rollback onto a known generation still happens,
   * opening nothing, and the row carries no summary of the target. Any other failure of the keystore is
   * thrown. A swap of the pointer that gets no answer, or that meets a conflict, is settled by reading the row: one
   * that landed, the row's pointer being at the target over a write this call sent (the write token, on a registry that
   * reports them), is checked as any is, and otherwise its `TransientError` is thrown, or a `WriteConflictError` after
   * a conflict, with no move recorded. After the swap the target's
   * footer is read once more, and the pointer put back if the object is gone or is another.
   *
   * It deletes nothing. The generations above the new pointer stay put — which is what makes this reversible —
   * and are then *above* `currentGen`, where collection never looks, and still known to the row, so rolling forward onto
   * one needs no flag. They remain until loads pass them (the first load whose
   * number one of them holds numbers above them all, those within 1,024 of what the row names and any contiguous run
   * touching them, and collection then keeps `keep` of what is below its pointer, the
   * generation that load superseded first), {@link CloudRoaring.dropSegment}
   * deletes them, or {@link CloudRoaring.eraseSubject} does: all of those present when it rewrites, and, when the
   * current generation does not hold the id, only those holding it and any no read of the segment can open, whatever
   * the id. An operator who has just undone a bad load should not have the
   * evidence collected out from under them, while a rollback target that still holds erased data would make the
   * erasure undoable.
   *
   * `{ allowUnknown: true }` moves onto a present object the row does not vouch for, or one whose checksum differs from
   * the recorded one, as long as it is the segment's kind of object, opens, and names the generation, and records it as
   * known (over a usable record; a row with none stays without one). On an encrypted segment, outside the two cases the pointer alone decides (below), it also needs the key: with no keystore, or one that holds none of the key's KEKs or
   * one that does not unwrap it, it is refused with `KeyUnavailableError` before the target is read, since an object
   * sealed under a key no row holds passes every check that needs no key, and a key service that did not answer in
   * time is thrown as `TransientError`, to retry. Every move the row did not vouch for is audited with `unknown: true`.
   * Two cases are decided by the pointer alone: a target below it needs no flag, no key and no checksum check, and the
   * move is audited the same way. They are a row with no usable `knownGens` (a registry that drops the field, or a pointer
   * moved by hand), and a target numbered below the bound of a full record (128 entries or more, leased ones included),
   * which is its least recently current entry that no lease names (an `*Into` destination keeps every generation in the
   * bucket and names only the newest 128). A generation a publish with a smaller `keep` no longer names but that stays in
   * the bucket (a lease spared it, or its delete failed) needs `allowUnknown` until a later listing collects it.
   *
   * Needs a backend.
   */
  async rollback(
    ref: SegmentRef,
    toGeneration: number,
    options: { audit?: IAuditSink; allowUnknown?: boolean } = {},
  ): Promise<RollbackResult> {
    ref = validateRef(ref, 'rollback');
    checkOptions(options, 'rollback', CALL_KEYS.rollback, ['allowUnknown']);
    options ??= {};
    const deps = this.lifecycleDeps('rollback');
    try {
      return await rollbackSegment(ref, toGeneration, deps, options);
    } finally {
      // The pointer moved under this store's cached view — and unlike a load, it moved to content the caches may
      // still be holding from before. Drop it either way.
      this.engine.invalidate(ref);
    }
  }

  /**
   * **Replace this segment's contents** with `input`, as one new immutable generation, and make it current.
   *
   * `input` is ids (any sync or async iterable of integers in `[0, 2^32)`), or a whole bitmap: `{ bitmap }`, anything
   * with `serialize('portable')` such as `roaring`'s `RoaringBitmap32`, or `{ serialized }`, portable Roaring bytes.
   * A bitmap is checked (size cap, structure, safe deserializer) before the first request, written from its own
   * containers with no per-id work, and gives the generation chunk for chunk what its ids would. An
   * iterable with a `serialize` method (a `RoaringBitmap32`, another copy's bitmap, or a `RoaringBitmap`
   * of this package) passed as ids loads as `{ bitmap }` and is not iterated. A `Uint8Array` or `Buffer` passed as ids is
   * refused with `ValidationError`, since each byte would load as an id, even when it has a `serialize` of its own:
   * pass bytes as `{ serialized }`.
   *
   * Ids are held whole in memory before the object is written: the generation's bitmaps and a buffer of up to about 28
   * MB. Ids that already ascend can be loaded with `sorted: true` instead, which writes them one chunk at a time while
   * the object uploads, so the load holds one chunk and the writer's index (up to about 7 MiB, about 8 MiB for an
   * encrypted segment, derived), whatever the segment's size, and writes the same object ({@link LoadOptions.sorted}).
   *
   * The whole write path in one call: take the next generation number, write the object, check the result is
   * plausible, move the pointer, collect what the move superseded. Composed by hand those are four functions and
   * the one that gets left out is the last, so segments quietly accumulate superseded generations nobody pays
   * attention to and everybody pays for.
   *
   * ```ts
   * const r = await store.load({ segment: 'audience:active' }, idsFromWarehouse, {
   *   guard: { minRetained: 0.5 }, // refuse a load that would drop more than half the segment
   * });
   * if (!r.published) console.warn(`load refused: ${r.reason}`);
   * ```
   *
   * `metadata` attaches a small record of your own to the generation: a flat object of string keys and string or finite
   * number values, at most 1,024 bytes as canonical JSON and no key over 128 bytes. A record that breaks a rule throws
   * `ValidationError` before the load makes a request. It is copied when you call, stored in the generation's object,
   * and written to the segment's row with the generation's id count by the write that moves the pointer, so a reader
   * that sees the generation as current sees its metadata. It never changes after that, a rollback puts the target's own
   * back, and an erasure carries it over without scanning it, so keep a subject's id out of it. It is sealed under the
   * segment's key on an encrypted segment.
   *
   * **A load REPLACES.** Whatever the stream contains is what the segment contains afterwards, so an upstream
   * query that returns fewer rows than usual is a shrink nobody asked for and an empty one is a wipe — both
   * reported as a successful write, because at the storage layer they are one. That is what `guard` and the
   * default empty refusal are for, and why they run **between** the write and the publish: the only moment where
   * the new content is known and the old one is still authoritative.
   *
   * **Branch on `published`.** A refusal is a normal outcome, not an exception — `published: false` with a
   * `reason`, in the same shape as a success — so a discarded result is a load that silently did nothing, and
   * with the empty guard on by default this verb refuses more readily than any other. Note the sibling `*Into`
   * verbs *throw* on the same superseded condition rather than reporting it; this one follows
   * `eraseIdFromSegment` instead, because three of its four refusals are expected guard outcomes rather than
   * faults.
   *
   * `'superseded'` means another writer got there first: another load took the same generation number, so this
   * one wrote nothing (`size: 0`), or the segment's registry row changed while the load was writing — another load
   * published, a retention change, a rollback or an erasure wrote the row, or the row was deleted.
   *
   * A refused load deletes the object it wrote before returning — it sits above `currentGen`, where generation
   * collection deliberately never looks — but only while the segment's registry row is unchanged (or differs only in
   * its leases), `destroyed` or gone, or has key material when the load wrote cleartext, which has no place in an
   * encrypted segment's bucket. Under a row that is gone or keyed, one read of the object's footer must match what the
   * load wrote first. Once another write has otherwise changed the row, the generation number it holds may name another
   * writer's object, and the row does not say whether that write took this number, so it leaves the orphan rather than risk
   * deleting live data. A publish never adds the orphan to the row's list, and a load's listing deletes it once a
   * generation above it is current, unless the row's list names it; where the row records none (after a rollback, or
   * with a `keep` above 64), that listing's window can keep it and, at a `keep` up to 64, record it, and the publishes
   * after carry it until the window pushes it out. Until it goes, a rollback onto it is refused unless `allowUnknown` is passed, since the list never names it (a list seeded
   * over a row with none can); with the override it publishes what no load published.
   *
   * **Collection is by name at any `keep` up to 64.** The segment's row records the generations a load keeps, so a load
   * that found nothing above the pointer deletes the generations its publish pushed out of the window and lists
   * nothing. It lists the segment's objects on every sixteenth generation, and on any load that met an object above the
   * pointer or whose check found the current generation's object gone, to take what the name-only passes leave, such as
   * an object a crashed load left below the pointer. A `keep` above 64 records no list and lists on every load, and so
   * does the first load of a row that records none, which then records it. {@link LoadResult.collected} then names
   * what the pass deleted by name, and one name may have been gone already.
   *
   * `input` cannot be a stream of this library (`iterate`, `everyNth`, `intersect`, `union`, `andNot`, as returned) that
   * read the segment being loaded, from this store or one built over the same registry driver: a load publishes over
   * whatever the segment is by then, so it would replace another writer's newer load with a result built from an older
   * one, and it throws {@link ValidationError}. Ids read from another store over another backend load as any ids do.
   * Two separate store instances over one bucket cannot be told apart, so this does not cover them; this release has no
   * fenced in-place update, so write the result into a new segment and point readers at it.
   *
   * What it **throws** for is a fault rather than an outcome: invalid options or ids, and a destroyed
   * segment (`ValidationError`); a key the keystore cannot provide (`KeyUnavailableError`); a current generation
   * that will not open when a guard has to read its size, which it does only when the row has no usable summary of it
   * (`IntegrityError`); a driver failure; and a fault in the collection's own reads, listing or deletes, or in the write
   * that records the window (anything but a lost race). A collection fault can be raised **after** the publish already
   * landed, so a throw does not by itself mean the load did not take effect — re-read the pointer rather than assuming.
   * A collection, by name or by listing, that finds another writer has moved the row since the publish (a load, a
   * rollback, a purge) stops and returns what it deleted in `collected`: a load that took effect does not throw for a
   * race it won.
   *
   * **A `TransientError` from the registry write can leave the publish unsettled, and deletes nothing.** The
   * generation's object is sent again after a throttle where the backend allows it (a write id tells a first send
   * that landed from another writer's object), and a driver sends each registry write once. When that write ends
   * without an answer, the load reads the row: its own landed write is `published: true`, a row that has moved on is
   * `superseded`, and a row still as the write found it gets a fresh compare-and-swap from the version just read, at
   * most three times, after a wait on the store's clock. Still unanswered, the load throws the registry's `TransientError` and keeps its object, which
   * a write may still point the row at. Re-run the load: it numbers past that object, and collection removes it once a
   * generation above it is current. A `'superseded'` refusal that follows an unanswered write sets `unanswered: true`
   * on its audit event: that write may have landed, and the generation been current for a while, first.
   *
   * Needs a backend (throws {@link UnsupportedError} otherwise).
   */
  async load(ref: SegmentRef, input: LoadInput, options: LoadOptions = {}): Promise<LoadResult> {
    ref = validateRef(ref, 'load');
    checkOptions(options, 'load', CALL_KEYS.load, ['allowEmpty', 'sorted']);
    if (typeof input === 'object' && input !== null) {
      const reads = STREAM_SOURCES.get(input);
      // The same store, or one built over the same registry driver object. Two stores over two backends copy freely;
      // two separate store instances over one bucket cannot be told apart by their registry driver and are not covered.
      const sameBackend =
        reads !== undefined &&
        (reads.origin === this.origin ||
          (this.registry !== undefined && REGISTRY_OF.get(reads.origin) === this.registry));
      if (sameBackend && reads.keys.includes(segmentKey(ref))) {
        const named = ref.namespace === undefined ? ref.segment : `${ref.namespace}/${ref.segment}`;
        throw new ValidationError(
          `load: the ids come from a read of the segment "${named}" that is being loaded, and a load publishes over ` +
            "whatever the segment is by then, so another process's newer load of it can be replaced by a result built " +
            'from the one before, with no conflict reported. This release has no fenced in-place update: write the ' +
            'result into a new segment and point readers at it',
        );
      }
    }
    options ??= {};
    const deps = this.lifecycleDeps('load');
    try {
      return await loadSegment(ref, bitmapAsLoadInput(input), deps, options);
    } finally {
      // This store's view of the segment is now behind whatever just happened — a published load superseded the
      // generation the caches were built on, and a throw can still have published before failing its collect.
      // `finally`, so the one path where the view is most likely stale is not the one path that skips the drop.
      this.engine.invalidate(ref);
    }
  }

  /**
   * **Dispose of a segment — tombstone it, then delete its storage objects.** It cannot be undone through the
   * library (a restore from the registry's and the bucket's versions or backups can).
   *
   * The operation a rolling window needs: `destroySegment` crypto-shreds (it removes the key from the segment's
   * current registry row, so the bytes are unreadable everywhere, backups included, once no retained copy of the row
   * holds the key or every KEK that wrapped it is destroyed; the objects still sit in your bucket and are still
   * billed, and it requires encryption), while this one removes the storage and works on a cleartext segment. On an
   * encrypted segment it does both.
   *
   * Pass `{ dryRun: true }` first — it reports the generations it *would* delete and changes nothing. That
   * matters more than the `confirmSegment` guard for anything automated, because in a loop the guard is the same
   * variable twice.
   *
   * ```ts
   * for (const day of expiredDays) {
   *   // The family in the namespace, the date in the segment — `registry.list(namespace)` then enumerates
   *   // exactly this family's buckets, which a flat `active:2026-08-01` name cannot do without string-matching.
   *   const ref = { namespace: 'active-daily', segment: day };
   *   await store.dropSegment(ref, { confirmSegment: ref.segment });
   * }
   * ```
   *
   * **Omitting the namespace addresses a different segment and is a silent no-op** — you get
   * `{ dropped: false, reason: 'absent' }`, not a throw, so a retention loop with that mistake deletes nothing
   * forever and quietly. Branch on `dropped`, and treat `reason: 'absent'` as the alert.
   *
   * **Inspect `generationsRemaining`.** Empty is the normal outcome; non-empty means the storage was NOT fully
   * reclaimed and the drop should be re-run. A load that had read the segment before the tombstone landed, whether it
   * was writing or still consuming its ids, can still write its object, so a single sweep can miss it — this call
   * re-sweeps and then reports whatever it still could not remove rather than returning a result that looks like a
   * clean drop. A load that writes after the last sweep deletes its own object once its publish is refused; only one
   * whose process stops in between, or whose publish fails without a definite answer (a lost response, a timeout),
   * leaves it, for a re-run of the drop.
   *
   * Reads become empty within `cache.genTtlMs` (default 2 s), not instantly: a store that had already read this
   * segment may answer from its cached generation + cached chunks until that window lapses, or, while the registry
   * cannot be read because of a transient fault, until a retry 500 ms apart reaches it again. A reader that never
   * touched it sees empty at once. **That bound needs a registry and `cache.genTtlMs > 0`.** A store with no registry
   * (a bare `IStorageDriver`), with `cache.genTtlMs: 0`, or on a `StorageChunkSource` of your own, has no timed
   * refresh. It notices the drop only when a read has to fetch
   * from a deleted generation or its reader cache evicts the segment, and until then a chunk it has cached
   * answers without reaching storage, so it can keep answering `true` for a dropped segment indefinitely. Tell
   * it with {@link invalidate}, or restart it.
   *
   * Needs the store built with a **backend** (throws {@link UnsupportedError} otherwise),
   * because it has to enumerate and delete generations — a pre-built `StorageChunkSource` only reads.
   */
  async dropSegment(
    ref: SegmentRef,
    options: { confirmSegment: string; dryRun?: boolean; audit?: IAuditSink },
  ): Promise<DropResult> {
    ref = validateRef(ref, 'dropSegment');
    if (options === undefined || options === null) {
      throw new ValidationError('dropSegment: options { confirmSegment } are required');
    }
    checkOptions(options, 'dropSegment', CALL_KEYS.dropSegment, ['dryRun']);
    const deps = this.lifecycleDeps('dropSegment');
    try {
      return await dropSegment(
        ref,
        { registry: deps.registry, storage: deps.storage, clock: deps.clock, rng: deps.rng },
        options,
      );
    } finally {
      if (options.dryRun !== true) this.engine.invalidate(ref);
    }
  }

  /**
   * **Record when this segment becomes eligible for retirement.** One policy write, plus a best-effort write of its
   * due-index pointer (and removal of the old pointer when the expiry day moves); no data is deleted here, and
   * nothing starts running. `retireExpired` is what acts on the policy, and **you** decide when that runs —
   * an EventBridge rule, a CronJob, a queue consumer, whatever your deployment already has. This library starts
   * no background thread (it has to work identically in a Lambda, an edge isolate and a long-lived server).
   *
   * `expiresAt` is an **absolute epoch-ms you compute**, not a duration the library derives. A relative TTL would
   * have to be anchored to something the library knows — `updatedAt`, or the current generation — and every load
   * rewrites both, so "expire 30 days after the last write" would keep a busy daily bucket alive forever
   * precisely because it is being reloaded.
   *
   * ```ts
   * const DAY = 86_400_000;
   * const ref = { namespace: 'active-daily', segment: '2026-08-05' };
   * await store.setRetention(ref, { expiresAt: Date.now() + 30 * DAY });
   * ```
   *
   * **Works before the first load**: a segment with no registry row yet gets one (`createdRow: true` in the
   * result) with **no Storage generation**, so the policy is recorded ahead of the data and the segment is already
   * enumerable by the sweep; the first load then publishes onto that row.
   *
   * A value in the past is legal and means "eligible on the next sweep" — backfilling a policy onto existing
   * buckets is normal. A value below `1_000_000_000_000` (2001-09-09) is rejected: it is almost certainly epoch
   * **seconds**, which would read as long-expired and retire the segment on the next pass. Needs a storage
   * backend (throws {@link UnsupportedError} otherwise), and refuses a destroyed segment.
   */
  async setRetention(ref: SegmentRef, policy: RetentionPolicy): Promise<SetRetentionResult> {
    ref = validateRef(ref, 'setRetention');
    return setSegmentRetention(
      ref,
      { registry: this.requireRegistry('setRetention'), clock: this.clock, rng: this.rng },
      policy,
    );
  }

  /**
   * **The stored retention policy**, or `null` if the segment has none (or has no registry row, or is a
   * tombstone). Returns the string `'invalid'` for a row whose `expiresAt` is present but unusable — a
   * hand-edited row, or one from a restore — so a malformed policy is visible rather than silently reading as
   * "never expires" on a segment someone believes is expiring.
   */
  async getRetention(ref: SegmentRef): Promise<RetentionPolicy | null | 'invalid'> {
    ref = validateRef(ref, 'getRetention');
    return getSegmentRetention(ref, { registry: this.requireRegistry('getRetention') });
  }

  /**
   * **Cancel a segment's expiry** so no sweep retires it. Returns whether this call removed a policy (`false`
   * when there was none, and also when a write that got no answer cannot be shown to be this call's and the
   * row holds no expiry: the expiry is gone either way, and its due-index pointer is removed. A later write that set an
   * expiry is cleared too, and the answer is `true`). A separate verb from `setRetention` on purpose: "never expire" as a magic value passed
   * to the setter is how a typo becomes a deletion.
   */
  async clearRetention(ref: SegmentRef): Promise<boolean> {
    ref = validateRef(ref, 'clearRetention');
    return clearSegmentRetention(ref, {
      registry: this.requireRegistry('clearRetention'),
      clock: this.clock,
      rng: this.rng,
    });
  }

  /**
   * **Run the retention sweep: retire every segment whose `expiresAt` has passed.** This is the call that acts on
   * the policies `setRetention` records — and it is a **call, not a daemon**. Nothing schedules it; you run it from
   * whatever heartbeat your deployment already has (an EventBridge rule, a Kubernetes CronJob, a queue consumer,
   * the job that runs your loads). A library that started a timer would behave differently in a Lambda, an edge
   * isolate and a long-lived server, which is worse than not having one.
   *
   * Each retirement goes through `dropSegment`, so the registry → Storage ordering, the re-sweep for an object a
   * load was still writing, and the `generationsRemaining` report all come from one implementation rather than
   * two.
   *
   * ```ts
   * // In your scheduled handler. Start with a preview in a new deployment.
   * const preview = await store.retireExpired({ namespace: 'active-daily', dryRun: true });
   * console.log(`would retire ${preview.wouldRetire} of ${preview.scanned} (limited: ${preview.limited})`);
   *
   * const swept = await store.retireExpired({ namespace: 'active-daily' });
   * for (const e of swept.entries) {
   *   // invalid-policy / policy-changed / tombstone-not-empty / failed: …
   *   if (e.action === 'skipped') console.warn(`${e.segment}: ${e.reason}`);
   *   if (e.action === 'retired' && e.result.generationsRemaining.length > 0) {
   *     console.warn(`${e.segment}: storage not fully reclaimed — re-run`);
   *   }
   * }
   * if (swept.limited) scheduleAnotherPassSoon(); // more work (retirements or purges) remains
   * ```
   *
   * **Read the ledger.** A per-segment *fault* is an entry, not an exception — a throw from the middle of a fleet
   * sweep would leave the caller unable to say which segments were retired, having already retired some. (A bad
   * argument does throw, and so does a fleet larger than `maxScanSegments`.) `limited: true` means the per-cycle
   * `limit` (default 100) cut the pass short, and more work (retirements or purges) remains: `limit` caps the
   * retirements and tombstone purges one call attempts, together, and a segment it deferred gets no entry. That cap
   * is charged on **attempts**, not successes, which is what makes it a real bound: `dropSegment` writes the
   * tombstone before sweeping Storage, so a fault in the Storage phase is a segment that is already retired. Retirements are sequential, so `limit` is a
   * wall-clock knob too, and `retired` counts deletions only — a dry run reports `wouldRetire` instead, so a
   * dashboard summing `retired` can never show a phantom deletion.
   *
   * **Check `purgeFaults`.** A delete the registry refuses for a reason other than a lost race (a policy that denies
   * delete, an Azure blob with a snapshot, a raw provider error), whether of a tombstone or of a due-index pointer, is
   * counted there, with the first one's reason in `firstPurgeFault`. A refused purge is `skipped` in the ledger, is not
   * charged to `limit`, so it never holds the retirements behind it, and purging stops for the rest of the call after
   * three refused purges in a row (a purge that succeeds starts the count again).
   *
   * It also **deletes the tombstone rows its own past retirements left**, after `tombstoneGraceMs` (default 24 h; at least one hour, else `ValidationError`)
   * and only once that segment's Storage generations are provably gone — collecting a straggler generation itself
   * first, since nothing else runs that collection on its own for a tombstoned segment (an erasure collects there
   * only
   * when an object holds its id, and a re-run drop sweeps it). Attribution is a **positive marker the sweep
   * stamps on its own retirements**, not an inference from "destroyed + an expired policy": a crypto-shred leaves
   * `retention` untouched, so setting a policy and then honouring a right-to-erasure request mid-window produces
   * exactly that row, and deleting it would destroy the Art. 17 attestation and un-fence the name. By default a
   * segment that held nothing has its row deleted in the pass that retires it, since that row would only fence the name.
   * Pass `purgeTombstones: false` to keep every tombstone, that row included. On a backend whose registry reports
   * `conditionalDelete` (AWS S3, the local filesystem and memory, by default; GCS when you set `conditionalDelete: true`, Azure Blob when you set `removeRows: true`)
   * the purge removes the row from the bucket for good, by a delete the store applies only to the version it judged,
   * so a full sweep reads what is live or inside its grace rather than every name a namespace ever held; elsewhere it
   * leaves a tombstone. Each retirement files a pointer in the due index
   * under the day its tombstone's grace ends, so `scan: 'index'` purges as well as retires.
   *
   * On S3, GCS and Azure Blob the purge also asks the storage service how old each tombstone is, by its own clock, and
   * leaves one the service says is inside its grace: one extra request (a HEAD or a metadata request) per purged
   * segment, once its local grace has passed.
   *
   * Needs the store built with a **backend** (throws {@link UnsupportedError} otherwise),
   * because retiring a segment deletes its storage objects. `now` defaults to the store's clock.
   */
  async retireExpired(
    options: Omit<RetireExpiredOptions, 'now'> & { now?: number } = {},
  ): Promise<RetireExpiredResult> {
    checkOptions(options, 'retireExpired', CALL_KEYS.retireExpired, ['dryRun', 'purgeTombstones']);
    const opts = picked(options, CALL_KEYS.retireExpired);
    const deps = this.lifecycleDeps('retireExpired');
    const result = await retireExpired(
      { registry: deps.registry, storage: deps.storage, clock: this.clock, rng: this.rng },
      { ...opts, now: opts.now === undefined ? this.clock.now() : opts.now },
    );
    // A retirement tombstones and reclaims segments this store may already have resolved. `dryRun` changes
    // nothing, so it invalidates nothing.
    if (opts.dryRun !== true) {
      for (const entry of result.entries) {
        this.engine.invalidate({ segment: entry.segment, namespace: entry.namespace });
      }
    }
    return result;
  }

  /**
   * **Forget everything this store has cached about a segment.** Use it after destroying or retiring a segment
   * through a path this store did not perform itself.
   *
   * A store keeps two layers of derived state — a resolved snapshot per segment (an open `.crbm` reader, plus
   * the DEK it unwrapped) and decoded chunks keyed by generation. Both are built for one event: **a publish
   * that advances `currentGen`**, which the snapshot TTL notices and the generation-keyed cache misses on.
   * Neither notices an event that *destroys* what they were derived from.
   *
   * The store's own writes handle themselves: `load`, `rollback`, `eraseSubject`, `dropSegment` and `retireExpired`
   * here, and a segment's `*Into` verbs, invalidate what they touch. This method is for the cases they cannot see:
   *
   * - **`destroySegment` / `eraseNamespace`**, which are free functions over raw drivers rather than methods
   *   here, so a crypto-shred performed beside this store invalidates nothing in it. It keeps its open reader and
   *   the unwrapped DEK, and decrypts with them, chunks it had never fetched before the shred included, until its
   *   snapshot re-resolves: within `cache.genTtlMs` when the store has a registry and a `genTtlMs` above 0, and
   *   otherwise only when its caches let the segment go or a read has to fetch from a generation a sweep collected.
   *   A pin on a store with a timed refresh fails within `cache.genTtlMs` once its segment is destroyed or its
   *   generation erased; on a store with none it answers until it is told or both caches let it go.
   * - **Another process.** Erasing on one box invalidates nothing on the others; each store bounds its own
   *   staleness by `cache.genTtlMs`, and a store with no registry (a bare `IStorageDriver`), with
   *   `cache.genTtlMs: 0`, or on a `StorageChunkSource` of your own has no bound at all: it converges only when a read happens to miss its caches. If a compliance deadline depends on every
   *   reader converging, you need to signal them — this is the call to make when your own fan-out delivers.
   *
   * It also forgets any replacement this store found of a pin's object, so once it is called after a restore puts that
   * object back, the pin reads it again. A read of the segment already running on this store, a pin's and a combine's
   * with a pinned operand included, caches nothing more of what it began reading before the call, and a pinned one
   * opens its object again before its next chunk, failing with `NotFoundError` if the object is gone or replaced, or
   * its row is gone or destroyed.
   *
   * Synchronous, best-effort, and safe to call for a segment this store has never read.
   *
   * ```ts
   * await destroySegment(ref, { registry: backend.registry }, { confirmSegment: ref.segment });
   * store.invalidate(ref);                       // this process
   * await bus.publish('cloudbitmaps.invalidate', ref); // and every other one
   * ```
   */
  invalidate(ref: SegmentRef): void {
    ref = validateRef(ref, 'invalidate');
    refuseReservedNamespace(ref.namespace);
    this.engine.invalidate(ref);
  }

  /**
   * Build a handle held at the generation `ref` resolves to right now. See {@link Segment.pin}.
   *
   * The pinned handle gets its own engine but **shares the store's chunk cache**, under keys of its own: the
   * pinned view reports the version captured at pin time, marked as a pin's, so its decoded chunks are never
   * those of a live read that fetched across a publish (see {@link PinnedStorageChunkSource.currentVersion}). It
   * shares the store engine's invalidations too, so the store's writes reach a pinned read already running.
   */
  private async pinSegment(ref: SegmentRef, leaseUntil?: number, named?: PinAt): Promise<Segment> {
    const crbm = this.crbmSource;
    if (crbm === undefined) {
      throw new UnsupportedError(
        'pin() needs the `.crbm` storage source — pass a backend or a raw IStorageDriver as `storage` (the store ' +
          'cannot pin a StorageChunkSource of your own)',
      );
    }
    // A lease is taken between the pin's row read and its open (see `pinGeneration`). The holder is drawn once, here,
    // outside the retries, so a write that landed unseen is found by its holder when the pin is run again.
    let hold: LeaseHold | undefined;
    let take: PinLease | undefined;
    if (leaseUntil !== undefined) {
      const registry = this.requireRegistry('pin({ leaseUntil })');
      if (registry.capabilities().canWrite === false) {
        throw new UnsupportedError(
          "pin({ leaseUntil }) needs a registry that can write a row, and this store's cannot in this runtime",
        );
      }
      const holder = this.mintHolder();
      const deps = { registry, clock: this.clock, rng: this.rng };
      // A pin takes the generation current when its row is read, which must still be current when the write lands; a
      // `pinAt` takes the one it names, which only has to be published.
      const generationOf = (row: { currentGen: number | null }): number =>
        named?.generation ?? (row.currentGen as number);
      hold = {
        holder,
        until: leaseUntil,
        released: false,
        done: false,
        release: () => releaseLease(ref, deps, holder),
      };
      take = {
        take: (row) =>
          takeLease(ref, deps, {
            holder,
            generation: generationOf(row),
            until: leaseUntil,
            row,
            current: named === undefined,
          }),
      };
    }
    let at: Awaited<ReturnType<CrbmStorageChunkSource['pinGeneration']>>;
    try {
      // Under the store's retries, as its reads are: a transient fault resolving the pin must not fail pin().
      at = await this.withRetries(() =>
        named === undefined
          ? crbm.pinGeneration(ref, take)
          : crbm.pinGenerationAt(ref, named, take),
      );
      if (hold !== undefined && at === null) {
        throw new NotFoundError(`segment "${ref.segment}" has no generation to lease`);
      }
    } catch (err) {
      // A lease that landed and was not handed to a caller is released, so it holds nothing for its whole length.
      if (hold !== undefined) await hold.release().catch(() => undefined);
      throw err;
    }
    const pinnedAt: PinnedAt =
      at === null
        ? { generation: null, version: null, fingerprint: null }
        : { generation: at.generation, version: at.version, fingerprint: at.fingerprint };
    if (at !== null) crbm.startPinChecks(pinnedAt, at.checkedAtMs);
    const pins = new Map([[segmentKey(ref), pinnedAt]]);
    return makeSegment({
      engine: this.engineWithPins(pins),
      origin: this.origin,
      ref,
      clock: this.clock,
      metrics: this.metrics,
      materialize: (dest, ids, op, options) => this.materialize(dest, ids, op, options),
      pinned: (r, l, at) => this.pinSegment(r, l, at),
      combineEngine: (handles) => this.engineForCombine(handles),
      pinnedAt,
      lease: hold,
    });
  }

  /** 16 hex digits from the store's `Rng`, which names the holder of one lease: unique, not secret. */
  private mintHolder(): string {
    let id = '';
    for (let i = 0; i < 4; i++)
      id += Math.floor(this.rng.next() * 0x10000)
        .toString(16)
        .padStart(4, '0');
    return id;
  }

  /**
   * An engine reading every segment in `pins` at its pinned generation and everything else live, with the store's
   * retries, so a transient fault on a pinned read is retried as it would be on a live one.
   *
   * It **shares the store's chunk cache and its memory bound**, under keys of its own for each pinned segment, and the
   * store engine's invalidations, so an invalidation of a pinned segment reaches a read of the pin already running.
   */
  private engineWithPins(pins: ReadonlyMap<string, PinnedAt>): SegmentEngine {
    const crbm = this.crbmSource;
    if (crbm === undefined) {
      throw new UnsupportedError(
        'pin() needs the `.crbm` storage source — pass a backend or a raw IStorageDriver as `storage` (the store ' +
          'cannot pin a StorageChunkSource of your own)',
      );
    }
    const pinned = new PinnedStorageChunkSource(crbm, pins);
    return new SegmentEngine({
      storage:
        this.retryOptions === undefined
          ? pinned
          : new RetryingStorageChunkSource(pinned, this.retryOptions),
      cache: this.cache,
      codec: flagshipCodec(),
      clock: this.clock,
      metrics: this.metrics,
      budget: this.budget,
      sharesInvalidationsWith: this.engine,
    });
  }

  /**
   * The engine a combine should run on, given the handles involved.
   *
   * A pinned handle passed as an **operand** must still be read at its pin. Routing by "which handle the call
   * was made on" reads it live instead — `snap.intersect([other])` honours the pin while
   * `other.intersect([snap])` silently does not, and the two are the same question. So the combine collects
   * every pin in play and runs on an engine that honours all of them. With no pins anywhere this is the
   * store's own engine and costs nothing.
   *
   * One engine reads a segment at one generation, so a combine that holds the same segment at two — two pins of
   * it, or a pin and a live handle — is refused. Keeping one of them would answer the question for the wrong
   * instant, and say nothing: diffing two snapshots of a segment returned no ids at all.
   */
  private engineForCombine(handles: readonly Segment[]): SegmentEngine | undefined {
    // A combine that pins nothing — nearly every one — cannot hold a segment twice at two generations, so it pays
    // one pass over its handles and nothing more.
    if (!handles.some((h) => h.pinnedAt !== undefined)) return undefined;
    const pins = new Map<string, PinnedAt>();
    const held = new Map<string, PinnedAt | undefined>();
    for (const h of handles) {
      const key = h.key();
      const at = h.pinnedAt;
      if (held.has(key)) {
        const before = held.get(key);
        if (!samePin(before, at)) {
          throw new ValidationError(
            `the same segment is in this combine twice, ${twoPins(before, at)}: one call reads a segment at one ` +
              'generation, so materialise one of them into a segment of its own first, with ' +
              "`materializeMany({ operands: { src: seg }, outputs: [{ dest, expr: { or: ['src'] } }], keep })`",
          );
        }
      } else {
        held.set(key, at);
      }
      if (at !== undefined) pins.set(key, at);
    }
    return this.engineWithPins(pins);
  }

  /** `op` under the store's retries, as the store's own reads run; bare when the store has retries off. */
  private withRetries<T>(op: () => Promise<T>): Promise<T> {
    const r = this.retryOptions;
    return r === undefined ? op() : withRetry(op, r.policy ?? DEFAULT_RETRY_POLICY, r);
  }

  /** The store's registry, or a typed error naming the operation that needs one. */
  private requireRegistry(op: string): IRegistryDriver {
    if (this.registry === undefined) {
      throw new UnsupportedError(
        `${op} needs a storage backend — S3Storage, GcsStorage, AzureBlobStorage, LocalFsStorage or ` +
          `MemoryStorage. A bare IStorageDriver has no generation pointer to publish through, and there is ` +
          `no separate \`registry\` option: a backend carries it.`,
      );
    }
    return this.registry;
  }

  /**
   * **Cross-tier DR consistency check.** After a restore/failover, verify every registered segment's `currentGen`
   * actually has its `.crbm` present in Storage — catching a **torn restore** where the registry (`currentGen`) came
   * back ahead of the object store, so a pointer references a generation that isn't there (reads would then
   * throw). Read-only, bounded fan-out; run it at startup after a restore. Returns `{ checked, inconsistent,
   * errored }` — `inconsistent` empty ⇒ coherent; otherwise it names the segments to recover (restore the object
   * store, or roll the registry back to a coherent point). Needs the store built with a **backend**
   * (throws {@link UnsupportedError} otherwise). `destroyed` segments (crypto-shredded, destroyed in the clear or
   * dropped) are skipped. Pair
   * it with the DR runbook (docs/guide/disaster-recovery.md).
   *
   * A segment whose pointer names a missing object is the torn restore this reports; a cold `count()` of it still
   * answers the number its row records, while a read of the object throws, so the count alone never shows it. With
   * `summaries: true` it also opens each segment's current object (one tail read each) and reports a segment whose
   * row's summary names another object by its fingerprint, or says another id count, metadata or tail size than the
   * object holds, as `summary-mismatch`, which is what a restore of the registry from another point than the bucket
   * leaves a count to answer. On a row with no keys it also reports, as `summary-mismatch`, every summary no read uses:
   * a sealed one, one of another generation than the pointer's, one whose fingerprint names no object, and one whose
   * `tailBytes` no object of that size can have. On a row with keys, a summary is held against its object only when
   * this store's keystore opens the row's key and the summary is a sealed one of the pointer's generation that opens
   * under it; any other (no keystore, a key the keystore refuses or cannot find, a summary that does not open, one of
   * another generation, a clear one) is counted in `summariesUnchecked`.
   *
   * With `generations: true` it also holds every generation a row's ledger of known generations names, the current one
   * included, against its object: one footer read each (104 bytes, no key, not retried), reporting
   * `known-generation-mismatch` with the `generation` where the object under that number is not the one the row
   * recorded. A named generation that is not in the bucket is not reported. A row with a pointer whose ledger cannot
   * be used is counted in `generationsUnchecked`, and none of its objects is read.
   *
   * It holds the registry rows it enumerates resident, at most 250,000 of them, and throws
   * `BudgetExceededError` (`option: 'maxScanSegments'`) past that rather than report a partial scan as a whole one.
   * Narrow the scan with `namespace`, or raise `maxScanSegments` when the fleet really is that large and the memory
   * is there.
   */
  async checkConsistency(
    options: {
      namespace?: string;
      concurrency?: number;
      /** The most registry rows the scan holds resident (default 250,000); past it the call throws `BudgetExceededError`. */
      maxScanSegments?: number;
      summaries?: boolean;
      generations?: boolean;
    } = {},
  ): Promise<ConsistencyReport> {
    checkOptions(options, 'checkConsistency', CALL_KEYS.checkConsistency, [
      'summaries',
      'generations',
    ]);
    options ??= {};
    const deps = this.lifecycleDeps('checkConsistency');
    return runConsistencyCheck(
      { storage: deps.storage, registry: deps.registry, keystore: deps.keystore },
      options,
    );
  }

  /**
   * **First-run check of the store's storage and registry.** Call it once at deploy time, or on a first run, before
   * the first load: it finds a missing permission, a storage that does not refuse a second write to a key, a listing
   * that lags, or a lifecycle rule that would delete the store's objects, while nothing depends on them yet.
   *
   * It runs seven checks and always lists all seven, in this order: `registry` (one read of a row that must be
   * absent, and the registry able to write), `write` (a new object), `write-once` (a second write to the same key must
   * be refused), `read` (the object reads back as written), `list` (the listing names it), `delete` (this run's own
   * object is removed, with the version the read gave where the driver applies one) and `lifecycle` (the backend's
   * lifecycle check). The probe is one small object at `cbm.due.preflight/segments/probe.<number>.crbm` under the
   * store's prefix; no registry row is written, and no segment of yours can share the name. A probe left by a run that
   * was cut off is named in the `list` detail and never deleted, since it could be a run in progress.
   *
   * It **never throws over a finding**. A failed step, a transient fault included, is a `problem` whose `detail`
   * says to run again when the fault was transient, and the checks that cannot run without it are `unchecked`. The
   * exception is the `lifecycle` step, whose failures, its timeout included, are `unchecked`. `ok` is true when no
   * check is a `problem`: read an `unchecked` check yourself, as `ok` does not vouch for it. The `lifecycle` check is
   * `unchecked` for a backend whose check says so (Azure Blob always), for a backend that has no such method (a
   * third-party backend, a `brandAsBackend` wrapper that does not forward it), when the identity lacks the optional
   * permission to read the lifecycle rules (`s3:GetLifecycleConfiguration`, `storage.buckets.get`), and when the check
   * takes longer than 30 seconds of the store's clock. The other steps are the store's ordinary calls and keep their
   * timing.
   *
   * **Not checked:** read-after-delete, the registry's `If-Match` on compare-and-swap, multipart abort permission,
   * versioning, backups, the keystore's backup and an S3 SDK from 3.641.0 to 3.699.0 (an older SDK shows as a
   * `write-once` problem; these drop `If-Match`, which only a registry write refuses). It makes no kind of request that a
   * load does not, though the lifecycle read needs its own optional permission. A run costs about seven requests (a
   * first run on GCS makes eight, the eighth a second listing that checks the bucket exists, and Azure Blob always
   * eight): two writes and a delete, the rest reads and one listing.
   *
   * Throws {@link UnsupportedError}, and only that, for a store with no backend, since there is nothing to check.
   */
  async preflight(): Promise<PreflightResult> {
    const deps = this.lifecycleDeps('preflight');
    const backend = this.backend;
    let checkLifecycle: NonNullable<StorageBackend['checkLifecycle']> | undefined;
    try {
      // A wrapper may carry anything under the name; only a function is a check.
      const method: unknown = backend?.checkLifecycle;
      if (typeof method === 'function')
        checkLifecycle = method.bind(backend) as typeof checkLifecycle;
    } catch {
      // a getter that throws offers no check
    }
    return runPreflight({
      storage: deps.storage,
      registry: deps.registry,
      clock: this.clock,
      entropy: this.entropy,
      checkLifecycle,
    });
  }

  /**
   * **Export ("eject") every registered segment's current generation** through the injected `sink`, using only
   * public read APIs — so your data is readable **without CloudRoaring** (the exit path; see the README's "Your
   * data stays yours"). `format: 'roaring'` (default) writes one **portable Roaring bitmap** per segment
   * (loadable by any roaring library); `'ndjson'` writes newline-delimited ids (zero-dependency, streaming).
   * Enumerates via the store's **own** registry (needs one — throws {@link UnsupportedError} otherwise) so the
   * enumeration and the read path provably share one registry. Encrypted segments are decrypted transparently
   * **iff** this store was wired with their keystore — the export is therefore **cleartext**; protect it.
   * Destroyed segments (crypto-shredded, destroyed in the clear or dropped) are skipped. A segment that can't be read
   * is isolated into the manifest's `failed[]` (the run continues), so "a manifest exists" means the run finished —
   * check `failed`. The `export-segments`
   * CLI wraps this with a filesystem sink. The `'roaring'` format's bitmaps are built by the store's own codec.
   */
  async exportSegments(sink: ExportSink, options: ExportOptions = {}): Promise<ExportManifest> {
    checkOptions(options, 'exportSegments', CALL_KEYS.exportSegments, [], MISPLACED.exportSegments);
    const opts = picked(options, CALL_KEYS.exportSegments);
    const registry = this.requireRegistry('exportSegments');
    // The store's own codec builds the `'roaring'` format's bitmap: core's `runExport` is codec-agnostic and needs one.
    return runExport(this, registry, sink, { ...opts, codec: flagshipCodec() });
  }
}

/**
 * The options of a read or a combine on a {@link Segment}: one type for all of them, and each verb takes the fields that
 * apply to it.
 *
 * | verb | takes |
 * |---|---|
 * | `iterate`, `everyNth` | `after`, `through` |
 * | `intersect`, `union` | the range, `concurrency`, `budget`, `allowAbsentOperands`, `exclude` |
 * | `andNot` | the same but `exclude`: its `excludes` argument is the subtraction |
 * | `intersectInto`, `unionInto` | every field |
 * | `andNotInto` | every field but `exclude` |
 *
 * `audit`, `allowEmpty`, `guard`, `metadata` and `keep` decide what an `*Into` verb publishes, and a read publishes
 * nothing. A field a verb does not take is refused with a {@link ValidationError} that names it, before any request,
 * whether the object holds it as an own key, inherits it or holds it in a getter: a streaming read fails when it is first
 * read, and an `*Into` verb rejects. The compiler catches one only in an object
 * literal given to `iterate` or `everyNth`, which take the range alone: `Pick<CombineOptions, 'after' | 'through'>`,
 * the part {@link MaterializeManyOptions} extends.
 *
 * **The range**, `after` and `through`, is the ids greater than `after` and no greater than `through`, `(after,
 * through]`, built for keyset paging: `after` is the last id the caller already has, `through` the end of its window.
 * Each is optional: left out, the read starts at the first id or runs to the last. Each is an integer in
 * `0..4294967295`, or the read throws {@link ValidationError} when it is first read. `after >= through` is an empty range,
 * not an error, because a cursor that has reached the end of its window is normal; an empty range reads nothing, not even
 * whether a combine's operands exist. On a combine the range applies to every operand and every `exclude`, and a read
 * with a range fetches only the chunks it overlaps. The per-op budget is charged before the first fetch, for every chunk
 * in the range, so with `after` alone it is charged to the end of the segment however early the caller stops; pass
 * `through` to bound it. A read that lists its keys again after a move is charged again, with the chunks it has already
 * taken.
 */
export interface CombineOptions {
  /** Exclusive lower bound: the read yields only ids greater than this. */
  readonly after?: number | undefined;
  /** Inclusive upper bound: the read yields only ids up to and including this. */
  readonly through?: number | undefined;
  /**
   * How far ahead each operand is read: a positive integer, default 32. The library's own stores read each operand as
   * one stream of coalesced ranges (chunks that sit near each other are one request), and `concurrency` is how many
   * range requests a stream holds ahead of the read, in flight or landed and not yet used. So about
   * `concurrency × operands` requests are in flight at most, and, since a range is at most 1 MiB (one chunk, when a chunk
   * is larger), about `concurrency × operands` MiB are held, whatever the segment's size. The stream opens 4 ranges wide
   * (or `concurrency`, if lower) and widens as ranges are taken, so a read that stops early has asked for little past
   * where it stopped, and a read that fits one range makes one request however many chunks it needs. A source that
   * reads chunk by chunk (a custom one) is read `concurrency` chunk keys at once, opening 8 wide. A running
   * stream holds its operand's reader outside the reader cache's bounds until it ends or the segment moves on.
   */
  readonly concurrency?: number;
  /** Override the store's per-op denial-of-wallet budget for this call (`false` lifts it). */
  readonly budget?: BudgetOption;
  /**
   * Allow an operand naming a segment that does not exist. Default `false`: a combine **refuses** one, because
   * a misspelled or mis-namespaced operand is indistinguishable from a correct one in the result.
   *
   * Reading a segment that does not exist answers empty, and that is right — but passing one as an operand is
   * different. A suppression list with nobody on it correctly suppresses nothing; one whose `namespace` you
   * omitted *silently* suppresses nothing, and the result is not obviously-empty, it is the full audience and
   * plausibly right. The failure mode is mailing the people who opted out.
   *
   * ```ts
   * // `global-opt-out` lives in the `suppression` namespace. This addresses a DIFFERENT segment:
   * audience.andNot([store.segment('global-opt-out')]);          // throws ValidationError
   * audience.andNot([store.segment('global-opt-out', { namespace: 'suppression' })]); // correct
   * ```
   *
   * Set `true` when you genuinely intend to combine against a name that may not exist yet. Checked only for an
   * operand that resolved to no chunks at all, so a normal combine pays nothing for it.
   */
  readonly allowAbsentOperands?: boolean;
  /**
   * Segments whose ids are subtracted from the result, on `intersect`, `union`, `intersectInto` and `unionInto`.
   *
   * `exclude` is why suppression does not need an intermediate segment: applied here it folds into the same
   * chunk-aligned pass, and each exclude is read **only at the keys that survived** — so a large global opt-out
   * list costs reads proportional to the audience, not to itself. `andNot` and `andNotInto` refuse it: their `excludes`
   * argument is the subtraction, and a second one in the options would be two spellings of one thing.
   */
  readonly exclude?: Segment[];
  /**
   * Audit sink, for the `*Into` verbs. A materialisation publishes a generation, and a publish is an auditable event
   * (`segment.publish`, exactly as a load emits) — as is a refusal (`segment.load-refused`).
   *
   * It is on the call rather than on the store because that is where every other auditable operation takes it
   * (`eraseSubject`, `dropSegment`, `retireExpired`): the caller who performs the act decides where the record
   * goes. Without it a `*Into` would be the one write path in the library that could make a generation current
   * and leave no trace in the compliance trail. A read verb writes nothing and emits nothing, so it refuses one.
   */
  readonly audit?: IAuditSink;
  /**
   * For the `*Into` verbs: publish an empty result over a non-empty destination. Off by default, exactly as on
   * {@link CloudRoaring.load}: an empty combine is far more often a mistake upstream — a typo'd operand, a segment that
   * has not loaded yet, an `exclude` that swallowed everything — than an intent, and once it lands it is
   * indistinguishable from a correct run.
   */
  readonly allowEmpty?: boolean;
  /**
   * For the `*Into` verbs: refuse an implausible result rather than publish it. Same bounds, and same meaning, as on
   * `load()`.
   */
  readonly guard?: LoadGuard;
  /**
   * For the `*Into` verbs: metadata for the generation the call publishes, under the rules and with the meaning of
   * {@link LoadOptions.metadata}: small, immutable, published with the pointer, never a subject's id. A value that
   * breaks a rule throws {@link ValidationError} before any request is made.
   */
  readonly metadata?: GenerationMetadata;
  /**
   * For the `*Into` verbs: generations to keep below the new pointer — see {@link LoadOptions.keep}. A value that is
   * not a non-negative integer throws `ValidationError`.
   *
   * **Defaults to keeping everything**, unlike `load()`, which keeps 1 and collects what it supersedes. An operator's
   * recovery story can depend on a materialisation collecting nothing: `rollbackSegment` refuses a target that
   * has been collected. Pass a number to collect on the way through; `0` keeps only the
   * generation this call publishes. It collects by listing the destination, so it clears every generation below the
   * new one beyond `keep`, however many earlier calls kept, where a `load()` deletes by name the generations its
   * publish pushes out of the window.
   */
  readonly keep?: number;
}

/**
 * An id stream as an iterator: the ids ascending, driven by `for await` or by hand with `next()`, `return()` and
 * `throw()`, as a generator is, on a handle that holds a lease as on one that does not. It is its own iterator and
 * single-use. {@link Segment.everyNth} returns this; the streams of {@link IdStream} add `batches()`.
 */
export interface IdIterator extends AsyncIterableIterator<number> {
  /** Ends the read, as a generator's `return` does, and resolves done with `value`. */
  return(value?: unknown): Promise<IteratorResult<number, unknown>>;
  /** Throws `err` into the read, as a generator's `throw` does: it rejects with `err` unless the read handles it. */
  throw(err: unknown): Promise<IteratorResult<number, unknown>>;
}

/**
 * What a streaming read returns: the ids, ascending, one at a time under `for await`, or one chunk at a time from
 * {@link IdStream.batches}.
 *
 * It is an `AsyncIterable<number>`, so every consumer of an id stream takes it as an async iterable, and an
 * {@link IdIterator}, so `next()`, `return()` and `throw()` are typed. A live read is the
 * engine's async generator itself, with `batches` attached: `for await` it, or drive it with `next()`, `return()` and
 * `throw()`, and it is single-use (a second `for await` over it yields nothing). A handle that holds a lease returns a
 * stream of the same shape, which checks the lease as it reads. `batches()` is a
 * separate, new read: it starts when called, fetches its chunks afresh and charges the per-op budget again, whether or
 * not the per-id stream was read, and reading both is two reads (invariant 3 applies to each separately). Nothing is
 * fetched until a read is first pulled. A stream pulled with `next()` and dropped without `return()` is held by nothing
 * in the store, so it is garbage once the caller lets it go.
 */
export interface IdStream extends IdIterator {
  /**
   * The same ids as the per-id stream, in the same order, one `Uint32Array` per chunk: each array ascending, holding
   * every id of one chunk the read yields (a range trimmed at its edges exactly as the per-id stream trims it), and
   * no array is empty. Chunks arrive in ascending order, so the concatenation is the per-id stream.
   *
   * One `await` per chunk instead of one per id: measured locally, an in-memory read goes several times faster, and
   * a large scan stops being bound by the event loop. The reads, the budget and the read-ahead window are the per-id
   * stream's, and so is stopping early: leaving a `for await` over it (`break`, `return`, a throw) ends the read.
   *
   * **Memory:** one array per chunk, at most 65,536 ids (256 KiB), allocated for that chunk alone and yours to
   * keep, change or hand on; the read holds no reference to it after yielding it.
   *
   * ```ts
   * for await (const ids of seg.andNot([optOut]).batches()) await send(ids);
   * ```
   */
  batches(): AsyncIterable<Uint32Array>;
}

/** A generator the engine just made, with the batch read that goes with it attached. Adds nothing per id. */
const withBatches = (
  gen: AsyncGenerator<number>,
  batches: () => AsyncIterable<Uint32Array>,
): IdStream => Object.assign(gen, { batches });

/** A generator function whose generator throws `err` on its first pull: what a refused read is, so its caller can drive it as any other. */
const refusing = (err: unknown) =>
  // eslint-disable-next-line require-yield
  async function* (): AsyncGenerator<never> {
    throw err;
  };

/**
 * A stream that fails when it is first read, either way, and has the shape of one that does not: a generator, with
 * `batches` attached. A combine refuses its arguments this way, as the engine's own checks do, so a caller's try/catch
 * around the iteration catches it.
 */
const failing = (err: unknown): IdStream => withBatches(refusing(err)(), refusing(err));

/** Whether two handles of one segment read it at one generation: both live, or both pinned to one object. */
const samePin = (a: PinnedAt | undefined, b: PinnedAt | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.generation === b.generation && a.fingerprint === b.fingerprint;

/** How a refusal names two handles of one segment that read it at two generations. */
const twoPins = (a: PinnedAt | undefined, b: PinnedAt | undefined): string => {
  const one = (p: PinnedAt | undefined): string =>
    p === undefined ? 'live' : `pinned at generation ${p.generation ?? 'none'}`;
  return a !== undefined && b !== undefined && a.generation === b.generation
    ? `pinned twice at generation ${a.generation ?? 'none'}, as two different objects`
    : `${one(a)} and ${one(b)}`;
};

/** Every key of `T`, each possibly `undefined`: a copy typed this way fails to compile until it names every field. */
type EveryField<T> = { [K in keyof Required<T>]: T[K] | undefined };

/** A read's range, read once, now, from whatever object holds it: a getter or an inherited bound included. */
const rangeOf = (options: RangeOptions): EveryField<RangeOptions> => ({
  after: options.after,
  through: options.through,
});

/**
 * How a combine reads its operands, read once, now, field by field, for the same reason as {@link rangeOf}. Typed to
 * name every field, so a read option added to {@link CombineOptions} and not listed here fails to compile instead of
 * being dropped.
 */
const readOptions = (options: ReadOptions): EveryField<ReadOptions> => ({
  ...rangeOf(options),
  concurrency: options.concurrency,
  budget: options.budget,
  allowAbsentOperands: options.allowAbsentOperands,
});

const NO_SEGMENTS: readonly Segment[] = [];

/**
 * `list` when it is an array, else a {@link ValidationError} naming `what`. A combine takes its operands and its
 * `exclude` as arrays: a `Set` or a lone segment from plain JavaScript would otherwise fail with a raw `TypeError`, or,
 * as an `exclude`, be read as no exclusion at all.
 */
function segmentList(list: unknown, what: string): readonly Segment[] {
  if (!Array.isArray(list)) throw new ValidationError(`${what} must be an array of segments`);
  return list as readonly Segment[];
}

type CombineVerb = 'intersect' | 'union' | 'andNot';

/**
 * The segments a stream of this library reads, by key, held by the stream object. `store.load` consults it so that ids
 * read from a segment are not loaded back into that segment: the load publishes forward over whatever the segment is
 * by then, so another process's newer load of it would be replaced by a result built from the one before. Only a
 * stream handed over as it was returned is known; one wrapped in a generator of the caller's is not.
 */
const STREAM_SOURCES = new WeakMap<object, { origin: object; keys: readonly string[] }>();

/** The registry driver each store was built over, by the store's origin: two stores over one backend instance share one. */
const REGISTRY_OF = new WeakMap<object, object>();

/** `stream`, remembered as reading the segments `keys` of the store `origin`. */
function readsFrom<T extends object>(stream: T, origin: object, keys: readonly string[]): T {
  STREAM_SOURCES.set(stream, { origin, keys });
  return stream;
}

/** How a refused operand list is named: `andNot` takes `excludes`, the others take `others`. */
function operandsLabel(verb: CombineVerb): string {
  return verb === 'andNot' ? 'andNot: `excludes`' : `${verb}: \`others\``;
}

/**
 * The refusal of an empty operand list on `intersect` and `intersectInto`: an intersection over nothing has no meaning,
 * and a list built in a loop that came out empty would otherwise turn a filter into no filter. `union`, `andNot` and
 * their `*Into` forms read an empty list as the receiver itself. `verb` begins the message; the `*Into` form points a
 * caller who wanted a copy at the batch call, which reads a segment once at one instant.
 */
function refuseNoOperands(verb: 'intersect' | 'intersectInto' | 'intersectCount'): never {
  throw new ValidationError(
    verb === 'intersect'
      ? 'intersect requires at least one segment to intersect with; to read every id of one segment, use iterate()'
      : verb === 'intersectCount'
        ? 'intersectCount requires at least one segment to intersect with; to count one segment, use count()'
        : 'intersectInto requires at least one segment to intersect with; to copy this segment into dest, call ' +
          "materializeMany({ operands: { src: thisSegment }, outputs: [{ dest, expr: { or: ['src'] } }], keep })",
  );
}

type EngineCombine = Parameters<SegmentEngine['intersect']>[1];
type EngineAndNot = Parameters<SegmentEngine['andNot']>[2];

/**
 * What a combine is read as: the ids a caller streams, or the chunks an `*Into` writes. The three verbs make the
 * same decisions about `exclude`, the engine and the options whichever it is, so each is written once over this, and
 * only the last step differs.
 */
interface CombineOutput<T> {
  /** A combine that fails when first read, as the engine's own refusals do. */
  readonly failing: (err: unknown) => T;
  /** The same combine, checking a lease each time it reads a chunk. */
  readonly guard: (result: T, check: () => void) => T;
  readonly intersect: (engine: SegmentEngine, refs: SegmentRef[], opts: EngineCombine) => T;
  readonly union: (engine: SegmentEngine, refs: SegmentRef[], opts: EngineCombine) => T;
  readonly andNot: (
    engine: SegmentEngine,
    base: SegmentRef,
    refs: SegmentRef[],
    opts: EngineAndNot,
  ) => T;
}

/** Combines read as ids: what `intersect`, `union` and `andNot` return. */
const AS_IDS: CombineOutput<IdStream> = {
  failing,
  guard: guardIds,
  intersect: (engine, refs, opts) =>
    withBatches(engine.intersect(refs, opts), () => engine.intersectBatches(refs, opts)),
  union: (engine, refs, opts) =>
    withBatches(engine.union(refs, opts), () => engine.unionBatches(refs, opts)),
  andNot: (engine, base, refs, opts) =>
    withBatches(engine.andNot(base, refs, opts), () => engine.andNotBatches(base, refs, opts)),
};

/** A combine's result as the chunks it is made of. */
type ChunkStream = AsyncIterable<{ chunkKey: number; bitmap: CodecBitmap }>;

/** A combine's chunks on their way to a load, which writes them as they are. */
class CombineChunks {
  constructor(readonly chunks: ChunkStream) {}
}

/** Combines read as chunks: what the `*Into` verbs write into the new generation, with no id built on the way. */
const AS_CHUNKS: CombineOutput<ChunkStream> = {
  guard: guardItems,
  failing: (err) => refusing(err)(),
  intersect: (engine, refs, opts) => engine.intersectChunks(refs, opts, 'intersectInto'),
  union: (engine, refs, opts) => engine.unionChunks(refs, opts, 'unionInto'),
  andNot: (engine, base, refs, opts) => engine.andNotChunks(base, refs, opts, 'andNotInto'),
};

/**
 * The `keep` a materialisation passes when the caller does not: a grace window wide enough to collect nothing.
 *
 * The collection keeps `keep` generations below the pointer and deletes the rest, so an
 * integer at the top of the range keeps all of them. It has to be an integer — `loadSegment` validates that,
 * and `Infinity` is rejected — which is why this is `MAX_SAFE_INTEGER` and not the value that reads more
 * naturally.
 */
const KEEP_EVERY_GENERATION = Number.MAX_SAFE_INTEGER;

/** Build a pinned twin of a handle — injected into `Segment` so it stays free of store wiring. */
type Pin = (ref: SegmentRef, leaseUntil?: number, at?: PinAt) => Promise<Segment>;

/**
 * The engine a combine should run on, given every handle involved — `undefined` when none is pinned and the
 * store's own engine will do. Injected so `Segment` stays free of store wiring.
 */
type CombineEngine = (handles: readonly Segment[]) => SegmentEngine | undefined;

/** How a `Segment` hands a result stream back to its store to become a new generation of `dest`. */
type Materialize = (
  dest: SegmentRef,
  ids: LoadInput | CombineChunks,
  op: string,
  options?: CombineOptions,
) => Promise<MaterializeResult>;

/** What a {@link Segment} is built from: the store's own wiring, which is why a handle is not constructible. */
interface SegmentParts {
  engine: SegmentEngine;
  /** The store's identity token, shared by every handle the store makes. */
  origin: object;
  ref: SegmentRef;
  clock: Clock;
  metrics: IMetricsSink;
  materialize: Materialize;
  /** Build a pinned twin of this handle — injected so `Segment` stays free of store wiring. */
  pinned: Pin;
  combineEngine: CombineEngine;
  pinnedAt?: PinnedAt;
  /** The lease this handle holds, when it came from `pin({ leaseUntil })`. */
  lease?: LeaseHold;
}

/**
 * The state of the lease a handle holds. `released` is set first by `release()`, so a read racing it already fails; `done`
 * once the registry write has landed, so a second `release()` makes no request.
 */
interface LeaseHold {
  readonly holder: string;
  readonly until: number;
  released: boolean;
  done: boolean;
  readonly release: () => Promise<void>;
}

/** What {@link Segment.pin} and {@link Segment.pinAt} take besides the generation. */
export interface PinOptions {
  /**
   * Hold the pinned generation until this instant: epoch-**milliseconds**, after now and at most
   * 14 days (1,209,600,000 ms) from it. A load's collection leaves a leased generation in the bucket until the lease
   * ends, and a read of the handle after it throws {@link LeaseExpiredError}, never empty.
   */
  readonly leaseUntil?: number;
}

/** The lease a pinned handle holds, as {@link Segment.lease} reports it. */
export interface Lease {
  /** 16 hex digits naming this lease in the segment's registry row. */
  readonly holder: string;
  /** Epoch-ms the lease runs to on this store's clock. */
  readonly until: number;
}

/**
 * The generation {@link Segment.pinAt} reopens: what an earlier pin recorded in {@link Segment.pinnedAt}. The
 * fingerprint is required, since a generation number is taken again after a purge and re-create.
 */
export interface PinAt {
  /** The generation number an earlier pin held. */
  readonly generation: number;
  /** The fingerprint of that generation's object, from the earlier pin's `pinnedAt.fingerprint`. */
  readonly fingerprint: string;
}

/**
 * What {@link Segment.stat} answers: the generation a handle reads, its id count, its metadata and the size of its
 * object.
 */
export interface SegmentStat {
  /** The generation read, or `null` when the segment has none. */
  readonly generation: number | null;
  /** The number of ids in the generation read, or `0` when the segment has none. */
  readonly cardinality: number;
  /** The metadata the generation was loaded with; absent when it has none. */
  readonly metadata?: GenerationMetadata;
  /**
   * The generation's object in storage, in bytes: what the segment stores. From the registry row's summary, which
   * records the object's size with its checksum, or from the object's footer when the row has no summary to use.
   * `null` when the segment has no generation, or when the store's source cannot report a size.
   */
  readonly sizeBytes: number | null;
}

/**
 * Time `fn` with `clock` and emit an `op` metric to `metrics` when it settles, on success or throw: the store's timing,
 * as a segment's `timed` does its own inline, which keeps a promise off the path of `has` and `count`.
 */
async function timeOp<T>(
  metrics: IMetricsSink,
  clock: Clock,
  name: MetricOpName,
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = clock.now();
  try {
    return await fn();
  } finally {
    metrics.onEvent({ kind: 'op', name, ms: Math.max(0, clock.now() - startedAt) });
  }
}

/** The store's one way to mint a {@link Segment}, bound by the class's static block. */
let makeSegment: (parts: SegmentParts) => Segment;
/** True only while {@link makeSegment} is constructing, so a `new Segment(...)` from plain JS is refused. */
let minting = false;

/**
 * A handle bound to one segment — the read verbs, plus the three `*Into` verbs that write a **new generation**
 * of another segment.
 *
 * **IDs must be integers in `[0, 2^32)`** (dense 32-bit). A non-integer / negative / out-of-range id
 * throws {@link ValidationError}.
 *
 * A handle has no per-id write: data enters a segment as a whole generation (`store.load()`, or one of the
 * `*Into` verbs), and leaves it the same way (`eraseSubject`, `dropSegment`).
 */
export class Segment {
  private readonly metricsOn: boolean;
  private readonly engine: SegmentEngine;
  /** The store that made this handle, by reference; a combine takes only handles of its own store. */
  private readonly origin: object;
  private readonly ref: SegmentRef;
  private readonly clock: Clock;
  private readonly metrics: IMetricsSink;
  private readonly materialize: Materialize;
  private readonly pinned: Pin;
  private readonly combineEngine: CombineEngine;
  /**
   * The generation this handle is held at, when it came from {@link Segment.pin}. Read by the store so a
   * pinned handle passed as an **operand** is still read at its pin rather than live.
   */
  readonly pinnedAt?: PinnedAt;
  /**
   * The lease this handle holds, when it came from `pin({ leaseUntil })`; `undefined` otherwise. It reports what was
   * taken and does not change when the lease ends: a read after `lease.until` (or after {@link Segment.release}) throws
   * {@link LeaseExpiredError}.
   */
  readonly lease?: Lease;
  private readonly leaseHold?: LeaseHold;

  static {
    Object.defineProperty(Segment.prototype, SEGMENT_BRAND, { value: true });
    makeSegment = (parts) => {
      minting = true;
      try {
        return new Segment(parts);
      } finally {
        minting = false;
      }
    };
    viewOf = (segment) => ({
      ref: segment.ref,
      pinnedAt: segment.pinnedAt,
      leaseError: () => segment.leaseError(),
    });
    originOf = (segment) => segment.origin;
  }

  /**
   * Not constructible: a handle comes from {@link CloudRoaring.segment}, which wires it to the store's engine,
   * caches and write path. The constructor takes those internals, so it is not part of the surface.
   */
  private constructor(parts: SegmentParts) {
    if (!minting) {
      throw new ValidationError(
        'a Segment is not constructed directly; call `store.segment(name)`',
      );
    }
    this.engine = parts.engine;
    this.origin = parts.origin;
    this.ref = parts.ref;
    this.clock = parts.clock;
    this.metrics = parts.metrics;
    this.materialize = parts.materialize;
    this.pinned = parts.pinned;
    this.combineEngine = parts.combineEngine;
    this.pinnedAt = parts.pinnedAt;
    this.leaseHold = parts.lease;
    if (parts.lease !== undefined) {
      this.lease = Object.freeze({ holder: parts.lease.holder, until: parts.lease.until });
    }
    this.metricsOn = parts.metrics !== NOOP_METRICS;
  }

  /**
   * **Hold this segment at the generation that is current right now**, for as long as you keep the handle.
   *
   * An ordinary handle re-resolves on `cache.genTtlMs`, so a publish part-way through a long job means its second
   * half describes a different instant than its first — every chunk whole and verified, but the answer covering
   * two moments, with nothing in the result saying so. That is fine for a dashboard and wrong for an export, a
   * reconciliation, or a send that has to match the count you reported. A pin is how you get one instant.
   *
   * ```ts
   * const snap = await store.segment('active-30d').pin();
   * const total = await snap.count();            // the number you report
   * for await (const id of snap.iterate()) { … } // …and the ids it counted, however long this takes
   * ```
   *
   * **Only this segment is pinned.** `snap.intersect([other])` reads `snap` at its pinned generation and
   * `other` at whatever is current — pin each segment if you want the whole query held. And a pinned handle
   * used as an *operand* is still read at its pin, never live.
   *
   * **One call reads a segment at one generation**, so a combine that holds this segment at two —
   * `snap0.andNot([snap1])`, or `live.intersect([snap])` — throws {@link ValidationError} when it is read, and an
   * `*Into` of one throws before it reads anything. Materialise one side first, with `materializeMany({ operands: { src: seg }, outputs: [{ dest, expr: { or: ['src'] } }], keep })`.
   *
   * **A pin knows its object, not only its number.** A name purged and loaded again starts again at generation
   * 0, so a pin of the old segment never reads the new one. On a store with a timed refresh the pin fails with
   * `NotFoundError` at its next check, within `cache.genTtlMs`, what it had already read included, and `invalidate`
   * does not bring it back: take a new pin. On a store with none, what it has already read still answers, as the
   * instant it pinned, and anything it would have to fetch fails with `NotFoundError`, as a swept pin's does.
   *
   * **It is a hold, and `pin({ leaseUntil })` makes it a bounded one.** Without a lease nothing stops a collection
   * deleting the generation underneath you: a pinned read deliberately does **not** heal forward, because silently
   * serving a different generation is the one thing a pin exists to prevent, so it fails instead. Size `keep` to cover
   * your longest pinned job — see [Generations and `keep`](https://github.com/cloudbitmaps/cloudbitmaps/blob/main/docs/guide/loading.md#generations-and-keep) — take the pin on a segment
   * you are not collecting, or lease it.
   *
   * **A lease** (`leaseUntil`: epoch **milliseconds**, after now and at most 14 days out) keeps the generation out of
   * a load's collection until then, from any process, and the pin is taken with it: the lease is written to the segment's
   * row before the object is opened. A read of the handle after the lease, or after {@link Segment.release}, throws
   * {@link LeaseExpiredError} at every read site, including when the handle is an operand or an `exclude` of a combine
   * or the target of an `*Into`, and never reads empty. A stream checks the lease each time it reads a chunk. A segment
   * holds at most 64 live leases ({@link LeaseLimitError}). A collector holds a lease 60 seconds past its end, which covers
   * clocks that differ by that much. Erasure, shred, drop and retention expiry ignore a lease. See
   * [Hold a generation for a job](https://github.com/cloudbitmaps/cloudbitmaps/blob/main/docs/guide/reading.md#hold-a-generation-for-a-job-a-lease).
   *
   * A segment with no current generation pins nothing and reads empty, exactly as it would unpinned. A pinned
   * segment whose row is later dropped or destroyed fails once it must open its object again, rather than go empty
   * part-way through a call. **A pin
   * keeps the key its reader unwrapped for as long as that reader stays open, and answers from the chunks it
   * decoded for as long as they stay cached, until its next check.** On a store with a timed refresh a pin checks its
   * segment's row every `cache.genTtlMs` (from the moment it was taken, whether or not it was read) and fails with
   * `NotFoundError` once the segment is destroyed, is another incarnation, or its generation is collected or recorded by its row as another object (an object lost or replaced out of band
   * under a row that still names it is found only when the pin must fetch). This
   * store invalidates a pin:
   *
   * - a `load`, a `rollback` or an `*Into` invalidates a pin of the segment it writes;
   * - `dropSegment` invalidates a pin of the segment it drops, and `retireExpired` a pin of each segment its ledger
   *   lists, retired or not, neither on a dry run;
   * - `eraseSubject` invalidates a pin of each segment it scans that is not already destroyed.
   *
   * An invalidated pin opens its object again, and fails if that object is gone or replaced, or its row is gone or
   * destroyed. A read of the pin already running when the invalidation comes, a combine on this store with the pin as
   * an operand included, looks the pin up again before it hands out its next chunk: it carries on with what it holds
   * where the object is still there, and fails with `NotFoundError` where it is gone. It caches nothing more of what it
   * began reading before the invalidation, so the pin's next read opens the object again too.
   * Anything else leaves the pin as it is: after a `destroySegment` beside this store, or an erasure, a drop or a
   * retirement through another store, in this process or another, the pin answers from what it holds for at most
   * `cache.genTtlMs` on a store with a timed refresh, and then fails. On a store with none it answers until this
   * store's reader cache evicts the pin's reader and its chunk cache evicts the chunks the pin decoded, or
   * {@link CloudRoaring.invalidate} is called on this store. A combine on another store refuses the pin. Where the
   * object the pin reads has been deleted, by an erasure, a drop or a sweep, a chunk the pin has not cached fails at
   * once. With no timed refresh nothing bounds any of that, as nothing bounds anything else a pin holds.
   *
   * A replacement a read of the pin found is remembered, so its later chunk reads fail with no request, until the store
   * forgets it: an invalidation of the segment does, as does a later `pin()` of the same version that opens the object
   * again; a replacement the pin's own check found is forgotten only by an invalidation. The store remembers at most `cache.readerMax` of them. So once a restore puts the pinned object back
   * into the same row, call {@link CloudRoaring.invalidate} on this store: the pin then reads the object again. A
   * restore into a purged and re-created row does not revive a pin on a store with a timed refresh: take a new pin.
   *
   * `pin()` reads the registry row and opens the generation at once, so the pin knows its object before its first
   * read. With a registry, pins of one generation taken while its row is unchanged share one reader while the store
   * keeps it open, pins taken at the same moment included: the first costs a tail read, and a key unwrap for an
   * encrypted segment, whether or not it is read, and the rest cost the row read alone. Without a registry every
   * `pin()` lists the segment's objects and makes the tail read, since only the object can tell two incarnations of
   * a name apart there. It retries a
   * transient fault as the store's reads do, and heals a generation swept between the two, but it fails where the
   * generation cannot be opened: `NotFoundError` for a pointer at a missing object, `IntegrityError` for a damaged
   * or misfiled one.
   *
   * Needs a store built on the `.crbm` storage source (the default when you pass a backend or a raw driver). Throws
   * {@link UnsupportedError} on a store wired with a `StorageChunkSource` of your own, which it cannot pin.
   */
  async pin(options?: PinOptions): Promise<Segment> {
    // A leased handle pins nothing once its lease is over. The pin it makes is an ordinary one: it takes the generation
    // that is current now, which is not the leased one, and holds no lease of its own unless asked.
    this.assertLease();
    const leaseUntil = this.leaseUntilOf('pin', options);
    return this.pinned(this.ref, leaseUntil);
  }

  /**
   * Hold what this pin names until `leaseUntil`, or `undefined` for a pin with no lease. Refuses an option it does not
   * know, a value that is not epoch-milliseconds in the future, and one past the longest lease, before any request is
   * made.
   */
  private leaseUntilOf(op: string, options: PinOptions | null | undefined): number | undefined {
    if (options === undefined || options === null) return undefined;
    if (typeof options !== 'object' || Array.isArray(options)) {
      throw new ValidationError(`${op}: options must be an object such as { leaseUntil }`);
    }
    // Own enumerable string keys only, as `pinAt` reads its argument.
    const unknown = Object.keys(options).filter((k) => k !== 'leaseUntil');
    if (unknown.length > 0) {
      throw new ValidationError(
        `${op}: unknown option${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}; ` +
          'this version takes { leaseUntil } only',
      );
    }
    const until = options.leaseUntil;
    if (until === undefined) return undefined;
    const now = this.clock.now();
    if (typeof until !== 'number' || !Number.isSafeInteger(until)) {
      throw new ValidationError(
        `${op}: leaseUntil must be an integer epoch-MILLISECONDS; got ${String(until)}`,
      );
    }
    if (until <= now) {
      throw new ValidationError(
        `${op}: leaseUntil (${until}) is not after now (${now}); it is epoch MILLISECONDS, so a value in seconds ` +
          'reads as long past. Use `Date.now() + hours * 3_600_000`',
      );
    }
    if (until > now + MAX_LEASE_MS) {
      throw new ValidationError(
        `${op}: leaseUntil is more than 14 days away; the longest lease is ${MAX_LEASE_MS} ms. Take a new lease when a job outlasts it`,
      );
    }
    return until;
  }

  /**
   * End this handle's lease now, so a load's collection may take its generation. Idempotent: a handle with no lease, or
   * one already released, does nothing and makes no request. Every read of the handle after it throws
   * {@link LeaseExpiredError} (reason `'released'`), including one already under way at its next chunk. A lease that has
   * ended by its own time needs no release: this then makes no request either, and the registry row's entry is pruned
   * by a later write. Otherwise it is one registry read and one write; a failure of either is thrown as the registry's own
   * typed error, and the entry then holds until its time ends, `release()` being safe to call again.
   */
  async release(): Promise<void> {
    const hold = this.leaseHold;
    if (hold === undefined) return;
    hold.released = true;
    if (hold.done) return;
    if (this.clock.now() >= hold.until + LEASE_SKEW_MS) {
      hold.done = true;
      return;
    }
    await hold.release();
    hold.done = true;
  }

  /**
   * The error a read of this handle must throw, or `undefined` when it holds no lease or the lease is live. One property
   * read on a handle with no lease. A read past a lease throws; it never reads empty.
   */
  private leaseError(): LeaseExpiredError | undefined {
    const hold = this.leaseHold;
    if (hold === undefined) return undefined;
    const name = this.ref.namespace
      ? `${this.ref.namespace}/${this.ref.segment}`
      : this.ref.segment;
    if (hold.released) {
      return new LeaseExpiredError(
        `the lease on segment "${name}" was released`,
        hold.until,
        'released',
      );
    }
    if (this.clock.now() >= hold.until) {
      return new LeaseExpiredError(
        `the lease on segment "${name}" ended; a read of a handle past its lease throws, never reads empty`,
        hold.until,
        'expired',
      );
    }
    return undefined;
  }

  /**
   * Refuse with a {@link ValidationError} any of `handles` that this store did not make: a value that is not a segment,
   * a segment of another store (even one over the same backend) and a segment of another installed copy of the
   * package. It runs first in every combine, before the lease check reads the handles and before any request.
   */
  private assertSegments(verb: string, role: HandleRole, handles: readonly unknown[]): void {
    for (const h of handles) assertOneStore(verb, role, h, this.origin);
  }

  /**
   * Throw the first lease error among `handles`: this handle and every operand and exclude of a call. It runs before
   * the engine, so no operand, exclude or cached reader can answer past a lease.
   */
  private assertLeases(handles: readonly Segment[]): void {
    for (const h of handles) {
      const err = h.leaseError();
      if (err !== undefined) throw err;
    }
  }

  /** Throw this handle's lease error, if it has one. The calls that return a value instead of throwing use {@link leaseError}. */
  private assertLease(): void {
    const err = this.leaseError();
    if (err !== undefined) throw err;
  }

  /**
   * Reopen a generation a pin named earlier, as a pinned handle like the one {@link Segment.pin} returns, held at
   * `at.generation` instead of the current one. Pass what the earlier pin recorded, `{ generation, fingerprint }`
   * from its {@link Segment.pinnedAt}. A generation number alone is not an identity, since a purged and re-created
   * name starts again at 0, so the fingerprint is required: a bare number, a malformed fingerprint or a key other
   * than `generation`, `fingerprint` and `version` is a {@link ValidationError}. Identify a pin by its `generation` and
   * `fingerprint`: the handle's `pinnedAt.version` can differ from the earlier pin's.
   *
   * Throws {@link NotFoundError} when the generation is gone (collected, purged, or on a destroyed segment),
   * is above the row's pointer, or is another object than the fingerprint names, and never reads empty. A rollback
   * deletes nothing, so once a later load moves the pointer past a generation it rolled back from, that one can be
   * reopened while its object is stored. Nothing keeps a generation alive unless you lease it: a later load's
   * collection can delete it, which is sized by `keep` on every writer, or held by `options.leaseUntil` (see
   * {@link PinOptions} and {@link Segment.pin}). A leased `pinAt` writes the lease before it verifies the object, and
   * releases it if the verify fails; for a generation below the pointer, a collector that read the row before the lease
   * landed can still delete the generation inside its own round trip, and the handle then fails with `NotFoundError`
   * like any swept pin. A leased handle is checked at every read site as a leased `pin()` is. With a registry it costs one row read and one tail read,
   * and a leased `pinAt` one conditional write to the row besides; the handle
   * then reads as one from `pin()` does, including its failure on a chunk it has not cached once the generation is
   * swept. Works for an encrypted segment. The first argument is an object so that fields can join it later; the lease
   * is in `options`, the second.
   *
   * It takes what {@link Segment.pinnedAt} holds: once `generation` is not `null`, the record passes as it is (its
   * `version` is not read), and `{ generation, fingerprint }` does as well. A pin of a segment that had no generation
   * has nothing to reopen and throws {@link ValidationError}.
   */
  async pinAt(at: PinAt, options?: PinOptions): Promise<Segment> {
    // A leased handle past its lease pins nothing, as for `pin()`.
    this.assertLease();
    // A pin's `pinnedAt` is handed back whole, so its `version` is a key `pinAt` knows: the fingerprint is what
    // identifies the object, and the version is not read.
    const { generation, fingerprint, version } = (at ?? {}) as Partial<PinAt> & {
      version?: unknown;
    };
    // Own enumerable string keys only: a symbol, non-enumerable or inherited key is not seen.
    const unknown =
      typeof at === 'object' && at !== null
        ? Object.keys(at).filter((k) => !['generation', 'fingerprint', 'version'].includes(k))
        : [];
    if (unknown.length > 0) {
      throw new ValidationError(
        `pinAt: unknown option${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}; ` +
          "pinAt takes { generation, fingerprint } and a pin's `version`, which it does not read",
      );
    }
    if ((generation as unknown) === null) {
      throw new ValidationError(
        'pinAt: the pin named no generation (the segment had none when it was pinned), so there is nothing to reopen',
      );
    }
    if (version !== undefined && typeof version !== 'string') {
      throw new ValidationError(
        'pinAt: `version`, when given, is the string a pin recorded in its pinnedAt; pinAt does not read it, so leave it out if you have none',
      );
    }
    if (
      typeof generation !== 'number' ||
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      typeof fingerprint !== 'string' ||
      !/^\d+:\d+(:[0-9a-f]{32})?$/.test(fingerprint)
    ) {
      throw new ValidationError(
        'pinAt: pass { generation, fingerprint } as recorded by an earlier pin (its pinnedAt); a generation number ' +
          'without the fingerprint of its object does not identify it',
      );
    }
    // `at` takes `{ generation, fingerprint }` and a pin's `version`; the lease goes in the options, the second argument.
    const leaseUntil = this.leaseUntilOf('pinAt', options);
    return this.pinned(this.ref, leaseUntil, { generation, fingerprint });
  }

  /**
   * An opaque string that names this handle's segment, namespace included: two handles of one segment have the
   * same key, a live handle and its pins among them. Use it as a `Map` key or a log field when you track handles
   * and have not kept the name you made them with. The format is not specified and is not a storage key, so
   * compare keys, never parse one.
   */
  key(): string {
    return segmentKey(this.ref);
  }

  /**
   * Refuse an `*Into` that cannot run, before any request, in this order: anything that is not a segment or is a
   * segment of another store, an empty operand list for `intersectInto`, and a `dest` that is also a source (all
   * {@link ValidationError}); then a handle (this one, `dest`, an operand or an exclude) whose lease has ended or was
   * released ({@link LeaseExpiredError}). A call with both a lapsed lease and one of the first three refusals throws the
   * first. Called by the three `*Into` verbs only.
   *
   * The verbs are `async` so this surfaces as a **rejected promise**, like every other validation in the facade —
   * a synchronous throw out of a promise-returning method escapes a caller who attached `.catch()` instead of
   * awaiting.
   */
  private assertIntoHandles(
    verb: `${CombineVerb}Into`,
    dest: Segment,
    operands: readonly Segment[],
    excludes: readonly Segment[],
  ): void {
    this.assertSegments(verb, 'the destination', [dest]);
    this.assertSegments(verb, verb === 'andNotInto' ? 'an exclude' : 'an operand', operands);
    this.assertSegments(verb, 'an exclude', excludes);
    const base = verb.slice(0, -'Into'.length) as CombineVerb;
    if (base === 'intersect' && operands.length === 0) refuseNoOperands('intersectInto');
    this.refuseSourceDestination(verb, dest, operands, excludes);
    this.assertLeases([this, dest, ...operands, ...excludes]);
  }

  /**
   * Refuse an `*Into` whose destination is also one of its sources (this segment, an operand or an exclude, by the key
   * a handle gives, so a pin of the source and a ref spelled with the default namespace count), before any request, as
   * `materializeMany` refuses it. The combine would read the destination at the generation this store last resolved,
   * up to `cache.genTtlMs` old, while the publish is fenced on the row as it stands: another process's newer load of
   * the destination would be overwritten by a result built from the one before it, with no conflict to report.
   */
  private refuseSourceDestination(
    verb: `${CombineVerb}Into`,
    dest: Segment,
    operands: readonly Segment[],
    excludes: readonly Segment[],
  ): void {
    const key = dest.key();
    const role =
      this.key() === key
        ? 'this segment'
        : operands.some((o) => o.key() === key)
          ? verb === 'andNotInto'
            ? 'an exclude'
            : 'an operand'
          : excludes.some((o) => o.key() === key)
            ? 'an exclude'
            : undefined;
    if (role === undefined) return;
    const { namespace, segment } = dest.ref;
    const named = namespace === undefined ? segment : `${namespace}/${segment}`;
    throw new ValidationError(
      `${verb}: the destination "${named}" is also ${role} of the call, and a call that reads a segment while it ` +
        'publishes to it can replace a newer load of it with a result built from an older one, with no conflict ' +
        'reported. This release has no fenced in-place update: combine into a new segment and point readers at it',
    );
  }

  /** `result` as is, or, when a handle of the call holds a lease, checking that lease each time it reads a chunk. */
  private guarded<T>(out: CombineOutput<T>, handles: readonly Segment[], result: T): T {
    return handles.some((h) => h.leaseHold !== undefined)
      ? out.guard(result, () => this.assertLeases(handles))
      : result;
  }

  /**
   * Time an op with the injected clock and emit an `op` metric on completion (success or throw). With no sink wired it
   * reads no clock and emits nothing, but a call still passes through this async frame; `has()` and `count()` return the
   * engine's promise directly instead.
   */
  private async timed<T>(name: MetricOpName, fn: () => Promise<T>): Promise<T> {
    if (!this.metricsOn) return fn();
    const startedAt = this.clock.now();
    try {
      return await fn();
    } finally {
      this.metrics.onEvent({ kind: 'op', name, ms: Math.max(0, this.clock.now() - startedAt) });
    }
  }

  /**
   * Membership: one chunk. A cold resolution of the segment is one registry read and a warm one none; then a cached
   * chunk answers with no request, and an uncached one is one range read, after a tail read when no reader of the
   * generation is open, unless that tail carried the chunk. Throws {@link ValidationError} on a bad id.
   */
  has(id: number): Promise<boolean> {
    const lease = this.leaseError();
    if (lease !== undefined) return Promise.reject(lease);
    if (!this.metricsOn) return this.engine.has(this.ref, id);
    return this.timed('has', () => this.engine.has(this.ref, id));
  }
  /**
   * Cardinality of the generation this handle reads: **one registry read when cold, none when warm, and no read of the
   * object**, with **zero payload reads**. The registry row records the id count of the generation it names, written
   * by the write that made it current, and a count answers from that. A row with no summary it can use (one written
   * without it, as a registry of your own may, one that names another generation, a sealed one that does not open)
   * sends the count to the `.crbm` index, summed with a tail read of the object. A segment whose pointer names a missing object (a torn
   * restore) still counts the row's number, while a read of the object throws; `checkConsistency` is what finds it.
   *
   * What this trusts: the row's summary, or the index's sum, and no payload is decoded to confirm it. The summary is
   * used only for the generation it names, on an active row, and a sealed one only if it opens under the segment's
   * key; it is held against the object whenever the object is opened anyway (a `has`, an `iterate`, a combine, a
   * `pin()`), at no extra request, and a disagreement stops this store using it, and fails nothing. It is not
   * confirmed on the cold path, so a party who can write the registry row can make a count wrong. The index is checked for internal consistency when the object is opened (each key in
   * range and ascending, each cardinality in `1..65536`, each payload inside the payload region, and, on an
   * unencrypted object, the footer's chunk count and total agreeing with the index), and a corrupt index that is
   * still internally consistent yields a wrong count. `iterate()` and the combines decode the payloads, whose
   * structure is checked.
   */
  count(): Promise<number> {
    const lease = this.leaseError();
    if (lease !== undefined) return Promise.reject(lease);
    if (!this.metricsOn) return this.engine.count(this.ref);
    return this.timed('count', () => this.engine.count(this.ref));
  }
  /**
   * What the generation this handle reads is, from one resolution: its number, its id count, the metadata it was
   * loaded with (absent when it has none), and `sizeBytes`, its object's bytes in storage. All four come from the
   * registry row when it has a summary this store can use, as `count()`'s do: the summary records the object's
   * fingerprint, its size with its checksum. That is **one registry read when cold, none when warm, and no read of the
   * object**. With no summary it can use, they come from the generation's object, opened once: its footer and index,
   * with no payload read, which is a tail read of the object more when cold (and a range read for an index longer than
   * the tail) and keeps the generation in the reader cache as a read does. On a pinned handle it answers for the
   * generation it pinned, from the pinned object. A segment with no generation answers
   * `{ generation: null, cardinality: 0, sizeBytes: null }`, and a store whose source cannot report a size answers
   * `sizeBytes: null`. A pointer that names a missing object (a torn restore) still answers from the row's summary, as
   * `count()` does, while a read of the object throws `NotFoundError`; with no summary to use, `stat()` throws it too.
   * `checkConsistency` is what finds such a row.
   *
   * Trust is as for `count()`: what the row's summary says is believed until the object is next opened. Every open of
   * the generation holds the object to the fingerprint the summary records, so another object under the number is
   * refused when it is opened, and holds its count against the summary's; a disagreement in count makes this process
   * stop using that summary, so `stat()` then answers from the object, whose index is checked for internal consistency
   * and whose count is the index's sum. A reader already open is not checked again until the row changes, it is
   * evicted or it is invalidated.
   *
   * `sizeBytes` is what `groundedReport` in `@cloudbitmaps/tools` prices storage from.
   *
   * ```ts
   * const { generation, cardinality, metadata, sizeBytes } = await store.segment('active-30d').stat();
   * ```
   */
  async stat(): Promise<SegmentStat> {
    this.assertLease();
    return this.engine.stat(this.ref);
  }
  /**
   * Every id, ascending, streamed one chunk at a time. Pass a range to read part of the segment: the ids in
   * `(after, through]`, fetching only the chunks the range overlaps. The per-op budget is charged for every chunk in
   * the range, so give a page `through` as well as `after`. On a pinned handle it reads the pinned generation, as a
   * full read does.
   *
   * ```ts
   * // Keyset paging: each page resumes where the one before ended, and stops at its window's end.
   * for await (const id of seg.iterate({ after: previousEnd, through: windowEnd })) await send(id);
   * ```
   *
   * Each bound is optional and an integer in `0..4294967295`; a bad one throws {@link ValidationError} when the
   * stream is first read. `after >= through` is an empty range, which reads nothing.
   */
  iterate(options?: Pick<CombineOptions, 'after' | 'through'>): IdStream {
    const lease = this.leaseError();
    if (lease !== undefined) return failing(lease);
    const bad = optionsError(options, 'iterate', CALL_KEYS.range, [], MISPLACED.range);
    if (bad !== undefined) return failing(bad);
    // Neither bound set is no range at all, which the engine reads on its full-read path.
    const range = options == null ? undefined : rangeOf(options);
    const none = range === undefined || (range.after === undefined && range.through === undefined);
    const { engine, ref } = this;
    const bounds = none ? undefined : range;
    const stream = withBatches(engine.iterate(ref, bounds), () =>
      engine.iterateBatches(ref, bounds),
    );
    return readsFrom(
      this.leaseHold === undefined ? stream : guardIds(stream, () => this.assertLease()),
      this.origin,
      [this.key()],
    );
  }

  /**
   * **Pinned handles only.** The ids at 1-based ranks `n`, `2n`, `3n` …, counted over the ids in `(after, through]`
   * when a range is given, ascending: `everyNth(1000)` yields the 1,000th id, then the 2,000th, and so on. A last
   * partial window yields nothing, so a caller cutting a send into windows of `n` appends its own final end.
   *
   * It places each boundary from the per-chunk counts the pin already holds and reads only the chunks that hold one,
   * each once however many boundaries it holds, so it reads at most one chunk per boundary and never more chunks
   * than the object has. A range with `after` inside a chunk reads that chunk too, to count the ids at or below
   * `after`, even when fewer than `n` ids remain above it; when the chunks in range hold fewer than `n` ids in all,
   * nothing is fetched. `through` stops the read and no chunk past it is read, though a `through` inside a chunk may read that last chunk and
   * yield nothing from it. The reads and the read-ahead window are
   * those of {@link Segment.iterate}, and the per-op budget is charged before the first fetch, with an upper bound on
   * the chunks the read can take. A pinned read after the generation is swept throws {@link NotFoundError}.
   *
   * The ranks come from the index's counts, which are trusted as {@link Segment.count} trusts them. A chunk that is
   * read must hold the number of ids its index says, or the read throws {@link IntegrityError}; a chunk that is not
   * read is not checked, so an index that is wrong about one, and, on an unencrypted object, still adds up to the footer's
   * total, moves the ids after it to the wrong ranks. An encrypted object's index is authenticated and bound to the
   * object, so a wrong count there needs the key.
   *
   * A live handle is refused with {@link UnsupportedError} at the first read, because its counts and its chunks could
   * come from two generations and name the wrong id. `n` that is not a positive integer throws
   * {@link ValidationError} at the first read, as does a bad bound.
   *
   * ```ts
   * const audience = await store.segment('audience').pin();
   * const ends: number[] = [];
   * for await (const id of audience.everyNth(1_000)) ends.push(id); // the end of each window of 1,000
   * ```
   */
  everyNth(n: number, options?: Pick<CombineOptions, 'after' | 'through'>): IdIterator {
    // The lease first: a leased handle past its lease throws, never reads empty.
    const lease = this.leaseError();
    if (lease !== undefined) return refusing(lease)();
    const bad = optionsError(options, 'everyNth', CALL_KEYS.range, [], MISPLACED.range);
    if (bad !== undefined) return refusing(bad)();
    if (this.pinnedAt === undefined) {
      return refusing(
        new UnsupportedError(
          'everyNth needs a pinned handle: a live handle can place a rank by one generation ' +
            'and read it from another. Call `pin()` first.',
        ),
      )();
    }
    const stream = this.engine.everyNth(
      this.ref,
      n,
      options == null ? undefined : rangeOf(options),
    );
    // A stream with no `.batches()`: guarded before its first pull, so a stream built live and pulled after the lease
    // ended throws even when no rank falls in its range, and at each chunk after that.
    return readsFrom(
      this.leaseHold === undefined ? stream : guardIdIterable(stream, () => this.assertLease()),
      this.origin,
      [this.key()],
    );
  }

  /**
   * The options a combine hands the engine, read once, when it is called ({@link readOptions}), with the `exclude`
   * it was given ({@link excludesOf}) and mapped down to the plain refs
   * `core` takes. A method rather than a module function because `ref` is class-private — the encapsulation is
   * worth more than the free function.
   *
   * Each field is named rather than copied with a rest spread: a rest copy takes only own enumerable properties, so
   * a bound held in a getter or inherited from a prototype was dropped, and the read silently widened to the whole
   * segment.
   */
  private refsIn(
    options: CombineOptions | null | undefined,
    exclude: readonly Segment[],
  ): (ReadOptions & { exclude?: SegmentRef[] }) | undefined {
    if (options == null) return undefined;
    return {
      ...readOptions(options),
      exclude: exclude.length > 0 ? exclude.map((o) => o.ref) : undefined,
    };
  }

  /**
   * The handles in `options.exclude`, read once so a getter sees one call. With none this is one property read and
   * a shared empty list; otherwise it is the caller's own array, so the common case allocates nothing.
   */
  private excludesOf(options: CombineOptions | null | undefined): readonly Segment[] {
    const exclude = options?.exclude;
    if (exclude == null) return NO_SEGMENTS;
    return segmentList(exclude, '`exclude`').length === 0 ? NO_SEGMENTS : exclude;
  }

  /**
   * Chunk-skipping intersection: stream the ids in **this** segment AND every segment in `others`, ascending.
   * Fetches only the Storage chunks present in *all* operands (a key absent from any operand contributes nothing
   * and is never downloaded), reading each operand's as coalesced ranges under a bounded in-flight window — so the Storage
   * footprint stays small (Lambda-friendly) regardless of segment size. Pass `concurrency` to tune that window (the range
   * requests held ahead per operand: a positive integer, 32 by default).
   * AND is commutative, so `a.intersect([b])` and `b.intersect([a])` yield the same ids. Pass `budget` to
   * override the store's per-op denial-of-wallet budget for this call (or `false` to lift it).
   *
   * Of {@link CombineOptions} it takes the range, `concurrency`, `budget`, `allowAbsentOperands` and `exclude`; a write
   * option (`audit`, `allowEmpty`, `guard`, `metadata`, `keep`) fails the stream with {@link ValidationError} when it is
   * first read, before any request. So does an empty `others`: an intersection over nothing has no meaning, and
   * to read every id of one segment, use {@link iterate}. (`union` and `andNot` read an empty list as `this`.)
   */
  intersect(others: Segment[], options?: CombineOptions): IdStream {
    const bad = optionsError(
      options,
      'intersect',
      CALL_KEYS.combine,
      ['allowAbsentOperands'],
      MISPLACED.combine,
    );
    if (bad !== undefined) return failing(bad);
    return this.combineAs(AS_IDS, 'intersect', others, options ?? undefined);
  }

  /**
   * Materialize `this ∩ others…` (minus `exclude`) as a **new generation of `dest`** — `dest`'s previous contents
   * are superseded, not added to. Streaming + bounded-memory; the result is one immutable object published
   * as a load is (the pointer advances to it, fenced on the row), so readers of `dest` see either the old generation
   * or the new one, never a partial. Needs the
   * store built with a backend (throws {@link UnsupportedError} otherwise).
   *
   * **An empty result does NOT overwrite a non-empty destination.** A combine that comes out empty is far more
   * often a mistake upstream — a typo'd operand, an `exclude` that swallowed everything, an operand that has
   * not loaded yet — than an intent, and once it publishes it is indistinguishable from a correct run. So the
   * write is **refused and reported**: `published: false`, `reason: 'empty'`, and `dest` keeps what it had.
   * Pass `allowEmpty: true` when emptying the destination is the point.
   *
   * `guard` adds the same plausibility bounds `load()` takes — `minCardinality`, `minRetained` and `maxGrowth` — judged
   * against what `dest` held before. A refusal is **reported, not thrown**, exactly as on `load()`; branch on
   * `published`. A lost race is the one outcome that still throws ({@link WriteConflictError}), because a
   * materialisation that silently did not take effect is the one thing a caller cannot detect on its own.
   *
   * A call involving a handle whose lease has ended, or anything that is not a segment, is refused before any of this.
   * So is a `dest` that is also `this`, an operand or an exclude (the same segment by name and namespace, however the
   * handle was made), and, for `intersectInto` alone, an empty `others` (`unionInto` and `andNotInto` publish `this` for an
   * empty list): each throws {@link ValidationError} before any request. A destination that
   * is also a source would publish a result built from the generation this store last resolved over a newer load by
   * another process, with no conflict to report. This release has no fenced in-place update: write the result into a
   * new segment and point readers at it; a single writer that knows nothing else writes the segment may load the result
   * back, unfenced. To copy `src` into `dest`, call
   * `materializeMany({ operands: { src }, outputs: [{ dest, expr: { or: ['src'] } }], keep })`, which reads each chunk
   * once, at one instant.
   * It takes every field of {@link CombineOptions}, as `unionInto` does.
   */
  async intersectInto(
    dest: Segment,
    others: Segment[],
    options?: CombineOptions,
  ): Promise<MaterializeResult> {
    checkOptions(options, 'intersectInto', CALL_KEYS.into, ['allowEmpty', 'allowAbsentOperands']);
    return this.combineInto('intersectInto', dest, others, options);
  }

  /**
   * `this ∪ others…`, minus `options.exclude` — streamed ascending.
   *
   * **The one composite read with no chunk-skipping,** and that is inherent to union rather than a limitation
   * here: an id in *any* operand belongs to the result, so every chunk of every operand must be read.
   * `intersect` prunes any key missing from any operand; union has nothing to prune. It is charged against the
   * same per-op budget, so a wide union is refused rather than quietly billed — pass `budget` to raise it
   * deliberately. If you find yourself unioning the same segments on every read, materializing the combined
   * segment once (`unionInto`, or a load) is the cheaper shape. It takes the options {@link intersect} takes, and an
   * empty `others` reads `this` itself.
   */
  union(others: Segment[], options?: CombineOptions): IdStream {
    const bad = optionsError(
      options,
      'union',
      CALL_KEYS.combine,
      ['allowAbsentOperands'],
      MISPLACED.combine,
    );
    if (bad !== undefined) return failing(bad);
    return this.combineAs(AS_IDS, 'union', others, options ?? undefined);
  }

  /** Materialize `this ∪ others…` (minus `exclude`) as a **new generation of `dest`** — see {@link intersectInto}. */
  async unionInto(
    dest: Segment,
    others: Segment[],
    options?: CombineOptions,
  ): Promise<MaterializeResult> {
    checkOptions(options, 'unionInto', CALL_KEYS.into, ['allowEmpty', 'allowAbsentOperands']);
    return this.combineInto('unionInto', dest, others, options);
  }

  /**
   * `this \ (excludes…)` — streamed ascending. Suppression on its own.
   *
   * Reads every chunk of `this` (any of them may survive the subtraction) but each exclude **only where it
   * overlaps this segment**, so the cost tracks the segment being filtered rather than the size of the
   * suppression list: at most one read per surviving key of `this`, so subtracting a 61,000-chunk global
   * opt-out list from a 40-chunk audience costs at most 40 reads, not 61,000.
   *
   * To filter the *result of an intersection*, do not chain — pass `exclude` to {@link intersect} instead, so
   * the suppression folds into the same pass rather than materializing an intermediate segment first.
   *
   * It takes the options {@link intersect} takes but `exclude`, since `excludes` is its subtraction: `exclude` or a write
   * option fails the stream with {@link ValidationError} when it is first read, before any request.
   */
  andNot(excludes: Segment[], options?: CombineOptions): IdStream {
    const bad = optionsError(
      options,
      'andNot',
      CALL_KEYS.andNot,
      ['allowAbsentOperands'],
      MISPLACED.andNot,
    );
    if (bad !== undefined) return failing(bad);
    return this.combineAs(AS_IDS, 'andNot', excludes, options ?? undefined);
  }

  /**
   * Materialize `this \ (excludes…)` as a **new generation of `dest`** — see {@link intersectInto}. It takes every field
   * of {@link CombineOptions} but `exclude`, since `excludes` is its subtraction: `exclude` is refused with
   * {@link ValidationError} before any request.
   */
  async andNotInto(
    dest: Segment,
    excludes: Segment[],
    options?: CombineOptions,
  ): Promise<MaterializeResult> {
    checkOptions(
      options,
      'andNotInto',
      CALL_KEYS.andNotInto,
      ['allowEmpty', 'allowAbsentOperands'],
      MISPLACED.andNotInto,
    );
    return this.combineInto('andNotInto', dest, excludes, options);
  }

  /**
   * How many ids `this ∩ others…` holds (minus `exclude`): the length of what {@link intersect} streams, without
   * streaming it. Every key all the operands hold is decoded and counted as the stream reads it, and a key only some
   * operands hold is not read, so the call makes the requests {@link intersect} makes and returns a number instead of
   * the ids. It is exact: it never answers a key from an index, so it trusts nothing {@link count} trusts.
   *
   * The range, `concurrency`, `budget`, `allowAbsentOperands` and `exclude` are {@link intersect}'s; a write option fails
   * the call with {@link ValidationError} before any request, and so does an empty `others` (to count one segment, use
   * {@link count}).
   *
   * Like a stream, a count that runs while a segment is erased or reloaded can describe two instants, within the bound
   * the streams state. A union or a difference, and an intersection with an `exclude`, looks at its operands'
   * generations every `concurrency` keys; an intersection with no `exclude` makes no such look, since it decodes every
   * key and so shows a move in the chunks it decodes, as its stream does. Either way it plans again above the last key
   * it took when one moved. A pinned handle counts the generation it pinned, and each pinned operand's object is
   * looked up once before the first key (one footer read each, which `budget` does not charge, and which the stream
   * does not make), and again at each look where there is one, so an erasure of what it pinned fails the count with
   * {@link NotFoundError}; a
   * fault the look meets other than a transient one, which is retried, is raised as it is. A call that involves a
   * handle whose lease has ended, or has ended by the next look, throws {@link LeaseExpiredError}.
   */
  async intersectCount(others: Segment[], options?: CombineOptions): Promise<number> {
    checkOptions(
      options,
      'intersectCount',
      CALL_KEYS.intersectCount,
      ['allowAbsentOperands'],
      MISPLACED.intersectCount,
    );
    return this.countCombine('intersect', others, options ?? undefined);
  }

  /**
   * How many ids `this ∪ others…` holds (minus `exclude`): the length of what {@link union} streams, without streaming
   * it. A chunk key only one operand holds, that no `exclude` holds and the range does not cut, is answered from that
   * operand's index, so a union of segments that mostly do not overlap reads little of them; every other key is
   * decoded and counted. On handles that are not pinned it makes no more requests than {@link union} does, and reads
   * fewer bytes when the shared keys are few. An empty `others`, with no `exclude` and no range, is {@link count} of
   * `this`, answered from the registry row when it can be; when that figure is 0 it adds one registry read, to refuse
   * a segment that does not exist as the stream does.
   *
   * What it trusts: the index, for each key it answers without decoding, as {@link count} does, so a party who can write
   * an object's index can make that key's figure wrong; a decoded key is exact. A source with no per-chunk counts
   * decodes every key. It takes the options {@link intersectCount} takes; the erasure bound, the lease checks and the
   * pinned handles are as for {@link intersectCount}, a pinned operand adding a footer read before the first key and at
   * each look. An empty `others` on a pinned handle is {@link count} of the pin, with no look.
   */
  async unionCount(others: Segment[], options?: CombineOptions): Promise<number> {
    checkOptions(
      options,
      'unionCount',
      CALL_KEYS.unionCount,
      ['allowAbsentOperands'],
      MISPLACED.unionCount,
    );
    return this.countCombine('union', others, options ?? undefined);
  }

  /**
   * How many ids `this \ (excludes…)` holds: the length of what {@link andNot} streams, without streaming it. A chunk
   * key of `this` that no exclude holds and the range does not cut is answered from its index and not read; a key an
   * exclude shares is decoded and counted. On handles that are not pinned it makes no more requests than {@link andNot}
   * does, and reads fewer bytes when the excludes overlap little of `this`. An empty `excludes`, with no range, is
   * {@link count} of `this` (the stream of it is the whole of `this`), answered from the registry row when it can be,
   * with one registry read added when that figure is 0.
   *
   * It takes the options {@link andNot} takes (every one of {@link intersectCount}'s but `exclude`, which a count of a
   * difference has no use for, since `excludes` is its subtraction) and trusts what {@link unionCount} trusts. The
   * erasure bound, the lease checks and the pinned handles are as for {@link intersectCount}.
   */
  async andNotCount(excludes: Segment[], options?: CombineOptions): Promise<number> {
    checkOptions(
      options,
      'andNotCount',
      CALL_KEYS.andNotCount,
      ['allowAbsentOperands'],
      MISPLACED.andNotCount,
    );
    return this.countCombine('andNot', excludes, options ?? undefined);
  }

  /** The one body of the three count methods, after each has checked its own options. */
  private async countCombine(
    verb: CombineVerb,
    operands: Segment[],
    options?: CombineOptions,
  ): Promise<number> {
    const name = `${verb}Count`;
    const exclude = verb === 'andNot' ? NO_SEGMENTS : this.excludesOf(options);
    const others = segmentList(
      operands,
      verb === 'andNot' ? `${name}: \`excludes\`` : `${name}: \`others\``,
    );
    if (verb === 'intersect' && others.length === 0) refuseNoOperands('intersectCount');
    const handles = [this, ...others, ...exclude];
    this.assertSegments(name, verb === 'andNot' ? 'an exclude' : 'an operand', others);
    this.assertSegments(name, 'an exclude', exclude);
    this.assertLeases(handles);
    const engine = this.combineEngine(handles) ?? this.engine;
    const read = options == null ? undefined : readOptions(options);
    const guard = handles.some((h) => h.leaseHold !== undefined)
      ? () => this.assertLeases(handles)
      : undefined;
    const opts = guard === undefined ? read : { ...read, guard };
    const refs = others.map((o) => o.ref);
    if (verb === 'andNot') return engine.combineCount([this.ref], refs, 'all', verb, opts);
    return engine.combineCount(
      [this.ref, ...refs],
      exclude.map((o) => o.ref),
      verb === 'union' ? 'any' : 'all',
      verb,
      opts,
    );
  }
  /**
   * The one body of the three combines, read as ids or as chunks. `operands` is `others` for `intersect` and
   * `union`, and `excludes` for `andNot`, which takes no `exclude` option.
   */
  private combineAs<T>(
    out: CombineOutput<T>,
    verb: CombineVerb,
    operands: Segment[],
    options?: CombineOptions,
  ): T {
    // Order of the checks: the lists are arrays, every handle is a segment, then no handle's lease has ended, all before
    // the engine is asked for anything, so a handle past its lease throws `LeaseExpiredError` and never reads empty.
    let exclude: readonly Segment[];
    let handles: readonly Segment[];
    try {
      exclude = verb === 'andNot' ? NO_SEGMENTS : this.excludesOf(options);
      const others = segmentList(operands, operandsLabel(verb));
      if (verb === 'intersect' && others.length === 0) refuseNoOperands('intersect');
      handles = [this, ...others, ...exclude];
      this.assertSegments(verb, verb === 'andNot' ? 'an exclude' : 'an operand', others);
      this.assertSegments(verb, 'an exclude', exclude);
      this.assertLeases(handles);
    } catch (err) {
      return out.failing(err);
    }
    let engine: SegmentEngine;
    try {
      engine = this.combineEngine([this, ...operands, ...exclude]) ?? this.engine;
    } catch (err) {
      return out.failing(err);
    }
    // A stream of ids remembers what it reads, for `store.load` ({@link STREAM_SOURCES}); a stream of chunks is not one.
    const keys = handles.map((h) => h.key());
    const known = (result: T): T =>
      (out as unknown) === AS_IDS ? (readsFrom(result as object, this.origin, keys) as T) : result;
    if (verb === 'andNot') {
      const refs = operands.map((o) => o.ref);
      const opts = options == null ? undefined : readOptions(options);
      return known(this.guarded(out, handles, out.andNot(engine, this.ref, refs, opts)));
    }
    const refs = [this.ref, ...operands.map((o) => o.ref)];
    const opts = this.refsIn(options, exclude);
    return known(
      this.guarded(
        out,
        handles,
        verb === 'union' ? out.union(engine, refs, opts) : out.intersect(engine, refs, opts),
      ),
    );
  }

  /** The one body of the three `*Into` verbs, after each has checked its own options. */
  private combineInto(
    name: `${CombineVerb}Into`,
    dest: Segment,
    operands: Segment[],
    options: CombineOptions | undefined,
  ): Promise<MaterializeResult> {
    const verb = name.slice(0, -'Into'.length) as CombineVerb;
    const listed = segmentList(
      operands,
      verb === 'andNot' ? `${name}: \`excludes\`` : `${name}: \`others\``,
    );
    const excludes = verb === 'andNot' ? NO_SEGMENTS : this.excludesOf(options);
    const all = excludes.length > 0 ? [...listed, ...excludes] : listed;
    this.assertIntoHandles(name, dest, listed, excludes);
    // Refused here, before `materialize` reads anything of `dest`, rather than when the load reads the combine: a
    // broken destination would otherwise answer first, and hide the refusal behind its own error.
    this.combineEngine([this, ...all]);
    return this.timed(name, () =>
      this.materialize(
        dest.ref,
        new CombineChunks(this.combineAs(AS_CHUNKS, verb, operands, options)),
        name,
        options,
      ),
    );
  }
}

// ---------------------------------------------------------------------------------------------------
// What `@cloudbitmaps/roaring` re-exports from `@cloudbitmaps/core` and `@cloudbitmaps/core/node`, by name: the
// types the store's signatures name, the backends, the errors and their classifier, and the helpers an
// application calls. An application installs this package and imports from it alone. Nothing else of core's is
// re-exported: its main entry is internal. The driver
// contracts the store's signatures stop at (`IStorageDriver`, `IRegistryDriver`, `StorageBackend`,
// `StorageChunkSource`, `IKeystore` and the registry's record types) are exported by `@cloudbitmaps/core/driver-kit`,
// their one home, and not here: an application that has to name one imports it from there, or derives it
// (`CloudRoaringOptions['storage']`, `NonNullable<EncryptionOptions['keystore']>`). A name added here is a public name
// of this package, so add one on purpose: `tests/docs/api-reference-sync.test.ts` fails until the API reference lists
// it.
// ---------------------------------------------------------------------------------------------------
// The backends and the keystore that need a Node builtin, which core exports from `@cloudbitmaps/core/node`.
export { MemoryStorage, LocalFsStorage, InProcessKeystore } from '@cloudbitmaps/core/node';
export type {
  InProcessKeystoreOptions,
  LocalFsStorageOptions,
  MemoryStorageOptions,
} from '@cloudbitmaps/core/node';
// The public bitmap class, also the one door that decodes portable bytes you hold. It is defined in `./bitmap`.
export { RoaringBitmap } from './bitmap';
export type { RoaringBitmapDeserializeOptions } from './bitmap';
export {
  // The retention policy helpers
  excludingReservedRows,
  readRetentionPolicy,
  // Errors and their copy-safe classifier
  CloudRoaringError,
  ValidationError,
  WriteConflictError,
  IntegrityError,
  NotFoundError,
  UnsupportedError,
  CapabilityError,
  TransientError,
  KeyUnavailableError,
  BudgetExceededError,
  LeaseExpiredError,
  LeaseLimitError,
  StaleOperandError,
  errorKind,
  // Metrics and audit
  CountingMetricsSink,
  RecordingAuditSink,
} from '@cloudbitmaps/core';
export type {
  AuditEvent,
  Budget,
  BudgetOption,
  Clock,
  ConsistencyErrorEntry,
  ConsistencyIssue,
  ConsistencyReport,
  DestroyResult,
  DropResult,
  Entropy,
  EraseDeps,
  ErrorKind,
  ExportFailure,
  ExportFormat,
  ExportManifest,
  ExportOptions,
  ExportSink,
  ExportSkipped,
  ExportWriter,
  ExportedSegment,
  Expr,
  GenerationEntry,
  GenerationMetadata,
  IAuditSink,
  IMetricsSink,
  LoadGuard,
  LoadInput,
  LoadOptions,
  LoadRefusal,
  LoadResult,
  MaterializeManyFeedRecord,
  MaterializeManyOperandStats,
  MaterializeManyOutputStats,
  MaterializeManyStats,
  MetricEvent,
  MetricOpName,
  MetricsSnapshot,
  PinnedAt,
  PortableBitmap,
  PreflightCheck,
  PreflightResult,
  RetentionPolicy,
  RetireEntry,
  RetireExpiredOptions,
  RetireExpiredResult,
  RetryPolicy,
  Rng,
  RollbackResult,
  SegmentInfo,
  SegmentRef,
  SetRetentionResult,
} from '@cloudbitmaps/core';
