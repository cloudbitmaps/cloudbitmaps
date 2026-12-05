/**
 * SegmentEngine — the read side of the loaded store: id routing, the chunk-skipping combines, and the cache
 * of decoded Storage chunks, over the {@link StorageChunkSource} port.
 *
 * **Read-only by design.** Every write in this library is a new immutable generation — a load, the facade's
 * `*Into` verbs, `eraseIdFromSegment` — published through the registry pointer. Nothing here mutates
 * stored bytes, so a read never merges tiers: one chunk read is one whole, checksum-verified, immutable chunk of
 * one generation. Storage-agnostic and time/random-free (the determinism seam): all I/O is via the injected
 * source; the cache carries its own `Clock`.
 */
import { requirePositiveInteger } from './check';
import { splitId, joinId, CHUNK_COUNT, MAX_REMAINDER } from './bit-route';
import type { CodecBitmap, CodecInterface } from './codec';
import { checkBudget, DEFAULT_BUDGET, resolvePerOpBudget } from './budget';
import type { Budget, BudgetOption } from './budget';
import { refuseAbsent } from './absent-operands';
import {
  assertChunkCardinalityInRange,
  assertChunkKeyInRange,
  checkedChunkKeys,
  decodeChunkBytes,
} from './chunk-checks';
import { ChunkStream } from './chunk-stream';
import { ChunkWindow } from './chunk-window';
import { boundedAll } from './concurrency';
import type { Clock } from './determinism';
import { IntegrityError, UnsupportedError, ValidationError } from './errors';
import { DEFAULT_MAX_BITMAP_BYTES } from './crbm/format';
import {
  cutToWindow,
  edgeIds,
  firstAbove,
  isEdge,
  keysAbove,
  keysWithin,
  remaindersWithin,
  WHOLE_ID_SPACE,
  windowOf,
} from './id-window';
import type { IdWindow } from './id-window';
import { InvalidationScope } from './invalidation-scope';
import type { OpenRead } from './invalidation-scope';
import { KeptChunkKeys, KeptSegmentKeys, chunkKeyUnder, segmentPrefix } from './keys';
import type { BoundedLru } from './lru';
import { NOOP_METRICS, safeMetrics } from './metrics';
import type { IMetricsSink } from './metrics';
import type {
  ChunkRef,
  GenerationMetadata,
  HeldObjectLookup,
  StorageChunkSource,
  SegmentRef,
} from './ports';

/**
 * Range requests a stream holds ahead of a combine or `iterate` by default (chunk keys, on a source that reads chunk by
 * chunk, and for `count`'s fallback) — bounds memory and concurrent reads (invariant 6). A read that does not fit
 * one range of a source's stream takes about one sequential round trip per this many ranges, so this, not the network,
 * is what sets how long a long read takes.
 */
export const DEFAULT_INTERSECT_CONCURRENCY = 32;
/** A combine's window opens this many keys wide (or `concurrency` wide, if that is less) and doubles per key taken. */
const COMBINE_WINDOW_START = 8;
/** A combine's chunk streams open this many ranges wide (or `concurrency` wide, if that is less) and double per range taken. */
const COMBINE_RANGE_START = 4;
/**
 * The most operands a combine reads at once before and between its chunk reads (invariant 6): listing their chunk keys,
 * asking whether one that holds none exists, and looking up their versions. A combine of fewer operands reads them all at
 * once.
 */
const OPERANDS_AT_ONCE = 16;
/** Turns of the microtask queue with no new key asking before a batch of an exclude whose keys are all started is read. */
const BATCH_QUIET_HOPS = 16;
/** The times a count lists an operand again when its keys and its per-chunk counts disagree, before it refuses. */
const COUNT_RELIST_ATTEMPTS = 4;

/** A clock that always reads 0 — used when nothing is injected, so the `storage.get` latency metric reports 0 ms. */
const ZERO_CLOCK: Pick<Clock, 'now'> = { now: () => 0 };

export interface EngineDeps {
  readonly storage: StorageChunkSource;
  /**
   * Optional cache of decoded (immutable) Storage chunks. A cache whose `size` is 0 is taken to hold nothing: a read
   * that opens a stream on it looks up the chunk the stream starts at and counts each later chunk a miss without
   * looking it up.
   */
  readonly cache?: BoundedLru<string, CodecBitmap>;
  /** Per-chunk decode ceiling (invariant 5); defaults to 1 MiB. The `.crbm` reader refuses an entry above its own `maxPayloadBytes` (1 MiB, plus 28 bytes when encrypted) at open, so raise that on the chunk source too. */
  readonly maxBitmapBytes?: number;
  /**
   * The bitmap codec — **required**. `core/` is codec-agnostic: it can have no default, because the concrete codec
   * lives in a *flavor* package that depends on core (a default here would invert that arrow). A flavor's facade
   * injects it — `@cloudbitmaps/roaring` passes the roaring codec — so applications never see this.
   */
  readonly codec: CodecInterface;
  /** Time source for the `storage.get` latency metric only; defaults to a clock that reads 0. */
  readonly clock?: Pick<Clock, 'now'>;
  /** Observability sink; defaults to a no-op. Assumed exception-safe (the facade wraps it). */
  readonly metrics?: IMetricsSink;
  /**
   * Per-op denial-of-wallet budget, already resolved by the facade: a {@link Budget} to enforce, or `null` to
   * disable. Undefined ⇒ {@link DEFAULT_BUDGET} (a direct engine construction still gets the generous default).
   * Read ops refuse before fan-out if they'd exceed it.
   */
  readonly budget?: Budget | null;
  /**
   * An engine over the same `cache` whose invalidations this one shares: an {@link SegmentEngine.invalidate} through
   * either reaches the reads running on both. It is opt-in, and engines that read through one chunk cache must be
   * built with it: two built without it share nothing, so a read running on one when the other invalidates its
   * segment writes the chunks it read before the invalidation back into the cache, and later reads through it are
   * answered from them, an erased id included, until the cache evicts them. The `CloudRoaring` facade builds the
   * engines of its pins and of its combines with a pinned operand this way.
   *
   * The engines share their requests in flight too: a cache miss on one joins a request the other opened for the same
   * cache key, and gets what that engine's storage, codec and `maxBitmapBytes` made of it, as a cache hit hands over
   * the chunk the other decoded. Throws {@link ValidationError} unless it is a `SegmentEngine` over the same `cache`.
   */
  readonly sharesInvalidationsWith?: SegmentEngine;
}

/**
 * A range of ids for a read to yield: those greater than `after` and no greater than `through`, `(after, through]`.
 *
 * Built for keyset paging: `after` is the last id the caller already has, `through` the end of its window. Each is
 * optional: left out, the read starts at the first id or runs to the last. Each is an integer in `0..4294967295`, or
 * the read throws {@link ValidationError} when it is first read. `after >= through` is an empty range, not an error,
 * because a cursor that has reached the end of its window is normal; an empty range reads nothing, not even whether
 * a combine's operands exist.
 *
 * A read with a range fetches only the chunks the range overlaps, on a combine for every operand and every
 * `exclude`. The per-op budget is charged before the first fetch, for every chunk in the range, so with `after` alone
 * it is charged to the end of the segment however early the caller stops; pass `through` to bound it. A read that
 * lists its keys again after a move is charged again, with the chunks it has already taken.
 */
export interface IdRange {
  /** Exclusive lower bound: the read yields only ids greater than this. */
  readonly after?: number | undefined;
  /** Inclusive upper bound: the read yields only ids up to and including this. */
  readonly through?: number | undefined;
}

/** Options common to the chunk-aligned combines. */
export interface CombineOptions extends IdRange {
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
  /** Override the store's per-op budget for this call (`false` lifts it). */
  readonly budget?: BudgetOption;
  /** Segments whose ids are subtracted from the result. */
  readonly exclude?: readonly SegmentRef[];
  /**
   * Allow an operand that names a segment which does not exist. Default `false` — a combine refuses one,
   * because a misspelled or mis-namespaced operand is indistinguishable from a correct one in the result.
   * Set `true` when you genuinely intend to combine against a name that may not have been created yet.
   */
  readonly allowAbsentOperands?: boolean;
}

/**
 * Whether a chunk a running read was served came from another version than the one its plan was made under, a sign
 * that one of its segments moved: a chunk of its stream named by another version (on a source that names versions,
 * `currentVersion`), or a chunk cached under the plan's version that is no longer the segment's. Before the next key
 * the read looks at its segments' versions ({@link Looks}), and plans its keys again where one is no longer the plan's.
 * Setting it costs nothing the read did not already do: the version is compared where the chunk is served. One per
 * plan, so a chunk that the stream of a plan already replaced still delivers cannot mark the plan that replaced it.
 */
interface Moves {
  moved: boolean;
}

/** How one chunk lookup is made; see `storageChunk`. */
interface StorageChunkOptions {
  readonly recheck?: boolean;
  readonly report?: boolean;
  readonly moves?: Moves;
}

/**
 * When a running read next looks at its segments' versions: the lookup a read of one cached chunk makes, which costs no
 * request while the store holds the segment's resolution (within `cache.genTtlMs` of the registry read that made it).
 * Every running read looks before the first key it takes after an invalidation in the store, which costs it a number
 * compare per key while there is none. A combine with an exclude, or a union, also looks once every `every` keys,
 * since the keys it has left may not read an operand that moved (an exclude whose keys the survivors do not reach, an
 * include of a union past its last key), whose chunks then never show the move. A read with no such operand has
 * `every` infinite.
 */
interface Looks {
  readonly every: number;
  /** The invalidation epoch when the read last looked. */
  epoch: number;
  /** Keys left to take before the next look. */
  left: number;
}

/** The chunks of a plan's keys, taken in ascending key order: see {@link SegmentEngine.chunkSequence}. */
interface ChunkSequence {
  take(chunkKey: number): Promise<CodecBitmap | null>;
  close(): void;
}

/** One plan of an `iterate`: the keys it reads, the version they were listed under, and their chunks. */
interface IteratePlan {
  readonly keys: readonly number[];
  /** The index in `keys` of the next key to take. */
  at: number;
  readonly gen: string | number | null | undefined;
  readonly chunks: ChunkSequence;
  readonly moves: Moves;
  /** The invalidation epoch the keys were listed from. */
  readonly epoch: number;
}

/**
 * An `iterate` in progress: its current plan and the key it last took. A move met while it runs plans the keys above
 * that key again, from the generation current then ({@link SegmentEngine.replanIterate}).
 */
interface IterateRun {
  readonly seg: SegmentRef;
  /** The read's range, `null` for every id. */
  readonly w: IdWindow | null;
  plan: IteratePlan;
  /** The key last taken, -1 before the first. */
  key: number;
  /** When it next looks: before the first key after an invalidation in the store. */
  readonly looks: Looks;
  /** Keys taken under the plans before this one: charged to the budget beside this plan's when it plans again. */
  spent: number;
}

/** One resolved operand of a chunk-aligned combine: its chunk-key set + pinned generation. */
interface Operand {
  readonly seg: SegmentRef;
  /**
   * The operand's chunk keys, inside the read's range when it has one. Added from the ascending listing
   * ({@link SegmentEngine.listKeys}), so they iterate ascending.
   */
  readonly keys: Set<number>;
  /** Whether the segment has no chunks at all, whatever the range: what the absent-operand check judges. */
  readonly chunkless: boolean;
  /** The cache-key component — a `currentVersion` string, a generation number, or absent. */
  readonly gen: string | number | null | undefined;
  /** The invalidation count when the operand began to be resolved: see {@link StreamedChunks.epoch}. */
  readonly epoch: number;
  /** The operand's chunks as a coalesced stream, when it is read that way; else each chunk is read on its own. */
  streamed?: StreamedChunks;
  /** The exclude's chunks read in batches, when it waits on an AND of two or more includes: see {@link ExcludeBatch}. */
  batch?: ExcludeBatch;
}

/** One key's ask of an {@link ExcludeBatch}, answered when the batch it joins is read. */
interface BatchAsk {
  readonly key: number;
  readonly resolve: (chunk: CodecBitmap | null) => void;
  readonly reject: (error: unknown) => void;
}

/**
 * The reads of one exclude that waits on an AND of two or more includes. A key asks for its exclude chunk only once its
 * AND is known not to be empty, and a chunk the cache holds or another read has in flight is read as before; the keys
 * left, whose chunks would be requested, are held and read together as one stream of coalesced ranges over those keys
 * alone: when half the combine's concurrency in keys is held, when the caller is waiting on a slot (it has nothing else
 * to do, so holding keys back only delays it), when the oldest key held is within half a window of a caller that is
 * working (so a key is read at least that far ahead of it), or when every key has been started and none is left to ask.
 * A batch sends at most one request per key it holds, so it never costs more than reading each key on its own, and one
 * request where the keys sit together in the object.
 */
interface ExcludeBatch {
  readonly operand: Operand;
  readonly moves: Moves;
  /** The range requests each batch's stream holds ahead: the read's concurrency. */
  readonly concurrency: number;
  /** The keys held that make a batch read: half the concurrency, at least one. */
  readonly half: number;
  /** The window the keys are read for: what tells a batch how far the caller is from the keys it holds. */
  window: CombineWindow | undefined;
  /** The slot, in the window's keys, of the oldest key held: `Infinity` when none is. */
  oldest: number;
  /** The keys held, in the order they asked. */
  pending: BatchAsk[];
  /** The distinct keys held: an exclude named twice asks for each key twice. */
  readonly held: Set<number>;
  /** Whether a wait for the asking to go quiet is running. */
  scheduled: boolean;
  /** Set when the combine stops or plans again: nothing more is sent, and a late ask is refused. */
  closed: boolean;
}

/**
 * An operand's chunks read as one stream of coalesced ranges, in key order. The stream opens lazily, at the first chunk
 * the chunk cache does not hold, over the keys from there on that the cache does not hold: a read whose chunks are all
 * cached opens none and looks each up once, as a read of that chunk alone would. A chunk the cache held when the stream
 * opened is looked up again when it is asked for, so what an invalidation or the LRU dropped meanwhile is read afresh.
 */
interface StreamedChunks {
  readonly seg: SegmentRef;
  /**
   * The version the read looks its cached chunks up under: the one it planned under, until a move carries it on. A chunk
   * is cached under the version it was read from, which may be newer.
   */
  gen: string | number | undefined;
  /**
   * The invalidation epoch when the read began to resolve its generation. A stream that opens after it has moved is
   * marked `invalidated`, on a source with no `currentVersion`: it may read newer bytes than the generation it planned
   * under, which must not be cached under that generation's key.
   */
  readonly epoch: number;
  /** The segment's cache-key prefix, which its invalidations are recorded under. */
  readonly prefix: string;
  /**
   * The invalidation epoch when the stream opened, set by {@link SegmentEngine.startStream}: a chunk it delivers is not
   * cached once its segment has been invalidated since.
   */
  openedAt: number;
  /** The keys the read will take, ascending. */
  readonly keys: readonly number[];
  /** Where a chunk that shows the segment moved says so: its plan's. */
  readonly moves: Moves;
  /** The range requests the stream holds ahead, and how many it opens with. */
  readonly concurrency: number;
  readonly rampStart: number;
  /** Whether the stream has been opened, by the first chunk the cache did not hold. */
  opened: boolean;
  /** The keys the stream carries; `undefined` when it carries every key from where it opened (nothing was cached). */
  inStream: ReadonlySet<number> | undefined;
  stream: ChunkStream | undefined;
  /**
   * Whether a chunk the stream delivers from now on is left out of the cache, on a source with no `currentVersion`:
   * an invalidation came between the read beginning and the stream opening, or the read moved to another generation
   * while the stream was open, so what the stream still delivers cannot be told to be of either one. An invalidation
   * of the segment after the stream opened is found through {@link openedAt}.
   */
  invalidated: boolean;
}

/** One chunk of a combine's result: the bitmap of its remainders, owned by whoever reads it. */
export interface CombinedChunk {
  readonly chunkKey: number;
  readonly bitmap: CodecBitmap;
}

/** What a combine settled before reading, or again after a move: the ordered fan-out over the keys that survive. */
interface CombinePlan {
  readonly window: CombineWindow;
  /** The operands' chunk streams, closed when the read ends or stops, or plans again. */
  readonly streams: readonly StreamedChunks[];
  /** The excludes read in batches, closed with the streams. */
  readonly batches: readonly ExcludeBatch[];
  readonly operands: readonly Operand[];
  readonly excludes: readonly Operand[];
  /** The keys the window reads, ascending. */
  readonly keys: readonly number[];
  readonly moves: Moves;
}

/**
 * A combine in progress: what it was asked, its current plan, and when it next looks at its operands' versions. A move
 * met while it runs plans the keys above the one it last took again ({@link SegmentEngine.replanCombine}).
 */
interface CombineRun {
  readonly segs: readonly SegmentRef[];
  readonly excludeSegs: readonly SegmentRef[];
  readonly mode: 'all' | 'any';
  readonly op: 'intersect' | 'union' | 'andNot';
  readonly limit: number;
  readonly budget: Budget | null;
  /** The read's range, `null` for every id. */
  readonly w: IdWindow | null;
  plan: CombinePlan;
  readonly looks: Looks;
  /** Chunk reads charged to the keys taken under the plans before this one. */
  spent: number;
}

/** One key's combined chunk, or the error its read raised, held until the key's turn comes. */
interface CombineSlot {
  readonly key: number;
  readonly result: CodecBitmap | null;
  readonly error?: unknown;
}

/**
 * Surgical streaming AND through a bounded, order-preserving window: fetch+combine at most `limit` keys
 * concurrently, hand each key's chunk back in ascending order before priming far ahead (bounded Storage footprint).
 * Each task resolves to a value (never rejects) so an error on one key cannot leave the other in-flight promises
 * unhandled; it is thrown, in key order, when its slot is taken.
 *
 * The window opens COMBINE_WINDOW_START keys wide and doubles with each key taken until it is `limit` wide, so a
 * read that stops after its first few keys has fetched no further ahead than that, while a long one spends nearly
 * all of its round trips at the full width.
 */
class CombineWindow {
  private readonly inFlight: Array<Promise<CombineSlot>> = [];
  private next_ = 0;
  private taken = 0;
  /** The key of the slot last handed out, -1 before the first. */
  last = -1;

  constructor(
    private readonly keys: readonly number[],
    private readonly limit: number,
    private readonly read: (key: number) => Promise<CodecBitmap | null>,
  ) {
    this.fill();
  }

  /** Whether a caller is waiting on the next slot: it works on nothing else, so reads ahead of it cannot be late. */
  waiting = false;
  /**
   * Runs when a caller asks for a slot: the exclude batches holding keys are read once the asking has gone quiet, if the
   * caller is then waiting or near them. It adds latency, not correctness: no test isolates it, and without it keys held
   * when the caller begins to wait or comes near are read only at the next ask, which made a read of ids one at a time
   * 5 to 11% slower (wall time under 20 and 50 ms of storage latency).
   */
  onWait: (() => void) | undefined;

  /** How many slots have been handed out: the slot of the next one. */
  get position(): number {
    return this.taken;
  }

  /** The slot of `key`, which is one of the window's keys. */
  slotOf(key: number): number {
    let lo = 0;
    let hi = this.keys.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.keys[mid]! < key) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Whether every key has been started: no key is left that could still ask. */
  get started(): boolean {
    return this.next_ >= this.keys.length;
  }

  private fill(): void {
    const width = Math.min(
      this.limit,
      Math.max(COMBINE_WINDOW_START, 2 ** Math.min(this.taken, 30)),
    );
    while (this.next_ < this.keys.length && this.inFlight.length < width) {
      const key = this.keys[this.next_++]!;
      this.inFlight.push(
        this.read(key).then(
          (result): CombineSlot => ({ key, result }),
          (error: unknown): CombineSlot => ({ key, result: null, error }),
        ),
      );
    }
  }

  /** The next key's chunk in ascending key order, `undefined` when the keys are used up; throws that key's error. */
  async next(): Promise<CombineSlot | undefined> {
    if (this.inFlight.length === 0) return undefined;
    const head = this.inFlight.shift()!; // FIFO over ascending keys ⇒ ascending output
    this.waiting = true;
    this.onWait?.();
    const slot = await head;
    this.waiting = false;
    this.taken += 1;
    this.last = slot.key;
    this.fill();
    if (slot.error !== undefined) throw slot.error;
    return slot;
  }
}

/**
 * The ids of one chunk as one array, ascending: the chunk's remainders (one bulk export, or the codec's iterator
 * when it has none) joined with the chunk key in one pass, and, for a read with a range, cut to it. Empty when the
 * chunk holds nothing the read wants. The array is the caller's to keep: nothing else holds it.
 */
function chunkIds(chunk: CodecBitmap, chunkKey: number, w: IdWindow | null): Uint32Array {
  let rem = chunk.toUint32Array ? chunk.toUint32Array() : Uint32Array.from(chunk);
  if (w !== null && isEdge(chunkKey, w)) {
    // A copy, not a view: a batch owns exactly its ids, and does not pin the whole chunk's buffer.
    rem = remaindersWithin(rem, chunkKey, w).slice();
  }
  // Not `<<`: a key of 32768 or more would wrap negative. A remainder is masked as `joinId` masks it.
  const base = chunkKey * CHUNK_COUNT;
  for (let i = 0; i < rem.length; i++) rem[i] = base + (rem[i]! & MAX_REMAINDER);
  return rem;
}

/**
 * The operand chunks of one key by ascending cardinality, equal sizes in their given order; a new array, the operands
 * themselves are not touched. Each chunk's size is read once.
 */
function smallestFirst(chunks: readonly CodecBitmap[]): CodecBitmap[] {
  const out = chunks.slice();
  const sizes = out.map((c) => c.size);
  for (let i = 1; i < out.length; i++) {
    const c = out[i] as CodecBitmap;
    const size = sizes[i] as number;
    let j = i - 1;
    while (j >= 0 && (sizes[j] as number) > size) {
      out[j + 1] = out[j] as CodecBitmap;
      sizes[j + 1] = sizes[j] as number;
      j--;
    }
    out[j + 1] = c;
    sizes[j + 1] = size;
  }
  return out;
}

/**
 * The keys a combine reads, ascending. Candidate keys come from the INCLUDE operands only: an exclude can subtract ids
 * from a chunk but can never introduce one, so a key no include holds cannot appear in the result however large the
 * suppression list is. That asymmetry is what makes suppression cheap.
 *
 *   'all' (intersect / andNot): keys present in EVERY include. Start from the smallest set to minimize the scan: a key
 *                               missing from any operand cannot survive the AND.
 *   'any' (union):              keys present in ANY include. No pruning is possible; see `union`'s note.
 */
function alignKeys(operands: readonly Operand[], mode: 'all' | 'any'): number[] {
  const candidates: number[] = [];
  if (mode === 'all') {
    const pivot = operands.reduce((a, b) => (a.keys.size <= b.keys.size ? a : b));
    for (const k of pivot.keys) {
      if (operands.every((o) => o.keys.has(k))) candidates.push(k);
    }
    // Ascending as they are: one operand's keys, which iterate ascending (see `Operand.keys`).
    return candidates;
  }
  const seen = new Set<number>();
  for (const o of operands) for (const k of o.keys) seen.add(k);
  for (const k of seen) candidates.push(k);
  // The operands' keys come one operand after another, not in one ascending run: sorted here.
  return candidates.sort((a, b) => a - b);
}

/**
 * What a combine's `keys` up to `through` charge its denial-of-wallet budget: the chunk reads it will actually issue,
 * counted per key, every include present at that key (all of them under 'all') and only the excludes that hold it.
 * Counting excludes as always present would refuse work that costs nothing, the whole point of the asymmetry in
 * {@link alignKeys}. For a plain `intersect` with no excludes this is `keys × operands`.
 */
function combineReads(
  keys: readonly number[],
  operands: readonly Operand[],
  excludes: readonly Operand[],
  mode: 'all' | 'any',
  through: number,
): number {
  let units = 0;
  for (const key of keys) {
    if (key > through) break;
    for (const o of operands) if (mode === 'all' || o.keys.has(key)) units += 1;
    for (const e of excludes) if (e.keys.has(key)) units += 1;
  }
  return units;
}

/** Options of {@link SegmentEngine.combineCount}: a combine's, and a check the count runs at its start and at each look. */
export interface CountOptions extends CombineOptions {
  /**
   * Runs before the first key and at each look, and may throw to stop the count (a lease that has ended). A count
   * answered from the index fetches no chunk, so this is where such a handle is held to its terms.
   */
  readonly guard?: () => void;
}

/** An include operand of a count, with the per-chunk counts of the generation its keys were listed from, when known. */
interface CountOperand extends Operand {
  readonly cards: ReadonlyMap<number, number> | undefined;
}

/** One key of a count: its figure when the index decides it, or -1 when the key's chunks are decoded. */
interface CountStep {
  readonly key: number;
  readonly n: number;
}

/**
 * The keys a count takes, ascending, each answered from the index or decoded. A key is answered from the index when
 * exactly one include holds it, no exclude does, the range does not cut it, and the operand's counts are known; every
 * other key an include holds is decoded. `decode` lists the decoded keys alone: what the window reads.
 */
function countSteps(
  operands: readonly CountOperand[],
  excludes: readonly Operand[],
  mode: 'all' | 'any',
  w: IdWindow | null,
): { steps: CountStep[]; decode: number[] } {
  const steps: CountStep[] = [];
  const decode: number[] = [];
  for (const key of alignKeys(operands, mode)) {
    const holders = mode === 'all' ? operands : operands.filter((o) => o.keys.has(key));
    const only = holders.length === 1 ? holders[0]! : undefined;
    const n = only?.cards?.get(key);
    const viaIndex =
      n !== undefined && !excludes.some((e) => e.keys.has(key)) && !(w !== null && isEdge(key, w));
    steps.push({ key, n: viaIndex ? n : -1 });
    if (!viaIndex) decode.push(key);
  }
  return { steps, decode };
}

/** A count in progress: the combine's run, and the steps its current plan takes. */
interface CountRun extends CombineRun {
  steps: CountStep[];
  /** The index in `steps` of the next step. */
  at: number;
  readonly guard: (() => void) | undefined;
  /** Set when the guard runs on its own cadence (the looks are off): the keys taken since it last ran. */
  guardEvery?: { since: number };
}

export class SegmentEngine {
  private readonly storage: StorageChunkSource;
  private readonly cache: BoundedLru<string, CodecBitmap> | undefined;
  private readonly codec: CodecInterface;
  private readonly maxBitmapBytes: number;
  private readonly clock: Pick<Clock, 'now'>;
  private readonly metrics: IMetricsSink;
  private readonly metricsOn: boolean;
  /** Resolved per-op budget (null = disabled); undefined deps ⇒ the generous default. */
  private readonly budget: Budget | null;
  /**
   * The invalidations this engine shares with every engine over its chunk cache that was built to share them
   * ({@link EngineDeps.sharesInvalidationsWith}), and the chunk reads open on all of them.
   */
  private readonly scope: InvalidationScope;
  /**
   * The cache-key prefixes ({@link segmentPrefix}) of the segments this engine reads, kept rather than encoded for each
   * chunk. A kept prefix is the one {@link invalidate} finds the segment's chunks by.
   */
  private readonly prefixes = new KeptSegmentKeys(segmentPrefix);
  /** The cache keys of the chunks this engine looks up, kept rather than spelled for each lookup. */
  private readonly keptChunkKeys = new KeptChunkKeys();

  constructor(deps: EngineDeps) {
    this.storage = deps.storage;
    this.cache = deps.cache;
    this.codec = deps.codec;
    this.maxBitmapBytes = deps.maxBitmapBytes ?? DEFAULT_MAX_BITMAP_BYTES;
    this.clock = deps.clock ?? ZERO_CLOCK;
    // undefined ⇒ the generous default; null ⇒ explicitly disabled (must not be re-defaulted by `??`).
    this.budget = deps.budget === undefined ? DEFAULT_BUDGET : deps.budget;
    // Wrap for defense-in-depth (idempotent for the no-op) so even a direct engine construction with a
    // throwing sink can't break the data path; `metricsOn` short-circuits all emission when unused.
    this.metrics = safeMetrics(deps.metrics ?? NOOP_METRICS);
    this.metricsOn = this.metrics !== NOOP_METRICS;
    const shared = deps.sharesInvalidationsWith;
    if (
      shared !== undefined &&
      (!(shared instanceof SegmentEngine) || shared.cache !== this.cache)
    ) {
      throw new ValidationError(
        'sharesInvalidationsWith must be a SegmentEngine over the same chunk cache',
      );
    }
    this.scope = shared?.scope ?? new InvalidationScope();
  }

  /** Membership: one chunk lookup — the cache, else one Storage fetch of that chunk. */
  async has(seg: SegmentRef, id: number): Promise<boolean> {
    const { chunkKey, remainder } = splitId(id);
    const chunk = await this.storageChunk({ ...seg, chunkKey }, await this.cacheVersion(seg));
    return chunk ? chunk.has(remainder) : false;
  }

  /**
   * Cardinality. When the Storage source can describe the current generation (the `.crbm` source can), the count is
   * that description's: the registry row's summary when the row has one it can use, which is one request when cold
   * and no read of the object, and otherwise the sum of the object's index. Either way, **zero payload reads**. A
   * source that can only serve per-chunk cardinality sums those, and one with neither (the in-memory source) falls back
   * to fetching every chunk.
   *
   * The row's summary and the index sum are trusted, not confirmed: the source holds the summary against the object
   * whenever it opens it, and the reader checked the index for internal consistency when it opened
   * the object, and a corrupt index that is still internally consistent yields a wrong count. `iterate()` and the
   * combines decode the payloads.
   */
  async count(seg: SegmentRef): Promise<number> {
    if (this.storage.summary) return (await this.storage.summary(seg))?.cardinality ?? 0;
    const cardinalities = this.storage.cardinalities ? await this.storage.cardinalities(seg) : null;
    if (cardinalities) {
      let total = 0;
      for (const [k, n] of cardinalities) {
        assertChunkKeyInRange(k);
        // A count of 0 adds nothing and a custom source may report an emptied chunk; anything else must be a count.
        if (n !== 0) assertChunkCardinalityInRange(n);
        total += n;
      }
      return total;
    }
    const chunkKeys = await this.chunkKeys(seg);
    checkBudget(this.budget, chunkKeys.length, 'count'); // one storage fetch per chunk (before fan-out)
    const gen = await this.cacheVersion(seg); // after the shape read — see `listKeys`
    // Order does not matter to a sum, but the window hands chunks back in key order: no more state than that.
    const window = this.chunkWindow(seg, chunkKeys, gen, { ramp: false });
    let total = 0;
    for (let i = 0; i < chunkKeys.length; i++) total += (await window.take())?.size ?? 0;
    return total;
  }

  /**
   * What the segment's current generation is: its number, its id count, its metadata and the size of its object in
   * bytes. A source with a `stat` (the `.crbm` source) answers all four from one resolution, so they cannot straddle
   * a publish: from the registry row's summary when it can use it, else from the opened generation's footer and
   * index, with no payload read. A source without one answers from its other methods, each its own resolution: its
   * summary when it has one, else `count()` and the generation it resolves, and its `sizeOf`, or `sizeBytes: null`
   * when it has none. A segment with no generation answers `{ generation: null, cardinality: 0, sizeBytes: null }`.
   */
  async stat(seg: SegmentRef): Promise<{
    generation: number | null;
    cardinality: number;
    metadata?: GenerationMetadata;
    sizeBytes: number | null;
  }> {
    if (this.storage.stat) {
      const found = await this.storage.stat(seg);
      if (found === null) return { generation: null, cardinality: 0, sizeBytes: null };
      return found;
    }
    if (this.storage.summary) {
      const summary = await this.storage.summary(seg);
      if (summary === null) return { generation: null, cardinality: 0, sizeBytes: null };
      return { ...summary, sizeBytes: await this.sizeOf(seg) };
    }
    const generation = this.storage.currentGeneration
      ? await this.storage.currentGeneration(seg)
      : null;
    return { generation, cardinality: await this.count(seg), sizeBytes: await this.sizeOf(seg) };
  }

  /** The size of the segment's current generation from the source's `sizeOf`, or `null` when it cannot say. */
  private async sizeOf(seg: SegmentRef): Promise<number | null> {
    return this.storage.sizeOf ? ((await this.storage.sizeOf(seg))?.sizeBytes ?? null) : null;
  }

  /**
   * The chunks of `seg` at `chunkKeys`, read through a window of {@link DEFAULT_INTERSECT_CONCURRENCY}. A cached chunk
   * that is no longer the segment's version marks `moves`, when given.
   */
  private chunkWindow(
    seg: SegmentRef,
    chunkKeys: readonly number[],
    gen: string | number | null | undefined,
    { ramp, moves }: { readonly ramp: boolean; readonly moves?: Moves },
  ): ChunkWindow<CodecBitmap | null> {
    return new ChunkWindow(
      chunkKeys,
      (chunkKey) => this.storageChunk({ ...seg, chunkKey }, gen, { recheck: true, moves }),
      DEFAULT_INTERSECT_CONCURRENCY,
      ramp,
    );
  }

  /**
   * The chunks of `seg` at `chunkKeys`, taken in ascending key order by a read that may stop at any point: one stream of
   * coalesced ranges when the source has `getChunks`, opening 1, 2, 4 … ranges wide up to {@link DEFAULT_INTERSECT_CONCURRENCY},
   * else the chunk-by-chunk window of that many reads. `close` stops what is left of it. A chunk that shows the segment
   * moved marks `moves`: one of the stream named by another version, or one cached under `gen` that is no longer the
   * segment's.
   */
  private chunkSequence(
    seg: SegmentRef,
    chunkKeys: readonly number[],
    gen: string | number | null | undefined,
    epoch: number,
    moves: Moves,
  ): ChunkSequence {
    const streamed = this.openStreamed(
      seg,
      chunkKeys,
      gen,
      epoch,
      moves,
      DEFAULT_INTERSECT_CONCURRENCY,
      1,
    );
    if (streamed !== undefined) {
      return {
        take: (chunkKey) => this.streamedChunk(streamed, chunkKey),
        close: () => this.closeStreamed(streamed),
      };
    }
    const window = this.chunkWindow(seg, chunkKeys, gen, { ramp: true, moves });
    return { take: () => window.take(), close: () => undefined };
  }

  /**
   * Every id, ascending, reading the chunks as one stream of coalesced ranges (chunks that sit near each other are one
   * request) that opens 1, 2, 4 … 32 ranges wide, so a read that stops early has asked for only a few ranges past the
   * one it stopped in (each at most 1 MiB); with `range`, only the ids in `(after, through]`, fetching only the
   * chunks the range overlaps (see {@link IdRange}). A source that reads chunk by chunk is read through a window of up to
   * 32 chunk fetches that opens 1, 2, 4 … 32 wide.
   *
   * The chunk keys are listed once, before the first fetch. A move of the segment the read meets while it runs (see
   * {@link Moves}) lists them again, from the generation current then, and the read goes on with the keys above the one
   * it last took: it reads a chunk the new generation added, and not one it dropped.
   *
   * Two generators, not one with a branch: a second `yield` site in the full read's generator grows its frame, and
   * every id of a read that asked for no range paid for it (measured at about 5% per id). The full read keeps one
   * `yield`, in a loop of its own.
   */
  iterate(seg: SegmentRef, range?: IdRange): AsyncGenerator<number> {
    return range === undefined ? this.iterateAll(seg) : this.iterateRange(seg, range);
  }

  private async *iterateAll(seg: SegmentRef): AsyncGenerator<number> {
    const run = await this.planIterate(seg, null);
    try {
      for (
        let chunk = await this.nextChunk(run);
        chunk !== undefined;
        chunk = await this.nextChunk(run)
      ) {
        if (chunk === null) continue;
        const chunkKey = run.key;
        // Read straight off the (possibly cached) instance: iteration does not mutate it.
        for (const remainder of chunk) yield joinId(chunkKey, remainder);
      }
    } finally {
      run.plan.chunks.close();
    }
  }

  private async *iterateRange(seg: SegmentRef, range: IdRange): AsyncGenerator<number> {
    const w = windowOf(range, 'iterate') ?? WHOLE_ID_SPACE;
    if (w === 'empty') return;
    const run = await this.planIterate(seg, w);
    try {
      for (
        let chunk = await this.nextChunk(run);
        chunk !== undefined;
        chunk = await this.nextChunk(run)
      ) {
        if (chunk === null) continue;
        const chunkKey = run.key;
        if (isEdge(chunkKey, w)) {
          for (const id of edgeIds(chunk, chunkKey, w)) yield id;
        } else {
          for (const remainder of chunk) yield joinId(chunkKey, remainder);
        }
      }
    } finally {
      run.plan.chunks.close();
    }
  }

  /**
   * {@link iterate}, one `Uint32Array` per chunk instead of one id at a time: the same chunks, in the same order, with
   * the same ids (a range cut at its edges the same way), and no array for a chunk that holds none of them. The
   * reads, the budget charge, the window and a move met while it runs are the per-id read's. Each array is at most
   * 65,536 ids (256 KiB) and is the caller's to keep.
   */
  async *iterateBatches(seg: SegmentRef, range?: IdRange): AsyncGenerator<Uint32Array> {
    const w = windowOf(range, 'iterate');
    if (w === 'empty') return;
    const run = await this.planIterate(seg, w);
    try {
      for (
        let chunk = await this.nextChunk(run);
        chunk !== undefined;
        chunk = await this.nextChunk(run)
      ) {
        if (chunk === null) continue;
        const ids = chunkIds(chunk, run.key, w);
        if (ids.length > 0) yield ids;
      }
    } finally {
      run.plan.chunks.close();
    }
  }

  /**
   * Plan an `iterate` of the keys of `seg` above `after` and inside `w`: list them with their version
   * ({@link listKeys}), charge the budget one storage fetch for each and for each of the `spent` keys earlier plans
   * took, before any fetch, and open their chunks.
   */
  private async iteratePlan(
    seg: SegmentRef,
    w: IdWindow | null,
    after: number,
    spent: number,
  ): Promise<IteratePlan> {
    const { listed, gen, epoch } = await this.listKeys(seg);
    const keys = after < 0 && w === null ? listed : keysAbove(listed, w, after);
    checkBudget(this.budget, spent + keys.length, 'iterate'); // one storage fetch per chunk (before fan-out)
    const moves: Moves = { moved: false };
    const chunks = this.chunkSequence(seg, keys, gen, epoch, moves);
    return { keys, at: 0, gen, chunks, moves, epoch };
  }

  /** The first plan of an `iterate`: every key in `w`. */
  private async planIterate(seg: SegmentRef, w: IdWindow | null): Promise<IterateRun> {
    const plan = await this.iteratePlan(seg, w, -1, 0);
    return { seg, w, plan, key: -1, looks: this.looks(Infinity, plan.epoch), spent: 0 };
  }

  /**
   * The chunk at the next key of `run`, and `run.key` that key, or `undefined` once its keys are used up. Not `async`:
   * when nothing has moved and no look is due, the chunk's own promise is all a key costs.
   */
  private nextChunk(run: IterateRun): Promise<CodecBitmap | null | undefined> {
    run.looks.left -= 1; // one key nearer the next look
    if (run.plan.moves.moved || this.lookDue(run.looks)) return this.nextChunkAfterLook(run);
    return this.takeNext(run);
  }

  private takeNext(run: IterateRun): Promise<CodecBitmap | null | undefined> {
    const plan = run.plan;
    if (plan.at === plan.keys.length) return Promise.resolve(undefined);
    const key = plan.keys[plan.at++]!;
    run.key = key;
    return plan.chunks.take(key);
  }

  /**
   * {@link nextChunk} once the read has looked at its segment's version, and planned again if it is not the one the
   * plan was made under. A chunk that suggested a move is confirmed so: a source whose chunks name their version
   * otherwise than its `currentVersion` does costs a look, never a plan.
   */
  private async nextChunkAfterLook(run: IterateRun): Promise<CodecBitmap | null | undefined> {
    // Cleared first, so a chunk that shows a move while the look waits is looked at again.
    run.plan.moves.moved = false;
    this.looked(run.looks);
    const now = await this.cacheVersion(run.seg);
    if (now !== run.plan.gen) await this.replanIterate(run);
    return this.takeNext(run);
  }

  /**
   * Plan the rest of `run` again, after a move: the keys above the one it last took, from the generation current now.
   * What the plan's stream still has in flight is dropped, not served.
   */
  private async replanIterate(run: IterateRun): Promise<void> {
    run.plan.chunks.close();
    run.spent += run.plan.at;
    run.plan = await this.iteratePlan(run.seg, run.w, run.key, run.spent);
  }

  /**
   * A segment's chunk keys, ascending and checked, and the version they are read under, with the invalidation epoch
   * they were listed from. The version is resolved AFTER the shape read (`listChunkKeys`): a non-empty shape read means
   * the source resolved and cached a non-null snapshot, so the version cannot then come back null while storage data is
   * present, and `storageChunk` cannot skip every chunk on a stale null.
   *
   * A write of this store that moves the segment while the two are read would leave the keys of one generation under
   * the version of the next, and nothing later could tell: the read's chunks and its looks would all name that newer
   * version. So when the segment was invalidated in this store's scope while they were read, they are read again. Only
   * that segment's invalidations count, so a store busy invalidating other segments costs a listing nothing more; with
   * none since the listing began the check is a number compare.
   *
   * Honest note on how much the ordering buys, so a future reader does not take an untested claim for a tested one.
   * Against a `CrbmStorageChunkSource`, the only source with a generation to resolve, both reads go through the same
   * resolved-reader memo, so the pathological state (keys non-empty, version null) does not arise and swapping the two
   * is observably identical. The ordering is kept because it is the order that is correct for *any* source satisfying
   * the port (a custom source that resolves its shape and its generation independently can still produce that state),
   * not because a test can currently tell the difference. Within a call shorter than `cache.genTtlMs` the two share one
   * snapshot, so the read is generation-consistent, absent cache-pressure eviction (see `intersect`).
   */
  private async listKeys(seg: SegmentRef): Promise<{
    listed: number[];
    gen: string | number | null | undefined;
    epoch: number;
  }> {
    const prefix = this.prefixes.of(seg);
    for (;;) {
      const epoch = this.scope.epoch;
      const listed = await this.chunkKeys(seg);
      const gen = await this.cacheVersion(seg);
      if (!this.scope.invalidatedSince(prefix, epoch)) return { listed, gen, epoch };
    }
  }

  /**
   * A read's {@link Looks}, from the invalidation epoch `epoch` its plan began at: due at the first key after a later
   * invalidation, or after `every` keys.
   */
  private looks(every: number, epoch: number): Looks {
    return { every, epoch, left: every };
  }

  /**
   * Whether a look is due before the next key: an invalidation since the read last looked, or its keys counted down. The
   * caller counts the key, as it takes one, before it asks.
   */
  private lookDue(looks: Looks): boolean {
    return looks.epoch !== this.scope.epoch || looks.left < 0;
  }

  /**
   * The read looks now, before the key it takes next: the next look is due `every` keys on, or at the next
   * invalidation. Called before the look awaits, so an invalidation while it waits is met at the next key.
   */
  private looked(looks: Looks): void {
    looks.epoch = this.scope.epoch;
    looks.left = looks.every - 1;
  }

  /**
   * The ids at 1-based ranks `n`, `2n`, `3n` … counted over the ids in `range`, ascending. The rank of each boundary
   * is placed from the index's per-chunk counts, so only the chunks that hold a boundary are read, each once however
   * many boundaries it holds, through the same coalesced stream, window and budget unit as {@link iterate}. A range with
   * `after` inside a chunk reads that chunk too, to count the ids at or below `after`. A last partial window yields
   * nothing.
   *
   * The counts place ids, and are trusted as `count()` trusts them: a chunk that is read must decode to the size its
   * index says, or the read throws {@link IntegrityError} (invariant 5), but a chunk that is not read is not checked, so
   * an index that lies consistently about one (on an unencrypted object, the sum still matches the footer's total,
   * which opening the object checks before any boundary is placed) shifts the ranks after it. An encrypted object's
   * index is authenticated and bound to the object, so a wrong count there needs the key. The index and the chunks must come from one
   * generation (invariant 3): the caller reads through a source that holds one, a pinned one, and a source with no
   * per-chunk counts is refused.
   *
   * Nothing is fetched when the chunks in range hold fewer than `n` ids. The budget is charged before the first fetch
   * with an upper bound, the cut chunk plus one chunk per boundary the counts allow (capped by the chunks in range),
   * which can exceed the chunks actually read. A range that cuts its first chunk reads it even when the ids above
   * `after` turn out to be fewer than `n`, and one that cuts its last chunk may read it and yield nothing.
   */
  async *everyNth(seg: SegmentRef, n: number, range?: IdRange): AsyncGenerator<number> {
    requirePositiveInteger(n, 'everyNth: n');
    const epoch = this.scope.epoch;
    const w = windowOf(range, 'everyNth');
    if (w === 'empty') return;
    const span = w ?? WHOLE_ID_SPACE;
    const { loKey, loRem, hiKey, hiRem } = span;
    if (this.storage.cardinalities === undefined) {
      throw new UnsupportedError('everyNth needs a storage source that reports per-chunk counts');
    }
    const counts = await this.storage.cardinalities(seg);
    if (counts === null) return;
    const keys = keysWithin(
      [...counts.keys()].sort((a, b) => a - b),
      span,
    );
    for (const k of keys) {
      assertChunkKeyInRange(k);
      const c = counts.get(k)!;
      assertChunkCardinalityInRange(c);
    }
    const gen = await this.cacheVersion(seg); // after the shape read — see `listKeys`

    // Ids of the first chunk at or below `after` do not count, so a range that cuts it reads it to know how many
    // there are. Before any fetch: no boundary can exist when the chunks in range hold fewer than `n` ids, and the
    // budget is charged with the most chunks the read can take (the cut chunk, and one per possible boundary).
    const cutsFirst = loRem > 0 && keys[0] === loKey;
    let upper = 0;
    for (const k of keys) upper += counts.get(k)!;
    if (upper < n) return;
    const cut = cutsFirst ? 1 : 0;
    checkBudget(this.budget, cut + Math.min(keys.length - cut, Math.floor(upper / n)), 'everyNth');
    let first: Uint32Array | undefined;
    let below = 0;
    if (cutsFirst) {
      first = this.chunkRemainders(
        await this.storageChunk({ ...seg, chunkKey: loKey }, gen),
        loKey,
        counts,
      );
      below = firstAbove(first, loRem - 1);
    }

    // Place each boundary in a chunk, by the ids counted before it; `index` is where it sits in the chunk's array.
    const hits: Array<{ key: number; index: number }> = [];
    let before = 0;
    for (const key of keys) {
      const skipped = key === loKey && cutsFirst ? below : 0;
      const size = counts.get(key)! - skipped;
      const next = (Math.floor(before / n) + 1) * n;
      if (next <= before + size) hits.push({ key, index: skipped + next - before - 1 });
      before += size;
    }
    if (hits.length === 0) return;
    const streamed = hits.filter((h) => !(cutsFirst && h.key === loKey)).map((h) => h.key);
    // Never planned again: the ranks were placed from one generation's counts, which a pinned source holds.
    const chunks =
      streamed.length > 0
        ? this.chunkSequence(seg, streamed, gen, epoch, { moved: false })
        : undefined;
    try {
      for (const { key, index } of hits) {
        const rem =
          cutsFirst && key === loKey && first !== undefined
            ? first
            : this.chunkRemainders(await chunks!.take(key), key, counts);
        const base = key * CHUNK_COUNT;
        for (let i = index; i < rem.length; i += n) {
          const remainder = rem[i]! & MAX_REMAINDER;
          if (key === hiKey && remainder > hiRem) return;
          yield base + remainder;
        }
      }
    } finally {
      chunks?.close();
    }
  }

  /** A chunk's remainders ascending, once its size is confirmed against the index's count for it (invariant 5). */
  private chunkRemainders(
    chunk: CodecBitmap | null,
    chunkKey: number,
    counts: ReadonlyMap<number, number>,
  ): Uint32Array {
    const expected = counts.get(chunkKey)!;
    if (chunk === null || chunk.size !== expected) {
      const got = chunk === null ? 'no bytes' : `${chunk.size} ids`;
      throw new IntegrityError(`a chunk holds ${got}, but the object's index says ${expected}`);
    }
    return chunk.toUint32Array ? chunk.toUint32Array() : Uint32Array.from(chunk);
  }

  /**
   * `segs[0] ∩ segs[1] ∩ …`, minus every id in `options.exclude` — streamed ascending.
   *
   * The `exclude` operands are what make suppression **compose without materialising**. Applying suppression
   * afterwards (intersect into a temp segment, then subtract) writes an intermediate segment that nobody wants;
   * applying it here folds it into the same chunk-aligned pass. It is also cheaper than it looks: an exclude
   * operand is read **only at the keys that survived the intersection** — the cost is bounded by the
   * audience's surviving key count and **never scales with the size of the suppression list**. Subtracting a
   * 61,000-chunk global opt-out list costs at most one read per surviving key, not 61,000.
   *
   * ---
   *
   * Chunk-skipping intersection. Aligns each segment's chunk-key set (read from the `.crbm` index, no payload),
   * keeps only keys present in **all** operands (a key missing from any operand can't contribute → its Storage
   * chunks are never fetched — the core saving), then reads each operand's surviving chunks as one stream of coalesced
   * ranges and hands them, key by key, to the codec for the AND, streaming results through a bounded window.
   *
   * **Memory:** the Storage payload footprint is bounded by the window (`concurrency × operands × chunk`, a range being
   * at most a chunk's cap of 1 MiB), not by segment size — that's the Lambda-friendly property.
   *
   * Generation-consistent within the call (normal case): each operand's current generation is resolved **once**
   * up front (before the fan-out) and threaded into every chunk read, so a concurrent load can't corrupt or tear
   * the result — every chunk read is a whole, checksum-verified, immutable generation. The edge a *long* call can
   * hit is invariant 3's: if it straddles a mid-call `cache.genTtlMs` boundary and a load has published, an
   * operand's not-yet-requested chunks may re-resolve forward to the newer generation (a generation hop within one long
   * call) — the call never crashes or returns a torn object, but may mix generations. Some things hop it without
   * waiting for the TTL, so a shorter call can meet them too: **the reader cache evicting an operand mid-call** on a
   * store with no timed refresh (`maxOpenSegments`), whose re-read re-resolves fresh, and on a store with one the
   * resolution cache letting the operand's resolution go; a sweep deleting the generation it was reading, or another
   * object under its number, met by this read or another, which heals the read forward, as another read's failed open
   * of the operand does; and an invalidation, which this store's own `load`, `rollback` and `eraseSubject` make and
   * `invalidate()` makes on request. Still whole/immutable per read, never torn. An operand's stream resolves its
   * segment again before it serves each chunk, so each of those moves a running read as it would a read of one chunk, and
   * the ranges it had requested of the earlier generation are dropped, not served. The read then lists every operand's
   * keys again above the key it last took, from the generation current then, so a key an operand gained is read and one
   * it lost is not asked for. It meets a move through a chunk it is served that comes from another generation than it
   * listed its keys under, and by looking at its operands' generations before the first key after an invalidation, and,
   * with an `exclude` or as a union, every `concurrency` keys.
   */
  intersect(segs: readonly SegmentRef[], options?: CombineOptions): AsyncGenerator<number> {
    return this.combine(segs, options?.exclude ?? [], 'all', 'intersect', options);
  }

  /**
   * `segs[0] ∪ segs[1] ∪ …`, minus every id in `options.exclude` — streamed ascending.
   *
   * **Union is the one composite read with no chunk-skipping**, and that is a property of the operation rather
   * than of this implementation: an id in *any* operand belongs to the result, so every chunk of every operand
   * has to be read. `intersect` can prune a key absent from any operand; union cannot prune anything. It is
   * budgeted exactly like `intersect` so a wide union is refused rather than quietly billed.
   */
  union(segs: readonly SegmentRef[], options?: CombineOptions): AsyncGenerator<number> {
    return this.combine(segs, options?.exclude ?? [], 'any', 'union', options);
  }

  /**
   * `seg \ (excludes[0] ∪ excludes[1] ∪ …)` — streamed ascending. Suppression on its own.
   *
   * Reads every chunk of `seg` (any of them may survive) but each exclude **only where it overlaps `seg`**, so
   * the cost scales with the segment being filtered rather than with the size of the suppression list.
   */
  andNot(
    seg: SegmentRef,
    excludes: readonly SegmentRef[],
    options?: Omit<CombineOptions, 'exclude'>,
  ): AsyncGenerator<number> {
    return this.combine([seg], excludes, 'all', 'andNot', options);
  }

  /** {@link intersect}, one `Uint32Array` per chunk — see {@link iterateBatches}. */
  intersectBatches(
    segs: readonly SegmentRef[],
    options?: CombineOptions,
  ): AsyncGenerator<Uint32Array> {
    return this.combineBatches(segs, options?.exclude ?? [], 'all', 'intersect', options);
  }

  /** {@link union}, one `Uint32Array` per chunk — see {@link iterateBatches}. */
  unionBatches(segs: readonly SegmentRef[], options?: CombineOptions): AsyncGenerator<Uint32Array> {
    return this.combineBatches(segs, options?.exclude ?? [], 'any', 'union', options);
  }

  /** {@link andNot}, one `Uint32Array` per chunk — see {@link iterateBatches}. */
  andNotBatches(
    seg: SegmentRef,
    excludes: readonly SegmentRef[],
    options?: Omit<CombineOptions, 'exclude'>,
  ): AsyncGenerator<Uint32Array> {
    return this.combineBatches([seg], excludes, 'all', 'andNot', options);
  }

  /**
   * {@link intersect}, as the chunks the result is made of: `{ chunkKey, bitmap }` in ascending key order, each a
   * non-empty bitmap of the chunk's 16-bit remainders, cut to the read's range. What a materialisation writes
   * straight into its new generation, with no id built on the way.
   *
   * **Each bitmap belongs to the caller, who may change it:** it is the combine's own accumulator or a bitmap built
   * for the range's edge, never a chunk the cache holds or another operand's. The reads, the budget, the metric and the
   * errors are the id reads' own.
   */
  intersectChunks(
    segs: readonly SegmentRef[],
    options?: CombineOptions,
    label?: string,
  ): AsyncGenerator<CombinedChunk> {
    return this.combineChunks(segs, options?.exclude ?? [], 'all', 'intersect', options, label);
  }

  /** {@link union}, as chunks: see {@link intersectChunks}. */
  unionChunks(
    segs: readonly SegmentRef[],
    options?: CombineOptions,
    label?: string,
  ): AsyncGenerator<CombinedChunk> {
    return this.combineChunks(segs, options?.exclude ?? [], 'any', 'union', options, label);
  }

  /** {@link andNot}, as chunks: see {@link intersectChunks}. */
  andNotChunks(
    seg: SegmentRef,
    excludes: readonly SegmentRef[],
    options?: Omit<CombineOptions, 'exclude'>,
    label?: string,
  ): AsyncGenerator<CombinedChunk> {
    return this.combineChunks([seg], excludes, 'all', 'andNot', options, label);
  }

  /**
   * Everything a combine decides before it reads a chunk: validation, each operand's keys and generation, the
   * absent-operand refusal, key alignment, the budget and the metric. `null` when the range is empty. The per-id
   * read and the batch read share it, so the two cannot disagree about what is read or charged.
   */
  private async combinePlan(
    segs: readonly SegmentRef[],
    excludeSegs: readonly SegmentRef[],
    mode: 'all' | 'any',
    op: 'intersect' | 'union' | 'andNot',
    options?: Omit<CombineOptions, 'exclude'>,
    label: string = op,
  ): Promise<CombineRun | null> {
    // Validated HERE rather than in the public wrappers, deliberately. `combine` is an async generator, so a
    // throw surfaces when the caller first iterates — which is the behaviour `intersect` has always had, and
    // `await expect(collect(engine.intersect([]))).rejects` in the suite depends on it. Guarding in the
    // wrappers would make them throw synchronously instead, a silent breaking change for anyone whose
    // try/catch sits around the iteration. Delegating through `yield*` would restore it at the cost of a
    // microtask per id on the hottest streaming path, which is not a trade worth making for an error case.
    if (segs.length === 0) {
      throw new ValidationError(`${op} requires at least one segment`);
    }
    const limit =
      options?.concurrency === undefined ? DEFAULT_INTERSECT_CONCURRENCY : options.concurrency;
    requirePositiveInteger(limit, `${label}: concurrency`);
    // Per-op budget override (else the store budget); resolved before any I/O so a bad value fails fast. A
    // partial override inherits the store's tightening (not the generous default) — see resolvePerOpBudget.
    const budget = resolvePerOpBudget(options?.budget, this.budget);
    // The range, if any, cuts every operand's keys once, here, so what follows — alignment, the budget, the
    // metrics, the fan-out — sees only chunks inside it. Only the two edge chunks are cut again, where ids leave.
    const w = windowOf(options, label);
    if (w === 'empty') return null;

    // ① Index-map extraction: each operand's chunk-key set + its current generation, resolved ONCE here (not
    // per chunk) so the fan-out below adds no per-chunk generation re-resolve. Only metadata so far.
    const epoch = this.scope.epoch;
    const [operands, excludes] = await this.combineOperands(segs, excludeSegs, w, -1);
    await this.refuseAbsentOperands([...operands, ...excludes], options?.allowAbsentOperands, op);

    // ② Key alignment, and ③ the budget, before the fan-out and before the "work done" metric below, so a refused
    // combine does not report chunks it never fetched.
    const common = alignKeys(operands, mode);
    checkBudget(budget, combineReads(common, operands, excludes, mode, Infinity), op);

    // Emit the chunk-skipping efficiency: `fetched` = shared keys we'll read, `skipped` = distinct keys
    // pruned across all operands (never fetched — the core saving). Bounded metadata work, no extra I/O.
    if (this.metricsOn) {
      const distinctKeys = new Set<number>();
      for (const o of operands) for (const k of o.keys) distinctKeys.add(k);
      for (const e of excludes) for (const k of e.keys) distinctKeys.add(k);
      // `fetchedChunks` counts **distinct chunk keys**, not per-operand reads — its documented unit, asserted by
      // the bench anchors and the metrics tests. It deliberately differs from the budget's request count: they
      // measure different things on purpose (keys vs billable requests). The
      // relationship is documented on the event instead.
      this.metrics.onEvent({
        kind: 'intersect',
        op,
        operands: segs.length + excludes.length,
        fetchedChunks: common.length,
        // Never negative: under 'any' every candidate key came from some operand, so `distinctKeys` is a
        // superset of `common`; excludes only ever add keys here.
        skippedChunks: distinctKeys.size - common.length,
      });
    }

    return {
      segs,
      excludeSegs,
      mode,
      op,
      limit,
      budget,
      w,
      plan: this.openCombine(operands, excludes, mode, common, limit),
      // An exclude, or an include of a union, may not be read at the keys left: such a combine also looks every round
      // of its window.
      looks: this.looks(excludeSegs.length > 0 || mode === 'any' ? limit : Infinity, epoch),
      spent: 0,
    };
  }

  /**
   * Each operand's chunk-key set inside the read's range and above the key `after`, and the version it was listed under
   * ({@link listKeys}), include operands first, each in its order. At most {@link OPERANDS_AT_ONCE} are listed at once;
   * the first listing to fail rejects the plan at once, and no other is begun after it.
   */
  private async combineOperands(
    segs: readonly SegmentRef[],
    excludeSegs: readonly SegmentRef[],
    w: IdWindow | null,
    after: number,
  ): Promise<[Operand[], Operand[]]> {
    const extract = async (seg: SegmentRef): Promise<Operand> => {
      const { listed, gen, epoch } = await this.listKeys(seg);
      const keys = after < 0 && w === null ? listed : keysAbove(listed, w, after);
      return { seg, keys: new Set(keys), chunkless: listed.length === 0, gen, epoch };
    };
    const all = await boundedAll([...segs, ...excludeSegs], OPERANDS_AT_ONCE, extract);
    return [all.slice(0, segs.length), all.slice(segs.length)];
  }

  /**
   * The operands' streams over `keys` and the window that reads them. Each include is read as a stream of coalesced
   * ranges, and so is each exclude that is read with the includes (one include, or a union). An exclude that waits on
   * an AND of two or more includes is read in batches of the keys whose AND is not empty ({@link ExcludeBatch}), since
   * an emptied AND never needs its chunk. The window starts its first reads at once, so a plan is opened only once its
   * budget has passed.
   */
  private openCombine(
    operands: Operand[],
    excludes: Operand[],
    mode: 'all' | 'any',
    keys: readonly number[],
    limit: number,
  ): CombinePlan {
    const moves: Moves = { moved: false };
    const streams: StreamedChunks[] = [];
    const batches: ExcludeBatch[] = [];
    const streamExcludes = mode === 'any' || operands.length === 1;
    const open = (o: Operand, wanted?: (key: number) => boolean): void => {
      o.streamed = this.openStreamed(
        o.seg,
        wanted === undefined ? keys : keys.filter(wanted),
        o.gen,
        o.epoch,
        moves,
        limit,
        COMBINE_RANGE_START,
      );
      if (o.streamed) streams.push(o.streamed);
    };
    for (const o of operands) open(o, mode === 'all' ? undefined : (k) => o.keys.has(k));
    if (streamExcludes) for (const e of excludes) open(e, (k) => e.keys.has(k));
    else {
      const shared = new Map<string, ExcludeBatch>();
      for (const e of excludes) this.openBatch(e, moves, limit, batches, shared);
    }
    const window = new CombineWindow(keys, limit, (key) =>
      this.combineChunk(operands, excludes, mode, key, moves),
    );
    for (const batch of batches) batch.window = window;
    if (batches.length > 0) {
      window.onWait = () => {
        for (const batch of batches) if (batch.pending.length > 0) this.settleSoon(batch);
      };
    }
    return {
      window,
      streams,
      batches,
      operands,
      excludes,
      keys,
      moves,
    };
  }

  /**
   * The next key's combined chunk of `run`, `undefined` once its keys are used up. Not `async`: when nothing has moved
   * and no look is due, the window's own promise is all a key costs.
   */
  private nextSlot(run: CombineRun): Promise<CombineSlot | undefined> {
    run.looks.left -= 1; // one key nearer the next look
    if (run.plan.moves.moved || this.lookDue(run.looks)) return this.nextSlotAfterLook(run);
    return run.plan.window.next();
  }

  /**
   * {@link nextSlot} once the read has looked at every operand's version, and planned again if one is not the version
   * the plan was made under. An operand the keys left do not read would otherwise never show the read its move: an
   * exclude whose keys the survivors do not reach, or an include of a union past its last key. A chunk that suggested a
   * move is confirmed so, as in {@link nextChunkAfterLook}. The versions are looked up at most {@link OPERANDS_AT_ONCE}
   * at once, all of them: a look that finds no move has compared every one.
   */
  private async nextSlotAfterLook(run: CombineRun): Promise<CombineSlot | undefined> {
    const plan = run.plan;
    // Cleared first, so a chunk that shows a move while the look waits is looked at again.
    plan.moves.moved = false;
    this.looked(run.looks);
    const all = [...plan.operands, ...plan.excludes];
    const now = await boundedAll(all, OPERANDS_AT_ONCE, (o) => this.cacheVersion(o.seg));
    if (now.some((version, i) => version !== all[i]!.gen)) await this.replanCombine(run);
    return run.plan.window.next();
  }

  /**
   * Plan the rest of `run` again, after a move: every operand's keys above the key it last took, from the generation
   * current now, aligned, charged to the budget with the reads of the keys already taken, and read through new streams
   * and a new window. What the plan it replaces still has in flight is dropped, not served. The absent-operand refusal
   * and the metric are the first plan's alone: a segment dropped while the read runs reads empty from there on.
   */
  private async replanCombine(run: CombineRun): Promise<void> {
    const old = run.plan;
    const after = old.window.last;
    this.closeCombine(old);
    const spent = run.spent + combineReads(old.keys, old.operands, old.excludes, run.mode, after);
    const [operands, excludes] = await this.combineOperands(
      run.segs,
      run.excludeSegs,
      run.w,
      after,
    );
    const keys = alignKeys(operands, run.mode);
    checkBudget(
      run.budget,
      spent + combineReads(keys, operands, excludes, run.mode, Infinity),
      run.op,
    );
    run.plan = this.openCombine(operands, excludes, run.mode, keys, run.limit);
    run.spent = spent;
  }

  /** Stop the streams of `plan`; the reads its window holds settle on their own and are dropped. */
  private closeCombine(plan: CombinePlan): void {
    for (const stream of plan.streams) this.closeStreamed(stream);
    for (const batch of plan.batches) this.closeBatch(batch);
  }

  private async *combine(
    segs: readonly SegmentRef[],
    excludeSegs: readonly SegmentRef[],
    mode: 'all' | 'any',
    op: 'intersect' | 'union' | 'andNot',
    options?: Omit<CombineOptions, 'exclude'>,
  ): AsyncGenerator<number> {
    const run = await this.combinePlan(segs, excludeSegs, mode, op, options);
    if (run === null) return;
    const { w } = run;
    try {
      for (
        let slot = await this.nextSlot(run);
        slot !== undefined;
        slot = await this.nextSlot(run)
      ) {
        if (slot.result && !slot.result.isEmpty) {
          if (w !== null && isEdge(slot.key, w)) {
            for (const id of edgeIds(slot.result, slot.key, w)) yield id;
          } else {
            for (const remainder of slot.result) yield joinId(slot.key, remainder);
          }
        }
      }
    } finally {
      this.closeCombine(run.plan);
    }
  }

  private async *combineBatches(
    segs: readonly SegmentRef[],
    excludeSegs: readonly SegmentRef[],
    mode: 'all' | 'any',
    op: 'intersect' | 'union' | 'andNot',
    options?: Omit<CombineOptions, 'exclude'>,
  ): AsyncGenerator<Uint32Array> {
    const run = await this.combinePlan(segs, excludeSegs, mode, op, options);
    if (run === null) return;
    const { w } = run;
    try {
      for (
        let slot = await this.nextSlot(run);
        slot !== undefined;
        slot = await this.nextSlot(run)
      ) {
        if (slot.result) {
          const ids = chunkIds(slot.result, slot.key, w);
          if (ids.length > 0) yield ids;
        }
      }
    } finally {
      this.closeCombine(run.plan);
    }
  }

  /** The chunk read: the plan every combine shares, then each key's result, cut to the range at its edges. */
  private async *combineChunks(
    segs: readonly SegmentRef[],
    excludeSegs: readonly SegmentRef[],
    mode: 'all' | 'any',
    op: 'intersect' | 'union' | 'andNot',
    options?: Omit<CombineOptions, 'exclude'>,
    label?: string,
  ): AsyncGenerator<CombinedChunk> {
    const run = await this.combinePlan(segs, excludeSegs, mode, op, options, label);
    if (run === null) return;
    const { w } = run;
    try {
      for (
        let slot = await this.nextSlot(run);
        slot !== undefined;
        slot = await this.nextSlot(run)
      ) {
        if (!slot.result || slot.result.isEmpty) continue;
        const bitmap =
          w !== null && isEdge(slot.key, w)
            ? cutToWindow(this.codec, slot.result, slot.key, w)
            : slot.result;
        if (!bitmap.isEmpty) yield { chunkKey: slot.key, bitmap };
      }
    } finally {
      this.closeCombine(run.plan);
    }
  }

  /**
   * How many ids `segs[0] ∩ …` (`mode` 'all') or `segs[0] ∪ …` ('any') holds, minus `excludeSegs`, without streaming
   * them: the size of what {@link combine} would stream. Each chunk key is taken one of two ways. A key exactly one
   * include holds, that no exclude holds and the range does not cut, is answered from the index's count for it, with
   * no chunk read. Every other key is decoded and counted as the combine reads it, with the same plan, the same ranges
   * and the same window, over those keys alone. So an intersection reads what its stream reads, and a union or a
   * difference reads no more than its stream.
   *
   * The keys answered from the index are trusted as {@link count} trusts the index, and checked no further than the
   * reader checks it when it opens the object; a decoded key is exact. A source that reports no per-chunk counts has
   * every key decoded. A union or a difference of one operand with no exclude and no range is {@link count}.
   *
   * A running union or difference, or an intersection with an `exclude`, looks at its operands' versions every
   * `concurrency` keys, a key answered from the index being one taken, and any count looks before the first key after
   * an invalidation, and runs `options.guard` at each look. On a move it plans again above the last key taken, as a
   * combine does, so the bound on what it serves of an earlier generation is the combine's. A pinned operand's object
   * is looked up before the first key and at each look there is (one footer read each, a fault other than a transient
   * one raised as it is), so an erasure of what it pinned stops the count there with the pin's `NotFoundError`. An
   * intersection of two or more operands with no exclude decodes every key and so shows a move without a version
   * look; its guard still runs every `concurrency` keys.
   */
  async combineCount(
    segs: readonly SegmentRef[],
    excludeSegs: readonly SegmentRef[],
    mode: 'all' | 'any',
    op: 'intersect' | 'union' | 'andNot',
    options?: Omit<CountOptions, 'exclude'>,
  ): Promise<number> {
    const label = `${op}Count`;
    if (segs.length === 0) throw new ValidationError(`${label} requires at least one segment`);
    const limit =
      options?.concurrency === undefined ? DEFAULT_INTERSECT_CONCURRENCY : options.concurrency;
    requirePositiveInteger(limit, `${label}: concurrency`);
    const budget = resolvePerOpBudget(options?.budget, this.budget);
    const w = windowOf(options, label);
    options?.guard?.();
    if (w === 'empty') return 0;
    if (op !== 'intersect' && segs.length === 1 && excludeSegs.length === 0 && w === null) {
      const n = await this.count(segs[0]!);
      // A segment that holds nothing is refused when it does not exist, as the stream refuses it.
      if (n === 0) {
        const none: Operand = {
          seg: segs[0]!,
          keys: new Set(),
          chunkless: true,
          gen: undefined,
          epoch: 0,
        };
        await this.refuseAbsentOperands([none], options?.allowAbsentOperands, label);
      }
      return n;
    }
    const epoch = this.scope.epoch;
    const [operands, excludes] = await this.countOperands(segs, excludeSegs, mode, w, -1);
    await this.refuseAbsentOperands(
      [...operands, ...excludes],
      options?.allowAbsentOperands,
      label,
    );
    // Every pinned operand is looked up once before the first key, so a count of fewer keys than a look's cadence still
    // sees an erasure that came before it.
    await this.verifyPinned([...operands, ...excludes]);
    const { steps, decode } = countSteps(operands, excludes, mode, w);
    checkBudget(budget, combineReads(decode, operands, excludes, mode, Infinity), label);
    if (this.metricsOn) {
      const distinct = new Set<number>();
      for (const o of [...operands, ...excludes]) for (const k of o.keys) distinct.add(k);
      this.metrics.onEvent({
        kind: 'intersect',
        op,
        operands: segs.length + excludes.length,
        fetchedChunks: decode.length,
        skippedChunks: distinct.size - decode.length,
      });
    }
    // Every key is decoded, and so shows a move, in an AND of two or more includes with no exclude: no extra look.
    const everyKey = mode === 'all' && segs.length > 1 && excludeSegs.length === 0;
    const run: CountRun = {
      segs,
      excludeSegs,
      mode,
      op,
      limit,
      budget,
      w,
      plan: this.openCombine(operands, excludes, mode, decode, limit),
      looks: this.looks(everyKey ? Infinity : limit, epoch),
      spent: 0,
      steps,
      at: 0,
      guard: options?.guard,
      ...(everyKey && options?.guard !== undefined ? { guardEvery: { since: 0 } } : {}),
    };
    try {
      return await this.runCount(run);
    } finally {
      this.closeCombine(run.plan);
    }
  }

  /** Take every step of `run`: the index's figure for one, the size of the next decoded chunk for another. */
  private async runCount(run: CountRun): Promise<number> {
    let total = 0;
    let last = -1;
    while (run.at < run.steps.length) {
      run.looks.left -= 1; // a key answered from the index is a key taken
      if (run.guardEvery !== undefined) this.guardAtCadence(run);
      if (run.plan.moves.moved || this.lookDue(run.looks)) {
        await this.countLook(run, last);
        // The plan above `last` can be empty (the later chunks are gone): the count ends with what it has taken.
        if (run.at >= run.steps.length) break;
      }
      const step = run.steps[run.at++]!;
      last = step.key;
      if (step.n >= 0) {
        total += step.n;
        continue;
      }
      const slot = await run.plan.window.next();
      const chunk = slot?.result;
      if (chunk === null || chunk === undefined || chunk.isEmpty) continue;
      total +=
        run.w !== null && isEdge(step.key, run.w)
          ? cutToWindow(this.codec, chunk, step.key, run.w).size
          : chunk.size;
    }
    return total;
  }

  /** Run the guard every `limit` keys when the version looks are off (an AND of two or more includes). */
  private guardAtCadence(run: CountRun): void {
    const cadence = run.guardEvery!;
    if (cadence.since >= run.limit) {
      cadence.since = 0;
      run.guard!();
    }
    cadence.since += 1;
  }

  /**
   * Look up each pinned operand's generation object, as a pinned read finds it: one footer read per pinned operand, and
   * the pin's `NotFoundError` when the object is gone or is another. An operand that is not pinned costs nothing.
   */
  private async verifyPinned(operands: readonly Operand[]): Promise<void> {
    const verify = (this.storage as Partial<HeldObjectLookup>).verifyPinned;
    if (verify === undefined) return;
    await boundedAll(operands, OPERANDS_AT_ONCE, (o) => verify.call(this.storage, o.seg));
  }

  /** Look at every operand's version, as {@link nextSlotAfterLook} does, and plan the keys above `last` again on a move. */
  private async countLook(run: CountRun, last: number): Promise<void> {
    const plan = run.plan;
    plan.moves.moved = false;
    this.looked(run.looks);
    run.guard?.();
    const all = [...plan.operands, ...plan.excludes];
    await this.verifyPinned(all);
    const now = await boundedAll(all, OPERANDS_AT_ONCE, (o) => this.cacheVersion(o.seg));
    if (now.every((version, i) => version === all[i]!.gen)) return;
    this.closeCombine(plan);
    const spent = run.spent + combineReads(plan.keys, plan.operands, plan.excludes, run.mode, last);
    const [operands, excludes] = await this.countOperands(
      run.segs,
      run.excludeSegs,
      run.mode,
      run.w,
      last,
    );
    const { steps, decode } = countSteps(operands, excludes, run.mode, run.w);
    checkBudget(
      run.budget,
      spent + combineReads(decode, operands, excludes, run.mode, Infinity),
      `${run.op}Count`,
    );
    run.plan = this.openCombine(operands, excludes, run.mode, decode, run.limit);
    run.spent = spent;
    run.steps = steps;
    run.at = 0;
  }

  /**
   * {@link combineOperands} for a count: each include also carries the per-chunk counts of the generation its keys were
   * listed from. The counts are asked for after the keys, and the two must name the same keys, or the operand is listed
   * again (a move between the two reads), and refused if a source keeps disagreeing with itself. A source with no
   * per-chunk counts gives none, and every key of that operand is decoded.
   */
  private async countOperands(
    segs: readonly SegmentRef[],
    excludeSegs: readonly SegmentRef[],
    mode: 'all' | 'any',
    w: IdWindow | null,
    after: number,
  ): Promise<[CountOperand[], Operand[]]> {
    // An AND of two or more includes decodes every key and never reads the counts.
    const wantCounts = !(mode === 'all' && segs.length > 1);
    const extract = async (seg: SegmentRef, withCounts: boolean): Promise<CountOperand> => {
      for (let attempt = 0; attempt < COUNT_RELIST_ATTEMPTS; attempt++) {
        const { listed, gen, epoch } = await this.listKeys(seg);
        const cards = withCounts ? await this.chunkCounts(seg, listed) : undefined;
        if (cards === 'moved') continue;
        const keys = after < 0 && w === null ? listed : keysAbove(listed, w, after);
        return { seg, keys: new Set(keys), chunkless: listed.length === 0, gen, epoch, cards };
      }
      throw new IntegrityError("a segment's index and its chunk keys name different chunks");
    };
    const all = await boundedAll(
      [
        ...segs.map((s) => [s, wantCounts] as const),
        ...excludeSegs.map((s) => [s, false] as const),
      ],
      OPERANDS_AT_ONCE,
      ([seg, withCounts]) => extract(seg, withCounts),
    );
    return [all.slice(0, segs.length), all.slice(segs.length)];
  }

  /**
   * The per-chunk counts of `seg`, checked as untrusted tier data; `undefined` when the source reports none, and `'moved'`
   * when they name other keys than `listed`, which the segment's generation changing between the two reads explains.
   */
  private async chunkCounts(
    seg: SegmentRef,
    listed: readonly number[],
  ): Promise<ReadonlyMap<number, number> | undefined | 'moved'> {
    const counts = this.storage.cardinalities ? await this.storage.cardinalities(seg) : null;
    if (counts === null) return undefined;
    if (counts.size !== listed.length) return 'moved';
    for (const key of listed) {
      const n = counts.get(key);
      if (n === undefined) return 'moved';
      if (n !== 0) assertChunkCardinalityInRange(n);
    }
    return counts;
  }

  /**
   * The AND (or OR) of one chunk key across all operands, minus the excludes that hold it, or `null` if empty.
   * Operand chunks are fetched **in parallel** (the spec's parallel byte-range reads).
   *
   * The accumulator is a **clone** of one operand's chunk (the first, or for a codec that asks the one with the fewest values), and that clone is load-bearing: every other
   * bitmap here is the cached, shared Storage instance and must never be mutated, or the cache is poisoned for
   * every later reader. The remaining operands and the excludes are only *read* by the in-place ops, so they are
   * used as-is — one clone per key, not one per operand.
   */
  private async combineChunk(
    operands: ReadonlyArray<Operand>,
    excludes: ReadonlyArray<Operand>,
    mode: 'all' | 'any',
    chunkKey: number,
    moves: Moves,
  ): Promise<CodecBitmap | null> {
    // Under 'any' an include may simply not hold this key; skip it rather than fetching a certainly-empty
    // chunk. Under 'all' every include holds every candidate key by construction, so the filter is a no-op.
    const present = mode === 'all' ? operands : operands.filter((o) => o.keys.has(chunkKey));
    if (present.length === 0) return null;
    // Only excludes that actually hold this key are fetched — this is where a large global opt-out list stops
    // being expensive. An AND of two or more includes can come out empty, leaving nothing to suppress, so their
    // excludes wait for it. One include, or an OR, cannot (every key here is one an include holds), so waiting
    // would only cost a round trip: those excludes are read in the same round as the includes.
    const relevant = excludes.filter((e) => e.keys.has(chunkKey));
    const together = relevant.length > 0 && (mode === 'any' || present.length === 1);
    const reads = together ? [...present, ...relevant] : present;
    const fetched = await Promise.all(reads.map((op) => this.operandChunk(op, chunkKey, moves)));
    const chunks = together ? fetched.slice(0, present.length) : fetched;
    // A key the index lists but the source cannot produce bytes for reads as empty — and under AND an empty
    // operand empties the result.
    if (mode === 'all' && chunks.some((c) => c === null)) return null;
    // For a codec that asks for it, an AND of three or more is taken smallest first: the clone is of the smallest, and the
    // running result stays as small as the operands allow (a small array meets a large bitset or run container as a
    // filter and never builds a bitset). The answer is the same in any order.
    const ordered =
      mode === 'all' && chunks.length > 2 && this.codec.intersectSmallestFirst === true
        ? smallestFirst(chunks as CodecBitmap[]) // none is null: 'all' returned above
        : chunks;
    const first = ordered[0];
    const acc = first ? first.clone() : this.codec.empty();
    for (let i = 1; i < ordered.length; i++) {
      const other = ordered[i];
      if (other === null || other === undefined) continue; // 'any' only — 'all' returned above
      if (mode === 'all') {
        acc.andInPlace(other);
        if (acc.isEmpty) return null; // once empty, the remaining operands can't revive it
      } else {
        acc.orInPlace(other);
      }
    }
    if (acc.isEmpty) return null;

    // Suppression, folded into the same pass.
    if (relevant.length > 0) {
      const cuts = together
        ? fetched.slice(present.length)
        : await Promise.all(
            relevant.map((e) =>
              e.batch === undefined
                ? this.storageChunk({ ...e.seg, chunkKey }, e.gen, { recheck: true, moves })
                : this.excludeChunk(e, e.batch, chunkKey, moves),
            ),
          );
      for (const cut of cuts) {
        if (cut === null) continue;
        acc.andNotInPlace(cut);
        if (acc.isEmpty) return null;
      }
    }
    return acc;
  }

  /**
   * Read `exclude` in batches, when the source can read ranges and the exclude has a generation; one that names the same
   * segment and version as an exclude already opened shares its batch. Nothing is requested until a key asks.
   */
  private openBatch(
    exclude: Operand,
    moves: Moves,
    concurrency: number,
    batches: ExcludeBatch[],
    shared: Map<string, ExcludeBatch>,
  ): void {
    if (this.storage.getChunks === undefined || exclude.gen === null) return;
    const identity = `${this.prefixes.of(exclude.seg)}${String(exclude.gen)}`;
    const same = shared.get(identity);
    if (same !== undefined) {
      exclude.batch = same;
      return;
    }
    exclude.batch = {
      operand: exclude,
      moves,
      half: Math.max(1, Math.ceil(concurrency / 2)),
      concurrency,
      pending: [],
      held: new Set(),
      scheduled: false,
      closed: false,
      window: undefined,
      oldest: Infinity,
    };
    shared.set(identity, exclude.batch);
    batches.push(exclude.batch);
  }

  /**
   * The chunk `exclude` holds at `chunkKey`, for a key whose AND is not empty. One the cache holds, or another read has
   * in flight, is read as a read of that chunk alone is (cache lookup and version check, or joining the read); only a
   * chunk that would be requested waits for the batch.
   */
  private excludeChunk(
    exclude: Operand,
    batch: ExcludeBatch,
    chunkKey: number,
    moves: Moves,
  ): Promise<CodecBitmap | null> {
    const ref = { ...exclude.seg, chunkKey };
    const cacheKey = this.chunkCacheKey(ref, exclude.gen ?? undefined);
    if (this.cache?.get(cacheKey) !== undefined || this.scope.hasOpenRead(cacheKey)) {
      return this.storageChunk(ref, exclude.gen, { recheck: true, moves });
    }
    return this.askBatch(batch, chunkKey);
  }

  /**
   * Ask `batch` for the exclude chunk at `key`. A batch is read when it holds half the combine's concurrency in keys; when
   * the asking has gone quiet for {@link BATCH_QUIET_HOPS} turns of the microtask queue (checked as each key asks and as
   * the caller asks for each slot) and the caller is waiting on a slot, or has come within half a
   * window of the oldest key held, so a held key is read at least that far ahead of it; and when every key of the combine
   * has been started (none is left that could still ask).
   * Refused once the combine has stopped or planned again, so a key it was still working on sends nothing more.
   */
  private askBatch(batch: ExcludeBatch, key: number): Promise<CodecBitmap | null> {
    if (batch.closed)
      return Promise.reject(new Error('the combine this read belongs to has stopped'));
    return new Promise((resolve, reject) => {
      batch.pending.push({ key, resolve, reject });
      batch.held.add(key);
      batch.oldest = Math.min(batch.oldest, batch.window?.slotOf(key) ?? 0);
      if (batch.held.size >= batch.half) this.flushBatch(batch);
      else this.settleSoon(batch);
    });
  }

  /** Start the wait of `batch` for its asking to go quiet, unless it is running. */
  private settleSoon(batch: ExcludeBatch): void {
    if (batch.scheduled) return;
    batch.scheduled = true;
    void this.settleBatch(batch);
  }

  /**
   * Wait until no key has asked for {@link BATCH_QUIET_HOPS} turns of the microtask queue. If the caller is waiting on a
   * slot, or is within half a window of the oldest key held, or every key of the combine has been started (so no more
   * can ask), the keys held are read; otherwise they are held for the keys the combine has yet to start, until half a
   * window of them is held or the caller comes near. The wait is of microtask turns, so it always ends, and the loop is left rather than spun while
   * keys are held.
   */
  private async settleBatch(batch: ExcludeBatch): Promise<void> {
    let seen = batch.pending.length;
    for (let quiet = 0; quiet < BATCH_QUIET_HOPS;) {
      await undefined;
      if (batch.pending.length === seen) quiet += 1;
      else {
        seen = batch.pending.length;
        quiet = 0;
      }
    }
    batch.scheduled = false;
    const window = batch.window;
    if (
      window === undefined ||
      window.started ||
      window.waiting ||
      batch.oldest - window.position <= batch.half
    ) {
      this.flushBatch(batch);
    }
  }

  /** Read the keys `batch` holds now. */
  private flushBatch(batch: ExcludeBatch): void {
    const asks = batch.pending;
    if (asks.length === 0) return;
    batch.pending = [];
    batch.held.clear();
    batch.oldest = Infinity;
    try {
      this.readBatch(batch, asks);
    } catch (error) {
      // Not reachable by a source that behaves; but a throw here must reach the keys waiting, not an unhandled rejection.
      for (const ask of asks) ask.reject(error);
    }
  }

  /**
   * Read the keys that asked: one whose chunk is already being read (by another read, or by an earlier key of this batch
   * that names it again) joins that read, and the rest are one stream of coalesced ranges over those keys alone, so a
   * request is sent for each range of them and never for a chunk nobody asked for. The stream is a
   * {@link StreamedChunks} like an include's, so a chunk is cached under the version it was read from, counted as a cache
   * hit or miss once, checked against the segment's version when it comes from the cache, and marks `moves` when it
   * shows the segment moved. Each key it reads is registered as the open read of its chunk, so a read of that chunk by
   * anything else joins it. Every ask is answered, with its own key's chunk or the error its read raised.
   */
  private readBatch(batch: ExcludeBatch, asks: BatchAsk[]): void {
    if (batch.closed) {
      for (const ask of asks) ask.reject(new Error('the combine this read belongs to has stopped'));
      return;
    }
    asks.sort((a, b) => a.key - b.key);
    const { operand, moves } = batch;
    const { seg, gen } = operand;
    if (gen === null) {
      for (const ask of asks) ask.resolve(null); // no generation: no bytes, as `storageChunk` answers
      return;
    }
    // The asks that read the stream: one whose chunk is being read already, or that names a key an earlier ask of this
    // batch does, joins that read instead.
    const streams = new Set<BatchAsk>();
    const streamKeys: number[] = [];
    for (const ask of asks) {
      const open = this.scope.hasOpenRead(this.chunkCacheKey({ ...seg, chunkKey: ask.key }, gen));
      if (!open && streamKeys[streamKeys.length - 1] !== ask.key) {
        streams.add(ask);
        streamKeys.push(ask.key);
      }
    }
    const streamed = this.openStreamed(
      seg,
      streamKeys,
      gen,
      operand.epoch,
      moves,
      batch.concurrency,
      batch.concurrency,
    );
    let left = asks.length;
    const settled = (): void => {
      left -= 1;
      if (left === 0 && streamed !== undefined) this.closeStreamed(streamed);
    };
    // The takes of a stream are made in key order, each before anything is awaited, as the stream requires.
    for (const ask of asks) {
      let read: Promise<CodecBitmap | null>;
      try {
        if (streamed !== undefined && streams.has(ask)) {
          read = this.streamedChunk(streamed, ask.key);
          this.registerRead({ ...seg, chunkKey: ask.key }, gen, read, moves);
        } else {
          read = this.storageChunk({ ...seg, chunkKey: ask.key }, gen, { recheck: true, moves });
        }
      } catch (error) {
        read = Promise.reject(error);
      }
      read.then(ask.resolve, ask.reject).finally(settled);
    }
  }

  /**
   * Register the read of the chunk `ref` that a batch's stream makes as its open read, so a read of it by anything else
   * joins it, until it settles. A joiner does not share the stream's failure: a stream ends at its first failed range
   * and fails every take after it, those of keys whose own ranges did not fail included, so when the read fails the
   * entry goes and a joiner reads the chunk on its own, one request for each joined key that failed.
   */
  private registerRead(
    ref: ChunkRef,
    gen: string | number | undefined,
    read: Promise<CodecBitmap | null>,
    moves: Moves,
  ): void {
    const cacheKey = this.chunkCacheKey(ref, gen);
    // Armed only when a joiner asks for it: a failed key nobody joined sends no read of its own.
    let joined: Promise<CodecBitmap | null> | undefined;
    const entry: OpenRead = {
      token: {},
      get read(): Promise<CodecBitmap | null> {
        return (joined ??= read.catch(() => {
          scope.endRead(cacheKey, entry);
          return storageChunk();
        }));
      },
    };
    const scope = this.scope;
    const storageChunk = (): Promise<CodecBitmap | null> =>
      this.storageChunk(ref, gen, { recheck: true, report: false, moves });
    this.scope.beginRead(cacheKey, entry);
    const done = (): void => this.scope.endRead(cacheKey, entry);
    read.then(done, done);
  }

  /**
   * Stop `batch`: the keys still waiting are refused. The streams of the batches in flight are not closed: every range of
   * one was requested when it was read, a read of one of its chunks by another call may be joined to it, and each closes
   * itself once its last key is answered.
   */
  private closeBatch(batch: ExcludeBatch): void {
    batch.closed = true;
    this.flushBatch(batch);
  }

  /**
   * One operand's chunk at `key`: from its stream when it has one, else a read of that chunk on its own, whose cached
   * chunk marks `moves` when it is no longer the operand's version. Not `async`, so a stream's take is made before
   * anything is awaited: concurrent takes of one stream must be made in key order.
   */
  private operandChunk(op: Operand, chunkKey: number, moves: Moves): Promise<CodecBitmap | null> {
    return op.streamed === undefined
      ? this.storageChunk({ ...op.seg, chunkKey }, op.gen, { recheck: true, moves })
      : this.streamedChunk(op.streamed, chunkKey);
  }

  /**
   * `keys` of `seg` as a stream of coalesced ranges, or `undefined` when the read is per key: a source with no
   * `getChunks`, a segment with no generation, or nothing to read. Nothing is requested, and no cache lookup made, until
   * the first chunk is asked for (see {@link StreamedChunks}).
   */
  private openStreamed(
    seg: SegmentRef,
    keys: readonly number[],
    gen: string | number | null | undefined,
    epoch: number,
    moves: Moves,
    concurrency: number,
    rampStart: number,
  ): StreamedChunks | undefined {
    if (this.storage.getChunks === undefined || gen === null || keys.length === 0) return undefined;
    return {
      seg,
      gen,
      epoch,
      keys,
      moves,
      concurrency,
      rampStart,
      prefix: this.prefixes.of(seg),
      openedAt: epoch, // set again when the stream opens
      opened: false,
      inStream: undefined,
      stream: undefined,
      invalidated: false,
    };
  }

  /**
   * Open the stream of `streamed`, at its first uncached chunk `from`: over that chunk and the later keys the cache does
   * not hold. Each later key is counted as a cache hit or miss here, so a key is counted once whichever way it is served.
   */
  private startStream(streamed: StreamedChunks, from: number): void {
    const { seg, gen } = streamed;
    const getChunks = this.storage.getChunks!;
    let wanted = streamed.keys.slice(streamed.keys.indexOf(from));
    if (this.cache) {
      const cache = this.cache;
      const prefix = streamed.prefix;
      // The keys the cache does not hold, built only once one is held: until then they are `wanted`'s own first keys.
      let misses: number[] | undefined;
      // A cache holding nothing cannot hold a key, so a first read in a process looks none up, and counts each a miss.
      const empty = cache.size === 0;
      for (let i = 1; i < wanted.length; i++) {
        const chunkKey = wanted[i]!;
        const hit = empty ? undefined : cache.get(chunkKeyUnder(prefix, chunkKey, gen));
        if (hit) misses ??= wanted.slice(0, i);
        else misses?.push(chunkKey);
        if (this.metricsOn) this.metrics.onEvent({ kind: 'cache', hit: hit !== undefined });
      }
      if (misses !== undefined) {
        streamed.inStream = new Set(misses);
        wanted = misses;
      }
    }
    // Every range request the stream sends is reported, one `storage.get` each, when it settles: the ones a read took,
    // and the ones still in flight when it stopped, which are billed all the same.
    const onRequest = this.metricsOn
      ? (request: { readonly bytes: number; readonly ms: number }): void => {
          this.metrics.onEvent({
            kind: 'storage.get',
            namespace: seg.namespace,
            segment: seg.segment,
            bytes: request.bytes,
            ms: request.ms,
          });
        }
      : undefined;
    streamed.stream = new ChunkStream(
      getChunks.call(this.storage, seg, wanted, {
        concurrency: streamed.concurrency,
        ramp: streamed.rampStart,
        ...(onRequest === undefined ? {} : { onRequest }),
      }),
    );
    streamed.opened = true;
    streamed.openedAt = this.scope.epoch;
    // Only a source with no `currentVersion` caches a chunk under the planned key, so only there can an invalidation
    // since the read began put newer bytes under an older key; elsewhere a chunk is cached under the version it read.
    streamed.invalidated =
      this.storage.currentVersion === undefined && this.scope.epoch !== streamed.epoch;
  }

  /**
   * Stop the stream of `streamed`. Nothing else is kept for an open stream, so a read whose caller drops it without
   * closing it leaves nothing behind in the engine.
   */
  private closeStreamed(streamed: StreamedChunks): void {
    streamed.stream?.close();
  }

  /**
   * The decoded chunk at `chunkKey` of a streamed read: from the cache while the stream is unopened and the cache holds
   * it; else the next chunk of its stream, or, for a chunk the cache held when the stream opened, the cached instance
   * while it is still there, and a read of that chunk alone once it is not.
   */
  private streamedChunk(streamed: StreamedChunks, chunkKey: number): Promise<CodecBitmap | null> {
    if (!streamed.opened) {
      const cache = this.cache;
      if (cache) {
        const ref = { ...streamed.seg, chunkKey };
        const hit = cache.get(this.chunkCacheKey(ref, streamed.gen));
        if (hit)
          return this.cachedIfCurrent(ref, streamed.gen, hit, true, streamed.moves, streamed);
        if (this.metricsOn) this.metrics.onEvent({ kind: 'cache', hit: false });
      }
      this.startStream(streamed, chunkKey);
    } else if (streamed.inStream !== undefined && !streamed.inStream.has(chunkKey)) {
      // Counted as a hit when the stream opened, so not counted again here.
      const ref = { ...streamed.seg, chunkKey };
      const hit = this.cache?.get(this.chunkCacheKey(ref, streamed.gen));
      return hit
        ? this.cachedIfCurrent(ref, streamed.gen, hit, false, streamed.moves, streamed)
        : this.storageChunk(ref, streamed.gen, {
            recheck: true,
            report: false,
            moves: streamed.moves,
          });
    }
    return streamed.stream!.take(chunkKey).then((read) => {
      // A chunk of another version than the read looks under: the source moved the stream to the generation current
      // now, whose keys the read plans again. Only a source that names versions can say so (`currentVersion`).
      if (
        read.version !== streamed.gen &&
        streamed.gen !== undefined &&
        this.storage.currentVersion !== undefined
      ) {
        streamed.moves.moved = true;
      }
      if (read.bytes === null) return null;
      const bitmap = decodeChunkBytes(this.codec, read.bytes, this.maxBitmapBytes);
      // Cached under the version the bytes came from, not the one the read planned under: a source that re-resolved
      // mid-read answers newer bytes, and those must not sit under the older version's key. Not cached at all if the
      // segment was invalidated while the read ran, through this engine or another sharing its invalidations.
      if (
        this.cache &&
        !streamed.invalidated &&
        !this.scope.invalidatedSince(streamed.prefix, streamed.openedAt)
      ) {
        const version = this.streamedVersion(streamed.gen, read.version);
        if (version !== null) {
          this.cache.set(this.chunkCacheKey({ ...streamed.seg, chunkKey }, version), bitmap);
        }
      }
      return bitmap;
    });
  }

  /**
   * The version a streamed chunk is cached under, or `null` for one not to cache: the version its read reports when the
   * source names versions as its lookups do (`currentVersion`), and otherwise the one the read planned under, since a
   * lookup by generation number would never find a chunk cached under a stream's version.
   */
  private streamedVersion(
    planned: string | number | null | undefined,
    read: string | null,
  ): string | number | null | undefined {
    return planned === undefined || this.storage.currentVersion === undefined ? planned : read;
  }

  /**
   * `hit`, a chunk cached under the version a multi-chunk read planned under, if that is still the segment's version;
   * else the chunk as it is now. A read resolves the segment again before it serves each chunk, which the source's
   * stream does for the chunks it delivers; a chunk served from the cache is checked here, or a read whose chunks are
   * all cached would go on serving the generation it planned under, an erased id included, for as long as it is pulled.
   * Within `cache.genTtlMs` the source answers from its snapshot, so the check is a lookup, not a request. `report`:
   * emit the `cache` event for this lookup, which a key counted when its stream opened does not. `moves`: where the read
   * this chunk belongs to learns of a move, so it plans its keys again. `streamed`: the read's stream, which a move
   * carries to the version now current, so the rest of it looks there: a read whose stream is not yet open reads the
   * rest as one stream, not a chunk at a time.
   */
  private async cachedIfCurrent(
    ref: ChunkRef,
    planned: string | number | null | undefined,
    hit: CodecBitmap,
    report: boolean,
    moves?: Moves,
    streamed?: StreamedChunks,
  ): Promise<CodecBitmap | null> {
    const now = planned === undefined ? undefined : await this.cacheVersion(ref);
    if (now === planned) {
      if (report && this.metricsOn) this.metrics.onEvent({ kind: 'cache', hit: true });
      return hit;
    }
    // The read's keys were listed under the version it planned under: it plans them again.
    if (moves !== undefined) moves.moved = true;
    if (streamed !== undefined && streamed.gen === planned && now !== null) {
      streamed.gen = now;
      // On a source with no `currentVersion` a streamed chunk is cached under the read's generation, which has just
      // moved while the stream may still be reading the earlier one: cache nothing more it delivers.
      if (streamed.opened && this.storage.currentVersion === undefined) streamed.invalidated = true;
    }
    return this.storageChunk(ref, now, { report });
  }

  /** The cache key of a chunk: by the version it was read under, or by segment and key alone for a source with none. */
  private chunkCacheKey(ref: ChunkRef, version: string | number | undefined): string {
    return this.keptChunkKeys.of(this.prefixes.of(ref), ref.chunkKey, version);
  }

  /** The segment's chunk keys, ascending, checked as untrusted tier data. */
  private async chunkKeys(seg: SegmentRef): Promise<number[]> {
    return checkedChunkKeys(await this.storage.listChunkKeys(seg));
  }

  /**
   * Refuse a combine whose operand names a segment that was never created.
   *
   * A segment that resolves to nothing is ambiguous in a way that matters only here. Read it directly and
   * "empty" is the right answer either way. Pass it as an **operand** and the two states diverge: a
   * suppression list with nobody on it correctly suppresses nothing, while one whose namespace you omitted
   * *silently* suppresses nothing — and the result is not empty and obviously wrong, it is the full audience
   * and plausibly right. That direction is the dangerous one: the failure mode is mailing the people who
   * opted out.
   *
   * The asymmetry is why this is checked rather than left to the caller. A mistyped **include** collapses an
   * intersect to nothing, which you notice; a mistyped **exclude** removes a safeguard, which you do not. Both
   * are refused, because both are wiring errors and one rule is easier to trust than two.
   *
   * **Costs nothing on a normal combine.** `exists` is consulted only for an operand that resolved to zero
   * chunks — a segment with data is self-evidently registered — so the check is a registry read exactly when
   * a combine was about to do something suspicious, and no reads at all otherwise. A source that cannot answer
   * `exists` (it has no notion of registration) skips the check rather than guessing. An operand is judged by
   * all its chunks, not those inside a range: one with nothing in range but data elsewhere is not suspicious. At most
   * {@link OPERANDS_AT_ONCE} are asked after at once.
   */
  private async refuseAbsentOperands(
    resolved: readonly Operand[],
    allow: boolean | undefined,
    op: string,
  ): Promise<void> {
    if (allow === true || this.storage.exists === undefined) return;
    await refuseAbsent(
      op,
      resolved.filter((o) => o.chunkless),
      OPERANDS_AT_ONCE,
      (o) => this.storage.exists!(o.seg),
      ({ seg }) => (seg.namespace === undefined ? seg.segment : `${seg.namespace}/${seg.segment}`),
    );
  }

  /**
   * Forget what was derived from `ref`: drop its decoded chunks from the chunk cache, which every engine sharing this
   * one's invalidations reads through, record the invalidation where they all see it, and tell this engine's Storage
   * source to forget the segment too. An engine sharing the invalidations over another source instance does not tell
   * its own source: engines that read one source, as the facade's do, need only one of them told. A read of the
   * segment already running on any of them caches nothing more of what it began reading before the call, whether a
   * request already in flight or a stream already open; a stream that opens after the call, or a request sent after
   * it, reads afresh and, on a source that names versions (`currentVersion`), caches what it reads. On one that does
   * not, a read that began before the call caches nothing from a stream it opens after it, unless the call landed while
   * the read listed the segment's keys: the read then lists them again, and caches as a read begun after the call.
   *
   * The decoded-chunk cache is keyed by generation, which handles a *publish* (the new generation misses) but
   * not a *destruction*: a segment that was erased from, dropped, destroyed or retired has no newer generation
   * whose key would miss, so its decoded chunks stay resident and keep answering. That is why the erasing
   * process itself could report `erased: true` and then still answer `true` for the same id, out of RAM, with
   * no storage read to intercept.
   *
   * Called by the destructive verbs on the facade. Synchronous and best-effort — forgetting cannot fail.
   */
  invalidate(ref: SegmentRef): void {
    const prefix = segmentPrefix(ref);
    this.scope.invalidate(prefix);
    this.cache?.deleteWhere((key) => key.startsWith(prefix));
    this.storage.invalidate?.(ref);
  }

  /** The segment's current generation, resolved once per op (`undefined` ⇒ source can't report it). */
  private currentGen(seg: SegmentRef): Promise<number | null | undefined> {
    return this.storage.currentGeneration
      ? this.storage.currentGeneration(seg)
      : Promise.resolve(undefined);
  }

  /**
   * The cache-key component identifying **which bytes** this op will read: the source's `currentVersion` when
   * it has one, else the generation alone.
   *
   * The generation alone is not an identity. A load's generation number restarts at 0 once a row is purged
   * and the bucket emptied, so a retired-and-re-created name serves different data at the same `currentGen` — and a
   * decoded chunk cached under `(segment, chunk, 0)` is handed straight back to the new incarnation. That is an
   * erased id reappearing with no read to intercept it, which is why this is keyed on the version rather than
   * the number.
   */
  private async cacheVersion(seg: SegmentRef): Promise<string | number | null | undefined> {
    if (this.storage.currentVersion) return this.storage.currentVersion(seg);
    return this.currentGen(seg);
  }

  /**
   * Decode a Storage chunk. `gen` is the segment's current generation, resolved **once per op** by the caller (not
   * per chunk — that would put a registry re-resolve on every chunk of a count/intersect). The cache is
   * keyed by it, so a load that advances the generation misses the cache and re-reads the new bytes instead of
   * serving a stale decoded chunk (an erased id can't resurrect from a cached superseded chunk). `gen === null`
   * ⇒ the source reports no current generation ⇒ no storage bytes for any chunk, so skip the fetch entirely.
   * `gen === undefined` ⇒ the source can't report a generation (it only ever serves one) ⇒ the key stays
   * generation-free. Superseded-generation entries age out under the LRU ceiling — no active purge.
   *
   * Concurrent misses of one key share **one** request, with or without a cache: the first caller starts the read,
   * later ones await it, and the entry goes when the read settles, so a failure is every waiting caller's and the
   * next call reads again. The key carries the version exactly as the cache's does, so two versions of one chunk
   * are two reads, never one.
   *
   * The returned instance is **shared** (it may be the cached one, and every caller that joined a read gets the same
   * one): callers read it or clone it, never mutate it.
   *
   * `recheck`: `gen` was planned for a read of many chunks, so a cached chunk is served only while it is still the
   * segment's version ({@link cachedIfCurrent}), and one that is not marks `moves`. A point read resolves `gen` just
   * before it asks, and passes none. `report`: emit the `cache` event for this lookup; a key already counted for this
   * read does not.
   */
  private async storageChunk(
    ref: ChunkRef,
    gen: string | number | null | undefined,
    { recheck = false, report = true, moves }: StorageChunkOptions = {},
  ): Promise<CodecBitmap | null> {
    if (gen === null) return null;
    const cacheKey = this.chunkCacheKey(ref, gen);
    if (this.cache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        if (recheck) return this.cachedIfCurrent(ref, gen, cached, report, moves);
        if (report && this.metricsOn) this.metrics.onEvent({ kind: 'cache', hit: true });
        return cached;
      }
      if (report && this.metricsOn) this.metrics.onEvent({ kind: 'cache', hit: false });
    }
    const open = this.scope.openRead(cacheKey);
    if (open) return open;
    const token = {};
    const entry: OpenRead = { token, read: this.fetchChunk(ref, gen, cacheKey, token) };
    this.scope.beginRead(cacheKey, entry);
    // Whether it resolves or rejects the entry goes, so a later caller reads again.
    const settled = (): void => this.scope.endRead(cacheKey, entry);
    entry.read.then(settled, settled);
    return entry.read;
  }

  /**
   * One chunk, decoded, range-checked and cached. A source with `getChunks` is read through it, as a one-key stream, so
   * a `storage.get` is reported only for a request that was sent (a chunk the source holds in memory sends none);
   * the chunk is cached under the version it came from, as a stream's chunk is. A source without it is read by
   * `getChunk`, one event a call.
   */
  private async fetchChunk(
    ref: ChunkRef,
    gen: string | number | null | undefined,
    cacheKey: string,
    token: object,
  ): Promise<CodecBitmap | null> {
    const getChunks = this.storage.getChunks;
    let bytes: Uint8Array | null;
    let key = cacheKey;
    if (getChunks === undefined) {
      const startedAt = this.metricsOn ? this.clock.now() : 0;
      bytes = await this.storage.getChunk(ref);
      if (this.metricsOn) {
        this.metrics.onEvent({
          kind: 'storage.get',
          namespace: ref.namespace,
          segment: ref.segment,
          bytes: bytes ? bytes.length : 0,
          ms: Math.max(0, this.clock.now() - startedAt),
        });
      }
    } else {
      const stream = new ChunkStream(
        getChunks.call(this.storage, ref, [ref.chunkKey], {
          ...(this.metricsOn
            ? {
                onRequest: (request: { readonly bytes: number; readonly ms: number }): void =>
                  this.metrics.onEvent({
                    kind: 'storage.get',
                    namespace: ref.namespace,
                    segment: ref.segment,
                    bytes: request.bytes,
                    ms: request.ms,
                  }),
              }
            : {}),
        }),
      );
      try {
        const read = await stream.take(ref.chunkKey);
        bytes = read.bytes;
        // Cached as a stream's chunk is: a source that re-resolved mid-read answers newer bytes, which must not sit
        // under the older version's key.
        const version = this.streamedVersion(gen, read.version);
        key = version === null ? '' : this.chunkCacheKey(ref, version);
      } finally {
        stream.close();
      }
    }
    if (!bytes) return null;
    const bitmap = decodeChunkBytes(this.codec, bytes, this.maxBitmapBytes);
    // A read whose entry an invalidation dropped is not cached: its bytes may be older than what a newer read cached.
    if (key !== '' && this.scope.isOpen(cacheKey, token)) this.cache?.set(key, bitmap);
    return bitmap;
  }
}
