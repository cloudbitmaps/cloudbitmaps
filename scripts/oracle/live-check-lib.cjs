'use strict';
/**
 * The parts of the live CRoaring check that need no network, no install and no native library, so a test can fire
 * each one: the pinned versions, the seeded random cases, the byte comparison, the folder comparison and the
 * argument reading. `live-check.cjs` and `cross-check.cjs` use them; `scripts/oracle/README.md` says how the whole
 * check fits together.
 */
const fs = require('node:fs');
const path = require('node:path');
const { prng } = require('./corpus.cjs');

/** The one `roaring` version the live check installs; CRoaring 4.5.0 is inside it. */
const ROARING_VERSION = '2.7.0';
const CROARING_VERSION = '4.5.0';

/** The command-line options and their defaults. Unknown options and malformed numbers are refused. */
const DEFAULTS = {
  work: undefined,
  keep: false,
  bench: true,
  goldens: true,
  crossCheck: true,
  cases: 200,
  seed: 1,
  budgetSeconds: 120,
  benchOnly: undefined,
};

class UsageError extends Error {}

function parseArgs(argv) {
  const out = { ...DEFAULTS };
  const number = (name, value, min) => {
    const n = Number(value);
    if (value === undefined || !Number.isInteger(n) || n < min)
      throw new UsageError(
        `${name} needs a whole number of at least ${min}, got ${JSON.stringify(value)}`,
      );
    return n;
  };
  const text = (name, value) => {
    if (value === undefined || value.startsWith('--'))
      throw new UsageError(`${name} needs a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keep') out.keep = true;
    else if (a === '--no-bench') out.bench = false;
    else if (a === '--no-goldens') out.goldens = false;
    else if (a === '--no-cross-check') out.crossCheck = false;
    else if (a === '--work') out.work = text(a, argv[++i]);
    else if (a === '--bench-only') out.benchOnly = text(a, argv[++i]);
    else if (a === '--cases') out.cases = number(a, argv[++i], 1);
    else if (a === '--seed') out.seed = number(a, argv[++i], 0);
    else if (a === '--budget-seconds') out.budgetSeconds = number(a, argv[++i], 1);
    else throw new UsageError(`unknown option ${a}`);
  }
  if (!out.bench && !out.goldens && !out.crossCheck)
    throw new UsageError('every check is switched off: nothing would run');
  return out;
}

/** True when `child` is `parent` or lies under it (both resolved, so `..` and a trailing slash do not matter). */
function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The index of the first byte at which two byte arrays differ, `-1` when equal, and the shorter length when one is a prefix of the other. */
function firstDifference(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

/** A sentence naming where two byte arrays differ, or `undefined` when they are equal. */
function describeBytes(label, a, b) {
  const at = firstDifference(a, b);
  if (at === -1) return undefined;
  return `${label}: ${a.length} bytes against ${b.length}, first difference at byte ${at}`;
}

/** The same ascending values: the first position where two id lists differ, as a sentence, or `undefined`. */
function describeIds(label, got, want) {
  if (got.length !== want.length) return `${label}: ${got.length} ids against ${want.length}`;
  for (let i = 0; i < got.length; i++)
    if (got[i] !== want[i]) return `${label}: id ${i} is ${got[i]}, expected ${want[i]}`;
  return undefined;
}

const SHAPE_KINDS = ['sparse', 'boundary', 'dense', 'cluster', 'runs', 'tie', 'band', 'holes'];
const KEY_EDGES = [0, 1, 0x7fff, 0x8000, 0xfffe, 0xffff];

/**
 * A seeded random set spec for `buildSet` (corpus.cjs): one to six chunks, their keys drawn from a spread that includes
 * the edges of the 32-bit range, each chunk one of the shapes the golden corpus uses (the container-kind boundaries
 * among them: 4,095 to 4,097 values, run and array ties, the band where runs are cheaper than a bitset by a hair, a full
 * chunk with holes). The same seed always gives the same spec.
 */
function randomSpec(seed) {
  const next = prng(seed * 7919 + 13);
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const chunks = int(1, 6);
  const keys = new Set();
  while (keys.size < chunks) keys.add(next() < 0.3 ? pick(KEY_EDGES) : int(0, 0xffff));
  return [...keys].map((key) => {
    const kind = pick(SHAPE_KINDS);
    const s = int(0, 0x7fffffff);
    let shape;
    switch (kind) {
      case 'sparse':
        shape = { kind, seed: s, card: int(1, 4094) };
        break;
      case 'boundary':
        shape = { kind, seed: s, card: int(4095, 4097) };
        break;
      case 'dense':
        shape = { kind, seed: s, card: int(4098, 65_536) };
        break;
      case 'cluster': {
        const width = int(64, 20_000);
        shape = { kind, seed: s, card: int(1, width), centre: int(0, 65_535), width };
        break;
      }
      case 'runs':
        shape = { kind, seed: s, runs: int(1, 1500), maxLen: int(1, 40) };
        break;
      case 'tie':
        shape = { kind, seed: s, runs: int(50, 1500), delta: int(-2, 2) };
        break;
      case 'band':
        shape = { kind, seed: s, runs: int(2040, 2060) };
        break;
      default:
        shape = { kind, seed: s, removed: int(1, 200) };
    }
    return { key, shape };
  });
}

/** Every file under `dir` as `relative path -> bytes`, in a sorted walk. Symbolic links are refused. */
function readTree(dir, base = dir, out = new Map()) {
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((x, y) => (x.name < y.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`${full} is a symbolic link`);
    if (entry.isDirectory()) readTree(full, base, out);
    else out.set(path.relative(base, full).split(path.sep).join('/'), fs.readFileSync(full));
  }
  return out;
}

/**
 * Compares two folders byte for byte, skipping the relative paths in `ignore`. Returns one sentence per problem: a file
 * only one side has, or a file whose bytes differ (with the first differing byte). An empty list means identical.
 */
function compareTrees(committedDir, regeneratedDir, ignore = []) {
  const left = readTree(committedDir);
  const right = readTree(regeneratedDir);
  for (const skip of ignore) {
    left.delete(skip);
    right.delete(skip);
  }
  const problems = [];
  for (const [file, bytes] of left) {
    const other = right.get(file);
    if (other === undefined) problems.push(`${file}: committed, not regenerated`);
    else {
      const d = describeBytes(file, bytes, other);
      if (d !== undefined) problems.push(d);
    }
  }
  for (const file of right.keys())
    if (!left.has(file)) problems.push(`${file}: regenerated, not committed`);
  return problems;
}

module.exports = {
  ROARING_VERSION,
  CROARING_VERSION,
  DEFAULTS,
  UsageError,
  parseArgs,
  isInside,
  firstDifference,
  describeBytes,
  describeIds,
  randomSpec,
  readTree,
  compareTrees,
};
