/**
 * The portable-roaring bytes of a whole bitmap, written from the format alone, and a naive reader for them.
 *
 * {@link portableBytes} writes what `docs/format.md` section 3 and the Roaring format specification say, with no
 * reference to any implementation: a bitmap is a cookie, a descriptive header, an offset header where the format has
 * one, and one container per 16-bit key. {@link naiveDecode} reads those bytes back to a sorted id list, written for
 * clarity and not speed, and refuses everything the format forbids. Neither borrows code from the TypeScript codec, so
 * a test can hold the codec to them, and both are held to CRoaring's recorded answers by the golden files
 * (`tests/golden/roaring/`).
 *
 * THE FORMAT, in the words this file relies on:
 *
 *   - a chunk is the ids that share their high 16 bits (its key); its values are the low 16 bits;
 *   - a run is a maximal sequence of consecutive values; a run body is `2 + 4 * runs` bytes;
 *   - the plain body is `2 * cardinality` (an array) up to 4,096 values, else 8,192 (a bitset);
 *   - the stored form is a run only when its body is strictly smaller than the plain body, so a tie stays an array
 *     (the specification recommends a run only when it is "no larger than" the other forms; this repository and
 *     CRoaring 4.5.0 keep the array at a tie);
 *   - without a run container the cookie is 12346, followed by the container count and an offset for every container;
 *   - with one it is 12347 with `count - 1` in its high half, then one flag bit per container (bit `i` of byte
 *     `i / 8`) marking the runs, and the offset header is present only from four containers up;
 *   - then a `(key, cardinality - 1)` pair per container, the offsets, and the bodies in key order.
 */

const ARRAY_MAX = 4_096;
const BITSET_BODY_BYTES = 8_192;
const COOKIE_NO_RUNS = 12_346;
const COOKIE_RUNS = 12_347;
const NO_OFFSET_BELOW = 4;

/** The ids of `ids` grouped by chunk: ascending chunk key, each with its ascending remainders. */
export function chunksOf(ids: readonly number[]): Array<{ key: number; lows: number[] }> {
  const out: Array<{ key: number; lows: number[] }> = [];
  for (const id of ids) {
    const key = Math.floor(id / 65_536);
    const last = out[out.length - 1];
    if (last !== undefined && last.key === key) last.lows.push(id - key * 65_536);
    else out.push({ key, lows: [id - key * 65_536] });
  }
  return out;
}

/** The maximal runs of ascending `values`, as `[start, length - 1]`. */
function runsOf(values: readonly number[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < values.length;) {
    let j = i;
    while (j + 1 < values.length && values[j + 1] === values[j]! + 1) j++;
    out.push([values[i]!, j - i]);
    i = j + 1;
  }
  return out;
}

interface Container {
  readonly key: number;
  readonly lows: readonly number[];
  readonly runs: ReadonlyArray<[number, number]>;
  readonly isRun: boolean;
  readonly bodyBytes: number;
}

function plainBody(card: number): number {
  return card <= ARRAY_MAX ? 2 * card : BITSET_BODY_BYTES;
}

function container(
  key: number,
  lows: readonly number[],
  form: 'plain' | 'optimized' | 'ranges',
): Container {
  const runs = runsOf(lows);
  const isRun =
    form === 'ranges' || (form === 'optimized' && 2 + 4 * runs.length < plainBody(lows.length));
  return {
    key,
    lows,
    runs,
    isRun,
    bodyBytes: isRun ? 2 + 4 * runs.length : plainBody(lows.length),
  };
}

/**
 * The bytes of the whole bitmap of the ascending distinct `ids` (any 32-bit id), in one of three forms:
 *
 *   - `plain`: what a bitmap built from ids and never re-encoded serializes to (what the export path writes). No
 *     container is a run, so the cookie is 12346 and each container is an array up to 4,096 values and a bitset above;
 *   - `optimized`: the canonical stored form, which depends on the set alone: each container is a run exactly when its
 *     run body is strictly smaller than its plain body, and the cookie is 12347 when any container is;
 *   - `ranges`: every container is a run container holding the maximal runs of its values, however large that is, the
 *     shape a writer that adds each run as one range leaves (a valid but not canonical payload: the run is kept where
 *     an array or bitset is smaller or equal). `golden-reads` holds this form byte for byte to the recorded
 *     payloads of a writer that adds each run as one range where every container is a run (two small containers,
 *     one run of all 65,536 values, one run long enough to be bitset-sized). It does not match that writer on
 *     purpose where the writer leaves something else: a chunk that starts with a lone value, or holds a few short
 *     runs, stays an array (the recorded "a single value stays an array" and "a lone value, then runs" payloads), and
 *     thousands of short runs become a bitset (the recorded "more than 2,048 runs" payload). This form writes the
 *     run container there; each is the same set and the golden-reads tests say so.
 */
export function portableBytes(
  ids: readonly number[],
  form: 'plain' | 'optimized' | 'ranges',
): Uint8Array {
  let previous = -1;
  for (const id of ids) {
    if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff)
      throw new RangeError(`${id} is not a 32-bit id`);
    if (id <= previous) throw new RangeError('ids must be strictly ascending');
    previous = id;
  }
  const containers = chunksOf(ids).map(({ key, lows }) => container(key, lows, form));
  const n = containers.length;
  const runCookie = containers.some((c) => c.isRun);
  const flagBytes = runCookie ? (n + 7) >>> 3 : 0;
  const hasOffsets = !runCookie || n >= NO_OFFSET_BELOW;
  const descriptive = (runCookie ? 4 : 8) + flagBytes;
  const headerBytes = descriptive + 4 * n + (hasOffsets ? 4 * n : 0);
  const out = new Uint8Array(headerBytes + containers.reduce((sum, c) => sum + c.bodyBytes, 0));
  const view = new DataView(out.buffer);
  if (runCookie) {
    view.setUint32(0, (COOKIE_RUNS | ((n - 1) << 16)) >>> 0, true);
  } else {
    view.setUint32(0, COOKIE_NO_RUNS, true);
    view.setUint32(4, n, true);
  }
  let at = headerBytes;
  containers.forEach((c, i) => {
    if (c.isRun) out[4 + (i >>> 3)]! |= 1 << (i & 7);
    view.setUint16(descriptive + 4 * i, c.key, true);
    view.setUint16(descriptive + 4 * i + 2, c.lows.length - 1, true);
    if (hasOffsets) view.setUint32(descriptive + 4 * n + 4 * i, at, true);
    if (c.isRun) {
      view.setUint16(at, c.runs.length, true);
      c.runs.forEach(([start, extra], r) => {
        view.setUint16(at + 2 + 4 * r, start, true);
        view.setUint16(at + 4 + 4 * r, extra, true);
      });
    } else if (c.lows.length <= ARRAY_MAX) {
      c.lows.forEach((v, k) => view.setUint16(at + 2 * k, v, true));
    } else {
      for (const v of c.lows) out[at + (v >>> 3)]! |= 1 << (v & 7);
    }
    at += c.bodyBytes;
  });
  return out;
}

/** The plain form of a whole bitmap: see {@link portableBytes}. */
export function plainRuleBytes(ids: readonly number[]): Uint8Array {
  return portableBytes(ids, 'plain');
}

/**
 * The stored payload of one chunk (values 0 to 65,535, at least one, ascending and distinct): the optimized form of a
 * bitmap whose ids are all remainders, so a single container under key 0.
 */
export function ruleBytes(values: readonly number[]): Uint8Array {
  const card = values.length;
  if (card === 0 || card > 65_536)
    throw new RangeError(`a chunk holds 1 to 65,536 values, not ${card}`);
  for (const v of values) {
    if (!Number.isInteger(v) || v < 0 || v > 65_535)
      throw new RangeError(`${v} is not a remainder`);
  }
  return portableBytes(values, 'optimized');
}

// --- The naive reader ----------------------------------------------------------------------------------------------

/** A refusal by {@link naiveDecode}: bytes the format does not allow. */
export class NaiveDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NaiveDecodeError';
  }
}

function refuse(message: string): never {
  throw new NaiveDecodeError(message);
}

/**
 * The ascending ids of exactly one portable bitmap, or a {@link NaiveDecodeError}. Refused: a cookie other than 12346
 * or 12347, a header or body that does not fit the bytes, a container count above 65,536, container keys that do not
 * ascend, an offset that is not where its container starts (and a missing one from four containers under the run
 * cookie), array values that do not ascend, a bitset whose popcount is not its stated cardinality, a run container
 * with no runs, runs that do not ascend, that overlap, touch or leave their container, a run container whose stated
 * cardinality is not what its runs cover, and any byte after the bitmap. An empty buffer is not a bitmap.
 */
export function naiveDecode(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (end: number, what: string): void => {
    if (end > bytes.length) refuse(`${what} runs past the end of the ${bytes.length} bytes`);
  };
  need(4, 'the cookie');
  const cookie = view.getUint32(0, true);
  let count: number;
  let at: number;
  let runFlags: (i: number) => boolean;
  let runCookie = false;
  if (cookie === COOKIE_NO_RUNS) {
    need(8, 'the container count');
    count = view.getUint32(4, true);
    at = 8;
    runFlags = () => false;
  } else if ((cookie & 0xffff) === COOKIE_RUNS) {
    runCookie = true;
    count = (cookie >>> 16) + 1;
    const flagBytes = (count + 7) >>> 3;
    need(4 + flagBytes, 'the run flags');
    at = 4 + flagBytes;
    runFlags = (i) => ((bytes[4 + (i >>> 3)]! >>> (i & 7)) & 1) === 1;
  } else {
    return refuse(`cookie ${cookie} is neither ${COOKIE_NO_RUNS} nor ${COOKIE_RUNS}`);
  }
  if (count > 65_536) refuse(`a bitmap holds at most 65,536 containers, not ${count}`);
  const hasOffsets = !runCookie || count >= NO_OFFSET_BELOW;
  need(at + 4 * count + (hasOffsets ? 4 * count : 0), 'the header');
  const keys: number[] = [];
  const cards: number[] = [];
  for (let i = 0; i < count; i++) {
    keys.push(view.getUint16(at + 4 * i, true));
    cards.push(view.getUint16(at + 4 * i + 2, true) + 1);
    if (i > 0 && keys[i]! <= keys[i - 1]!) refuse('container keys must strictly ascend');
  }
  const offsetsAt = at + 4 * count;
  let cursor = offsetsAt + (hasOffsets ? 4 * count : 0);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    if (hasOffsets && view.getUint32(offsetsAt + 4 * i, true) !== cursor) {
      refuse(`the offset of container ${i} is not where it starts (${cursor})`);
    }
    const base = keys[i]! * 65_536;
    const card = cards[i]!;
    if (runFlags(i)) {
      need(cursor + 2, `the run count of container ${i}`);
      const runs = view.getUint16(cursor, true);
      if (runs === 0) refuse(`run container ${i} holds no runs`);
      need(cursor + 2 + 4 * runs, `the runs of container ${i}`);
      let covered = 0;
      let next = 0;
      for (let r = 0; r < runs; r++) {
        const start = view.getUint16(cursor + 2 + 4 * r, true);
        const last = start + view.getUint16(cursor + 4 + 4 * r, true);
        if (r > 0 && start < next) refuse(`runs of container ${i} overlap or are out of order`);
        if (r > 0 && start === next) refuse(`runs of container ${i} touch`);
        if (last > 65_535) refuse(`a run of container ${i} leaves its container`);
        for (let v = start; v <= last; v++) out.push(base + v);
        covered += last - start + 1;
        next = last + 1;
      }
      if (covered !== card)
        refuse(`run container ${i} states ${card} values and its runs cover ${covered}`);
      cursor += 2 + 4 * runs;
    } else if (card <= ARRAY_MAX) {
      need(cursor + 2 * card, `the values of container ${i}`);
      for (let k = 0; k < card; k++) {
        const v = view.getUint16(cursor + 2 * k, true);
        if (k > 0 && v <= view.getUint16(cursor + 2 * k - 2, true))
          refuse(`array ${i} does not strictly ascend`);
        out.push(base + v);
      }
      cursor += 2 * card;
    } else {
      need(cursor + BITSET_BODY_BYTES, `the bits of container ${i}`);
      let seen = 0;
      for (let v = 0; v < 65_536; v++) {
        if (((bytes[cursor + (v >>> 3)]! >>> (v & 7)) & 1) === 1) {
          out.push(base + v);
          seen++;
        }
      }
      if (seen !== card) refuse(`bitset ${i} states ${card} values and holds ${seen}`);
      cursor += BITSET_BODY_BYTES;
    }
  }
  if (cursor !== bytes.length) refuse(`${bytes.length - cursor} bytes follow the bitmap`);
  return out;
}
