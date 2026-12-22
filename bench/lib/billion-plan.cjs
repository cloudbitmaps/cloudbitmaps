'use strict';
/*
 * What the billion-id suite's segments weigh and what reading them costs, before anything runs.
 *
 * Nothing here loads a billion ids. The size of an object is learned from the real engine on a handful of chunks
 * (`calibrateObject`: the bytes of a one-chunk and a three-chunk object give the fixed bytes and the bytes of each chunk,
 * which every full chunk of a shape repeats); the requests of a cold read are arithmetic over the engine's range rule (a
 * read of chunks that sit side by side is one range request for each 1 MiB of them, whatever the object's size). `tests/bench/billion-plan.test.ts` holds each formula to a count of the engine's own requests on
 * the smoke shapes, which are the same shapes at a smaller size.
 *
 * An index entry's size follows its varints (`indexEntryBytes`), so the bytes a read takes and the size of an object are those the
 * format writes, not an upper bound: a chunk of about 15,259 ids takes a 10-byte entry, not 11.
 *
 * The prices are the harness's list prices (`priceOf` takes the `{ put, get }` of a request tally and the price table).
 */
const { firstChunksOf, segmentName } = require('./billion-shapes.cjs');
const { PART_BYTES, MAX_COALESCED_READ_BYTES, partsOf } = require('./calibrate-large-stages.cjs');
const { firstLoadRequests } = require('./calibrate-stages.cjs');

/** The bytes of `value` as an unsigned LEB128 varint, the shortest form (`docs/format.md`, section 1). */
function varintBytes(value) {
  let bytes = 1;
  for (let rest = value; rest >= 128; rest = Math.floor(rest / 128)) bytes += 1;
  return bytes;
}

/**
 * The bytes of the index entry of a full chunk after the first (`docs/format.md`, section 5): four varints and a 4-byte
 * checksum. `keyDelta` is 1 (the chunks sit side by side) and `gap` 0, so each takes a byte; the payload's `length`
 * and the chunk's `cardinality` take as many as their values need. `chunkBytes` is the entry and the payload together, so
 * the entry is the one size whose payload, `chunkBytes` less the entry, has a length varint that makes the entry that size.
 * Limits: a chunk after the first is taken to have `keyDelta` 1 and `gap` 0, and the cardinality varint is sized from the
 * shape's ids per chunk. With the last-chunk handling in `describeShape`, a last chunk's payload is taken to equal a full
 * chunk's, which holds for a bitset chunk and a single-run chunk but not for an array container (4,096 ids or fewer).
 * Nor do full chunks of an array-container shape all weigh the same: they hold n or n + 1 ids, so their payloads differ by
 * two bytes and the plan can overstate by up to two bytes a chunk. Every committed shape uses bitset or run chunks.
 */
function indexEntryBytes(chunkBytes, cardinality) {
  const sizes = [];
  for (let entry = 8; entry <= 24; entry += 1) {
    const payload = chunkBytes - entry;
    if (payload > 0 && 1 + 1 + varintBytes(payload) + varintBytes(cardinality) + 4 === entry) {
      sizes.push(entry);
    }
  }
  if (sizes.length !== 1) {
    throw new Error(
      `a chunk of ${cardinality} ids and ${chunkBytes} bytes with its index entry has ${sizes.length} possible entry sizes, not one`,
    );
  }
  return sizes[0];
}

/**
 * The object's bytes from the engine: load the first one and three chunks of `side` into memory and read the size each
 * object was written as. Returns `{ fixedBytes, chunkBytes }`: an object of `n` full chunks is `fixedBytes + n * chunkBytes`.
 * `engine` is the library's module (`CloudRoaring`, `MemoryStorage`), the one the stores of the run come from.
 */
async function calibrateObject(engine, plan, side) {
  const { CloudRoaring, MemoryStorage } = engine;
  const size = async (chunks) => {
    const store = new CloudRoaring({ storage: new MemoryStorage(), cache: { genTtlMs: 0 } });
    const written = await store.load({ segment: 's' }, firstChunksOf(plan, side, chunks), {
      sorted: true,
    });
    return written.size;
  };
  const one = await size(1);
  const three = await size(3);
  const chunkBytes = (three - one) / 2;
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) {
    throw new Error(
      `the engine's objects of one and three chunks of the ${plan.kind} shape are ${one} and ${three} bytes; a chunk's bytes are not a whole number`,
    );
  }
  return { fixedBytes: one - chunkBytes, chunkBytes };
}

/** The range requests that read `shared` side-by-side chunks of `payload` bytes each from an object. */
function rangesFor(shared, payload) {
  if (shared === 0) return 0;
  const perRange = Math.max(1, Math.floor(MAX_COALESCED_READ_BYTES / payload));
  return Math.ceil(shared / perRange);
}

/**
 * The plan of one shape from its engine calibration (`calibrations`: `[side0, side1]` as `calibrateObject` returns them):
 * the object sizes and parts, the requests of a load, of a cold `intersect` and `intersectCount`, and the bytes read.
 */
function describeShape(plan, calibrations) {
  const sides = [0, 1].map((side) => {
    const c = calibrations[side];
    // Each full chunk takes the entry its cardinality and length need. The side's last chunk may hold fewer ids, and its
    // cardinality may then need a shorter varint: `lastChunkEntryDelta` is the last chunk's entry size minus a full
    // chunk's, zero or negative (its payload is taken as a full chunk's, which
    // holds for a bitset and for a single run). A side of one chunk has no later chunk to differ from the first.
    const entry = indexEntryBytes(c.chunkBytes, plan.idsPerChunk);
    const last = plan.lastChunkIds[side];
    const lastChunkEntryDelta =
      plan.sideChunks[side] > 1 ? varintBytes(last) - varintBytes(plan.idsPerChunk) : 0;
    const objectBytes = c.fixedBytes + plan.sideChunks[side] * c.chunkBytes + lastChunkEntryDelta;
    const payload = c.chunkBytes - entry;
    return {
      segment: segmentName(plan.kind, side),
      chunks: plan.sideChunks[side],
      chunkBytes: c.chunkBytes,
      objectBytes,
      parts: partsOf(objectBytes),
      ranges: rangesFor(plan.sharedChunks, payload),
      rangeBytes: plan.sharedChunks * payload,
    };
  });
  const operands = sides.length;
  // A pointer and a tail for each operand, and the ranges over the chunks both hold.
  const intersectGets = operands * 2 + sides[0].ranges + sides[1].ranges;
  const loads = sides.map((s) => firstLoadRequests(s.parts));
  return {
    kind: plan.kind,
    letter: plan.letter,
    ids: plan.ids,
    chunks: plan.chunks,
    sharedChunks: plan.sharedChunks,
    sides,
    objectBytes: sides[0].objectBytes + sides[1].objectBytes,
    // The probes of a point read, over both sides: each is one cold `has()`.
    probeCount: plan.probes(0).length + plan.probes(1).length,
    loadPuts: loads.reduce((n, r) => n + r.put, 0),
    loadGets: loads.reduce((n, r) => n + r.get, 0),
    // A cold `count()` is one request (the row's pointer); a cold `has()` a pointer, a tail and the range of its chunk.
    count: { gets: 1 },
    has: { gets: 3 },
    // One cold `intersect` or `intersectCount`.
    intersect: {
      gets: intersectGets,
      pointer: operands,
      tail: operands,
      range: sides[0].ranges + sides[1].ranges,
      rangeBytes: sides[0].rangeBytes + sides[1].rangeBytes,
    },
    expected: plan.expected,
  };
}

/**
 * The requests of a run of `rounds` rounds over the described shapes: the loads of both sides, `rounds` cold `intersect`
 * and `rounds` cold `intersectCount`, and a cold `count` (the row's pointer) per side and round.
 */
function requestsOf(shapes, rounds) {
  let put = 0;
  let get = 0;
  for (const s of shapes) {
    put += s.loadPuts;
    get += s.loadGets;
    get += 2 * rounds * s.intersect.gets;
    get += 2 * rounds;
  }
  return { put, get };
}

/** Dollars for a `{ put, get }` tally at `prices` (`{ putPerMillion, getPerMillion }`): PUT-class and GET-class. */
function dollars(tally, prices) {
  return (tally.put * prices.putPerMillion + tally.get * prices.getPerMillion) / 1e6;
}

/** The storage dollars a month for `bytes` at `perGiBMonth`. */
const storageMonth = (bytes, perGiBMonth) => (bytes / 1024 ** 3) * perGiBMonth;

/**
 * The lines the projection prints: for each shape its segments, object bytes, parts, the requests of a cold read and
 * the bytes it reads, then the totals and the price. `prices` is `{ putPerMillion, getPerMillion, storagePerGiBMonth }`.
 */
function projectionLines({ shapes, rounds, prices, ceiling }) {
  const pad = (v, w) => String(v).padStart(w);
  const lines = [];
  lines.push(
    `  ${'shape'.padEnd(6)} ${'ids/segment'.padStart(13)} ${'chunks'.padStart(7)} ${'object B'.padStart(12)} ${'parts'.padStart(6)} ` +
      `${'load PUT'.padStart(9)} ${'read GET'.padStart(9)} ${'range B/read'.padStart(14)} ${'result ids'.padStart(12)}`,
  );
  for (const s of shapes) {
    lines.push(
      `  ${s.kind.padEnd(6)} ${pad(s.ids, 13)} ${pad(s.chunks, 7)} ${pad(s.sides[0].objectBytes, 12)} ${pad(s.sides[0].parts, 6)} ` +
        `${pad(s.loadPuts / 2, 9)} ${pad(s.intersect.gets, 9)} ${pad(s.intersect.rangeBytes, 14)} ${pad(s.expected.count, 12)}`,
    );
  }
  const total = requestsOf(shapes, rounds);
  const price = dollars(total, prices);
  const bytes = shapes.reduce((n, s) => n + s.objectBytes, 0);
  lines.push(
    `  ${rounds} rounds of a cold intersect and a cold intersectCount per shape, each on a store that has read nothing`,
  );
  lines.push(`  requests     ${total.put} PUT-class, ${total.get} GET-class (derived)`);
  lines.push(
    `  object bytes ${bytes} in all, ${(bytes / 1024 ** 3).toFixed(3)} GiB (derived: ` +
      `${(storageMonth(bytes, prices.storagePerGiBMonth) / 30).toFixed(6)} dollars a day while they exist)`,
  );
  lines.push(
    `  projected $  ${price.toFixed(6)}` +
      (ceiling === undefined ? '' : ` against a ceiling of $${ceiling}`),
  );
  return { lines, total, price, bytes };
}

module.exports = {
  PART_BYTES,
  calibrateObject,
  indexEntryBytes,
  rangesFor,
  describeShape,
  requestsOf,
  dollars,
  storageMonth,
  projectionLines,
};
