import { readFileSync } from 'node:fs';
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
  DEFAULT_MAX_BITMAP_BYTES,
  DEFAULT_MAX_INDEX_BYTES,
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
import { MAX_LEASE_MS, MAX_LEASES_PER_SEGMENT } from '@/core/leases';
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
import { MAX_WRAPPED_DEK_BYTES, MAX_WRAPPED_DEKS } from '@/core/crypto';
import { MAX_SUMMARY_CARDINALITY, MAX_TAIL_BYTES } from '@/core/summary';
import { MAX_NAME_LENGTH, RESERVED_NAMESPACE_PREFIX } from '@/core/validate';
import { MAX_ROW_BYTES } from '@/drivers/_shared/object-registry';

/**
 * The limits page (`docs/guide/limits.md`) and the billion-id arithmetic of the segmenting playbook, held to the code.
 *
 * WHY THIS EXISTS. A limits page is read to decide what to build. A number on it that the code stopped matching is worse
 * than none, so each figure is read here from the constant that enforces it, or, for a constant a module keeps to
 * itself, from the one line of its source that declares it (the expression is held, and the value computed here), and
 * the page's row for the limit must carry the figure as the page prints it. The measured rows are held to the evidence
 * file that holds the run. The playbook's derived figures are recomputed from the format's constants, the real varint
 * sizes, a real bitset payload and the real read planner, never copied.
 *
 * WHAT IT HOLDS. The figure in each row (found by the row's first cell); each quoted error text, which must appear
 * in the page and in the source that throws it; the playbook's derived object size, index size, part count, ranges
 * and GETs for two layouts; and the evidence of the measured rows.
 *
 * KNOWN LIMITS. A sentence is held by the figures it quotes, not by its wording. The `how we know` column is not
 * checked: a row marked `code` is held by this test only where a constant appears below.
 */
const ROOT = join(__dirname, '..', '..');
const read = (...rel: string[]): string => readFileSync(join(ROOT, ...rel), 'utf8');
const fmt = (n: number): string => n.toLocaleString('en-US');

const limits = read('docs', 'guide', 'limits.md');
const playbook = read('docs', 'playbooks', 'segmenting-at-scale.md');
const flat = (s: string): string => s.replace(/\s+/g, ' ');

/** The `| first cell | second cell | ...` row whose first cell starts with `label`. */
function rowOf(label: string): string[] {
  const lines = limits.split('\n').filter((l) => l.startsWith('| '));
  const hits = lines.filter((l) => (l.split('|')[1] ?? '').trim().startsWith(label));
  expect(hits, `one row begins "${label}"`).toHaveLength(1);
  return (hits[0] as string)
    .split('|')
    .slice(1, -1)
    .map((c) => c.trim());
}

/** The value a source declares, held to the expression it is declared with. */
function declared(file: string, name: string, expression: string): string {
  const text = read(...file.split('/'));
  const match = new RegExp(`const ${name}(?::[^=]+)? = ([^;]+);`).exec(text);
  expect(match, `${file} declares ${name}`).not.toBeNull();
  expect((match as RegExpExecArray)[1]).toBe(expression);
  return expression;
}

const KIB = 1024;
const MIB = KIB * KIB;

// Limits the code keeps in an exported constant: the label of the row, the value, and what the second cell must say.
const EXPORTED: ReadonlyArray<readonly [string, number]> = [
  ['Largest id', U32_MAX],
  ['Chunks per segment', CHUNK_COUNT],
  ['Ids per chunk', MAX_CHUNK_CARDINALITY],
  ['Members in a segment', MAX_SUMMARY_CARDINALITY],
  ['Bytes of one chunk payload', DEFAULT_MAX_BITMAP_BYTES],
  ['Bytes of the index region', DEFAULT_MAX_INDEX_BYTES],
  ['Bytes of the extension block', MAX_EXT_BYTES],
  ['Bytes of the largest tail read', MAX_TAIL_BYTES],
  ['Bytes a reader keeps for each index entry', RETAINED_BYTES_PER_INDEX_ENTRY],
  ['Bytes between two chunks that one range request may span', MAX_COALESCE_GAP_BYTES],
  ['Bytes of one range request that joins chunks', MAX_COALESCED_READ_BYTES],
  ['Range requests held ahead of a read, for each operand', MAX_RANGES_IN_FLIGHT],
  ['Concurrency of a combine', DEFAULT_INTERSECT_CONCURRENCY],
  ['Bytes of a `{ serialized }` load', MAX_SERIALIZED_LOAD_BYTES],
  ['Generations a load records as its window', KNOWN_SPAN],
  ['Generations a load collects by name', MAX_KEPT_GENERATIONS],
  ['Every Nth generation, a load lists the bucket', LIST_COLLECTION_CADENCE],
  ['Bytes of generation metadata', MAX_METADATA_BYTES],
  ['Bytes of one metadata key', MAX_METADATA_KEY_BYTES],
  ['Chunk fetches (or segments scanned) one call may fan out to', DEFAULT_BUDGET.maxRequests],
  ['Operators an expression nests', MAX_EXPR_DEPTH],
  ["Nodes in one output's expression", MAX_EXPR_NODES],
  ['Open segment readers', DEFAULT_MAX_OPEN_SEGMENTS],
  ['Bytes of open readers', DEFAULT_MAX_OPEN_INDEX_BYTES],
  ['Milliseconds a reader trusts the generation it has', DEFAULT_CURRENT_GEN_TTL_MS],
  ['Segments a fleet-wide scan holds', DEFAULT_MAX_SCAN_SEGMENTS],
  ['Bytes of a registry row', MAX_ROW_BYTES],
  ["Entries a writer records in a row's generation ledger", MAX_KNOWN_GENERATIONS],
  ['Entries a stored row may hold in its ledger', MAX_STORED_KNOWN_GENERATIONS],
  ['Live leases on one segment', MAX_LEASES_PER_SEGMENT],
  ['Longest lease, in milliseconds', MAX_LEASE_MS],
  ['Segments one `retireExpired` call retires', DEFAULT_RETIRE_LIMIT],
  ['Days of due buckets a sweep looks back', DEFAULT_LOOKBACK_BUCKETS],
  ['Characters of a namespace or segment name', MAX_NAME_LENGTH],
  ["Wrapped keys in a segment's row", MAX_WRAPPED_DEKS],
  ['Characters of one wrapped key', MAX_WRAPPED_DEK_BYTES],
];

// Limits a module keeps to itself: the row, the file, the constant, the expression it is declared with, its value.
const DECLARED: ReadonlyArray<readonly [string, string, string, string, number]> = [
  [
    'Ids an unsorted load buffers',
    'packages/core/src/core/bulk-load.ts',
    'BULK_FLUSH_IDS',
    '1 << 20',
    1 << 20,
  ],
  [
    'Nodes in the expressions of one `materializeMany` call',
    'packages/core/src/core/combine-many.ts',
    'MAX_CALL_NODES',
    '200_000',
    200_000,
  ],
  [
    'Bytes a `materializeMany` call holds',
    'packages/roaring/src/index.ts',
    'DEFAULT_MAX_BUFFERED_BYTES',
    '256 * 1024 * 1024',
    256 * MIB,
  ],
  [
    'Outputs a `materializeMany` call publishes at once',
    'packages/roaring/src/index.ts',
    'DEFAULT_PUBLISH_CONCURRENCY',
    '8',
    8,
  ],
  [
    'Decoded chunks the cache holds',
    'packages/roaring/src/index.ts',
    'DEFAULT_CACHE_MAX_CHUNKS',
    '1024',
    1024,
  ],
  [
    'Characters of a governance object',
    'packages/core/src/drivers/_shared/registry.ts',
    'MAX_GOVERNANCE_BYTES',
    '64 * 1024',
    64 * KIB,
  ],
  [
    'Milliseconds a retired row waits',
    'packages/core/src/core/retention-sweep.ts',
    'DEFAULT_TOMBSTONE_GRACE_MS',
    '86_400_000',
    86_400_000,
  ],
  [
    'Milliseconds a storage read may take',
    'packages/s3/src/read-timeout.ts',
    'DEFAULT_READ_TIMEOUT_MS',
    '0',
    0,
  ],
  [
    'S3: bytes of one upload part',
    'packages/s3/src/storage.ts',
    'S3_PART_BYTES',
    '8 * 1024 * 1024',
    8 * MIB,
  ],
  ['S3: parts in one upload', 'packages/s3/src/storage.ts', 'S3_MAX_PARTS', '10_000', 10_000],
  [
    'S3: bytes of one object, at most',
    'packages/s3/src/storage.ts',
    'S3_MAX_OBJECT_BYTES',
    '5 * 1024 ** 4',
    5 * 1024 ** 4,
  ],
  [
    'GCS: bytes of one object, at most',
    'packages/gcs/src/storage.ts',
    'GCS_MAX_OBJECT_BYTES',
    '5 * 1024 ** 4',
    5 * 1024 ** 4,
  ],
  [
    'GCS: bytes below which an upload',
    'packages/gcs/src/storage.ts',
    'DEFAULT_UPLOAD_THRESHOLD_BYTES',
    '8 * 1024 * 1024',
    8 * MIB,
  ],
  [
    'Azure: bytes of one block, by default',
    'packages/azure-blob/src/storage.ts',
    'AZURE_BLOCK_BYTES',
    '8 * 1024 * 1024',
    8 * MIB,
  ],
  [
    'Azure: blocks in one upload',
    'packages/azure-blob/src/storage.ts',
    'AZURE_MAX_BLOCKS',
    '50_000',
    50_000,
  ],
  [
    'Azure: bytes of one block, at most',
    'packages/azure-blob/src/storage.ts',
    'AZURE_MAX_BLOCK_BYTES',
    '4000 * 1024 * 1024',
    4000 * MIB,
  ],
];

describe('the limits page holds each figure to the code', () => {
  it.each(EXPORTED)('%s', (label, value) => {
    expect(rowOf(label)[1]).toBe(fmt(value));
  });

  it.each(DECLARED)('%s', (label, file, name, expression, value) => {
    declared(file, name, expression);
    expect(rowOf(label)[1]).toBe(fmt(value));
  });

  it("the reserved prefix on the page is the code's", () => {
    expect(rowOf('A reserved namespace prefix')[1]).toBe(RESERVED_NAMESPACE_PREFIX);
  });

  it('derived rows: the S3 default object size, the Azure default, the lookback ceiling and the tail', () => {
    const s3 = rowOf('S3: bytes of one object, by default');
    expect(s3[1]).toBe(fmt(8 * MIB * 10_000));
    expect(s3[1]).toBe('83,886,080,000');
    expect(rowOf('S3: bytes of one object, at most')[1]).toBe(fmt(5 * 1024 ** 4));
    expect(MAX_TAIL_BYTES).toBe(DEFAULT_MAX_INDEX_BYTES + MAX_EXT_BYTES + 12 + FOOTER_BYTES);
    const lookback = /MAX_LOOKBACK_BUCKETS = (\d+);/.exec(
      read('packages', 'core', 'src', 'core', 'retention-sweep.ts'),
    );
    expect(lookback?.[1]).toBe('3660');
    const lookbackRow = rowOf('Days of due buckets a sweep looks back');
    expect(`${lookbackRow[2]}${lookbackRow[3]}`).toContain('3,660');
    expect(MIN_TOMBSTONE_GRACE_MS).toBe(3_600_000);
    expect(rowOf('Milliseconds a retired row waits')[2]).toContain(fmt(MIN_TOMBSTONE_GRACE_MS));
    expect(MAX_SERIALIZED_LOAD_BYTES).toBe(4 + 8_192 + 8 * 65_536 + 65_536 * 8_192);
  });

  it('every error text quoted in a row is in the page and in the source that throws it', () => {
    const quoted: ReadonlyArray<readonly [string, string]> = [
      ['packages/core/src/core/bit-route.ts', 'an id must be an integer from 0 to'],
      ['packages/core/src/core/bit-route.ts', '(ids are 32-bit)'],
      ['packages/core/src/core/crbm/writer.ts', 'chunkKey must be a u16'],
      ['packages/core/src/core/crbm/writer.ts', 'cardinality must be in [1,'],
      ['packages/core/src/core/crbm/writer.ts', '-byte cap a reader opens'],
      ['packages/core/src/core/crbm/reader.ts', 'exceeds cap'],
      ['packages/core/src/core/crbm/reader.ts', 'extension block'],
      [
        'packages/core/src/core/load-input.ts',
        'more than any canonical 32-bit bitmap serializes to',
      ],
      ['packages/core/src/core/load-input.ts', 'call runOptimize() on the bitmap first.'],
      [
        'packages/core/src/core/sorted-chunks.ts',
        'lower than the id before it; { sorted: true } takes ids in ascending order',
      ],
      ['packages/core/src/core/sorted-chunks.ts', 'sort at the '],
      ['packages/core/src/core/metadata.ts', 'as canonical JSON, over the'],
      ['packages/core/src/core/metadata.ts', 'metadata key is'],
      ['packages/core/src/core/budget.ts', 'would fan out to'],
      ['packages/core/src/core/budget.ts', 'over the per-op budget of'],
      ['packages/core/src/core/combine-expr.ts', 'expression nests more than'],
      ['packages/core/src/core/combine-expr.ts', "nodes in one output's expression"],
      ['packages/core/src/core/combine-many.ts', 'nodes in all; split the outputs across calls'],
      ['packages/core/src/core/registry-scan.ts', 'would enumerate more than'],
      ['packages/core/src/core/registry-scan.ts', 'the scan was abandoned there rather than'],
      ['packages/core/src/core/leases.ts', 'live leases, the most one segment records'],
      [
        'packages/roaring/src/index.ts',
        'leaseUntil is more than 14 days away; the longest lease is',
      ],
      ['packages/core/src/core/validate.ts', 'characters once encoded for storage (limit'],
      ['packages/core/src/core/validate.ts', 'is reserved: names starting with'],
      ['packages/core/src/core/crypto.ts', 'entries; a segment holds at most'],
      ['packages/core/src/core/crypto.ts', 'characters; a segment holds at most'],
      ['packages/core/src/drivers/_shared/registry.ts', 'exceeds cap'],
      ['packages/s3/src/storage.ts', 'part limit'],
      ['packages/s3/src/storage.ts', 'object exceeds maxObjectBytes'],
      ['packages/s3/src/storage.ts', "maxObjectBytes must be at most S3's 5 TiB object limit"],
      ['packages/gcs/src/storage.ts', "maxObjectBytes must be at most GCS's 5 TiB object limit"],
      ['packages/azure-blob/src/storage.ts', 'block limit'],
      [
        'packages/azure-blob/src/storage.ts',
        "blockBytes must be at most Azure's 4,000 MiB block limit",
      ],
      ['packages/core/src/drivers/_shared/object-registry.ts', 'exceeds cap'],
    ];
    const page = flat(limits);
    for (const [file, fragment] of quoted) {
      expect(flat(read(...file.split('/'))), `${file} says "${fragment}"`).toContain(
        flat(fragment),
      );
      expect(page, `the page says "${fragment}"`).toContain(flat(fragment));
    }
    // The id message is built by the code, not typed here: the page quotes what it makes.
    const message = refusalOfId(2 ** 32).message;
    expect(message).toBe(
      'an id must be an integer from 0 to 4294967295; got a number above 4294967295 (ids are 32-bit)',
    );
    expect(page).toContain(message);
    expect(MAX_LEASE_MS / 86_400_000).toBe(14);
  });

  it('the measured rows are held to their evidence', () => {
    const scale = JSON.parse(read('bench', 'scale-results.json')) as {
      measuredOn: string;
      fleets: { n: number; discoveryMs: number; heapRetainedMiB: number }[];
    };
    const biggest = scale.fleets[scale.fleets.length - 1] as (typeof scale.fleets)[number];
    expect(biggest.n).toBe(100_000);
    const row = rowOf('Segments in a store').join(' ');
    expect(row).toContain('about 100,000');
    expect(row).toContain(String(biggest.discoveryMs).replace(/(\d)(?=(\d{3})+\.)/g, '$1,'));
    expect(scale.fleets.map((f) => Math.round(f.heapRetainedMiB))).toEqual([13, 12, 12]);
    expect(row).toContain('12 to 13 MiB');
    expect(row).toContain(scale.measuredOn);
    const rss = (scale as unknown as { fleets: { rssPeakMiB: number }[] }).fleets.map(
      (f) => f.rssPeakMiB,
    );
    expect(row).toContain(String(rss[0]));
    expect(row).toContain(String(rss[rss.length - 1]));

    const loadInput = JSON.parse(read('bench', 'load-input-results.json')) as {
      shapes: Record<string, { members: number }>;
    };
    const largest = Math.max(...Object.values(loadInput.shapes).map((s) => s.members));
    expect(largest).toBe(14_450_718);
    expect(playbook).toContain(fmt(largest));
    const sparse = loadInput.shapes['sparse'] as unknown as {
      members: number;
      chunkCount: number;
      crbmBytes: number;
    };
    expect(sparse.chunkCount).toBe(CHUNK_COUNT);
    expect(playbook).toContain(fmt(sparse.members));
    expect(playbook).toContain(fmt(sparse.crbmBytes));

    const inRegion = JSON.parse(read('bench', 'calibration', '2026-11-03-56b81.json')) as {
      workload: { largeIdsPerSegment: number; chunksPerSegment: number };
    };
    expect(playbook).toContain(fmt(inRegion.workload.largeIdsPerSegment));
    expect(playbook).toContain(fmt(inRegion.workload.chunksPerSegment));

    const large = JSON.parse(read('bench', 'calibration', 'large', '2026-11-03-fbbb8.json')) as {
      workload: { sizes: { idsPerSegment: number; chunksPerSegment: number }[] };
    };
    const sizes = large.workload.sizes;
    const widest = sizes[sizes.length - 1] as (typeof sizes)[number];
    expect(widest.idsPerSegment).toBe(10_000_000);
    expect(playbook).toContain(fmt(widest.idsPerSegment));
    expect(playbook).toContain(fmt(widest.chunksPerSegment));
    const bytes: number[] = [];
    const walk = (o: unknown): void => {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o !== null && typeof o === 'object') {
        for (const [k, v] of Object.entries(o)) {
          if (k === 'rangeBytes' && typeof v === 'number') bytes.push(v);
          else walk(v);
        }
      }
    };
    walk(large);
    expect(Math.max(...bytes)).toBe(22_555_584);
    expect(playbook).toContain(fmt(22_555_584));
  });
});

describe('the playbook derives the billion-id figures from the format', () => {
  const spread = 1_000_000_000;
  const part = 8 * MIB;

  /** What the playbook says a chunk of this many ids, spread evenly, stores as, and what its index entry weighs. */
  function bitsetPayloadBytes(): number {
    const ids: number[] = [];
    for (let i = 0; i < 15_259; i += 1) ids.push(i * 4);
    return new RoaringBitmap(ids).serialize().length;
  }

  function layout(chunks: number, payload: number, entryBytes: number) {
    const extents: ChunkExtent[] = [];
    for (let i = 0; i < chunks; i += 1) {
      extents.push({ key: i, offset: PREAMBLE_BYTES + i * payload, length: payload });
    }
    const end = PREAMBLE_BYTES + chunks * payload;
    const ranges = [...planChunkReads(extents, { start: PREAMBLE_BYTES, end })].length;
    const object = PREAMBLE_BYTES + chunks * payload + chunks * entryBytes + FOOTER_BYTES;
    return { ranges, object, payloads: chunks * payload, index: chunks * entryBytes };
  }

  it('a chunk of 15,259 ids is a bitset of 8,208 bytes and its index entry is 10 bytes', () => {
    const payload = bitsetPayloadBytes();
    expect(payload).toBe(8_208);
    expect(10).toBe(
      varintLength(1) + varintLength(0) + varintLength(payload) + varintLength(15_259) + 4,
    );
    expect(Math.ceil(spread / CHUNK_COUNT)).toBe(15_259);
    expect(Math.round(spread / CHUNK_COUNT)).toBe(15_259);
  });

  it('the object, its parts, its ranges and its GETs for 65,536 wide chunks', () => {
    const wide = layout(CHUNK_COUNT, 8_208, 10);
    expect(wide.object).toBe(538_574_960);
    expect(wide.payloads).toBe(537_919_488);
    expect(wide.index).toBe(655_360);
    expect(Math.ceil(wide.object / part)).toBe(65);
    expect(wide.object / part).toBeGreaterThan(64.2);
    expect(wide.object / part).toBeLessThan(64.21);
    expect(wide.object / MIB).toBeCloseTo(513.6, 1);
    expect(wide.ranges).toBe(517);
    expect(2 * (1 + 1 + wide.ranges)).toBe(1_038);
    expect(2 * wide.payloads).toBe(1_075_838_976);
    expect(Math.floor(MAX_COALESCED_READ_BYTES / 8_208)).toBe(127);
    expect(127 * 8_208).toBe(1_042_416);
    expect(128 * 8_208).toBe(1_050_624);
    expect(MAX_RANGES_IN_FLIGHT * MAX_COALESCED_READ_BYTES).toBe(32 * MIB);
    expect(CHUNK_COUNT * RETAINED_BYTES_PER_INDEX_ENTRY).toBe(1_310_720);
    expect(5_500 / (2 * (1 + 1 + wide.ranges))).toBeCloseTo(5.3, 1);
    expect(DEFAULT_BUDGET.maxRequests).toBeGreaterThan(2 * CHUNK_COUNT);
    expect(Math.round((1_024 / CHUNK_COUNT) * 1000) / 10).toBe(1.6);
    expect(MAX_CHUNK_CARDINALITY).toBe(CHUNK_COUNT);

    for (const text of [
      '538,574,960',
      '537,919,488',
      '655,360',
      '65 parts',
      '517',
      '1,038',
      '1,075,838,976',
      '1,042,416',
      '1,050,624',
      '513.6 MiB',
      '1.25 MiB',
      '131,072',
      '5.3',
      '78.125 GiB',
      '8,388,608',
    ]) {
      expect(playbook, `the playbook says ${text}`).toContain(text);
    }
    expect(playbook).toContain('8 + 65,536 x 8,208 + 65,536 x 10 + 104');
    expect(playbook).toContain('1 + 1 + 2 + 2 + 4 = 10 bytes');
    expect(2 * CHUNK_COUNT).toBe(131_072);
    expect(Number(`${83_886_080_000 / 1024 ** 3}`)).toBe(78.125);
  });

  it('an encrypted segment: 28 more bytes a chunk, the object, the bytes read and one more GET for each operand', () => {
    const sealed = 8_208 + AEAD_NONCE_BYTES + AEAD_TAG_BYTES;
    expect(sealed).toBe(8_236);
    const enc = layout(CHUNK_COUNT, sealed, 10);
    expect(enc.object).toBe(540_409_968);
    expect(enc.ranges).toBe(517);
    expect(Math.floor(MAX_COALESCED_READ_BYTES / sealed)).toBe(127);
    expect(2 * enc.payloads).toBe(1_079_508_992);
    expect(2 * (1 + 1 + enc.ranges + 1)).toBe(1_040);
    expect(Math.ceil(enc.object / (8 * MIB))).toBe(65);
    expect(enc.index).toBeGreaterThan(256 * KIB);
    for (const text of ['540,409,968', '8,236', '1,040', '1,079,508,992']) {
      expect(playbook, `the playbook says ${text}`).toContain(text);
    }
  });

  it('the object, its ranges and its GETs for 18,311 chunks of a 1.2 billion id space', () => {
    const chunks = Math.ceil(1_200_000_000 / CHUNK_COUNT);
    expect(chunks).toBe(18_311);
    const entry =
      varintLength(1) + varintLength(0) + varintLength(8_208) + varintLength(54_613) + 4;
    expect(entry).toBe(11);
    const dense = layout(chunks, 8_208, entry);
    expect(dense.object).toBe(150_498_221);
    expect(dense.object / MIB).toBeCloseTo(143.5, 1);
    expect(dense.ranges).toBe(145);
    expect(2 * (1 + 1 + dense.ranges)).toBe(294);
    expect(2 * dense.payloads).toBe(300_593_376);
    expect(Math.round((spread / 1_200_000_000) * 100)).toBe(83);
    for (const text of ['18,311', '150,498,221', '143.5 MiB', '145', '294', '300,593,376']) {
      expect(playbook, `the playbook says ${text}`).toContain(text);
    }
  });

  it('the measured sorted load figures it quotes are on the benchmarks page', () => {
    const benchmarks = read('docs', 'benchmarks.md');
    expect(benchmarks).toContain('6.76 MiB');
    expect(playbook).toContain('6.76 MiB');
    expect(benchmarks).toContain('65,536 chunks');
    expect(playbook).toContain('4,000,000 ids');
    expect(read('docs', 'guide', 'loading.md')).toContain('1,048,576 ids, about 28 MB measured');
    expect(playbook).toContain('1,048,576 ids (about 28 MB, measured)');
  });
});
