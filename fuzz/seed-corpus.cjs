'use strict';
/*
 * Generate deterministic seed corpora for the jazzer targets (fuzz/targets/*.mjs).
 *
 * Coverage-guided fuzzing starts from seeds and evolves them; good, VALID seeds let libFuzzer reach deep parse
 * branches far faster than starting from nothing. We generate these at runtime (rather than committing binary
 * blobs) so they stay reproducible and reviewable. Idempotent: only writes files that are missing.
 *
 *   node fuzz/seed-corpus.cjs            # seed every target
 *   node fuzz/seed-corpus.cjs crbm-reader   # seed one target
 *
 * Needs a build first (`pnpm build`) — it drives the public `CloudRoaring.load` from dist/.
 *
 * It builds each archive with `store.load()` into an in-memory backend and reads the object back, rather than
 * driving the `.crbm` writer class directly. That class is not public — and this is the better seed anyway,
 * because the bytes then come off exactly the code path that writes a real generation, so a corpus entry
 * cannot drift from the format the library actually emits. The bitmaps for the `safe-deserialize` target come
 * from the library's own `RoaringBitmap` (the TypeScript writer), and from the golden files under
 * `tests/golden/roaring/reads/` and `spec/` (bytes CRoaring and the format specification's Java implementation wrote,
 * accepted and rejected shapes alike), so the corpus starts from bytes the TypeScript writer would never produce.
 *
 * Objects with an extension block, which carry a generation's metadata, come from the `.crbm` writer itself, through the fuzz
 * build (`fuzz/build/fuzz-core.js`): a load is not given metadata, so it writes format 1.0 only.
 *
 * ONE CONSEQUENCE WORTH KNOWING: a load calls `runOptimize()` before serializing, which the writer class did
 * not. Run-encodable payloads therefore serialize much smaller here, and the layouts below are chosen so the
 * corpus still covers both container shapes — a strided `dense-chunk` that stays an array container and keeps
 * a multi-KB payload in the corpus, alongside the small run-encoded ones.
 */
const fs = require('node:fs');
const path = require('node:path');
const { CloudRoaring, MemoryStorage, RoaringBitmap } = require('@cloudbitmaps/roaring');

const GOLDENS = path.join(__dirname, '..', 'tests', 'golden', 'roaring');

const CORPUS = path.join(__dirname, 'corpus');

function ensureDir(d) {
  fs.mkdirSync(d, { recursive: true });
}
function writeSeed(target, name, bytes) {
  const dir = path.join(CORPUS, target);
  ensureDir(dir);
  const file = path.join(dir, name);
  // `bytes` is always a Uint8Array (serialize()/subarray()/slice()/sink.bytes()); fs accepts it directly.
  if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
}

/** A spread of value distributions that exercise every roaring container type (array / bitmap / run). */
function valueSets() {
  const dense = [];
  for (let i = 0; i < 6000; i++) dense.push(i * 10); // many values → bitmap container
  const run = [];
  for (let i = 1000; i < 3000; i++) run.push(i); // long consecutive → run container
  const multiChunk = [1, 0x10000 + 5, 0x20000 + 9, 0x7fffffff]; // spans several 16-bit containers
  return {
    empty: [],
    tiny: [0],
    small: [1, 2, 3, 100, 65535],
    dense,
    run,
    multiChunk,
  };
}

/**
 * One seed for each golden read (bytes judged accepted or rejected by the format, with the shapes CRoaring is lax
 * about) and for each of the format specification's two sample files, named by the golden's id.
 */
function seedGoldens(target) {
  const manifest = JSON.parse(fs.readFileSync(path.join(GOLDENS, 'manifest.json'), 'utf8'));
  for (const read of manifest.reads) {
    writeSeed(target, `golden-${read.id}.bin`, fs.readFileSync(path.join(GOLDENS, read.file)));
  }
  for (const spec of manifest.spec.files) {
    writeSeed(
      target,
      `golden-spec-${spec.file.replace(/^spec\//, '')}`,
      fs.readFileSync(path.join(GOLDENS, spec.file)),
    );
  }
}

/**
 * Seeds for the safe-deserialize target. Each set is written plain and with its run containers (the plain
 * serialization of a set has none), which reach the decoder's run paths.
 */
function seedSafeDeserialize(target) {
  seedGoldens(target);
  const sets = valueSets();
  for (const [name, vals] of Object.entries(sets)) {
    const forms = [['valid', false]];
    forms.push(['runs', true]);
    for (const [form, runs] of forms) {
      const bitmap = new RoaringBitmap(vals);
      if (runs) bitmap.runOptimize();
      const ser = bitmap.serialize();
      writeSeed(target, `${form}-${name}.bin`, ser);
      // A couple of near-miss mutants of each valid seed — great libFuzzer springboards toward the error paths.
      if (ser.length > 4) {
        writeSeed(target, `trunc-${form}-${name}.bin`, ser.subarray(0, ser.length >> 1));
        const flipped = ser.slice();
        flipped[0] = flipped[0] ^ 0xff; // corrupt the serialization cookie/header
        writeSeed(target, `flip-${form}-${name}.bin`, flipped);
      }
    }
  }
}

/** The bitmap-ops framing, `[u16 n][n bytes][operation bytes]`, around each accepted golden read small enough for it. */
function seedGoldenBitmaps(target) {
  const manifest = JSON.parse(fs.readFileSync(path.join(GOLDENS, 'manifest.json'), 'utf8'));
  for (const read of manifest.reads) {
    if (read.format !== 'accepted' || read.length === 0 || read.length > 0xffff) continue;
    const ser = fs.readFileSync(path.join(GOLDENS, read.file));
    const input = new Uint8Array(2 + ser.length + 11);
    input[0] = ser.length & 0xff;
    input[1] = ser.length >> 8;
    input.set(ser, 2);
    input.set([0, 0, 7, 0, 0, 3, 1, 0, 0, 0, 2], 2 + ser.length);
    writeSeed(target, `golden-${read.id}.bin`, input);
  }
}

/**
 * Seeds for the bitmap-ops target: `[u16 n][n bytes of a portable bitmap][operation bytes]`. The bitmaps are the
 * safe-deserialize seeds' (plain and with run containers, so the decode reaches runs, bitsets and a slab of arrays),
 * each followed by every operation once and then a deterministic spread of operation bytes. The `u16` caps the bitmap
 * bytes at 65,535, so a seed too large for it is left out.
 */
function seedBitmapOps(target) {
  seedGoldenBitmaps(target);
  const everyOperation = Uint8Array.from(
    Array.from({ length: 15 }, (_, op) => [op, 0, 7, 0, 0, 3, 1, 0, 0, 0, 2]).flat(),
  );
  for (const [name, vals] of Object.entries(valueSets())) {
    for (const [form, runs] of [
      ['valid', false],
      ['runs', true],
    ]) {
      const bitmap = new RoaringBitmap(vals);
      if (runs) bitmap.runOptimize();
      const ser = bitmap.serialize();
      if (ser.length > 0xffff) continue;
      let state = ser.length + 1;
      const spread = Uint8Array.from({ length: 96 }, () => {
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
        return state >> 16;
      });
      const input = new Uint8Array(2 + ser.length + everyOperation.length + spread.length);
      input[0] = ser.length & 0xff;
      input[1] = ser.length >> 8;
      input.set(ser, 2);
      input.set(everyOperation, 2 + ser.length);
      input.set(spread, 2 + ser.length + everyOperation.length);
      writeSeed(target, `${form}-${name}.bin`, input);
    }
  }
}

/**
 * The bytes of generation `generation` of a segment holding `chunks`, as `store.load()` writes them. A load takes
 * the next generation number itself, so generation `n` is the `n + 1`th load of the segment.
 */
async function validCrbm(chunks, generation) {
  const backend = new MemoryStorage({ now: () => 0 });
  const store = new CloudRoaring({ storage: backend });
  const ref = { segment: 'seed' };
  // A chunk key is an id's high 16 bits and `vals` are the low 16 bits under it.
  const ids = chunks.flatMap(({ key, vals }) => vals.map((v) => key * 65536 + v));
  for (let n = 0; n <= generation; n++) {
    const result = await store.load(ref, ids);
    if (!result.published || result.generation !== n) {
      throw new Error(`seed load ${n} did not publish generation ${n}: ${JSON.stringify(result)}`);
    }
  }
  const key = { segment: 'seed', generation };
  const { size } = await backend.storage.getTail(key, 1);
  return backend.storage.getRange(key, 0, size);
}

async function seedCrbmReader() {
  const layouts = [
    { name: 'one-chunk', gen: 0, chunks: [{ key: 0, vals: [1, 2, 3] }] },
    {
      name: 'multi-chunk',
      gen: 7,
      chunks: [
        { key: 0, vals: [1, 2, 3, 4] },
        { key: 256, vals: [10, 20] },
        { key: 65535, vals: [7] },
      ],
    },
    // STRIDED, not contiguous. The write path optimizes before serializing, and a contiguous range
    // collapses to one run container — which turned this seed into 136 bytes and left the corpus with no
    // multi-KB payload and no array-container decode branch. A stride of 10 cannot run-encode.
    { name: 'dense-chunk', gen: 3, chunks: [{ key: 42, vals: stridedVals(0, 6000, 10) }] },
  ];
  for (const l of layouts) {
    const bytes = await validCrbm(l.chunks, l.gen);
    writeSeed('crbm-reader', `valid-${l.name}.bin`, bytes);
    // Truncations that keep the footer's shape but sever the index/payload — hits the bounds/CRC/short paths.
    writeSeed('crbm-reader', `trunc-head-${l.name}.bin`, bytes.subarray(0, bytes.length >> 1));
    const flipped = bytes.slice();
    flipped[10] = flipped[10] ^ 0xff; // corrupt a preamble/payload byte
    writeSeed('crbm-reader', `flip-${l.name}.bin`, flipped);
  }
  // The extension block between the last payload and the index, flagged in the footer. A flip in the block's trailer reaches
  // the trailer checks; one in its sections reaches the block CRC.
  for (const [name, metadata] of Object.entries(metadataSets())) {
    const bytes = await validCrbmWithMetadata(metadata);
    writeSeed('crbm-reader', `valid-ext-${name}.bin`, bytes);
    const { indexOffset } = extensionOf(bytes);
    for (const [where, at] of [
      ['magic', indexOffset - 1],
      ['length', indexOffset - 12],
      ['section', indexOffset - 13],
    ]) {
      const flipped = bytes.slice();
      flipped[at] = flipped[at] ^ 0xff;
      writeSeed('crbm-reader', `flip-ext-${where}-${name}.bin`, flipped);
    }
  }
}

/** Metadata records spanning the value types, the key and value shapes, and the 1 KiB cap. */
function metadataSets() {
  return {
    small: { def: 'v41' },
    mixed: {
      def: 'v41',
      landedAt: 1790000000000,
      ratio: -1.5,
      zero: 0,
      unicode: '\u65e5\u{1F600}',
    },
    escapes: { 'quote"key': 'line\nbreak\ttab\\', '\u0001': '\u001f' },
    cap: { k: 'x'.repeat(1024 - 8) },
  };
}

/** Where an object's index starts, and its extension block's sections (the bytes before the block's trailer). */
function extensionOf(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const indexOffset = Number(view.getBigUint64(bytes.length - 104, true));
  const sectionsLength = view.getUint32(indexOffset - 12, true);
  return {
    indexOffset,
    sections: bytes.subarray(indexOffset - 12 - sectionsLength, indexOffset - 12),
  };
}

/**
 * Refuse to write a seed whose sections are not what the writer wrote: the parser must read `metadata` back from
 * them. A slip in `extensionOf` would otherwise leave a corpus of seeds that are not valid sections, and nothing
 * would say so.
 */
async function assertSectionsHold(sections, metadata, name) {
  const { parseExtension } = await import('./build/fuzz-core.js');
  const sorted = (m) => JSON.stringify(Object.fromEntries(Object.entries(m ?? {}).sort()));
  if (sorted(parseExtension(sections, undefined)) !== sorted(metadata)) {
    throw new Error(`seed ${name}: the sections cut from its object do not hold its metadata`);
  }
}

/** A `.crbm` with an extension block, holding three chunks and `metadata`, written by the `.crbm` writer from the fuzz build. */
async function validCrbmWithMetadata(metadata) {
  const { CrbmWriter, BufferSink } = await import('./build/fuzz-core.js');
  const sink = new BufferSink();
  const writer = new CrbmWriter(sink, {
    generation: 5,
    metadata,
    // Zero keeps every seed byte-identical from one run to the next.
    entropy: (n) => new Uint8Array(n),
  });
  for (const key of [0, 256, 65535]) {
    const payload = new RoaringBitmap([1, 2, key + 3]).serialize();
    await writer.addChunk(key, payload, 3);
  }
  await writer.finish();
  return sink.bytes();
}

/** A strided set: dense enough to be a large array container, never a run. See `dense-chunk` above. */
function stridedVals(lo, count, step) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(lo + i * step);
  return out;
}

// ── crbm-index target: raw index-region byte blobs fed straight to parseIndex (no CRC wall) ──
// Index entry wire form: varint(keyDelta) varint(offDelta)
// varint(len) varint(cardinality) + 4-byte payload CRC (LE). parseIndex stores the CRC without validating it
// here, so seed CRCs are arbitrary. offDelta=0 lays each chunk immediately after the previous (the only layout
// parseIndex accepts); keyDelta>0 after the first avoids the duplicate-key rejection.
function pushVarint(arr, v) {
  let x = v >>> 0;
  while (x > 0x7f) {
    arr.push((x & 0x7f) | 0x80);
    x >>>= 7;
  }
  arr.push(x);
}
function indexRegion(entries) {
  const a = [];
  for (const e of entries) {
    pushVarint(a, e.keyDelta);
    pushVarint(a, e.offDelta);
    pushVarint(a, e.len);
    pushVarint(a, e.card);
    a.push(0, 0, 0, 0); // payload CRC placeholder (unvalidated by parseIndex)
  }
  return Uint8Array.from(a);
}
function seedCrbmIndex() {
  const layouts = {
    'one-entry': [{ keyDelta: 0, offDelta: 0, len: 8, card: 2 }],
    'multi-entry': [
      { keyDelta: 0, offDelta: 0, len: 8, card: 2 },
      { keyDelta: 5, offDelta: 0, len: 4, card: 1 },
      { keyDelta: 250, offDelta: 0, len: 16, card: 3 },
      { keyDelta: 60000, offDelta: 0, len: 32, card: 10 },
    ],
    'wide-keys': [
      { keyDelta: 0, offDelta: 0, len: 4, card: 1 },
      { keyDelta: 65535, offDelta: 0, len: 4, card: 1 }, // cumulative key at the 0xffff ceiling
    ],
  };
  for (const [name, entries] of Object.entries(layouts)) {
    const index = indexRegion(entries);
    // The target reads the payload region's length from the first four bytes (little-endian), then the index.
    const regionLength = entries.reduce((sum, e) => sum + e.len, 0);
    const region = Uint8Array.from([
      regionLength & 0xff,
      (regionLength >>> 8) & 0xff,
      (regionLength >>> 16) & 0xff,
      (regionLength >>> 24) & 0xff,
      ...index,
    ]);
    writeSeed('crbm-index', `valid-${name}.bin`, region);
    if (region.length > 10) {
      writeSeed('crbm-index', `trunc-${name}.bin`, region.subarray(0, region.length - 3)); // sever a trailing CRC
    }
  }
}

// ── crbm-ext target: raw extension-block sections fed straight to parseExtension (no CRC wall) ──
// Taken from real objects with metadata, so a seed is exactly what the writer emits: one metadata section (u8 type 1, a u32
// length, the canonical JSON).
async function seedCrbmExt() {
  // A section of a type a later build might add (u8 type 9, u32 length 1, one byte), which the parser skips.
  const later = Uint8Array.of(9, 1, 0, 0, 0, 0x78);
  for (const [name, metadata] of Object.entries(metadataSets())) {
    const { sections } = extensionOf(await validCrbmWithMetadata(metadata));
    await assertSectionsHold(sections, metadata, name);
    writeSeed('crbm-ext', `valid-${name}.bin`, sections);
    const withLater = new Uint8Array(sections.length + later.length);
    withLater.set(sections, 0);
    withLater.set(later, sections.length);
    writeSeed('crbm-ext', `later-section-${name}.bin`, withLater);
    writeSeed('crbm-ext', `trunc-${name}.bin`, sections.subarray(0, sections.length - 2));
  }
  writeSeed('crbm-ext', 'empty.bin', new Uint8Array(0));
}

async function main() {
  const only = process.argv[2];
  if (!only || only === 'safe-deserialize') seedSafeDeserialize('safe-deserialize');
  if (!only || only === 'bitmap-ops') seedBitmapOps('bitmap-ops');
  if (!only || only === 'crbm-reader') await seedCrbmReader();
  if (!only || only === 'crbm-index') seedCrbmIndex();
  if (!only || only === 'crbm-ext') await seedCrbmExt();
  const targets = only
    ? [only]
    : ['safe-deserialize', 'bitmap-ops', 'crbm-reader', 'crbm-index', 'crbm-ext'];
  for (const t of targets) {
    const dir = path.join(CORPUS, t);
    const n = fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
    console.log(`seeded ${t}: ${n} corpus files in fuzz/corpus/${t}/`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
