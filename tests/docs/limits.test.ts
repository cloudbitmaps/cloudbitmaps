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
/** A figure with its unit as a page writes it: `8 MiB`, `4-byte`, `83%`. The detector reads the unit as part of the figure. */
const u = (n: number | string, unit: string): string =>
  `${typeof n === 'number' ? fmt(n) : n}${unit === '%' || unit.startsWith('-') ? '' : ' '}${unit}`;
const WORD: Readonly<Record<number, string>> = {
  2: 'two',
  3: 'three',
  4: 'four',
  5: 'five',
  8: 'eight',
  10: 'ten',
};
const ORD = ['zeroth', 'first', 'second', 'third', 'fourth', 'fifth'] as const;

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

/**
 * How many committed runs measured each size the playbook's table says more than one run measured: the large suite's
 * in-region runs that read operands of the widest size, and the default suite's in-region runs that loaded segments of
 * the in-region run's large size.
 */
const evidenceRuns = (
  dir: string,
): { partial: boolean; network: { client: string }; workload: unknown }[] =>
  readdirSync(join(ROOT, ...dir.split('/')))
    .filter((f) => /^\d{4}-\d{2}-\d{2}-[0-9a-f]+\.json$/.test(f))
    .map((f) => JSON.parse(readPath(`${dir}/${f}`)) as ReturnType<typeof evidenceRuns>[number]);
const inRegionFinished = (dir: string) =>
  evidenceRuns(dir).filter((r) => !r.partial && r.network.client === 'in-region');
const largeOperandRuns = inRegionFinished('bench/calibration/large').filter((r) =>
  (r.workload as { sizes: { idsPerSegment: number }[] }).sizes.some(
    (x) => x.idsPerSegment === widestOperand.idsPerSegment,
  ),
).length;
const largeLoadRuns = inRegionFinished('bench/calibration').filter(
  (r) =>
    (r.workload as { largeIdsPerSegment?: number }).largeIdsPerSegment ===
    inRegion.workload.largeIdsPerSegment,
).length;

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
/** Operands of the combines the large-operand run timed: the byte sizes it records for each operand. */
const widestOperands = (
  large.workload.sizes[large.workload.sizes.length - 1] as unknown as { operandBytes: number[] }
).operandBytes.length;
/** The model's intersect takes two operands, which is what an intersect of two segments is. */
const OPERANDS = 2;
const batchRead = maxOf(JSON.parse(readPath(BATCH)), 'rangeBytes');

/** The operand counts the multi-operand suite's latest run intersected: the widest combine measured on S3. */
const MULTI_DIR = 'bench/calibration/multi';
const multiRun = readdirSync(join(ROOT, 'bench', 'calibration', 'multi'))
  .filter((f) => /^\d{4}-\d{2}-\d{2}-[0-9a-f]+\.json$/.test(f))
  .map(
    (f) =>
      JSON.parse(readPath(`${MULTI_DIR}/${f}`)) as {
        startedAt: string;
        phases: { multiIntersect: { shapes: { k: number }[] } };
      },
  )
  .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  .pop() as { phases: { multiIntersect: { shapes: { k: number }[] } } };
const multiOperands = multiRun.phases.multiIntersect.shapes.map((s) => s.k);
const widestMulti = Math.max(...multiOperands);
const narrowestMulti = Math.min(...multiOperands);

const benchmarks = read('docs', 'benchmarks.md');
const loadingMd = read('docs', 'guide', 'loading.md');
const sizingMd = read('docs', 'guide', 'sizing.md');
const num = (s: string | undefined): number => Number((s ?? 'NaN').replace(/,/g, ''));
// The next seven figures are read from the prose of other pages (loading.md, benchmarks.md, sizing.md), because no
// committed bench file records them: the pages are held to each other here, not to code or to a run. `firstId` is the
// exception, read from the error text the code throws.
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

// The playbook's scenario inputs, chosen by the page and held to nothing: a billion ids spread over the whole id space,
// and a billion ids in a dense space of 1.2 billion.
const SPREAD = 1_000_000_000;
const SPACE = 1_200_000_000;
const PART = val(`${S3}/storage.ts`, 'S3_PART_BYTES');
/**
 * What the S3 writer holds while it uploads: it copies each write into `pending` until a part is full, then joins them
 * into one body to send, so a flush holds a part twice (the copies and the joined body). The three source lines checked
 * below are that behaviour; the factor is the number of those copies.
 */
const UPLOAD_COPIES = 2;
const s3Writer = readPath(`${S3}/storage.ts`);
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
/** One chunk of 65,536 consecutive ids once run-optimised: the payload a contiguous range stores for each chunk. */
const runPayload = ((): number => {
  const ids: number[] = [];
  for (let i = 0; i < CHUNK_COUNT; i += 1) ids.push(i);
  const bitmap = new RoaringBitmap(ids);
  bitmap.runOptimize();
  return bitmap.serialize().length;
})();
const runChunks = Math.ceil(SPREAD / CHUNK_COUNT);
const runObject =
  PREAMBLE_BYTES +
  runChunks * runPayload +
  runChunks *
    (varintLength(1) +
      varintLength(0) +
      varintLength(runPayload) +
      varintLength(CHUNK_COUNT) +
      CRC32C_BYTES) +
  FOOTER_BYTES;
const denseChunks = Math.ceil(SPACE / CHUNK_COUNT);
const denseCount = Math.round(SPREAD / denseChunks / 100) * 100;
const dense = layout(denseChunks, payload, entryOf(denseCount));
/** The range read an encrypted object's index costs each operand, because its tail read is not sized from the row. */
const EXTRA_READ = 1;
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
  readRaced: msg(
    `${C}/drivers/_shared/object-registry.ts`,
    'registry read: <store> object "<key>" was overwritten on every one of ',
    val(`${C}/drivers/_shared/object-registry.ts`, 'MAX_READ_ATTEMPTS'),
    ' attempts — retry',
  ),
  shredContention: msg(`${C}/core/erasure.ts`, '<op>: contention shredding "NAME" — retry'),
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
  ['Largest id', T(U32_MAX, MSG.id, u(BITS, '-bit'), u(width64, '-bit'))],
  ['Chunks per segment', T(CHUNK_COUNT, CHUNK_COUNT - 1)],
  ['Ids per chunk', T(MAX_CHUNK_CARDINALITY, MSG.cardinality)],
  ['Members in a segment', T(MAX_SUMMARY_CARDINALITY)],
  [
    'Bytes of one chunk payload',
    T(
      DEFAULT_MAX_BITMAP_BYTES,
      MSG.payload,
      u(DEFAULT_MAX_PAYLOAD_BYTES - DEFAULT_MAX_BITMAP_BYTES, 'bytes'),
      DEFAULT_MAX_PAYLOAD_BYTES,
      u(payload, 'bytes'),
    ),
  ],
  [
    'Bytes of one bitset chunk payload',
    T(
      payload,
      u(CHUNK_COUNT, 'ids'),
      u(payload - CHUNK_COUNT / 8, '-byte'),
      u(CHUNK_COUNT / 8, 'bytes'),
    ),
  ],
  ['Bytes of the index region', T(DEFAULT_MAX_INDEX_BYTES, MSG.index)],
  ['Bytes of the extension block', T(MAX_EXT_BYTES, MSG.ext)],
  ['Bytes of the largest tail read', T(MAX_TAIL_BYTES)],
  ['Bytes a cold open first reads at the end of an object', T(DEFAULT_TAIL_BYTES)],
  [
    'Bytes a reader keeps for each index entry',
    T(
      RETAINED_BYTES_PER_INDEX_ENTRY,
      u(String((CHUNK_COUNT * RETAINED_BYTES_PER_INDEX_ENTRY) / MIB), 'MiB'),
    ),
  ],
  ['Bytes between two chunks that one range request may span', T(MAX_COALESCE_GAP_BYTES)],
  ['Bytes of one range request that joins chunks', T(MAX_COALESCED_READ_BYTES)],
  [
    'Range requests held ahead of a read, for each operand',
    T(MAX_RANGES_IN_FLIGHT, MAX_RANGES_IN_FLIGHT),
  ],
  ['Concurrency of a combine', T(DEFAULT_INTERSECT_CONCURRENCY)],
  ['Bytes of a `{ serialized }` load', T(MAX_SERIALIZED_LOAD_BYTES, MSG.serialized)],
  ['Ids an unsorted load buffers', T(bulkFlush, u(bufferMB, 'MB'))],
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
  [
    'Attempts a storage read makes in all, the first included',
    T(DEFAULT_RETRY_POLICY.maxAttempts, ORD[DEFAULT_RETRY_POLICY.maxAttempts] as string),
  ],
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
      u(heaps[0] as number, 'MiB'),
      String(scale.fleets[0]?.rssPeakMiB),
      u(String(fleet.rssPeakMiB), 'MiB'),
      u(fleet.discoveryMs.toLocaleString('en-US', { minimumFractionDigits: 1 }), 'ms'),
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
  [
    'Attempts a registry read makes when the row is overwritten under it each time',
    T(val(`${C}/drivers/_shared/object-registry.ts`, 'MAX_READ_ATTEMPTS'), MSG.readRaced),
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
  [
    'Attempts an erasure makes to shred a row that other writers keep changing',
    T(val(`${C}/core/erasure.ts`, 'MAX_CAS_ATTEMPTS'), MSG.shredContention),
  ],
  ['Segments one `retireExpired` call retires', T(DEFAULT_RETIRE_LIMIT)],
  ['Days of due buckets a sweep looks back', T(DEFAULT_LOOKBACK_BUCKETS, 0, lookbackMax)],
  ['Milliseconds a retired row waits before it is purged', T(graceDefault, MIN_TOMBSTONE_GRACE_MS)],
  [
    'Characters of a namespace or segment name, once encoded for a storage key',
    T(MAX_NAME_LENGTH, MSG.nameRaw, u(MAX_NAME_LENGTH, 'characters'), MSG.nameEncoded),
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
  ['S3: bytes of one object, by default', T(s3Default, u(s3ObjectMax / TIB, 'TiB'))],
  ['S3: bytes of one object, at most', T(s3ObjectMax, MSG.s3Object)],
  [
    'S3: sockets of a client the store builds, by default',
    T(val(`${S3}/backend.ts`, 'DEFAULT_MAX_SOCKETS')),
  ],
  ['S3: GET requests a second for each partitioned prefix', T(getRate)],
  ['GCS: bytes of one object, by default', T(gcsObjectMax, u(gcsObjectMax / TIB, 'TiB'))],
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
  [`${C}/core/preflight.ts::MAX_MESSAGE_CHARS`]:
    'the length of a preflight diagnostic, which truncates text and refuses nothing',
  [`${C}/core/preflight.ts::MAX_LEFTOVERS_NAMED`]:
    'how many leftovers a preflight diagnostic names',
  [`${C}/core/preflight.ts::MAX_LIFECYCLE_DETAIL_CHARS`]:
    'the length of a lifecycle detail in a preflight diagnostic',
  [`${C}/core/seal-context.ts::MAX_NAME_BYTES`]:
    'the field width of a name inside the sealing context, far above the 256-character name cap that refuses first',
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
    'the same figure as the largest chunk key: the largest low half of an id inside one chunk',
  [`${RO}/testing/fuzz-bitmap-ops.ts::MAX_OPS`]:
    'the length of a generated test program, not a library limit',
};

// ---- the tests -----------------------------------------------------------------------------------------------------

describe('the limits page holds every figure to the code', () => {
  it('the prose above the tables', () => {
    limits.claim(
      'extension block of',
      T(
        u(MAX_EXT_BYTES / KIB, 'KiB'),
        u(DEFAULT_MAX_INDEX_BYTES / MIB, 'MiB'),
        u(DEFAULT_MAX_BITMAP_BYTES / MIB, 'MiB'),
        u(MAX_ROW_BYTES / MIB, 'MiB'),
        u(MAX_WRAPPED_DEK_BYTES / KIB, 'KiB'),
      ),
    );
    limits.claim(
      'at most 8 wrapped keys',
      T(
        MAX_WRAPPED_DEKS,
        u(val(`${C}/drivers/_shared/registry.ts`, 'MAX_GOVERNANCE_BYTES') / KIB, 'Ki'),
        u(MAX_METADATA_BYTES / KIB, 'KiB'),
      ),
    );
    limits.claim(
      'bytes), and writes a ledger',
      T(
        u(MAX_TAIL_BYTES, 'bytes'),
        u(MAX_KNOWN_GENERATIONS, 'entries'),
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
      'WriteConflictError',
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
    // Constants the rows import by name, keyed by the file that declares them: a same-named constant elsewhere is not covered.
    const imported = new Set([
      `${C}/core/budget.ts::DEFAULT_BUDGET`,
      `${C}/drivers/_shared/object-registry.ts::MAX_ROW_BYTES`,
      `${C}/core/crypto.ts::MAX_WRAPPED_DEKS`,
      `${C}/core/crypto.ts::MAX_WRAPPED_DEK_BYTES`,
      `${C}/core/load-input.ts::MAX_SERIALIZED_LOAD_BYTES`,
      `${C}/core/retention.ts::MIN_EXPIRES_AT_MS`,
      `${C}/core/engine.ts::DEFAULT_INTERSECT_CONCURRENCY`,
      `${C}/core/summary.ts::MAX_SUMMARY_CARDINALITY`,
      `${C}/core/summary.ts::MAX_TAIL_BYTES`,
      `${C}/core/validate.ts::MAX_NAME_LENGTH`,
      `${C}/core/crbm/plan-reads.ts::MAX_RANGES_IN_FLIGHT`,
      `${C}/core/registry-scan.ts::DEFAULT_MAX_SCAN_SEGMENTS`,
      `${C}/core/retention-sweep.ts::DEFAULT_RETIRE_LIMIT`,
      `${C}/core/retention-sweep.ts::MIN_TOMBSTONE_GRACE_MS`,
      `${C}/core/retention-sweep.ts::DEFAULT_LOOKBACK_BUCKETS`,
      `${C}/core/leases.ts::MAX_LEASE_MS`,
      `${C}/core/leases.ts::MAX_LEASES_PER_SEGMENT`,
      `${C}/core/leases.ts::MAX_STORED_LEASES`,
      `${C}/core/metadata.ts::MAX_METADATA_BYTES`,
      `${C}/core/metadata.ts::MAX_METADATA_KEY_BYTES`,
      `${C}/core/known-generations.ts::MAX_KEPT_GENERATIONS`,
      `${C}/core/known-generations.ts::MAX_KNOWN_GENERATIONS`,
      `${C}/core/known-generations.ts::MAX_STORED_KNOWN_GENERATIONS`,
      `${C}/core/combine-expr.ts::MAX_EXPR_DEPTH`,
      `${C}/core/combine-expr.ts::MAX_EXPR_NODES`,
      `${C}/core/reader-defaults.ts::DEFAULT_CURRENT_GEN_TTL_MS`,
      `${C}/core/reader-defaults.ts::DEFAULT_MAX_OPEN_SEGMENTS`,
      `${C}/core/reader-defaults.ts::DEFAULT_MAX_OPEN_INDEX_BYTES`,
      `${C}/core/crbm/format.ts::DEFAULT_TAIL_BYTES`,
      `${C}/core/crbm/format.ts::DEFAULT_MAX_BITMAP_BYTES`,
      `${C}/core/crbm/format.ts::DEFAULT_MAX_INDEX_BYTES`,
      `${C}/core/crbm/format.ts::MAX_CHUNK_CARDINALITY`,
      `${C}/core/crbm/format.ts::MAX_EXT_BYTES`,
      `${C}/core/crbm/format.ts::DEFAULT_MAX_PAYLOAD_BYTES`,
      `${C}/core/crbm/plan-reads.ts::MAX_COALESCE_GAP_BYTES`,
      `${C}/core/crbm/plan-reads.ts::MAX_COALESCED_READ_BYTES`,
    ]);
    const covered = (key: string): boolean => reported.has(key) || imported.has(key);
    const unreported = [...inCode].filter((k) => !covered(k));
    expect(unreported, 'a limit constant that is neither on the limits page nor skipped').toEqual(
      [],
    );
    const stale = Object.keys(SKIPPED).filter((k) => !inCode.has(k));
    expect(stale, 'a skipped constant that no longer exists').toEqual([]);
    expect(
      [...imported].filter((k) => !inCode.has(k)),
      'an imported constant that no longer exists at that file',
    ).toEqual([]);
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
    expect(SPREAD).toBe(1_000_000_000);
    for (const line of [
      'this.pending.push(new Uint8Array(bytes));',
      'if (this.pendingLen >= this.partBytes) await this.flushPart();',
      'const body = concatBytes(this.pending);',
    ])
      expect(s3Writer, `the S3 writer still reads "${line}"`).toContain(line);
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
    playbook.row(
      'Operands read and combined on S3',
      T(u(widestOperand.idsPerSegment, 'ids'), run(LARGE)),
    );
    playbook.row(
      'A segment loaded with `store.load()` on S3',
      T(u(inRegion.workload.largeIdsPerSegment, 'ids'), run(INREGION)),
    );
    playbook.row(
      'A load onto in-memory storage, from the load-input bench',
      T(u(largestLoad, 'ids')),
    );
    playbook.row(
      'Segments in one store',
      T(
        fleet.n,
        u(scale.idsPerSegment, 'ids'),
        heaps[1] as number,
        u(heaps[0] as number, 'MiB'),
        String(scale.fleets[0]?.rssPeakMiB),
        u(String(fleet.rssPeakMiB), 'MiB'),
      ),
    );
    playbook.row(
      'A segment of 65,536 chunks, loaded locally',
      T(u(sparse.chunkCount, 'chunks'), u(sparse.members, 'ids'), u(sparse.crbmBytes, '-byte')),
    );
    playbook.claim(
      'The table below holds the largest figures that more than one run measured',
      T(
        u(widestOperand.idsPerSegment, 'ids'),
        WORD[largeOperandRuns] as string,
        u(inRegion.workload.largeIdsPerSegment, 'ids'),
        WORD[largeLoadRuns] as string,
      ),
    );
    playbook.claim(
      'the largest measured in more than one run',
      T(u(widestOperand.idsPerSegment, '-id'), u(widestOperand.chunksPerSegment, 'chunks')),
    );
    playbook.claim(
      'in the runs the table rests on',
      T(widestS3, sharedAtWidest[sharedAtWidest.length - 1] as number, CHUNK_COUNT),
    );
    playbook.claim('A 65,536-chunk object', T(u(CHUNK_COUNT, '-chunk')));
    playbook.claim(
      'A segment of ten million ids',
      T(
        `${WORD[widestOperand.idsPerSegment / 1_000_000]} million`,
        WORD[largeOperandRuns] as string,
        WORD[largeLoadRuns] as string,
      ),
    );
    // the counts are of in-region runs: the page says so beside each, and the roadmap's row does too
    const page = flat(readPath('docs/playbooks/segmenting-at-scale.md'));
    const roadmap = flat(readPath('docs/ROADMAP.md'));
    for (const [n, what] of [
      [largeOperandRuns, 'read and combined on S3 in'],
      [largeLoadRuns, 'loaded on S3 in'],
    ] as const) {
      expect(page, what).toContain(`${what} ${WORD[n]} in-region runs`);
    }
    expect(roadmap).toContain(`(${WORD[largeOperandRuns]} in-region runs, the latest`);
    expect(roadmap).toContain(`did not read (${WORD[largeLoadRuns]} in-region runs)`);
    // the counts the page states are the runs the evidence holds, and each is more than one
    expect(largeOperandRuns).toBeGreaterThan(1);
    expect(largeLoadRuns).toBeGreaterThan(1);
  });

  it('the headline and the id range', () => {
    playbook.claim(
      'Segment millions of users with what is measured',
      T('one billion', u(U32_MAX, 'people')),
    );
    playbook.claim('before you build for it', T(u(U32_MAX, 'people')));
    playbook.claim('## One billion ids per segment', T('one billion'));
    playbook.claim('## More than', T(u(U32_MAX, 'people')));
    playbook.claim('An id above', T(U32_MAX));
    playbook.claim('An id is past', T(u(BITS, '-bit'), U32_MAX));
    playbook.claim('The format holds up to', T(u(MAX_SUMMARY_CARDINALITY, 'ids')));
  });

  it('the object, its parts and its requests', () => {
    playbook.claim(
      'A segment is up to',
      T(
        u(CHUNK_COUNT, 'chunks'),
        u(MAX_CHUNK_CARDINALITY, 'ids'),
        u(Math.log2(CHUNK_COUNT), 'bits'),
        'one billion',
        u(BITS, '-bit'),
        u(perChunk, 'ids'),
        ARRAY_MAX_CARDINALITY,
      ),
    );
    playbook.claim(
      'ids 0 .. ',
      T(0, U32_MAX, u(CHUNK_COUNT, 'chunks'), 0, CHUNK_COUNT - 1, u(MAX_CHUNK_CARDINALITY, 'ids')),
    );
    playbook.claim('one .crbm object, ', T(u(SPREAD, 'ids')));
    playbook.claim(
      '[8 B preamble]',
      T(
        u(PREAMBLE_BYTES, 'B'),
        u(CHUNK_COUNT, 'chunk'),
        u(payload, 'B'),
        u(entryOf(perChunk), 'B'),
        u(FOOTER_BYTES, 'B'),
      ),
    );
    playbook.claim(fmt(wide.payloads), T(PREAMBLE_BYTES, wide.payloads, wide.index, FOOTER_BYTES));
    playbook.claim('(513.6 MiB)', T(u(wide.object, 'B'), u((wide.object / MIB).toFixed(1), 'MiB')));
    const object = '**The object (derived from the format, cleartext).**';
    playbook.claim(
      object,
      T(
        u(payload - CHUNK_COUNT / 8, '-byte'),
        u(CHUNK_COUNT / 8, 'bytes'),
        u(payload, 'bytes'),
        u(WORD[4] as string, 'varints'),
        u(CRC32C_BYTES, '-byte'),
        wide.keyStep,
        wide.gap,
        payload,
        perChunk,
        varintLength(1),
        varintLength(0),
        varintLength(payload),
        varintLength(perChunk),
        CRC32C_BYTES,
        u(entryOf(perChunk), 'bytes'),
        PREAMBLE_BYTES,
        CHUNK_COUNT,
        payload,
        CHUNK_COUNT,
        entryOf(perChunk),
        FOOTER_BYTES,
        u(wide.object, 'bytes'),
        u(PART / MIB, 'MiB'),
        u(PART, 'bytes'),
        u((wide.object / PART).toFixed(1), 'parts'),
        u(parts, 'parts'),
        u(puts(parts), 'PUT-class'),
        u(parts, 'parts'),
        u(num(multipart?.[2]), 'GETs'),
        u(puts(2), 'PUT-class'),
        u(num(multipart?.[2]), 'GET'),
        u(WORD[2] as string, 'parts'),
        u(s3Default / GIB, 'GiB'),
        u(AEAD_NONCE_BYTES, '-byte'),
        u(AEAD_TAG_BYTES, '-byte'),
        u(AEAD_NONCE_BYTES + AEAD_TAG_BYTES, 'bytes'),
        u(sealed, 'bytes'),
        u(enc.object, 'bytes'),
        u(Math.ceil(enc.object / PART), 'parts'),
      ),
    );
  });

  it('the smaller id space, the load and the sorted load', () => {
    const billions = u(String(SPACE / SPREAD), 'billion');
    playbook.claim(
      '**The same count in a smaller id space (derived).**',
      T(
        'one billion',
        billions,
        billions,
        0,
        u(denseChunks, 'chunks'),
        u(Math.round((SPREAD / SPACE) * 100), '%'),
        u(denseCount, 'ids'),
        u(dense.object, 'bytes'),
        u((dense.object / MIB).toFixed(1), 'MiB'),
        u(entryOf(denseCount), '-byte'),
        twoByteMax,
        u(WORD[varintLength(denseCount)] as string, 'bytes'),
      ),
    );
    playbook.claim(
      '**A contiguous range is the cheap case (derived).**',
      T(0, SPREAD - 1, u((runObject / MIB).toFixed(2), 'MiB')),
    );
    playbook.claim(
      '**What a load holds.**',
      T(
        CHUNK_COUNT,
        u(CHUNK_COUNT / 8, 'bytes'),
        u((CHUNK_COUNT * (CHUNK_COUNT / 8)) / MIB, 'MiB'),
        u(bulkFlush, 'ids'),
        u(bufferMB, 'MB'),
        u((UPLOAD_COPIES * PART) / MIB, 'MiB'),
        u(((512 * MIB + bufferMB * 1_000_000 + UPLOAD_COPIES * PART) / GIB).toFixed(2), 'GiB'),
        u(sortedMiB, 'MiB'),
        u(sealedMiB, 'MiB'),
        u((UPLOAD_COPIES * PART) / MIB, 'MiB'),
        u(sortedMiB, 'MiB'),
        u(num(hand[1]), 'chunks'),
        u(num(hand[2]), 'ids'),
        u(hand[3] as string, 'MiB'),
        'one billion',
      ),
    );
  });

  it('the cold intersect', () => {
    playbook.claim(
      '**A cold intersect of two wide billion-id segments',
      T(
        WORD[OPERANDS] as string,
        u(CHUNK_COUNT, 'chunks'),
        u(MAX_COALESCE_GAP_BYTES / KIB, 'KiB'),
        u(MAX_COALESCED_READ_BYTES / MIB, 'MiB'),
        u(payload, '-byte'),
        fits,
        u(fits * payload, 'bytes'),
        fits + 1,
        (fits + 1) * payload,
      ),
    );
    playbook.row(
      'Per call',
      T(
        WORD[OPERANDS] as string,
        u(CHUNK_COUNT, 'chunks'),
        WORD[OPERANDS] as string,
        u(String(SPACE / SPREAD), 'billion'),
        u(denseChunks, 'chunks'),
      ),
    );
    playbook.row('Ranges per operand', T(wide.ranges, dense.ranges));
    playbook.row(
      'GETs, each operand: pointer, tail and its ranges',
      T(
        getsOf(wide.ranges),
        WORD[OPERANDS] as string,
        getsOf(dense.ranges),
        WORD[OPERANDS] as string,
      ),
    );
    playbook.row('Chunk bytes read', T(OPERANDS * wide.payloads, OPERANDS * dense.payloads));
    playbook.row(
      'Memory held by the streams, at most',
      T(
        u(MAX_RANGES_IN_FLIGHT, 'ranges'),
        u(MAX_COALESCED_READ_BYTES / MIB, 'MiB'),
        u((OPERANDS * MAX_RANGES_IN_FLIGHT * MAX_COALESCED_READ_BYTES) / MIB, 'MiB'),
        WORD[OPERANDS] as string,
      ),
    );
    playbook.claim(
      'An encrypted segment reads its index',
      T(
        EXTRA_READ,
        u(getsOf(enc.ranges, EXTRA_READ), 'GETs'),
        u(sealed, 'bytes'),
        enc.perRange,
        u(enc.ranges, 'ranges'),
        OPERANDS * enc.payloads,
      ),
    );
    playbook.claim(
      'All of it is **derived**',
      T(
        u(widestRead, 'bytes'),
        WORD[widestOperands] as string,
        u(widestOperand.idsPerSegment, '-id'),
        u(Math.round((OPERANDS * wide.payloads) / widestRead), 'times'),
        u(batch.workload.operands, 'operands'),
        u(batchRead, 'bytes'),
        u(RETAINED_BYTES_PER_INDEX_ENTRY, 'bytes'),
        u(String((CHUNK_COUNT * RETAINED_BYTES_PER_INDEX_ENTRY) / MIB), 'MiB'),
        u(CHUNK_COUNT, 'chunks'),
      ),
    );
  });

  it('the settings table and the request rate', () => {
    playbook.row('Option', T(u(CHUNK_COUNT, 'chunks')));
    playbook.row(
      '`cache.maxChunks`',
      T(
        cacheChunks,
        u(((cacheChunks / CHUNK_COUNT) * 100).toFixed(1), '%'),
        CHUNK_COUNT,
        u((CHUNK_COUNT * (CHUNK_COUNT / 8)) / MIB, 'MiB'),
      ),
    );
    playbook.row(
      '`cache.readerMaxBytes`',
      T(
        u(DEFAULT_MAX_OPEN_INDEX_BYTES / MIB, 'MiB'),
        u(String((CHUNK_COUNT * RETAINED_BYTES_PER_INDEX_ENTRY) / MIB), 'MiB'),
      ),
    );
    playbook.row(
      '`readTimeoutMs`, on each storage driver',
      T(val(`${S3}/read-timeout.ts`, 'DEFAULT_READ_TIMEOUT_MS')),
    );
    playbook.row('`sorted: true`, on `store.load`', T(u(sortedMiB, 'MiB')));
    playbook.row(
      '`budget.maxRequests`',
      T(
        DEFAULT_BUDGET.maxRequests,
        u(WORD[OPERANDS] as string, 'operands'),
        u(OPERANDS * CHUNK_COUNT, 'chunk'),
        u(CHUNK_COUNT, 'keys'),
        OPERANDS,
      ),
    );
    playbook.claim('[at least', T(u(getRate, 'GET')));
    playbook.claim(
      'One such intersect makes',
      T(
        u(getsOf(wide.ranges), 'GETs'),
        (getRate / getsOf(wide.ranges)).toFixed(1),
        getRate,
        getsOf(wide.ranges),
      ),
    );
  });

  it('past 2^32 people', () => {
    playbook.claim(
      'There are three ways past the limit',
      T(u(WORD[(playbookMd.match(/^\*\*\d+\. /gm) ?? []).length] as string, 'ways')),
    );
    playbook.claim('**1. Map to dense integers.**', T(2, BITS));
    playbook.claim('hand out from a counter from', T(firstId));
    playbook.claim('more distinct people than', T(2, BITS));
    playbook.claim('**2. Split the id space by range.**', T(2, u(BITS, 'ids'), 2, BITS));
    playbook.claim(
      '**3. 64-bit ids.**',
      T(u(width64, '-bit'), ELEMENT_WIDTH_32, u(width64, '-bit')),
    );
    expect(2 ** BITS).toBe(MAX_SUMMARY_CARDINALITY);
  });

  it('the list of what is not measured', () => {
    playbook.claim(
      'for a load, or above',
      T(u(inRegion.workload.largeIdsPerSegment, 'ids'), u(widestOperand.idsPerSegment, 'ids')),
    );
    // "more than ten operands": the widest combine measured is the multi suite's widest shape, and the benchmarks
    // page states the range the suite measured ("three to ten operands"), so both ends are held to that evidence.
    playbook.claim(
      'chunks on S3 in more than one run',
      T(
        u(widestS3, 'chunks'),
        u(CHUNK_COUNT, 'chunks'),
        u(WORD[widestMulti] as string, 'operands'),
      ),
    );
    expect(read('docs', 'benchmarks.md').replace(/\s+/g, ' ')).toContain(
      `over ${WORD[narrowestMulti]} to ${WORD[widestMulti]} operands are [measured]`,
    );
    playbook.claim('an intersect at one billion ids', T('one billion'));
    playbook.claim('- A `count()` over a segment above', T(2, u(BITS - 1, 'ids'), 2, BITS));
  });
});

describe('the detector', () => {
  const claimOnce = (page: string, anchor: string, expected: string[]): void =>
    new Ledger('mutant', scannedLines(page)).claim(anchor, expected);
  const rowOnce = (page: string, label: string, expected: string[]): void =>
    new Ledger('mutant', scannedLines(page)).row(label, expected);

  it('no number on either page is left unclaimed', () => {
    expect([...limits.unclaimed(), ...playbook.unclaimed()]).toEqual([]);
  });

  it('catches a changed digit in a row, a sentence and a figure, and a number nobody claimed', () => {
    const bump = (text: string, from: string, to: string): string => text.replace(from, to);
    expect(() =>
      rowOnce(
        bump(limitsMd, '4,294,967,295', '4,294,967,296'),
        'Largest id',
        T(U32_MAX, MSG.id, u(BITS, '-bit'), u(width64, '-bit')),
      ),
    ).toThrow();
    expect(() =>
      claimOnce(
        bump(playbookMd, '15,259', '15,260'),
        'A segment is up to',
        T(
          u(CHUNK_COUNT, 'chunks'),
          u(MAX_CHUNK_CARDINALITY, 'ids'),
          u(Math.log2(CHUNK_COUNT), 'bits'),
          'one billion',
          u(BITS, '-bit'),
          u(perChunk, 'ids'),
          ARRAY_MAX_CARDINALITY,
        ),
      ),
    ).toThrow();
    const extra = new Ledger(
      'mutant',
      scannedLines(`${limitsMd}\nA new sentence with 12,345 in it.\n`),
    );
    expect(extra.unclaimed().some((l) => l.includes('12,345'))).toBe(true);
  });

  it('holds the unit of a figure, in a row and in a sentence', () => {
    const row = ['| Bytes of generation x | 1,024 | an `N` of 1024B. |'];
    expect(tokensOf(row[0] as string)).toEqual(['1,024', '1024 B']);
    expect(tokensOf('a 1024B cap')).not.toEqual(tokensOf('a 1024KB cap'));
    expect(tokensOf('holds 28 bytes over')).toEqual(['28 bytes']);
    expect(tokensOf('holds 28 KiB over')).not.toEqual(tokensOf('holds 28 bytes over'));
    expect(tokensOf('about 83% and 4-byte and 21,825.6 ms')).toEqual([
      '83%',
      '4-byte',
      '21,825.6 ms',
    ]);
    expect(tokensOf('about 21,825.6 s of it')).toEqual(['21,825.6']);
    expect(() =>
      rowOnce(
        limitsMd.replace('1.25 MiB', '1.25 GiB'),
        'Bytes a reader keeps for each index entry',
        T(
          RETAINED_BYTES_PER_INDEX_ENTRY,
          u(String((CHUNK_COUNT * RETAINED_BYTES_PER_INDEX_ENTRY) / MIB), 'MiB'),
        ),
      ),
    ).toThrow();
  });

  it('reads figures written out in words', () => {
    expect(
      tokensOf('The fourth failure, ten operands, a few million, one billion ids, Two wide'),
    ).toEqual(['fourth', 'ten operands', 'one billion', 'two']);
    expect(tokensOf('three bytes and a second request')).toEqual(['three bytes', 'second']);
    expect(tokensOf('only one and a few')).toEqual([]);
    expect(tokensOf('takes three bytes')).not.toEqual(tokensOf('takes four bytes'));
  });

  it('binds a paragraph, so a reflow of its lines changes nothing', () => {
    const page =
      'Intro.\n\nA sentence of 65,536 chunks and a\nfigure of 8 MiB, also 3 parts\nover several lines.\n\n| Row | 1 |\n';
    const reflowed =
      'Intro.\n\nA sentence of 65,536\nchunks and a figure of 8 MiB, also 3\nparts over several lines.\n\n| Row | 1 |\n';
    for (const text of [page, reflowed]) {
      const ledger = new Ledger('p', scannedLines(text));
      ledger.claim('A sentence of', ['65,536 chunks', '8 MiB', '3 parts']);
      ledger.row('Row', ['1']);
      expect(ledger.unclaimed()).toEqual([]);
      expect(ledger.lines.find((l) => l.text.startsWith('A sentence'))?.no).toBe(3);
    }
    expect(() =>
      claimOnce(page.replace('8 MiB', '8 GiB'), 'A sentence of', [
        '65,536 chunks',
        '8 MiB',
        '3 parts',
      ]),
    ).toThrow();
  });

  it('says what to do when a claim cannot find its place', () => {
    expect(() => claimOnce('A paragraph with 3 parts.\n', 'reworded away', ['3 parts'])).toThrow(
      'no paragraph holds "reworded away": if you reworded it, update this claim\'s anchor in tests/docs/limits.test.ts',
    );
    expect(() => rowOnce('| Other | 1 |\n', 'Gone', ['1'])).toThrow(
      'start with "Gone": if you renamed the row, update its label in tests/docs/limits.test.ts',
    );
    expect(() => claimOnce('A 1.\n\nA 2.\n', 'A ', ['1'])).toThrow('lengthen the anchor');
  });

  it('does not trip on the look-alikes: product names, types, versions, list markers, code fences', () => {
    expect(
      tokensOf('Amazon S3 and the `S3Storage` class, a u16, 1.0, 1.x and a 503 Slow Down'),
    ).toEqual([]);
    expect(tokensOf('**3. 64-bit ids.**')).toEqual(['64-bit']);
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
