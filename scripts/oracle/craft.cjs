'use strict';
/**
 * Portable-roaring bytes written field by field, so the generator can hand CRoaring a payload no writer would produce.
 *
 * The layout: a cookie (12346 followed by a `u32` container count, or 12347 with `count - 1` in its high half); under
 * 12347, one flag bit per container marking its run containers; a `(key, cardinality - 1)` pair per container; a `u32`
 * offset per container (always under 12346, and under 12347 only from four containers up); then the bodies. An array
 * body is its `u16` values, a bitset body is 8,192 bytes, a run body is a `u16` run count and `(start, length - 1)`
 * pairs.
 *
 * A container is `{ key, kind: 'array', values }`, `{ key, kind: 'bitset', values | all }` or `{ key, kind: 'run',
 * runs: [[start, length - 1], ...] }`, each with an optional `cardinality` that replaces the header's. Options:
 * `runCookie` (default: any run container), `flags` (the flag bytes, default the run containers), `offsets` (`false`
 * for none, or a list that replaces the true ones).
 */

function popcount(bits) {
  let n = 0;
  for (const byte of bits) for (let b = byte; b !== 0; b &= b - 1) n++;
  return n;
}

function bitsOf(c) {
  const bits = new Uint8Array(8_192);
  if (c.all) bits.fill(0xff);
  else for (const v of c.values) bits[v >>> 3] |= 1 << (v & 7);
  return bits;
}

function body(c) {
  if (c.kind === 'bitset') return bitsOf(c);
  const u16s = c.kind === 'array' ? c.values : [c.runs.length, ...c.runs.flat()];
  const out = new Uint8Array(u16s.length * 2);
  const view = new DataView(out.buffer);
  u16s.forEach((v, i) => view.setUint16(i * 2, v, true));
  return out;
}

function cardinalityOf(c) {
  if (c.cardinality !== undefined) return c.cardinality;
  if (c.kind === 'array') return c.values.length;
  if (c.kind === 'bitset') return popcount(bitsOf(c));
  return c.runs.reduce((sum, [, length]) => sum + length + 1, 0);
}

function craft(containers, options = {}) {
  const n = containers.length;
  const runCookie = options.runCookie ?? containers.some((c) => c.kind === 'run');
  const flagBytes = runCookie ? (n + 7) >>> 3 : 0;
  const hasOffsets = options.offsets === false ? false : !runCookie || n >= 4;
  const descriptive = (runCookie ? 4 : 8) + flagBytes;
  const headerBytes = descriptive + n * 4 + (hasOffsets ? n * 4 : 0);
  const bodies = containers.map(body);
  const out = new Uint8Array(headerBytes + bodies.reduce((sum, b) => sum + b.length, 0));
  const view = new DataView(out.buffer);
  if (runCookie) {
    view.setUint32(0, (12_347 | ((n - 1) << 16)) >>> 0, true);
    if (options.flags) options.flags.forEach((f, i) => (out[4 + i] = f));
    else
      containers.forEach((c, i) => {
        if (c.kind === 'run') out[4 + (i >>> 3)] |= 1 << (i & 7);
      });
  } else {
    view.setUint32(0, 12_346, true);
    view.setUint32(4, n, true);
  }
  let at = headerBytes;
  containers.forEach((c, i) => {
    view.setUint16(descriptive + i * 4, c.key, true);
    view.setUint16(descriptive + i * 4 + 2, (cardinalityOf(c) - 1) & 0xffff, true);
    if (hasOffsets) {
      const given = Array.isArray(options.offsets) ? options.offsets[i] : undefined;
      view.setUint32(descriptive + n * 4 + i * 4, given ?? at, true);
    }
    out.set(bodies[i], at);
    at += bodies[i].length;
  });
  return out;
}

/** A cookie and a count, then `tail` zero bytes: a header that promises containers it does not hold. */
function headerOnly(cookie, count, tail = 0) {
  const out = new Uint8Array(8 + tail);
  new DataView(out.buffer).setUint32(0, cookie, true);
  new DataView(out.buffer).setUint32(4, count, true);
  return out;
}

module.exports = { craft, headerOnly };
