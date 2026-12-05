'use strict';
/**
 * Writes the golden files under `tests/golden/roaring/`: what the pinned CRoaring writes, reads and answers for a fixed,
 * seeded set of cases, so the tests can hold the TypeScript codec to it without the `roaring` package installed.
 *
 *   node scripts/oracle/generate-goldens.cjs [--out <dir>] [--roaring-from <dir>]
 *
 * `--out` is the folder to write (default `tests/golden/roaring`); another folder gets a copy of `spec/` too, so
 * `diff -r tests/golden/roaring <dir>` differs only by the committed `README.md`. Nothing in the folder is replaced until
 * every answer is computed, so a refusal midway leaves it as it was. `--roaring-from` is a folder whose `node_modules`
 * holds `roaring` (default: wherever Node resolves it from this script, the repo's install today). It refuses any
 * `roaring` other than 2.7.0, which bundles CRoaring 4.5.0. Everything is seeded and nothing carries a date, so a second
 * run writes byte-identical files. The two format-specification sample files in `<out>/spec/` are read, never fetched:
 * they are checked against their recorded digests and against the recipe the specification states for them.
 *
 * `tests/golden/roaring/README.md` says what is written and how to run this in a throwaway folder.
 */
const { Buffer } = require('node:buffer');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { buildRecipe } = require('./corpus.cjs');
const { byteCases, readCases, prefixCases, opCases } = require('./cases.cjs');

const PINNED_ROARING = '2.7.0';
const PINNED_CROARING = '4.5.0';
const ROARING_INTEGRITY =
  'sha512-gNVeV5H+xb2DB/umdvlPbTrKuCn8zexy6ROkfPL4FcSWxOGWrxfQz0pZeZER+kQLrSoPcz3BolYPM6eFYm96XQ==';
/** Raw bytes are stored up to this many; above it only the length and SHA-256 are, with the recipe that rebuilds them. */
const RAW_LIMIT = 16 * 1024;
const SPEC_REPO = 'https://github.com/RoaringBitmap/RoaringFormatSpec';
const SPEC_COMMIT = 'e7b5d62c8c0535b469a5831b392c3d8bc7c7dfba';
const SPEC_FILES = [
  {
    file: 'bitmapwithoutruns.bin',
    sha256: 'd719ae2e0150a362ef7cf51c361527585891f01460b1a92bcfb6a7257282a442',
    form: 'serialized without run containers',
  },
  {
    file: 'bitmapwithruns.bin',
    sha256: '1f1909bfdd354fa2f0694fe88b8076833ca5383ad9fc3f68f2709c84a2ab70e3',
    form: 'serialized with run containers',
  },
];
/** The values the specification's Java example adds: multiples of 1000 below 100,000, `3 * k` for k in [100,000, 200,000), and [700,000, 800,000). */
const SPEC_RECIPE = {
  k: 'union',
  parts: [
    { k: 'multiples', from: 0, to: 100_000, step: 1_000, scale: 1 },
    { k: 'multiples', from: 100_000, to: 200_000, step: 1, scale: 3 },
    { k: 'range', from: 700_000, count: 100_000 },
  ],
};

/** With `--roaring-from`, the integrity npm recorded for the downloaded tarball must be the one the goldens name. */
function checkIntegrity(dir) {
  const lock = path.join(dir, 'package-lock.json');
  if (!fs.existsSync(lock)) throw new Error(`${lock} is missing: install roaring there with npm`);
  const got = JSON.parse(fs.readFileSync(lock, 'utf8')).packages?.['node_modules/roaring']
    ?.integrity;
  if (got !== ROARING_INTEGRITY) {
    throw new Error(
      `${lock} records roaring's integrity as ${got}; the goldens name ${ROARING_INTEGRITY}`,
    );
  }
}

function arg(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

const COMMITTED = path.join(__dirname, '..', '..', 'tests', 'golden', 'roaring');
const out = path.resolve(arg('--out') ?? COMMITTED);
/** Everything is written here first and moved into `out` only once every answer is computed. */
const stage = path.join(path.dirname(out), `.${path.basename(out)}.staging-${process.pid}`);
process.on('exit', () => fs.rmSync(stage, { recursive: true, force: true }));
const from = arg('--roaring-from');
const requireRoaring = from ? createRequire(path.join(path.resolve(from), 'noop.js')) : require;
const roaring = requireRoaring('roaring');
if (from) checkIntegrity(path.resolve(from));
const installed = requireRoaring('roaring/package.json');
if (installed.version !== PINNED_ROARING || installed.roaring_version !== PINNED_CROARING) {
  throw new Error(
    `roaring ${installed.version} (CRoaring ${installed.roaring_version}) is installed; the goldens are written by roaring ${PINNED_ROARING} (CRoaring ${PINNED_CROARING})`,
  );
}
const { RoaringBitmap32, SerializationFormat, DeserializationFormat } = roaring;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const idsDigest = (list) => sha256(Uint8Array.from(Buffer.from(Uint32Array.from(list).buffer)));
const slug = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const used = new Set();
function uniqueId(name) {
  const id = slug(name);
  if (id === '' || used.has(id))
    throw new Error(`case name "${name}" does not give a unique file name`);
  used.add(id);
  return id;
}

/**
 * Writes `bytes` under `dir/file` when small; returns the manifest record either way. A case whose several answers hold
 * the same bytes (`also`, the records already stored for it) points at the file already written rather than a copy.
 */
function store(dir, file, bytes, also = []) {
  const record = { length: bytes.length, sha256: sha256(bytes) };
  if (bytes.length <= RAW_LIMIT) {
    const twin = also.find((other) => other.sha256 === record.sha256 && other.file !== undefined);
    if (twin) {
      record.file = twin.file;
    } else {
      fs.writeFileSync(path.join(stage, dir, file), bytes);
      record.file = `${dir}/${file}`;
    }
  }
  return record;
}

const portable = (bitmap) => new Uint8Array(bitmap.serialize(SerializationFormat.portable));

/** What CRoaring writes for a bitmap after its canonical re-encoding: `removeRunCompression()` then `runOptimize()`. */
function optimizedBytes(bitmap) {
  bitmap.removeRunCompression();
  bitmap.runOptimize();
  return portable(bitmap);
}

function crOf(list) {
  return new RoaringBitmap32(list);
}

function plainBytes(list, how) {
  const bitmap = how === 'ranges' ? new RoaringBitmap32() : crOf(list);
  if (how === 'ranges') {
    for (let i = 0; i < list.length;) {
      let j = i;
      while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
      bitmap.addRange(list[i], list[j] + 1);
      i = j + 1;
    }
  }
  return portable(bitmap);
}

function decode(bytes) {
  try {
    return RoaringBitmap32.deserialize(Buffer.from(bytes), DeserializationFormat.portable);
  } catch {
    return undefined;
  }
}

fs.rmSync(stage, { recursive: true, force: true });
for (const dir of ['bytes', 'reads', 'ops'])
  fs.mkdirSync(path.join(stage, dir), { recursive: true });

// --- bytes ---------------------------------------------------------------------------------------------------------
const bytes = byteCases().map(([name, recipe]) => {
  const list = buildRecipe(recipe);
  const id = uniqueId(name);
  const optimized = store('bytes', `${id}.optimized.bin`, optimizedBytes(crOf(list)));
  const plain = store('bytes', `${id}.plain.bin`, plainBytes(list, 'plain'), [optimized]);
  return { id, name, recipe, count: list.length, optimized, plain };
});

// --- reads ---------------------------------------------------------------------------------------------------------
const apiBytes = (list, how) => plainBytes(list, how);
/** The bytes CRoaring writes for `list` in one of its other layouts: `croaring` or `unsafe_frozen_croaring`. */
const foreignBytes = (list, format) => {
  const bitmap = crOf(list);
  bitmap.runOptimize();
  return new Uint8Array(bitmap.serialize(SerializationFormat[format]));
};
used.clear();
const reads = [];
function readRecord(name, data, expect, format, rule) {
  const id = uniqueId(name);
  const entry = { id, name, ...store('reads', `${id}.bin`, data), format };
  if (rule !== undefined) entry.rule = rule;
  const bitmap = decode(data);
  entry.croaring = bitmap === undefined ? { verdict: 'rejected' } : { verdict: 'accepted' };
  if (format === 'accepted') {
    if (bitmap === undefined)
      throw new Error(`CRoaring refuses "${name}", which the format accepts`);
    const got = Array.from(bitmap.toUint32Array());
    entry.count = got.length;
    entry.idsSha256 = idsDigest(got);
    if (expect !== undefined) {
      const want = buildRecipe(expect);
      if (want.length !== got.length || idsDigest(want) !== entry.idsSha256) {
        throw new Error(`CRoaring decodes "${name}" to something other than its recipe`);
      }
      entry.expect = expect;
    }
  }
  reads.push(entry);
  return entry;
}
for (const c of readCases({ apiBytes, foreignBytes }))
  readRecord(c.name, c.bytes, c.expect, c.format, c.rule);

const prefixes = [];
for (const [name, data] of prefixCases()) {
  const source = readRecord(`prefixes source: ${name}`, data, undefined, 'accepted');
  const crAccepts = [];
  for (let length = 1; length < data.length; length++) {
    if (decode(data.slice(0, length)) !== undefined) crAccepts.push(length);
  }
  prefixes.push({
    id: uniqueId(`prefixes of ${name}`),
    name: `every proper prefix of ${name}`,
    source: source.id,
    prefixLengths: [1, data.length - 1],
    format: 'rejected',
    rule: 'the header and every body must fit the bytes',
    croaringAcceptedLengths: crAccepts,
  });
}

// --- operations ----------------------------------------------------------------------------------------------------
used.clear();
const OPS = ['and', 'or', 'andNot', 'xor'];
const RUN_COOKIE = [0x3b, 0x30];
/** An operand built from its ids; an `optimized` one is then run-optimized, and a `run:` operand must come out with a run container. */
function operand(name, list, form) {
  const bitmap = crOf(list);
  if (form === 'optimized') bitmap.runOptimize();
  const head = portable(bitmap);
  const hasRuns = head[0] === RUN_COOKIE[0] && head[1] === RUN_COOKIE[1];
  if (name.startsWith('run:') && !hasRuns) {
    throw new Error(`operand "${name}" does not serialize with the run cookie (form ${form})`);
  }
  return bitmap;
}
const ops = opCases().map(([[aName, aRecipe, aForm], [bName, bRecipe, bForm]]) => {
  const a = buildRecipe(aRecipe);
  const b = buildRecipe(bRecipe);
  const id = uniqueId(`${aName} with ${bName}`);
  const results = {};
  for (const op of OPS) {
    const left = operand(aName, a, aForm);
    left[`${op}InPlace`](operand(bName, b, bForm));
    const stored = store('ops', `${id}.${op}.bin`, optimizedBytes(left), Object.values(results));
    results[op] = { count: left.size, ...stored };
  }
  return {
    id,
    left: { name: aName, recipe: aRecipe, form: aForm, count: a.length },
    right: { name: bName, recipe: bRecipe, form: bForm, count: b.length },
    results,
  };
});

// --- the format specification's sample files -----------------------------------------------------------------------
const specRecipeIds = buildRecipe(SPEC_RECIPE);
const spec = SPEC_FILES.map(({ file, sha256: want, form }) => {
  const data = new Uint8Array(fs.readFileSync(path.join(COMMITTED, 'spec', file)));
  if (sha256(data) !== want)
    throw new Error(`spec/${file} is not the file recorded for ${SPEC_COMMIT}`);
  const bitmap = decode(data);
  const got = bitmap === undefined ? [] : Array.from(bitmap.toUint32Array());
  if (got.length !== specRecipeIds.length || idsDigest(got) !== idsDigest(specRecipeIds)) {
    throw new Error(
      `CRoaring decodes spec/${file} to something other than the specification's recipe`,
    );
  }
  return {
    file: `spec/${file}`,
    form,
    url: `${SPEC_REPO}/blob/${SPEC_COMMIT}/testdata/${file}`,
    length: data.length,
    sha256: want,
    count: got.length,
  };
});

// --- the manifest --------------------------------------------------------------------------------------------------
const manifest = {
  generator: 'node scripts/oracle/generate-goldens.cjs',
  roaring: {
    version: installed.version,
    croaring: installed.roaring_version,
    integrity: ROARING_INTEGRITY,
  },
  rawLimitBytes: RAW_LIMIT,
  spec: {
    repository: SPEC_REPO,
    commit: SPEC_COMMIT,
    licence: 'spec/LICENSE',
    recipe: SPEC_RECIPE,
    files: spec,
  },
  bytes,
  reads,
  prefixes,
  ops,
};
/** One line per case, so a regenerated manifest diffs case by case. */
const listed = (items) =>
  `[\n${items.map((item) => `    ${JSON.stringify(item)}`).join(',\n')}\n  ]`;
const text = `{
  "generator": ${JSON.stringify(manifest.generator)},
  "roaring": ${JSON.stringify(manifest.roaring)},
  "rawLimitBytes": ${RAW_LIMIT},
  "spec": ${JSON.stringify(manifest.spec, null, 2).replace(/\n/g, '\n  ')},
  "bytes": ${listed(bytes)},
  "reads": ${listed(reads)},
  "prefixes": ${listed(prefixes)},
  "ops": ${listed(ops)}
}
`;
fs.writeFileSync(path.join(stage, 'manifest.json'), text);

// Every answer is computed: replace the generated parts of `out` (its README is not generated and stays).
fs.mkdirSync(out, { recursive: true });
for (const part of ['bytes', 'reads', 'ops']) {
  fs.rmSync(path.join(out, part), { recursive: true, force: true });
  fs.renameSync(path.join(stage, part), path.join(out, part));
}
fs.renameSync(path.join(stage, 'manifest.json'), path.join(out, 'manifest.json'));
fs.rmSync(stage, { recursive: true, force: true });
if (out !== COMMITTED) {
  fs.mkdirSync(path.join(out, 'spec'), { recursive: true });
  for (const file of [...SPEC_FILES.map((f) => f.file), 'LICENSE']) {
    fs.copyFileSync(path.join(COMMITTED, 'spec', file), path.join(out, 'spec', file));
  }
}
console.log(
  `wrote ${bytes.length} byte cases, ${reads.length} reads, ${prefixes.length} prefix sets, ${ops.length} operation pairs to ${out}`,
);
