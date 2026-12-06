import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { RoaringBitmap } from '@/index';
import { refusalOfId, U32_MAX, CHUNK_COUNT } from '@/core/bit-route';
import { DEFAULT_BUDGET } from '@/core/budget';
import { DEFAULT_MAX_SCAN_SEGMENTS } from '@/core/registry-scan';
import { MAX_EXPR_DEPTH, MAX_EXPR_NODES } from '@/core/combine-expr';
import {
  AEAD_NONCE_BYTES,
  AEAD_TAG_BYTES,
  CRC32C_BYTES,
  DEFAULT_MAX_BITMAP_BYTES,
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_PAYLOAD_BYTES,
  DEFAULT_TAIL_BYTES,
  ELEMENT_WIDTH_32,
  MAX_CHUNK_CARDINALITY,
  MAX_EXT_BYTES,
} from '@/core/crbm/format';
import { FOOTER_BYTES, PREAMBLE_BYTES } from '@/core/crbm/frame';
import {
  MAX_COALESCE_GAP_BYTES,
  MAX_COALESCED_READ_BYTES,
  MAX_RANGES_IN_FLIGHT,
  planChunkReads,
  type ChunkExtent,
} from '@/core/crbm/plan-reads';
import { RETAINED_BYTES_PER_INDEX_ENTRY } from '@/core/crbm/reader';
import { varintLength } from '@/core/crbm/varint';
import { DEFAULT_INTERSECT_CONCURRENCY } from '@/core/engine';
import { LIST_COLLECTION_CADENCE } from '@/core/generation-gc';
import {
  KNOWN_SPAN,
  MAX_KEPT_GENERATIONS,
  MAX_KNOWN_GENERATIONS,
  MAX_STORED_KNOWN_GENERATIONS,
} from '@/core/known-generations';
import { MAX_LEASE_MS, MAX_LEASES_PER_SEGMENT, MAX_STORED_LEASES } from '@/core/leases';
import { MAX_SERIALIZED_LOAD_BYTES } from '@/core/load-input';
import { MAX_METADATA_BYTES, MAX_METADATA_KEY_BYTES } from '@/core/metadata';
import {
  DEFAULT_CURRENT_GEN_TTL_MS,
  DEFAULT_MAX_OPEN_INDEX_BYTES,
  DEFAULT_MAX_OPEN_SEGMENTS,
} from '@/core/reader-defaults';
import {
  DEFAULT_LOOKBACK_BUCKETS,
  DEFAULT_RETIRE_LIMIT,
  MIN_TOMBSTONE_GRACE_MS,
} from '@/core/retention-sweep';
import { MIN_EXPIRES_AT_MS } from '@/core/retention';
import { DEFAULT_RETRY_POLICY } from '@/core/retry';
import { MAX_WRAPPED_DEK_BYTES, MAX_WRAPPED_DEKS } from '@/core/crypto';
import { MAX_SUMMARY_CARDINALITY, MAX_TAIL_BYTES } from '@/core/summary';
import { MAX_NAME_LENGTH, RESERVED_NAMESPACE_PREFIX } from '@/core/validate';
import { MAX_ROW_BYTES } from '@/drivers/_shared/object-registry';
import { ARRAY_MAX_CARDINALITY } from '@/portable/layout';

import { ALLOWED, Ledger, scannedLines, tokensOf } from './limits-claims';

/**
 * The limits page (`docs/guide/limits.md`) and the segmenting playbook, held to the code and the evidence.
 *
 * WHY THIS EXISTS. A limits page is read to decide what to build, and a number on it that the code stopped matching is
 * worse than none. So every number either page prints outside a code fence is CLAIMED: the test finds the line or table
 * row the number stands in and requires the numbers of that line, in order, to equal what the test computes from an
 * imported constant, the one line of source that declares a private constant, the code's own functions (the read
 * planner, the varint sizes, a real serialisation) or the evidence file of a run. A number nobody claimed fails the
 * test with its file and line (`tests/docs/limits-claims.ts` explains the mechanism and lists the few tokens that are
 * not figures).
 *
 * WHAT ELSE IT HOLDS. Each error text quoted on the limits page is built from its constant and must appear on the page
 * whole and, piece by piece, in the source that throws it. Each option name and error class on the page is a real
 * entry of the public API surface. Every `MAX_`, `DEFAULT_` or `MIN_` constant in `packages/*` `/src` is on the page or
 * on a skip list with its reason, so a new limit cannot ship unreported.
 *
 * KNOWN LIMITS. A claim binds the figures of a line, not its wording. Run the whole file: the last test lists what the
 * earlier ones did not claim. A constant whose declaration is not a plain arithmetic expression is imported, not read.
 */
const ROOT = join(__dirname, '..', '..');
const read = (...rel: string[]): string => readFileSync(join(ROOT, ...rel), 'utf8');
const readPath = (file: string): string => read(...file.split('/'));
const fmt = (n: number): string => n.toLocaleString('en-US');
const flat = (s: string): string => s.replace(/\s+/g, ' ');

const KIB = 1024;
const MIB = KIB * KIB;
const GIB = KIB * MIB;
const TIB = KIB * GIB;
const BITS = Math.log2(U32_MAX + 1);

const limitsMd = read('docs', 'guide', 'limits.md');
const playbookMd = read('docs', 'playbooks', 'segmenting-at-scale.md');
const limits = new Ledger('limits.md', scannedLines(limitsMd));
const playbook = new Ledger('segmenting-at-scale.md', scannedLines(playbookMd));

// ---- reading the code's constants ---------------------------------------------------------------------------------

/** `file::NAME` of every constant the page's rows are held to. */
const USED = new Set<string>();

/** Evaluate `1 << 20`, `256 * 1024 * 1024`, `5 * 1024 ** 4`, `0xffff_ffff` and the like, which is all a declaration here uses. */
function calc(expression: string): number {
  const src = expression.replace(/_/g, '').replace(/\s+/g, '');
  let at = 0;
  const peek = (s: string): boolean => src.startsWith(s, at);
  const atom = (): number => {
    const m = /^(0x[0-9a-f]+|\d+)/i.exec(src.slice(at));
    if (m === null) throw new Error(`cannot read "${expression}" at ${at}`);
    at += m[0].length;
    return Number(m[0]);
  };
  const power = (): number => {
    const base = atom();
    if (peek('**')) {
      at += 2;
      return base ** power();
    }
    return base;
  };
  const product = (): number => {
    let v = power();
    while (peek('*') && !peek('**')) {
      at += 1;
      v *= power();
    }
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (peek('+') || peek('-')) {
      const plus = peek('+');
      at += 1;
      v = plus ? v + product() : v - product();
    }
    return v;
  };
  let v = sum();
  while (peek('<<')) {
    at += 2;
    v *= 2 ** sum();
  }
  if (at !== src.length) throw new Error(`cannot read "${expression}" past ${at}`);
  return v;
}

const declaration = (file: string, name: string): RegExpExecArray => {
  const m = new RegExp(`(?:const|let) ${name}(?::[^=]+)? = ([^;]+);`).exec(readPath(file));
  if (m === null) throw new Error(`${file} does not declare ${name}`);
  return m;
};

/** The value a source declares with plain arithmetic, read from its one line. */
function val(file: string, name: string): number {
  USED.add(`${file}::${name}`);
  return calc((declaration(file, name)[1] as string).trim());
}

/** The pieces of a row or sentence as the tokens its text must hold: a number is written the page's way. */
function T(...pieces: Array<number | string>): string[] {
  return pieces.flatMap((p) => (typeof p === 'number' ? [fmt(p)] : tokensOf(p)));
}

// ---- quoted error texts --------------------------------------------------------------------------------------------

const PLACEHOLDER = /\.\.\.|<\w+>|\bNB?\b|\bNAME\b|\bM\b/;
interface Quoted {
  readonly file: string;
  readonly parts: ReadonlyArray<string | number>;
  readonly text: string;
}
const QUOTED: Quoted[] = [];

/** An error text as the page quotes it, built from the constant: its pieces are checked against the source later. */
function msg(file: string, ...parts: Array<string | number>): string {
  const text = parts.map(String).join('');
  QUOTED.push({ file, parts, text });
  return text;
}

const C = 'packages/core/src';
const S3 = 'packages/s3/src';
const GCS = 'packages/gcs/src';
const AZ = 'packages/azure-blob/src';
const RO = 'packages/roaring/src';

// ---- evidence ------------------------------------------------------------------------------------------------------

const scale = JSON.parse(read('bench', 'scale-results.json')) as {
  measuredOn: string;
  idsPerSegment: number;
  fleets: { n: number; discoveryMs: number; heapRetainedMiB: number; rssPeakMiB: number }[];
};
const fleet = scale.fleets[scale.fleets.length - 1] as (typeof scale.fleets)[number];
const heaps = scale.fleets.map((f) => Math.round(f.heapRetainedMiB));

const loadInput = JSON.parse(read('bench', 'load-input-results.json')) as {
  shapes: Record<string, { members: number; chunkCount: number; crbmBytes: number }>;
};
const sparse = loadInput.shapes['sparse'] as (typeof loadInput.shapes)[string];
const largestLoad = Math.max(...Object.values(loadInput.shapes).map((s) => s.members));

const INREGION = 'bench/calibration/2026-11-03-56b81.json';
const inRegion = JSON.parse(readPath(INREGION)) as {
  workload: { largeIdsPerSegment: number };
  phases: { sweep: { entries: { chunksPerSegment: number }[] } };
};
const sweepEntries = inRegion.phases.sweep.entries;
const widestS3 = Math.max(...sweepEntries.map((e) => e.chunksPerSegment));
const sharedAtWidest = (
  JSON.parse(readPath(INREGION)) as { workload: { plan: { sweep: { entries: { k: number }[] } } } }
).workload.plan.sweep.entries.map((e) => e.k);

const LARGE = 'bench/calibration/large/2026-11-03-fbbb8.json';
const large = JSON.parse(readPath(LARGE)) as {
  workload: { sizes: { idsPerSegment: number; chunksPerSegment: number }[] };
};
const widestOperand = large.workload.sizes[
  large.workload.sizes.length - 1
] as (typeof large.workload.sizes)[number];

const BATCH = 'bench/calibration/batch/2026-11-19-cb5aa.json';
const batch = JSON.parse(readPath(BATCH)) as { workload: { operands: number } };

function maxOf(root: unknown, key: string): number {
  const found: number[] = [];
  const walk = (o: unknown): void => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o !== null && typeof o === 'object') {
      for (const [k, v] of Object.entries(o)) {
        if (k === key && typeof v === 'number') found.push(v);
        else walk(v);
      }
    }
  };
  walk(root);
  return Math.max(...found);
}
const widestRead = maxOf(large, 'rangeBytes');
const batchRead = maxOf(JSON.parse(readPath(BATCH)), 'rangeBytes');

const benchmarks = read('docs', 'benchmarks.md');
const loadingMd = read('docs', 'guide', 'loading.md');
const sizingMd = read('docs', 'guide', 'sizing.md');
const num = (s: string | undefined): number => Number((s ?? 'NaN').replace(/,/g, ''));
const bufferMB = num(/about (\d+) MB measured/.exec(loadingMd)?.[1]);
const sortedMiB = num(/up to about (\d+) MiB at the 65,536 chunks/.exec(benchmarks)?.[1]);
const sealedMiB = num(/\*\*about (\d+) MiB\*\*, about\s+125 bytes a chunk/.exec(benchmarks)?.[1]);
const handRun =
  /over all ([\d,]+) chunks \(([\d,]+) ids, before the\s+warm-up was added\): ([\d.]+) MiB for a sorted load/.exec(
    benchmarks,
  );
const getRate = num(
  /at least ([\d,]+) GET requests a second per partitioned prefix/.exec(sizingMd)?.[1],
);
const multipart = /multipart load, (\d+) PUT-class \+ (\d+) GET/.exec(benchmarks);
const firstId = num(/from (\d+) to/.exec(refusalOfId(2 ** 32).message)?.[1]);
const width64 = num(
  /`(\d+)` is the \*reserved\* escape/.exec(readPath(`${C}/core/crbm/format.ts`))?.[1],
);

// ---- the playbook's model of a billion ids -------------------------------------------------------------------------

const SPREAD = 1_000_000_000;
const SPACE = 1_200_000_000;
const PART = val(`${S3}/storage.ts`, 'S3_PART_BYTES');
const perChunk = Math.ceil(SPREAD / CHUNK_COUNT);

function bitsetPayloadBytes(): number {
  const ids: number[] = [];
  for (let i = 0; i < perChunk; i += 1) ids.push(i * 4);
  return new RoaringBitmap(ids).serialize().length;
}
const payload = bitsetPayloadBytes();

function layout(chunks: number, bytes: number, entryBytes: number) {
  const extents: ChunkExtent[] = [];
  for (let i = 0; i < chunks; i += 1) {
    extents.push({ key: i, offset: PREAMBLE_BYTES + i * bytes, length: bytes });
  }
  const end = PREAMBLE_BYTES + chunks * bytes;
  const reads = [...planChunkReads(extents, { start: PREAMBLE_BYTES, end })];
  return {
    ranges: reads.length,
    perRange: (reads[0] as (typeof reads)[number]).chunks.length,
    rangeBytes: (reads[0] as (typeof reads)[number]).length,
    object: PREAMBLE_BYTES + chunks * bytes + chunks * entryBytes + FOOTER_BYTES,
    payloads: chunks * bytes,
    index: chunks * entryBytes,
    keyStep: (extents[1] as ChunkExtent).key - (extents[0] as ChunkExtent).key,
    gap:
      (extents[1] as ChunkExtent).offset -
      ((extents[0] as ChunkExtent).offset + (extents[0] as ChunkExtent).length),
  };
}

const entryOf = (count: number): number =>
  varintLength(1) + varintLength(0) + varintLength(payload) + varintLength(count) + CRC32C_BYTES;
const wide = layout(CHUNK_COUNT, payload, entryOf(perChunk));
const sealed = payload + AEAD_NONCE_BYTES + AEAD_TAG_BYTES;
const enc = layout(CHUNK_COUNT, sealed, entryOf(perChunk));
const denseChunks = Math.ceil(SPACE / CHUNK_COUNT);
const denseCount = Math.round(SPREAD / denseChunks / 100) * 100;
const dense = layout(denseChunks, payload, entryOf(denseCount));
const getsOf = (ranges: number, extra = 0): number => 2 * (1 + 1 + ranges + extra);
const parts = Math.ceil(wide.object / PART);
const puts = (n: number): number => 1 + n + 1 + 1;
const twoByteMax = ((): number => {
  let n = 0;
  while (varintLength(n + 1) === 1) n += 1;
  while (varintLength(n + 1) === 2) n += 1;
  return n;
})();
const s3Default = PART * val(`${S3}/storage.ts`, 'S3_MAX_PARTS');
const bulkFlush = val(`${C}/core/bulk-load.ts`, 'BULK_FLUSH_IDS');
const cacheChunks = val(`${RO}/index.ts`, 'DEFAULT_CACHE_MAX_CHUNKS');

// ---- the limits page's rows ----------------------------------------------------------------------------------------

const MSG = {
  id: refusalOfId(2 ** 32).message,
  chunkKey: msg(`${C}/core/crbm/writer.ts`, 'chunkKey must be a u16'),
  cardinality: msg(
    `${C}/core/crbm/writer.ts`,
    'cardinality must be in [1, ',
    MAX_CHUNK_CARDINALITY,
    ']; got N',
  ),
  payload: msg(
    `${C}/core/crbm/writer.ts`,
    'chunk payload of N bytes is over the ',
    DEFAULT_MAX_BITMAP_BYTES,
    '-byte cap a reader opens',
  ),
  index: msg(
    `${C}/core/crbm/reader.ts`,
    '.crbm index NB exceeds cap ',
    DEFAULT_MAX_INDEX_BYTES,
    'B',
  ),
  ext: msg(`${C}/core/crbm/reader.ts`, '.crbm extension block NB exceeds cap ', MAX_EXT_BYTES, 'B'),
  serialized: msg(
    `${C}/core/load-input.ts`,
    '... is N bytes, more than any canonical 32-bit bitmap serializes to',
    ' (',
    MAX_SERIALIZED_LOAD_BYTES,
    '). If it was serialized from a bitmap, call runOptimize() on the bitmap first.',
  ),
  sorted: msg(
    `${C}/core/sorted-chunks.ts`,
    'ids[N]: ',
    'lower than the id before it; { sorted: true } takes ids in ascending order (repeats are fine): sort at the ',
    'source, or leave sorted off',
  ),
  metadata: msg(
    `${C}/core/metadata.ts`,
    'metadata is NB as canonical JSON, over the ',
    MAX_METADATA_BYTES,
    'B cap',
  ),
  metadataKey: msg(
    `${C}/core/metadata.ts`,
    'metadata key is NB, over the ',
    MAX_METADATA_KEY_BYTES,
    'B cap',
  ),
  fanOut: msg(
    `${C}/core/budget.ts`,
    '<op> would fan out to N units, over the per-op budget of M — raise ...',
  ),
  depth: msg(
    `${C}/core/combine-expr.ts`,
    'expression nests more than ',
    MAX_EXPR_DEPTH,
    ' operators deep ...',
  ),
  nodes: msg(
    `${C}/core/combine-expr.ts`,
    'more than ',
    MAX_EXPR_NODES,
    " nodes in one output's expression",
  ),
  callNodes: msg(
    `${C}/core/combine-many.ts`,
    'the expressions of the call hold more than ',
    val(`${C}/core/combine-many.ts`, 'MAX_CALL_NODES'),
    ' nodes in all; split the outputs across calls',
  ),
  publish: msg(
    `${C}/core/combine-many.ts|${C}/core/check.ts`,
    'publishConcurrency',
    ' must be an integer',
    ' from ',
    1,
    ' to ',
    val(`${C}/core/combine-many.ts`, 'MAX_BATCH_PARALLELISM'),
    '; got N',
  ),
  concurrency: msg(
    `${C}/core/combine-many.ts|${C}/core/check.ts`,
    'materializeMany: concurrency',
    ' must be an integer',
    ' from ',
    1,
    ' to ',
    val(`${C}/core/combine-many.ts`, 'MAX_BATCH_PARALLELISM'),
    '; got N',
  ),
  timeout: msg(
    `${S3}/read-timeout.ts`,
    'readTimeoutMs must be a non-negative safe integer no larger than ',
    val(`${S3}/read-timeout.ts`, 'MAX_TIMER_MS'),
    '; got N',
  ),
  scan: msg(
    `${C}/core/registry-scan.ts`,
    '<op> would enumerate more than N segments — the scan was abandoned there rather than ',
    'completed. ...',
  ),
  rowObject: msg(
    `${C}/drivers/_shared/object-registry.ts`,
    'registry object NB exceeds cap ',
    MAX_ROW_BYTES,
    'B',
  ),
  rowLocal: msg(
    `${C}/drivers/localfs/registry.ts`,
    'registry row NB exceeds cap ',
    val(`${C}/drivers/localfs/registry.ts`, 'DEFAULT_MAX_ROW_BYTES'),
    'B',
  ),
  leases: msg(
    `${C}/core/leases.ts`,
    'segment "NAME" already has N live leases, the most one segment records',
  ),
  leaseLong: msg(
    `${RO}/index.ts`,
    'leaseUntil is more than ',
    MAX_LEASE_MS / 86_400_000,
    ' days away; the longest lease is ',
    MAX_LEASE_MS,
    ' ms. ...',
  ),
  expiresEarly: msg(
    `${C}/core/retention.ts`,
    'retention.expiresAt (N) is before ',
    MIN_EXPIRES_AT_MS,
    ' — that is almost certainly epoch ',
    'SECONDS rather than milliseconds, ...',
  ),
  expiresLate: msg(
    `${C}/core/retention.ts`,
    'retention.expiresAt (N) is past the latest time a date can name (',
    val(`${C}/core/retention.ts`, 'MAX_DATE_MS'),
    '); to keep a segment, ...',
  ),
  storedLeases: msg(
    `${C}/drivers/_shared/registry.ts`,
    'registry record leases: ',
    'has N',
    ' entries, cap ',
    MAX_STORED_LEASES,
  ),
  nameRaw: msg(
    `${C}/core/validate.ts`,
    '<field> is too long: N characters (limit ',
    MAX_NAME_LENGTH,
    ' once encoded for a storage key)',
  ),
  nameEncoded: msg(
    `${C}/core/validate.ts`,
    '<field> is too long: N characters once encoded for storage (limit ',
    MAX_NAME_LENGTH,
    '). ...',
  ),
  fileName: msg(
    `${C}/drivers/localfs/paths.ts`,
    'a name is too long for a file name on this backend: ... must fit in ',
    val(`${C}/drivers/localfs/paths.ts`, 'MAX_COMPONENT_BYTES'),
    ' bytes once encoded',
  ),
  reserved: msg(
    `${C}/core/validate.ts`,
    'namespace "NAME" is reserved: names starting with "',
    RESERVED_NAMESPACE_PREFIX,
    '" hold the ',
    "library's own bookkeeping rows, ...",
  ),
  deks: msg(
    `${C}/core/crypto.ts`,
    'wrappedDeks has N entries; a segment holds at most ',
    MAX_WRAPPED_DEKS,
  ),
  dekBytes: msg(
    `${C}/core/crypto.ts`,
    'wrappedDeks entry is N characters; a segment holds at most ',
    MAX_WRAPPED_DEK_BYTES,
    ' for each',
  ),
  governance: msg(
    `${C}/drivers/_shared/registry.ts`,
    '<field> is NB, exceeds cap ',
    val(`${C}/drivers/_shared/registry.ts`, 'MAX_GOVERNANCE_BYTES'),
    'B',
  ),
  s3Part: msg(
    `${S3}/storage.ts`,
    "partBytes must be at most S3's ",
    val(`${S3}/storage.ts`, 'S3_MAX_PART_BYTES') / GIB,
    ' GiB part limit (',
    val(`${S3}/storage.ts`, 'S3_MAX_PART_BYTES'),
    '); got N',
  ),
  s3Parts: msg(
    `${S3}/storage.ts`,
    'multipart upload exceeded the S3 ',
    val(`${S3}/storage.ts`, 'S3_MAX_PARTS'),
    '-part limit',
  ),
  objectCap: msg(`${S3}/storage.ts`, 'object exceeds maxObjectBytes N'),
  s3Object: msg(
    `${S3}/storage.ts`,
    "maxObjectBytes must be at most S3's ",
    val(`${S3}/storage.ts`, 'S3_MAX_OBJECT_BYTES') / TIB,
    ' TiB object limit (',
    val(`${S3}/storage.ts`, 'S3_MAX_OBJECT_BYTES'),
    '); got N',
  ),
  gcsObject: msg(
    `${GCS}/storage.ts`,
    "maxObjectBytes must be at most GCS's ",
    val(`${GCS}/storage.ts`, 'GCS_MAX_OBJECT_BYTES') / TIB,
    ' TiB object limit (',
    val(`${GCS}/storage.ts`, 'GCS_MAX_OBJECT_BYTES'),
    '); got N',
  ),
  azBlocks: msg(
    `${AZ}/storage.ts`,
    'upload exceeded the Azure ',
    val(`${AZ}/storage.ts`, 'AZURE_MAX_BLOCKS'),
    '-block limit',
  ),
  azBlock: msg(
    `${AZ}/storage.ts`,
    "blockBytes must be at most Azure's ",
    fmt(val(`${AZ}/storage.ts`, 'AZURE_MAX_BLOCK_BYTES') / MIB),
    ' MiB block limit (',
    val(`${AZ}/storage.ts`, 'AZURE_MAX_BLOCK_BYTES'),
    '); got N',
  ),
  azObject: msg(
    `${AZ}/storage.ts`,
    "maxObjectBytes must be at most Azure's limit of ",
    val(`${AZ}/storage.ts`, 'AZURE_MAX_BLOCKS'),
    ' blocks of ',
    fmt(val(`${AZ}/storage.ts`, 'AZURE_MAX_BLOCK_BYTES') / MIB),
    ' MiB (',
    val(`${AZ}/storage.ts`, 'AZURE_MAX_BLOCK_BYTES') * val(`${AZ}/storage.ts`, 'AZURE_MAX_BLOCKS'),
    '); got N',
  ),
};

// Source constants of the page that have no `MAX_`, `DEFAULT_` or `MIN_` name register themselves through val().
const azBlockDefault = val(`${AZ}/storage.ts`, 'AZURE_BLOCK_BYTES');
const azBlocks = val(`${AZ}/storage.ts`, 'AZURE_MAX_BLOCKS');
const azBlockMax = val(`${AZ}/storage.ts`, 'AZURE_MAX_BLOCK_BYTES');
const s3PartMax = val(`${S3}/storage.ts`, 'S3_MAX_PART_BYTES');
const s3ObjectMax = val(`${S3}/storage.ts`, 'S3_MAX_OBJECT_BYTES');
const gcsObjectMax = val(`${GCS}/storage.ts`, 'GCS_MAX_OBJECT_BYTES');
const lookbackMax = val(`${C}/core/retention-sweep.ts`, 'MAX_LOOKBACK_BUCKETS');
const graceDefault = val(`${C}/core/retention-sweep.ts`, 'DEFAULT_TOMBSTONE_GRACE_MS');
const MS_DAY = 86_400_000;
const s3PartFloor = 5 * MIB;

const ROWS: ReadonlyArray<readonly [label: string, tokens: string[]]> = [
  ['Largest id', T(U32_MAX, MSG.id, BITS, width64)],
  ['Chunks per segment', T(CHUNK_COUNT, CHUNK_COUNT - 1)],
  ['Ids per chunk', T(MAX_CHUNK_CARDINALITY, MSG.cardinality)],
  ['Members in a segment', T(MAX_SUMMARY_CARDINALITY)],
  [
    'Bytes of one chunk payload',
    T(
      DEFAULT_MAX_BITMAP_BYTES,
      MSG.payload,
      DEFAULT_MAX_PAYLOAD_BYTES - DEFAULT_MAX_BITMAP_BYTES,
      DEFAULT_MAX_PAYLOAD_BYTES,
      payload,
    ),
  ],
  [
    'Bytes of one bitset chunk payload',
    T(payload, CHUNK_COUNT, payload - CHUNK_COUNT / 8, CHUNK_COUNT / 8),
  ],
  ['Bytes of the index region', T(DEFAULT_MAX_INDEX_BYTES, MSG.index)],
  ['Bytes of the extension block', T(MAX_EXT_BYTES, MSG.ext)],
  ['Bytes of the largest tail read', T(MAX_TAIL_BYTES)],
  ['Bytes a cold open first reads at the end of an object', T(DEFAULT_TAIL_BYTES)],
  [
    'Bytes a reader keeps for each index entry',
    T(RETAINED_BYTES_PER_INDEX_ENTRY, String((CHUNK_COUNT * RETAINED_BYTES_PER_INDEX_ENTRY) / MIB)),
  ],
  ['Bytes between two chunks that one range request may span', T(MAX_COALESCE_GAP_BYTES)],
  ['Bytes of one range request that joins chunks', T(MAX_COALESCED_READ_BYTES)],
  [
    'Range requests held ahead of a read, for each operand',
    T(MAX_RANGES_IN_FLIGHT, MAX_RANGES_IN_FLIGHT),
  ],
  ['Concurrency of a combine', T(DEFAULT_INTERSECT_CONCURRENCY)],
  ['Bytes of a `{ serialized }` load', T(MAX_SERIALIZED_LOAD_BYTES, MSG.serialized)],
  ['Ids an unsorted load buffers', T(bulkFlush, bufferMB)],
  ['Generations a load records as its window', T(KNOWN_SPAN)],
  ['Generations a load collects by name', T(MAX_KEPT_GENERATIONS)],
  [
    'Every Nth generation, a load lists the bucket',
    T(LIST_COLLECTION_CADENCE, LIST_COLLECTION_CADENCE),
  ],
  ['Bytes of generation metadata', T(MAX_METADATA_BYTES, MSG.metadata)],
  ['Bytes of one metadata key', T(MAX_METADATA_KEY_BYTES, MSG.metadataKey)],
  [
    'Chunk fetches (or segments scanned) one call may fan out to',
    T(DEFAULT_BUDGET.maxRequests, MSG.fanOut),
  ],
  ['Operators an expression nests', T(MAX_EXPR_DEPTH, MSG.depth)],
  ["Nodes in one output's expression", T(MAX_EXPR_NODES, MSG.nodes)],
  [
    'Nodes in the expressions of one `materializeMany` call',
    T(val(`${C}/core/combine-many.ts`, 'MAX_CALL_NODES'), MSG.callNodes),
  ],
  ['Bytes a `materializeMany` call holds', T(val(`${RO}/index.ts`, 'DEFAULT_MAX_BUFFERED_BYTES'))],
  [
    'Outputs a `materializeMany` call publishes at once',
    T(val(`${RO}/index.ts`, 'DEFAULT_PUBLISH_CONCURRENCY')),
  ],
  [
    'Most `publishConcurrency` or `concurrency` a `materializeMany` call may ask for',
    T(val(`${C}/core/combine-many.ts`, 'MAX_BATCH_PARALLELISM'), MSG.publish, MSG.concurrency),
  ],
  [
    'Range requests a `materializeMany` call holds ahead for each operand, by default',
    T(val(`${RO}/index.ts`, 'DEFAULT_BATCH_CONCURRENCY')),
  ],
  [
    'Range requests a `materializeMany` call keeps in flight across all its operands',
    T(val(`${C}/core/combine-many.ts`, 'MAX_RANGES_IN_FLIGHT')),
  ],
  ['Decoded chunks the cache holds', T(cacheChunks)],
  ['Open segment readers', T(DEFAULT_MAX_OPEN_SEGMENTS)],
  ['Bytes of open readers', T(DEFAULT_MAX_OPEN_INDEX_BYTES)],
  ['Milliseconds a reader trusts the generation it has', T(DEFAULT_CURRENT_GEN_TTL_MS)],
  [
    'Milliseconds a storage read may take',
    T(
      val(`${S3}/read-timeout.ts`, 'DEFAULT_READ_TIMEOUT_MS'),
      val(`${S3}/read-timeout.ts`, 'DEFAULT_READ_TIMEOUT_MS'),
    ),
  ],
  [
    'Longest `readTimeoutMs`, in milliseconds',
    T(val(`${S3}/read-timeout.ts`, 'MAX_TIMER_MS'), MSG.timeout),
  ],
  ['Attempts a storage read makes in all, the first included', T(DEFAULT_RETRY_POLICY.maxAttempts)],
  [
    'Segments an admin scan works on at once',
    T(val(`${RO}/index.ts`, 'DEFAULT_ADMIN_CONCURRENCY')),
  ],
  [
    'Bytes an `ndjson` export holds before it writes a batch, by default',
    T(val(`${C}/export/index.ts`, 'DEFAULT_NDJSON_BATCH_BYTES')),
  ],
  [
    'Segments in a store',
    T(
      fleet.n,
      heaps[1] as number,
      heaps[0] as number,
      String(scale.fleets[0]?.rssPeakMiB),
      String(fleet.rssPeakMiB),
      fleet.discoveryMs.toLocaleString('en-US', { minimumFractionDigits: 1 }),
      fleet.n,
      scale.measuredOn,
    ),
  ],
  ['Segments a fleet-wide scan holds', T(DEFAULT_MAX_SCAN_SEGMENTS)],
  ['Bytes of a registry row, on the object-store registries', T(MAX_ROW_BYTES, MSG.rowObject)],
  [
    'Bytes of a registry row, on the local-filesystem registry',
    T(val(`${C}/drivers/localfs/registry.ts`, 'DEFAULT_MAX_ROW_BYTES'), MSG.rowLocal),
  ],
  ["Entries a writer records in a row's generation ledger", T(MAX_KNOWN_GENERATIONS)],
  ['Entries a stored row may hold in its ledger', T(MAX_STORED_KNOWN_GENERATIONS)],
  ['Live leases on one segment', T(MAX_LEASES_PER_SEGMENT)],
  ['Longest lease, in milliseconds', T(MAX_LEASE_MS, MSG.leaseLong)],
  ['Earliest `retention.expiresAt`, in epoch milliseconds', T(MIN_EXPIRES_AT_MS, MSG.expiresEarly)],
  [
    'Latest `retention.expiresAt`, in epoch milliseconds',
    T(val(`${C}/core/retention.ts`, 'MAX_DATE_MS'), MSG.expiresLate),
  ],
  ['Entries a stored row may hold in its lease list', T(MAX_STORED_LEASES, MSG.storedLeases)],
  ['Segments one `retireExpired` call retires', T(DEFAULT_RETIRE_LIMIT)],
  ['Days of due buckets a sweep looks back', T(DEFAULT_LOOKBACK_BUCKETS, 0, lookbackMax)],
  ['Milliseconds a retired row waits before it is purged', T(graceDefault, MIN_TOMBSTONE_GRACE_MS)],
  [
    'Characters of a namespace or segment name, once encoded for a storage key',
    T(MAX_NAME_LENGTH, MSG.nameRaw, MAX_NAME_LENGTH, MSG.nameEncoded),
  ],
  [
    'Bytes of a file name on the local-filesystem backend',
    T(val(`${C}/drivers/localfs/paths.ts`, 'MAX_COMPONENT_BYTES'), MSG.fileName),
  ],
  ["Wrapped keys in a segment's row", T(MAX_WRAPPED_DEKS, MSG.deks)],
  ['Characters of one wrapped key', T(MAX_WRAPPED_DEK_BYTES, MSG.dekBytes)],
  [
    'Characters of a governance object, the JSON text of `retention` or `residency`',
    T(val(`${C}/drivers/_shared/registry.ts`, 'MAX_GOVERNANCE_BYTES'), MSG.governance),
  ],
  ['S3: bytes of one upload part, by default', T(PART)],
  ['S3: bytes of one upload part, at least', T(s3PartFloor)],
  ['S3: bytes of one upload part, at most', T(s3PartMax, MSG.s3Part)],
  ['S3: parts in one upload', T(val(`${S3}/storage.ts`, 'S3_MAX_PARTS'), MSG.s3Parts)],
  ['S3: bytes of one object, by default', T(s3Default, s3ObjectMax / TIB)],
  ['S3: bytes of one object, at most', T(s3ObjectMax, MSG.s3Object)],
  [
    'S3: sockets of a client the store builds, by default',
    T(val(`${S3}/backend.ts`, 'DEFAULT_MAX_SOCKETS')),
  ],
  ['S3: GET requests a second for each partitioned prefix', T(getRate)],
  ['GCS: bytes of one object, by default', T(gcsObjectMax, gcsObjectMax / TIB)],
  ['GCS: bytes of one object, at most', T(gcsObjectMax, MSG.gcsObject)],
  [
    'GCS: bytes below which an upload is one request',
    T(val(`${GCS}/storage.ts`, 'DEFAULT_UPLOAD_THRESHOLD_BYTES')),
  ],
  ['Azure: bytes of one block, by default', T(azBlockDefault)],
  ['Azure: blocks in one upload', T(azBlocks, MSG.azBlocks)],
  ['Azure: bytes of one block, at most', T(azBlockMax, MSG.azBlock)],
  ['Azure: bytes of one object, by default', T(azBlockDefault * azBlocks)],
  ['Azure: bytes of one object, at most', T(azBlockMax * azBlocks, MSG.azObject)],
];

// Constants that mirror a figure the rows already hold (the cost model's copies, the roaring flavor's), held equal.
const MIRRORS: ReadonlyArray<readonly [file: string, name: string, value: number]> = [
  [
    'packages/tools/src/store-defaults.ts',
    'DEFAULT_CURRENT_GEN_TTL_MS',
    DEFAULT_CURRENT_GEN_TTL_MS,
  ],
  ['packages/tools/src/store-defaults.ts', 'DEFAULT_MAX_OPEN_SEGMENTS', DEFAULT_MAX_OPEN_SEGMENTS],
  [
    `${C}/core/consistency.ts`,
    'DEFAULT_CHECK_CONCURRENCY',
    val(`${RO}/index.ts`, 'DEFAULT_ADMIN_CONCURRENCY'),
  ],
  [
    `${GCS}/read-timeout.ts`,
    'DEFAULT_READ_TIMEOUT_MS',
    val(`${S3}/read-timeout.ts`, 'DEFAULT_READ_TIMEOUT_MS'),
  ],
  [`${GCS}/read-timeout.ts`, 'MAX_TIMER_MS', val(`${S3}/read-timeout.ts`, 'MAX_TIMER_MS')],
  [`${AZ}/read-timeout.ts`, 'MAX_TIMER_MS', val(`${S3}/read-timeout.ts`, 'MAX_TIMER_MS')],
  [`${RO}/ts-roaring/bitmap.ts`, 'MAX_ID', U32_MAX],
];

/** Constants the page does not report, each with the reason it is not a limit a caller can reach. */
const SKIPPED: Readonly<Record<string, string>> = {
  [`${AZ}/scrub-error.ts::MAX_DEPTH`]:
    'how deep the credential scrubber walks an error cause chain; no input or option reaches it',
  [`${GCS}/scrub-error.ts::MAX_DEPTH`]:
    'how deep the credential scrubber walks an error cause chain; no input or option reaches it',
  [`${S3}/scrub-error.ts::MAX_DEPTH`]:
    'how deep the credential scrubber walks an error cause chain; no input or option reaches it',
  [`${C}/core/generation-floor.ts::MAX_REPORTED_STRAYS`]:
    'how many stray objects a diagnostic names; it truncates an output list and refuses nothing',
  [`${C}/drivers/_shared/keys.ts::DEFAULT_NAMESPACE`]:
    'the name of the default namespace, a name and not a limit',
  [`${C}/drivers/_shared/object-registry.ts::MAX_DELETE_ATTEMPTS`]:
    'an attempt bound inside one registry operation, with no option',
  [`${C}/drivers/_shared/object-registry.ts::MAX_READ_ATTEMPTS`]:
    'an attempt bound inside one registry operation, with no option',
  [`${C}/core/preflight.ts::MAX_MESSAGE_CHARS`]:
    'the length of a preflight diagnostic, which truncates text and refuses nothing',
  [`${C}/core/preflight.ts::MAX_LEFTOVERS_NAMED`]:
    'how many leftovers a preflight diagnostic names',
  [`${C}/core/preflight.ts::MAX_LIFECYCLE_DETAIL_CHARS`]:
    'the length of a lifecycle detail in a preflight diagnostic',
  [`${C}/core/seal-context.ts::MAX_NAME_BYTES`]:
    'the field width of a name inside the sealing context, far above the 256-character name cap that refuses first',
  [`${C}/core/erasure.ts::MAX_CAS_ATTEMPTS`]: 'an attempt bound inside one erasure, with no option',
  [`${C}/core/erasure.ts::MAX_STORAGE_SWEEPS`]:
    'an attempt bound inside one erasure, with no option',
  [`${C}/core/bit-route.ts::MAX_REMAINDER`]:
    'the largest id inside one chunk, one less than the ids per chunk, which the page reports',
  [`${C}/core/combine-ledger.ts::MAX_CHUNK_SERIALIZED`]:
    'a memory-accounting weight of the combine ledger, not a limit',
  [`${C}/core/combine-ledger.ts::MAX_RESIDENT_DATA`]:
    'a memory-accounting weight of the combine ledger, not a limit',
  [`${C}/core/retention-sweep.ts::MAX_CONSECUTIVE_PURGE_FAULTS`]:
    'when a sweep gives up a purge after faults; an internal bound with no option',
  [`${C}/core/crbm/reader.ts::MIN_INDEX_RECORD_BYTES`]:
    'the smallest an index record can be, a layout fact the format page holds',
  [`${GCS}/download-retry.ts::MAX_DELAY_MS`]:
    'the back-off ceiling of the GCS download retry, which has no option',
  [`${GCS}/download-retry.ts::MIN_RETRY_MS`]:
    'the back-off floor of the GCS download retry, which has no option',
  [`${GCS}/lifecycle.ts::MAX_MESSAGE`]: 'the length of a lifecycle diagnostic',
  [`${GCS}/lifecycle.ts::MAX_FIELD`]: 'the length of a field in a lifecycle diagnostic',
  [`${GCS}/lifecycle.ts::MAX_CONDITION`]: 'the length of a condition in a lifecycle diagnostic',
  [`${GCS}/lifecycle.ts::MAX_NAMED_RULES`]: 'how many rules a lifecycle diagnostic names',
  [`${S3}/lifecycle.ts::MAX_MESSAGE`]: 'the length of a lifecycle diagnostic',
  [`${S3}/lifecycle.ts::MAX_FIELD`]: 'the length of a field in a lifecycle diagnostic',
  [`${S3}/lifecycle.ts::MAX_NAMED_RULES`]: 'how many rules a lifecycle diagnostic names',
  [`${RO}/portable/layout.ts::MAX_LOW`]:
    'the largest low half of an id inside one chunk, the same figure as the largest chunk key less one',
  [`${RO}/testing/fuzz-bitmap-ops.ts::MAX_OPS`]:
    'the length of a generated test program, not a library limit',
};

// ---- the tests -----------------------------------------------------------------------------------------------------

describe('the limits page holds every figure to the code', () => {
  it('the prose above the tables', () => {
    limits.claim(
      'extension block of',
      T(
        MAX_EXT_BYTES / KIB,
        DEFAULT_MAX_INDEX_BYTES / MIB,
        DEFAULT_MAX_BITMAP_BYTES / MIB,
        MAX_ROW_BYTES / MIB,
        MAX_WRAPPED_DEK_BYTES / KIB,
      ),
    );
    limits.claim(
      'at most 8 wrapped keys',
      T(
        MAX_WRAPPED_DEKS,
        val(`${C}/drivers/_shared/registry.ts`, 'MAX_GOVERNANCE_BYTES') / KIB,
        MAX_METADATA_BYTES / KIB,
      ),
    );
    limits.claim(
      'bytes), and writes a ledger',
      T(
        MAX_TAIL_BYTES,
        MAX_KNOWN_GENERATIONS,
        MAX_LEASES_PER_SEGMENT,
        MAX_STORED_KNOWN_GENERATIONS,
        MAX_STORED_LEASES,
      ),
    );
  });

  it.each(ROWS)('%s', (label, tokens) => {
    limits.row(label, tokens);
  });

  it('every row of every table is one of the rows above', () => {
    const labels = new Set(ROWS.map(([label]) => label));
    const onPage = limits.lines
      .filter(
        (l) =>
          l.text.startsWith('| ') && !l.text.startsWith('| Limit |') && !l.text.startsWith('|---'),
      )
      .map((l) => l.text.split('|')[1]?.trim() ?? '');
    const rowsWithoutFigures = ['A reserved namespace prefix', 'Ids a sorted load holds'];
    expect(onPage.filter((l) => !labels.has(l) && !rowsWithoutFigures.includes(l))).toEqual([]);
    expect([...labels].filter((l) => !onPage.includes(l))).toEqual([]);
  });

  it('the rows with no number hold the code too', () => {
    expect(limitsMd).toContain(`| A reserved namespace prefix | ${RESERVED_NAMESPACE_PREFIX} |`);
    expect(limitsMd).toContain(MSG.sorted);
  });

  it('constants that mirror a row are equal to it', () => {
    for (const [file, name, value] of MIRRORS)
      expect(val(file, name), `${file} ${name}`).toBe(value);
    expect(DEFAULT_MAX_PAYLOAD_BYTES).toBe(
      DEFAULT_MAX_BITMAP_BYTES + AEAD_NONCE_BYTES + AEAD_TAG_BYTES,
    );
    expect(MAX_TAIL_BYTES).toBe(DEFAULT_MAX_INDEX_BYTES + MAX_EXT_BYTES + 12 + FOOTER_BYTES);
    expect(MAX_SERIALIZED_LOAD_BYTES).toBe(4 + 8_192 + 8 * 65_536 + 65_536 * 8_192);
    expect(s3Default).toBe(8 * MIB * 10_000);
    expect(s3PartFloor).toBe(5 * MIB);
    expect(readPath(`${S3}/storage.ts`)).toContain(
      'Math.max(options.partBytes ?? S3_PART_BYTES, 5 * 1024 * 1024)',
    );
    expect(graceDefault / MS_DAY).toBe(1);
    expect(MAX_COALESCED_READ_BYTES).toBe(DEFAULT_MAX_BITMAP_BYTES);
    expect(CHUNK_COUNT).toBe(MAX_CHUNK_CARDINALITY);
    expect(CHUNK_COUNT).toBe(2 ** 16);
    expect(DEFAULT_BUDGET.maxRequests).toBeGreaterThan(2 * CHUNK_COUNT);
    expect(
      num(/lookbackBuckets[^]*?min: (\d+)/.exec(readPath(`${C}/core/retention-sweep.ts`))?.[1]),
    ).toBe(0);
  });

  it('every quoted error text is on the page whole and in the source that throws it', () => {
    const split = new RegExp(PLACEHOLDER.source, 'g');
    for (const { file, parts, text } of QUOTED) {
      const src = flat(file.split('|').map(readPath).join(' '));
      for (const part of parts) {
        if (typeof part !== 'string') continue;
        for (const fragment of part.split(split).map((f) => f.trim())) {
          if (fragment.length < 3) continue;
          expect(src.includes(flat(fragment)), `${file} says "${fragment}"`).toBe(true);
        }
      }
      expect(flat(limitsMd), `the page quotes "${text}"`).toContain(`\`${flat(text)}\``);
    }
    expect(MSG.id).toBe(
      'an id must be an integer from 0 to 4294967295; got a number above 4294967295 (ids are 32-bit)',
    );
    expect(flat(limitsMd)).toContain(`\`${MSG.id}\``);
    for (const file of [GCS, AZ]) {
      expect(flat(readPath(`${file}/read-timeout.ts`)), file).toContain(
        'readTimeoutMs must be a non-negative safe integer no larger than',
      );
    }
  });
});

describe('the limits page names only things that exist', () => {
  const surface = JSON.parse(read('api-surface', 'surface.json')) as {
    entries: Record<string, string>;
  };
  type Name = readonly [span: string, ...keys: Array<string | readonly [string, string]>];
  const NAMES: readonly Name[] = [
    ...[
      'ValidationError',
      'IntegrityError',
      'UnsupportedError',
      'BudgetExceededError',
      'TransientError',
      'LeaseLimitError',
    ].map((c): Name => [c, c]),
    ['cache.readerMaxBytes', 'CacheOptions.readerMaxBytes'],
    ['cache.readerMax', 'CacheOptions.readerMax'],
    ['cache.maxChunks', 'CacheOptions.maxChunks'],
    ['cache.genTtlMs', 'CacheOptions.genTtlMs'],
    ['concurrency', 'CombineOptions.concurrency'],
    ['iterate', 'Segment.iterate'],
    ['everyNth', 'Segment.everyNth'],
    ['{ serialized }', ['LoadInput', 'serialized']],
    ['RoaringBitmap.deserialize', 'RoaringBitmap.deserialize'],
    ['maxBytes', 'RoaringBitmapDeserializeOptions.maxBytes'],
    ['sorted', 'LoadOptions.sorted'],
    ['store.load', 'CloudRoaring.load'],
    ['keep', 'LoadOptions.keep'],
    ['budget: { maxRequests }', 'CloudRoaringOptions.budget', 'Budget.maxRequests'],
    ['budget: false', 'CloudRoaringOptions.budget'],
    ['materializeMany', 'CloudRoaring.materializeMany'],
    ['maxBufferedBytes', 'MaterializeManyOptions.maxBufferedBytes'],
    ['publishConcurrency', 'MaterializeManyOptions.publishConcurrency'],
    [
      'readTimeoutMs',
      'S3StorageOptions.readTimeoutMs',
      'GcsStorageOptions.readTimeoutMs',
      'AzureBlobStorageOptions.readTimeoutMs',
    ],
    ['retry: { maxAttempts }', 'CloudRoaringOptions.retry', 'RetryPolicy.maxAttempts'],
    ['retry: false', 'CloudRoaringOptions.retry'],
    ['subjectReport', ['CloudRoaring.subjectReport', 'concurrency']],
    ['eraseSubject', ['CloudRoaring.eraseSubject', 'concurrency']],
    ['checkConsistency', ['CloudRoaring.checkConsistency', 'concurrency']],
    ['exportSegments', 'CloudRoaring.exportSegments'],
    ['ndjsonBatchBytes', 'ExportOptions.ndjsonBatchBytes'],
    ['maxScanSegments', 'RetireExpiredOptions.maxScanSegments'],
    ['retireExpired', 'CloudRoaring.retireExpired'],
    ['eraseNamespace', 'eraseNamespace'],
    ['limited: true', 'RetireExpiredResult.limited'],
    ['limit', 'RetireExpiredOptions.limit'],
    ['lookbackBuckets', 'RetireExpiredOptions.lookbackBuckets'],
    ['tombstoneGraceMs', 'RetireExpiredOptions.tombstoneGraceMs'],
    ['retention', 'RegistryRecord.retention'],
    ['residency', 'RegistryRecord.residency'],
    ['retention.expiresAt', 'RetentionPolicy.expiresAt'],
    ['partBytes', 'S3StorageOptions.partBytes'],
    ['S3Storage', 'S3Storage'],
    [
      'maxObjectBytes',
      'S3StorageOptions.maxObjectBytes',
      'GcsStorageOptions.maxObjectBytes',
      'AzureBlobStorageOptions.maxObjectBytes',
    ],
    ['maxSockets', 'S3StorageOptions.maxSockets'],
    ['GcsStorage', 'GcsStorage'],
    ['simpleUploadThresholdBytes', 'GcsStorageOptions.simpleUploadThresholdBytes'],
    ['blockBytes', 'AzureBlobStorageOptions.blockBytes'],
    ['AzureBlobStorage', 'AzureBlobStorage'],
  ];
  /** Spans that are neither an API name nor an error text, with why. */
  const LITERALS: Readonly<Record<string, string>> = {
    N: 'the placeholder for the part of a quoted text that varies',
    '0': 'the value of the timeout default, held by its row',
    'ids[N]: ':
      'the position prefix a load adds, which the playbook prints in full from a real run',
    'bench/scale-results.json': 'the evidence file of the store row, checked to exist below',
    '503 Slow Down': 'the answer S3 itself gives while it scales a prefix',
    ndjson: 'the name of one export format, which the export row names',
  };

  it.each(NAMES)('%s', (span, ...keys) => {
    expect(limitsMd, `the page uses \`${span}\``).toContain(`\`${span}\``);
    for (const key of keys) {
      const [suffix, inValue] = typeof key === 'string' ? [key, ''] : key;
      const hit = Object.entries(surface.entries).filter(
        ([k, v]) =>
          (k.endsWith(` ${suffix}`) || k.split(' ').pop() === suffix) && v.includes(inValue),
      );
      expect(hit.length, `${span}: the API surface has ${suffix}`).toBeGreaterThan(0);
    }
  });

  it('every code span on the page is a name above, a quoted text above or a literal with a reason', () => {
    const known = new Set<string>([
      ...NAMES.map((n) => n[0]),
      ...Object.keys(LITERALS),
      ...QUOTED.map((q) => q.text),
      MSG.id,
    ]);
    const spans = [...limitsMd.replace(/\]\([^)]*\)/g, ']').matchAll(/`([^`]+)`/g)].map(
      (m) => m[1] as string,
    );
    expect([...new Set(spans.filter((s) => !known.has(s)))]).toEqual([]);
    expect(existsSync(join(ROOT, 'bench', 'scale-results.json'))).toBe(true);
  });
});

describe('every limit constant in the packages is on the page or skipped for a stated reason', () => {
  function sources(dir: string): string[] {
    return readdirSync(join(ROOT, dir)).flatMap((name) => {
      const rel = `${dir}/${name}`;
      if (statSync(join(ROOT, rel)).isDirectory()) return sources(rel);
      return rel.endsWith('.ts') ? [rel] : [];
    });
  }
  const found = (): string[] =>
    readdirSync(join(ROOT, 'packages')).flatMap((pkg) => {
      if (!existsSync(join(ROOT, 'packages', pkg, 'src'))) return [];
      return sources(`packages/${pkg}/src`).flatMap((file) =>
        [
          ...readPath(file).matchAll(
            /^\s*(?:export )?(?:const|let) ((?:MAX|DEFAULT|MIN)_[A-Z0-9_]+)\b/gm,
          ),
        ].map((m) => `${file}::${m[1]}`),
      );
    });

  it('no constant is unreported, and none of the lists names a constant that is gone', () => {
    for (const [file, name] of MIRRORS.map((m) => [m[0], m[1]] as const))
      USED.add(`${file}::${name}`);
    for (const key of ['DEFAULT_RETRY_POLICY']) USED.add(`${C}/core/retry.ts::${key}`);
    const inCode = new Set(found());
    const reported = new Set([...USED, ...Object.keys(SKIPPED)]);
    const sharedNames = (key: string): string => key.split('::')[1] as string;
    const covered = (key: string): boolean =>
      reported.has(key) ||
      // An exported constant the rows import by name: any file's declaration of it is one row.
      [...USED].some(
        (u) => sharedNames(u) === sharedNames(key) && u.split('::')[0] === key.split('::')[0],
      );
    const imported = [
      'DEFAULT_BUDGET',
      'MAX_ROW_BYTES',
      'MAX_WRAPPED_DEKS',
      'MAX_WRAPPED_DEK_BYTES',
      'MAX_SERIALIZED_LOAD_BYTES',
      'MIN_EXPIRES_AT_MS',
      'DEFAULT_INTERSECT_CONCURRENCY',
      'MAX_SUMMARY_CARDINALITY',
      'MAX_TAIL_BYTES',
      'MAX_NAME_LENGTH',
      'MAX_RANGES_IN_FLIGHT',
      'DEFAULT_MAX_SCAN_SEGMENTS',
      'DEFAULT_RETIRE_LIMIT',
      'MIN_TOMBSTONE_GRACE_MS',
      'DEFAULT_LOOKBACK_BUCKETS',
      'MAX_LEASE_MS',
      'MAX_LEASES_PER_SEGMENT',
      'MAX_STORED_LEASES',
      'MAX_METADATA_BYTES',
      'MAX_METADATA_KEY_BYTES',
      'MAX_KEPT_GENERATIONS',
      'MAX_KNOWN_GENERATIONS',
      'MAX_STORED_KNOWN_GENERATIONS',
      'MAX_EXPR_DEPTH',
      'MAX_EXPR_NODES',
      'DEFAULT_CURRENT_GEN_TTL_MS',
      'DEFAULT_MAX_OPEN_SEGMENTS',
      'DEFAULT_MAX_OPEN_INDEX_BYTES',
      'DEFAULT_TAIL_BYTES',
      'DEFAULT_MAX_BITMAP_BYTES',
      'DEFAULT_MAX_INDEX_BYTES',
      'MAX_CHUNK_CARDINALITY',
      'MAX_EXT_BYTES',
      'DEFAULT_MAX_PAYLOAD_BYTES',
      'MAX_COALESCE_GAP_BYTES',
      'MAX_COALESCED_READ_BYTES',
    ];
    const unreported = [...inCode].filter((k) => !covered(k) && !imported.includes(sharedNames(k)));
    expect(unreported, 'a limit constant that is neither on the limits page nor skipped').toEqual(
      [],
    );
    const stale = Object.keys(SKIPPED).filter((k) => !inCode.has(k));
    expect(stale, 'a skipped constant that no longer exists').toEqual([]);
    for (const name of imported)
      expect(
        [...inCode].some((k) => sharedNames(k) === name),
        `${name} is declared`,
      ).toBe(true);
  });

  it('every skip has a reason', () => {
    for (const [key, why] of Object.entries(SKIPPED)) expect(why.length, key).toBeGreaterThan(20);
  });
});

describe('the playbook derives and quotes its figures', () => {
  const hand = handRun as RegExpExecArray;
  const fits = Math.floor(MAX_COALESCED_READ_BYTES / payload);

  it('the model agrees with the code before any claim relies on it', () => {
    expect(payload).toBe(8_208);
    expect(perChunk).toBeGreaterThan(ARRAY_MAX_CARDINALITY);
    expect(wide.perRange).toBe(fits);
    expect(wide.ranges).toBe(Math.ceil(CHUNK_COUNT / fits));
    expect(enc.perRange).toBe(Math.floor(MAX_COALESCED_READ_BYTES / sealed));
    expect(enc.ranges).toBe(wide.ranges);
    expect(dense.perRange).toBe(fits);
    expect(entryOf(perChunk)).toBe(10);
    expect(entryOf(denseCount)).toBe(11);
    expect(puts(2)).toBe(num(multipart?.[1]));
    expect(MAX_RANGES_IN_FLIGHT * MAX_COALESCED_READ_BYTES).toBe(32 * MIB);
    expect(widestRead).toBe(22_555_584);
    expect(largestLoad).toBe(14_450_718);
    expect(widestS3).toBe(3_899);
    expect(sweepEntries.map((e) => e.chunksPerSegment)).toContain(widestS3);
  });

  it('the evidence files the run ids name exist', () => {
    for (const path of [LARGE, INREGION, BATCH])
      expect(existsSync(join(ROOT, ...path.split('/')))).toBe(true);
  });

  it('the measured table and the paragraph under it', () => {
    const run = (path: string): string => path.split('/').pop()?.replace('.json', '') as string;
    playbook.row('Operands read and combined on S3', T(widestOperand.idsPerSegment, run(LARGE)));
    playbook.row(
      'A segment loaded with `store.load()` on S3',
      T(inRegion.workload.largeIdsPerSegment, run(INREGION)),
    );
    playbook.row('A load onto in-memory storage, from the load-input bench', T(largestLoad));
    playbook.row(
      'Segments in one store',
      T(
        fleet.n,
        scale.idsPerSegment,
        heaps[1] as number,
        heaps[0] as number,
        String(scale.fleets[0]?.rssPeakMiB),
        String(fleet.rssPeakMiB),
      ),
    );
    playbook.row(
      'A segment of 65,536 chunks, loaded locally',
      T(sparse.chunkCount, sparse.members, sparse.crbmBytes),
    );
    playbook.claim(
      'calls "the largest with published evidence"',
      T(widestOperand.idsPerSegment, widestOperand.chunksPerSegment),
    );
    playbook.claim(
      'in the calibration runs holds',
      T(widestS3, sharedAtWidest[sharedAtWidest.length - 1] as number, CHUNK_COUNT),
    );
    playbook.claim('segment can have. A 65,536-chunk', T(CHUNK_COUNT));
  });

  it('the headline and the id range', () => {
    playbook.claim('Segment millions of users with what is measured', T(U32_MAX));
    playbook.claim('before you build for it, or when you have more than', T(U32_MAX));
    playbook.claim('## More than', T(U32_MAX));
    playbook.claim('An id above', T(U32_MAX));
    playbook.claim('An id is past', T(BITS, U32_MAX));
    playbook.claim('The format holds up to', T(MAX_SUMMARY_CARDINALITY));
  });

  it('the object, its parts and its requests', () => {
    playbook.claim(
      'A segment is up to',
      T(CHUNK_COUNT, MAX_CHUNK_CARDINALITY, Math.log2(CHUNK_COUNT)),
    );
    playbook.claim(
      'over the whole 32-bit space put about',
      T(BITS, perChunk, ARRAY_MAX_CARDINALITY),
    );
    playbook.claim(
      'ids 0 .. ',
      T(0, U32_MAX, CHUNK_COUNT, 0, CHUNK_COUNT - 1, MAX_CHUNK_CARDINALITY),
    );
    playbook.claim('one .crbm object, ', T(SPREAD));
    playbook.claim(
      '[8 B preamble]',
      T(PREAMBLE_BYTES, CHUNK_COUNT, payload, entryOf(perChunk), FOOTER_BYTES),
    );
    playbook.claim(fmt(wide.payloads), T(PREAMBLE_BYTES, wide.payloads, wide.index, FOOTER_BYTES));
    playbook.claim('(513.6 MiB)', T(wide.object, (wide.object / MIB).toFixed(1)));
    playbook.claim(
      'A bitset payload is a 16-byte header',
      T(payload - CHUNK_COUNT / 8, CHUNK_COUNT / 8, payload),
    );
    playbook.claim('index entry is four varints', T(CRC32C_BYTES, wide.keyStep, wide.gap, payload));
    playbook.claim(
      'that is 1 + 1 + 2 + 2 + 4',
      T(
        perChunk,
        varintLength(1),
        varintLength(0),
        varintLength(payload),
        varintLength(perChunk),
        CRC32C_BYTES,
        entryOf(perChunk),
        PREAMBLE_BYTES,
        CHUNK_COUNT,
        payload,
        CHUNK_COUNT,
        entryOf(perChunk),
        FOOTER_BYTES,
      ),
    );
    playbook.claim(
      'bytes**. At the S3 driver',
      T(wide.object, PART / MIB, PART, (wide.object / PART).toFixed(1), parts),
    );
    playbook.claim('A multipart load of it makes', T(puts(parts), parts));
    playbook.claim(
      'following the measured pattern',
      T(num(multipart?.[2]), puts(2), num(multipart?.[2])),
    );
    playbook.claim("under the S3 driver's default ceiling", T(s3Default / GIB, AEAD_NONCE_BYTES));
    playbook.claim(
      'and a 16-byte tag',
      T(
        AEAD_TAG_BYTES,
        AEAD_NONCE_BYTES + AEAD_TAG_BYTES,
        sealed,
        enc.object,
        Math.ceil(enc.object / PART),
      ),
    );
  });

  it('the smaller id space, the load and the sorted load', () => {
    playbook.claim(
      'One billion ids in a dense space of',
      T(String(SPACE / SPREAD), String(SPACE / SPREAD)),
    );
    playbook.claim(
      'customers numbered from 0)',
      T(0, denseChunks, Math.round((SPREAD / SPACE) * 100), denseCount),
    );
    playbook.claim(
      'again. The object is',
      T(dense.object, (dense.object / MIB).toFixed(1), entryOf(denseCount), twoByteMax),
    );
    playbook.claim('Ids 0 to', T(0, SPREAD - 1));
    playbook.claim(
      'generation: 65,536 x',
      T(CHUNK_COUNT, CHUNK_COUNT / 8, (CHUNK_COUNT * (CHUNK_COUNT / 8)) / MIB, bulkFlush, bufferMB),
    );
    playbook.claim(
      'of upload buffering, about',
      T((2 * PART) / MIB, ((512 * MIB + bufferMB * 1_000_000 + 2 * PART) / GIB).toFixed(2)),
    );
    playbook.claim("the load holds one chunk and the writer's index", T(sortedMiB, sealedMiB));
    playbook.claim("backend's upload buffer comes on top", T((2 * PART) / MIB));
    playbook.claim('The 7 MiB comes from one hand run', T(sortedMiB, num(hand[1])));
    playbook.claim('which read 6.76 MiB', T(num(hand[2]), hand[3] as string));
  });

  it('the cold intersect', () => {
    playbook.claim('key is in both operands', T(CHUNK_COUNT, MAX_COALESCE_GAP_BYTES / KIB));
    playbook.claim(
      'into one range of at most',
      T(
        MAX_COALESCED_READ_BYTES / MIB,
        payload,
        fits,
        fits * payload,
        fits + 1,
        (fits + 1) * payload,
      ),
    );
    playbook.row('Per call', T(CHUNK_COUNT, String(SPACE / SPREAD), denseChunks));
    playbook.row('Ranges per operand', T(wide.ranges, dense.ranges));
    playbook.row(
      'GETs, each operand: pointer, tail and its ranges',
      T(getsOf(wide.ranges), getsOf(dense.ranges)),
    );
    playbook.row('Chunk bytes read', T(2 * wide.payloads, 2 * dense.payloads));
    playbook.row(
      'Memory held by the streams, at most',
      T(
        MAX_RANGES_IN_FLIGHT,
        MAX_COALESCED_READ_BYTES / MIB,
        (2 * MAX_RANGES_IN_FLIGHT * MAX_COALESCED_READ_BYTES) / MIB,
      ),
    );
    playbook.claim(
      'the row, so the same intersect makes',
      T(getsOf(enc.ranges, 1), sealed, enc.perRange, enc.ranges),
    );
    playbook.claim('chunk bytes read are', T(2 * enc.payloads));
    playbook.claim(
      'measured to read is',
      T(widestRead, widestOperand.idsPerSegment, Math.round((2 * wide.payloads) / widestRead)),
    );
    playbook.claim(
      'times that. A `materializeMany` call over',
      T(batch.workload.operands, batchRead),
    );
    playbook.claim(
      'reader holds is',
      T(
        RETAINED_BYTES_PER_INDEX_ENTRY,
        String((CHUNK_COUNT * RETAINED_BYTES_PER_INDEX_ENTRY) / MIB),
        CHUNK_COUNT,
      ),
    );
  });

  it('the settings table and the request rate', () => {
    playbook.row('Option', T(CHUNK_COUNT));
    playbook.row(
      '`cache.maxChunks`',
      T(
        cacheChunks,
        ((cacheChunks / CHUNK_COUNT) * 100).toFixed(1),
        CHUNK_COUNT,
        (CHUNK_COUNT * (CHUNK_COUNT / 8)) / MIB,
      ),
    );
    playbook.row(
      '`cache.readerMaxBytes`',
      T(
        DEFAULT_MAX_OPEN_INDEX_BYTES / MIB,
        String((CHUNK_COUNT * RETAINED_BYTES_PER_INDEX_ENTRY) / MIB),
      ),
    );
    playbook.row(
      '`readTimeoutMs`, on each storage driver',
      T(val(`${S3}/read-timeout.ts`, 'DEFAULT_READ_TIMEOUT_MS')),
    );
    playbook.row('`sorted: true`, on `store.load`', T(sortedMiB));
    playbook.row(
      '`budget.maxRequests`',
      T(DEFAULT_BUDGET.maxRequests, 2 * CHUNK_COUNT, CHUNK_COUNT, 2),
    );
    playbook.claim('[at least', T(getRate));
    playbook.claim(
      'cites it. One such intersect makes',
      T(getsOf(wide.ranges), (getRate / getsOf(wide.ranges)).toFixed(1)),
    );
    playbook.claim('reach that rate on one prefix', T(getRate, getsOf(wide.ranges)));
  });

  it('past 2^32 people', () => {
    playbook.claim('**1. Map to dense integers.**', T(2, BITS));
    playbook.claim('hand out from a counter from', T(firstId));
    playbook.claim('more distinct people than', T(2, BITS));
    playbook.claim('**2. Split the id space by range.**', T(2, BITS, 2, BITS));
    playbook.claim('**3. 64-bit ids.**', T(width64, ELEMENT_WIDTH_32));
    playbook.claim('any other width with', T(width64));
    expect(2 ** BITS).toBe(MAX_SUMMARY_CARDINALITY);
  });

  it('the list of what is not measured', () => {
    playbook.claim(
      'for a load, or above',
      T(inRegion.workload.largeIdsPerSegment, widestOperand.idsPerSegment),
    );
    playbook.claim('chunks on S3, and any combine', T(widestS3));
    playbook.claim('- A `count()` over a segment above', T(2, BITS - 1, 2, BITS));
  });
});

describe('the detector', () => {
  it('no number on either page is left unclaimed', () => {
    expect([...limits.unclaimed(), ...playbook.unclaimed()]).toEqual([]);
  });

  it('catches a changed digit in a row, a sentence and a figure, and a number nobody claimed', () => {
    const bump = (text: string, from: string, to: string): string => text.replace(from, to);
    const row = new Ledger(
      'mutant',
      scannedLines(bump(limitsMd, '| Largest id | 4,294,967,295', '| Largest id | 4,294,967,296')),
    );
    expect(() => row.row('Largest id', T(U32_MAX, MSG.id, BITS, width64))).toThrow();
    const prose = new Ledger(
      'mutant',
      scannedLines(bump(playbookMd, 'put about 15,259', 'put about 15,260')),
    );
    expect(() =>
      prose.claim(
        'over the whole 32-bit space put about',
        T(BITS, perChunk, ARRAY_MAX_CARDINALITY),
      ),
    ).toThrow();
    const figure = new Ledger(
      'mutant',
      scannedLines(bump(playbookMd, '= 538,574,960 B', '= 538,574,961 B')),
    );
    expect(() => figure.claim('(513.6 MiB)', T(wide.object, '513.6'))).toThrow();
    const extra = new Ledger(
      'mutant',
      scannedLines(`${limitsMd}\nA new sentence with 12,345 in it.\n`),
    );
    expect(extra.unclaimed().some((l) => l.includes('12,345'))).toBe(true);
  });

  it('does not trip on the look-alikes: product names, types, versions, list markers, code fences', () => {
    expect(
      tokensOf('Amazon S3 and the `S3Storage` class, a u16, 1.0, 1.x and a 503 Slow Down'),
    ).toEqual([]);
    expect(tokensOf('**3. 64-bit ids.**')).toEqual(['64']);
    expect(
      tokensOf('a link [here](../format.md#5-the-index)  and [AWS](https://x.test/a1)'),
    ).toEqual([]);
    expect(tokensOf('a run `2026-11-03-fbbb8` on 2026-11-18')).toEqual([
      '2026-11-03-fbbb8',
      '2026-11-18',
    ]);
    const lines = scannedLines(
      'a 1\n```ts\nlet x = 2;\n```\n<!-- not-run: figure -->\n```text\nfig 3\n```\n<!-- output -->\n```text\nout 4\n```\n',
    );
    expect(lines.map((l) => l.text).filter((t) => /\d/.test(t))).toEqual(['a 1', 'fig 3']);
    expect(ALLOWED.every((a) => a.reason.length > 20)).toBe(true);
  });
});
