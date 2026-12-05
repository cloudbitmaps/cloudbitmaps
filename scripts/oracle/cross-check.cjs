'use strict';
/**
 * A bounded random cross-check of the TypeScript Roaring codec against a live CRoaring (the `roaring` package installed
 * in a folder the caller names), for the bytes the codec writes and the bytes it reads.
 *
 *   node scripts/oracle/cross-check.cjs --roaring-from <dir> [--cases N] [--seed S] [--budget-seconds T]
 *
 * For each seeded random set (`randomSpec` in `live-check-lib.cjs`: one to six chunks of the shapes the golden corpus
 * uses, keys spread over the 32-bit range, container-kind boundaries and run ties among them):
 *
 *   bytes   the codec's `serialize()` equals CRoaring's portable bytes for the plain form (built from ids), and after
 *           `optimize()` equals CRoaring's after `removeRunCompression()` and `runOptimize()`;
 *   reads   the codec decodes three byte forms written by CRoaring (plain, optimized, and every container a run through
 *           `addRange`) to exactly the set, with the size CRoaring reports; and CRoaring decodes the two byte forms the
 *           codec wrote to exactly the set.
 *
 * It stops at `--cases` (default 200) or `--budget-seconds` (default 120), whichever comes first, and says "ran N of M".
 * A run that the budget stopped before `min(--cases, 100)` cases ran fails: a slow machine must not pass on a handful
 * of cases. The codec is bundled from `packages/roaring/src` with esbuild, so nothing needs building. Exit 0: every case
 * agreed and enough ran; 1: a disagreement (printed with its case number, seed and first difference) or a shortfall; 2: the
 * script could not run (a missing option, `roaring` not found or not the pinned version).
 */
const { Buffer } = require('node:buffer');
const path = require('node:path');
const { createRequire } = require('node:module');
const { buildSet } = require('./corpus.cjs');
const lib = require('./live-check-lib.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const CAP = 1 << 28;
/** The fewest cases a run may stop at, on its time budget, and still pass (a run asked for fewer must run them all). */
const MIN_CASES = 100;

function loadCodec() {
  const { buildSync } = require('esbuild');
  const rr = path.join(ROOT, 'packages', 'roaring');
  const out = buildSync({
    stdin: {
      contents: `export { tsRoaringCodec } from './src/ts-roaring/bitmap';\n`,
      resolveDir: rr,
      sourcefile: 'oracle-cross-check-entry.ts',
      loader: 'ts',
    },
    tsconfig: path.join(rr, 'tsconfig.json'),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'error',
  });
  const mod = { exports: {} };
  const req = createRequire(path.join(rr, 'package.json'));
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports.tsRoaringCodec;
}

function loadRoaring(from) {
  const req = createRequire(path.join(path.resolve(from), 'noop.js'));
  const roaring = req('roaring');
  const pkg = req('roaring/package.json');
  if (pkg.version !== lib.ROARING_VERSION || pkg.roaring_version !== lib.CROARING_VERSION)
    throw new Error(
      `roaring ${pkg.version} (CRoaring ${pkg.roaring_version}) is installed in ${from}; the check is written for roaring ${lib.ROARING_VERSION} (CRoaring ${lib.CROARING_VERSION})`,
    );
  return roaring;
}

const bytesOf = (x) => new Uint8Array(x.buffer, x.byteOffset, x.byteLength);

/**
 * One case. `ts` is the codec, `roaring` the live package, `ids` the ascending distinct set. Returns the problems
 * found, as sentences (empty when the codec and CRoaring agree on everything listed in the header).
 */
function checkCase(ts, roaring, ids) {
  const { RoaringBitmap32, SerializationFormat, DeserializationFormat } = roaring;
  const problems = [];
  const portable = (b) => bytesOf(b.serialize(SerializationFormat.portable));
  const native = new RoaringBitmap32(ids);
  const nativePlain = portable(native);
  const nativeRanges = new RoaringBitmap32();
  for (let i = 0; i < ids.length;) {
    let j = i;
    while (j + 1 < ids.length && ids[j + 1] === ids[j] + 1) j++;
    nativeRanges.addRange(ids[i], ids[j] + 1);
    i = j + 1;
  }
  const nativeRangeBytes = portable(nativeRanges);
  native.removeRunCompression();
  native.runOptimize();
  const nativeOptimized = portable(native);

  const mine = ts.fromValues(ids);
  const tsPlain = mine.serialize();
  const d1 = lib.describeBytes('plain bytes, codec against CRoaring', tsPlain, nativePlain);
  if (d1) problems.push(d1);
  mine.optimize();
  const tsOptimized = mine.serialize();
  const d2 = lib.describeBytes(
    'optimized bytes, codec against CRoaring',
    tsOptimized,
    nativeOptimized,
  );
  if (d2) problems.push(d2);

  for (const [label, bytes] of [
    ['plain', nativePlain],
    ['optimized', nativeOptimized],
    ['every container a run', nativeRangeBytes],
  ]) {
    let decoded;
    try {
      decoded = ts.safeDeserialize(bytes, CAP);
    } catch (err) {
      problems.push(
        `codec refused CRoaring's ${label} bytes: ${err instanceof Error ? err.message : err}`,
      );
      continue;
    }
    const d = lib.describeIds(
      `codec reading CRoaring's ${label} bytes`,
      decoded.toUint32Array(),
      ids,
    );
    if (d) problems.push(d);
    if (decoded.size !== ids.length)
      problems.push(
        `codec reading CRoaring's ${label} bytes: size ${decoded.size}, expected ${ids.length}`,
      );
  }
  for (const [label, bytes] of [
    ['plain', tsPlain],
    ['optimized', tsOptimized],
  ]) {
    let decoded;
    try {
      decoded = RoaringBitmap32.deserialize(Buffer.from(bytes), DeserializationFormat.portable);
    } catch (err) {
      problems.push(
        `CRoaring refused the codec's ${label} bytes: ${err instanceof Error ? err.message : err}`,
      );
      continue;
    }
    const d = lib.describeIds(
      `CRoaring reading the codec's ${label} bytes`,
      Array.from(decoded.toUint32Array()),
      ids,
    );
    if (d) problems.push(d);
  }
  return problems;
}

/** Runs up to `cases` seeded cases or `budgetMs`; returns `{ ran, failures: [{ case, problems }] }`. */
function run({ ts, roaring, cases, seed, budgetMs, log }) {
  const started = Date.now();
  const failures = [];
  let ran = 0;
  for (let n = 0; n < cases && Date.now() - started < budgetMs; n++) {
    const caseSeed = seed * 100_000 + n;
    const ids = buildSet(lib.randomSpec(caseSeed));
    const problems = checkCase(ts, roaring, ids);
    ran++;
    if (problems.length > 0) {
      failures.push({ case: n, seed: caseSeed, problems });
      log(`case ${n} (seed ${caseSeed}, ${ids.length} ids): ${problems.join('; ')}`);
    }
  }
  return { ran, failures };
}

/** The cases a passing run must have run: all it was asked for, up to `MIN_CASES`. */
const requiredCases = (cases) => Math.min(cases, MIN_CASES);

/** The exit status for a finished run: 0 when nothing disagreed and enough cases ran, else 1. */
function exitStatus({ ran, cases, failures }) {
  return failures.length === 0 && ran >= requiredCases(cases) ? 0 : 1;
}

module.exports = { checkCase, run, loadCodec, loadRoaring, exitStatus, requiredCases, MIN_CASES };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const take = (name) => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  let opts;
  try {
    const from = take('--roaring-from');
    if (!from) throw new lib.UsageError('--roaring-from <dir> is required');
    opts = {
      from,
      ...lib.parseArgs([
        '--cases',
        take('--cases') ?? '200',
        '--seed',
        take('--seed') ?? '1',
        '--budget-seconds',
        take('--budget-seconds') ?? '120',
      ]),
    };
  } catch (err) {
    console.error(`cross-check: ${err.message}`);
    process.exit(2);
  }
  let roaring;
  let ts;
  try {
    roaring = loadRoaring(opts.from);
    ts = loadCodec();
  } catch (err) {
    console.error(`cross-check: ${err instanceof Error ? err.message : err}`);
    process.exit(2);
  }
  const { ran, failures } = run({
    ts,
    roaring,
    cases: opts.cases,
    seed: opts.seed,
    budgetMs: opts.budgetSeconds * 1000,
    log: (m) => console.error(`cross-check: ${m}`),
  });
  console.log(
    `cross-check: ran ${ran} of ${opts.cases} cases (seed ${opts.seed}), ${failures.length} disagreement(s)`,
  );
  const status = exitStatus({ ran, cases: opts.cases, failures });
  if (failures.length === 0 && status === 1)
    console.error(
      `cross-check: only ${ran} of ${opts.cases} cases ran inside the ${opts.budgetSeconds} second budget; at least ${requiredCases(opts.cases)} must run`,
    );
  process.exit(status);
}
