# `tests/golden/roaring/` — what CRoaring wrote, read and answered, recorded

These files are the answers of one pinned implementation of the portable Roaring format, **CRoaring 4.5.0 through
`roaring` 2.7.0**, for a fixed set of seeded cases, kept as files so that the tests can hold this repository's own
codec to them without that package being installed in the run. Nothing here is hand-written except this page and the
licence copy: `scripts/oracle/generate-goldens.cjs` writes the rest, and a test fails when a file and the manifest
disagree.

```
 scripts/oracle/cases.cjs        scripts/oracle/generate-goldens.cjs         tests/golden/roaring/
 (what to build: recipes,   -->   builds each case, asks CRoaring            manifest.json   recipes, verdicts, digests
  seeded, no ids dumped)          (roaring 2.7.0, CRoaring 4.5.0)    -->     bytes/          portable bytes, two forms
                                  and writes its answers                     reads/          bytes judged by a reader
                                                                             ops/            and/or/andNot/xor results
 tests/roaring/golden-*.test.ts  <-- rebuild each input from its recipe      spec/           the format spec's sample files
   hold the rule, the codec and a naive reader to the files
```

## What is in the folder

| part | holds | how a test uses it |
|---|---|---|
| `manifest.json` | The `roaring` and CRoaring versions and the `roaring` tarball's integrity, the generator command, the raw-size limit, and for every case its recipe, its answers and a SHA-256 and length for each. One case per line, so a regenerated manifest diffs case by case. | `golden-manifest.test.ts` holds every file to its digest and length |
| `bytes/` | For each case, the portable bytes CRoaring writes in two forms: `optimized` (after `removeRunCompression()` and `runOptimize()`: what the store keeps, which depends on the set alone) and `plain` (a bitmap built from ids and never re-encoded: what the export path writes). Where both forms are the same bytes, one file serves both. | `golden-bytes.test.ts`: the written rule and the TypeScript codec must write exactly these bytes |
| `reads/` | Bytes, each with `format` (what `docs/format.md` requires of a reader handed exactly one bitmap: `accepted` or `rejected` with the rule it breaks) and, beside it, what CRoaring did with the same bytes. An accepted case carries the set as a recipe, or a count and a SHA-256 of the ids where no recipe fits. A `prefixes` entry names a listed bitmap whose every proper prefix must be refused. | `golden-reads.test.ts`: the TypeScript reader and the naive reader must read each accepted case to its set and refuse each rejected one |
| `ops/` | For a fixed list of operand pairs (every pair of container kinds, empty operands, and the ends of the id space), the count and the stored bytes of `and`, `or`, `andNot` and `xor`. | `golden-ops.test.ts`: the TypeScript codec's results must have the same count and, once optimized, the same bytes |
| `spec/` | `bitmapwithoutruns.bin` and `bitmapwithruns.bin` from the Roaring format specification's `testdata/` (written by its Java implementation), and the specification's licence. | `golden-spec-files.test.ts`: both decode to the set the specification states |

A case is stored as its **recipe**, how to build the set, never a dump of ids (`scripts/oracle/corpus.cjs` documents the
recipe kinds), and the tests rebuild the input from it with the same code the generator used. **Raw bytes are kept for an
answer up to 16 KiB; above that the manifest keeps its length and SHA-256 only**, and the test rebuilds the bytes and
compares those. The folder is kept under about 1.5 MB (a test fails above that).

`format` in a read is the expectation, not CRoaring's verdict. CRoaring accepts shapes the format forbids (runs that
overlap or touch, offsets that point elsewhere, a bitset whose bits disagree with its stated count, bytes after the
bitmap); the manifest records `croaring.verdict` beside `format` for each, so the difference stays visible, and a
rejected case whose CRoaring verdict is `accepted` is one of them.

## The format specification's files

`spec/bitmapwithoutruns.bin` (72,616 bytes) and `spec/bitmapwithruns.bin` (48,056 bytes) come from
<https://github.com/RoaringBitmap/RoaringFormatSpec>, commit `e7b5d62c8c0535b469a5831b392c3d8bc7c7dfba`, the files in its
`testdata/` folder, which that repository's README asks every implementation to parse. They are copied unchanged, under
the Apache License 2.0 of that repository (`spec/LICENSE` is its licence text). The Java example that wrote them adds
every multiple of 1000 below 100,000, then `3 * k` for each `k` from 100,000 to 199,999, then every value from 700,000 to
799,999. (The prose beside the example says "multiples of 3 in [100000,200000)", which is not what the code adds; the
code is what the files hold, and the tests use it.) The generator checks both files against the digests recorded in it
and against CRoaring's own decode of them, and does not download anything.

## Regenerating

The generator reads the `roaring` it finds, refuses any version but 2.7.0, writes the folder, and is seeded and free of
dates, so a second run writes byte-identical files.

```
node scripts/oracle/generate-goldens.cjs
```

While `roaring` is a dev dependency of this repository that command is all there is. Once it is not, run it from a
throwaway folder outside the repository, with `roaring` pinned by version and checked against the integrity in
`manifest.json`, and no lockfile committed:

```
mkdir /tmp/regen && cd /tmp/regen
npm init -y
npm install --save-exact roaring@2.7.0
node -e "console.log(require('./package-lock.json').packages['node_modules/roaring'].integrity)"
```

Compare the printed integrity with `roaring.integrity` in `manifest.json` (they must be equal), then, from the
repository, point the generator at that folder:

```
node scripts/oracle/generate-goldens.cjs --roaring-from /tmp/regen
```

`--out <dir>` writes elsewhere (to compare a run against the committed folder with `diff -r`). Moving to another `roaring`
or CRoaring is a deliberate change: the generator refuses it, and the written rule in `docs/format.md` section 3, not the
new library, decides whether the new bytes are right.

## Adding a case

Add it to `scripts/oracle/cases.cjs` (a name and a recipe; a read also gives its bytes, the set a reader must decode or
none, and the verdict the format requires), run the generator, and commit the files and the manifest together.

## What a failure means

| failure | meaning |
|---|---|
| `golden-bytes` names a case and a first differing byte for the rule | the written rule and CRoaring have drifted: read `docs/format.md` section 3 before touching either |
| `golden-bytes` for the TypeScript codec only | the codec writes other bytes than CRoaring for that set |
| `golden-reads` accepted case refused, or a rejected case read | a reader disagrees with the format about that shape |
| `golden-ops` count or bytes | a combine's result is not CRoaring's, or is not stored canonically |
| `golden-manifest` digest | a file was edited, or the manifest was; regenerate |
