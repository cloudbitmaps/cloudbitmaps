# `scripts/oracle/` — holding the TypeScript Roaring codec to a real CRoaring

The codec in `packages/roaring/src/ts-roaring/` writes and reads the portable Roaring format in TypeScript. What
CRoaring (the reference C implementation, through the `roaring` npm package) uniquely proves about it is narrow:
independent **bytes** and independent **decoding**. This folder holds that proof in two forms, and neither installs
`roaring` in a pull request or in any lockfile of the repository:

```
  committed, run on every pull request          off to the side, run on demand, weekly and at a release tag
  ------------------------------------          ---------------------------------------------------------
  tests/golden/roaring/                         scripts/oracle/live-check.cjs
    what CRoaring 4.5.0 wrote, read               installs roaring@2.7.0 in a throwaway folder
    and answered, as files                          |
        ^                                           +-- verify-roaring-prebuilt.cjs   the downloaded binary
        | written by                                +-- generate-goldens.cjs          must equal the committed
  generate-goldens.cjs  (hand-run,                  |                                 files, byte for byte
  in a throwaway folder)                            +-- cross-check.cjs               seeded random sets, bytes
                                                    |                                 and reads, live
                                                    +-- bench/ts-codec.cjs            native speed figures
                                                    then deletes the folder
```

## Files

| file | what it is |
|---|---|
| `live-check.cjs` | The entry point. Creates the throwaway folder, installs `roaring`, verifies its binary, runs the three checks below, prints `RESULT live-check: pass` or `fail (<steps>)`, deletes the folder. |
| `live-check-lib.cjs` | The parts that need no network or native library: argument reading, the work-folder rule, the seeded random sets (`randomSpec`), the byte, id and folder comparisons. Fired by `tests/scripts/oracle-live-check.test.ts`. |
| `cross-check.cjs` | The random cross-check, also runnable alone: `node scripts/oracle/cross-check.cjs --roaring-from <dir> [--cases N] [--seed S] [--budget-seconds T]`. |
| `verify-roaring-prebuilt.cjs` | Checks the downloaded `roaring.node` binary against `roaring-prebuilt-checksums.json`, per platform and Node ABI. With `--from <dir>` it inspects the `roaring` installed in that folder (and rebuilds with `npm`); without it, the repository's own install (CI's cross-OS job and the release job run it while the repository still installs `roaring`). Its header lists every mode. |
| `roaring-prebuilt-checksums.json` | The recorded SHA-256 of each prebuilt binary, keyed `<roaring version>/<platform directory>`. `tests/ci/prebuilt-checksums.test.ts` holds it to the platforms CI runs. |
| `native-roaring.cjs`, `native-codec.ts` | The only code in the repository that loads `roaring` for a bench: `native-roaring.cjs` is the one `require('roaring')` the benches that measure the native library call (`encoding.cjs`, `load-input.cjs`, `bitmap-api.cjs`), and `native-codec.ts` is the bitmap class over it that the codec benches bundle. Both resolve only through the preload below. `tests/arch/no-roaring-import.test.ts` keeps every other file under `tests/`, `bench/` and `scripts/` from importing `roaring`. |
| `use-roaring-from.cjs` | A Node preload that makes `require('roaring')` resolve from the folder `ORACLE_ROARING_FROM` names, so the bench, which loads `roaring` by its bare name in several processes, sees the throwaway copy. Inherited by children through `NODE_OPTIONS`. |
| `generate-goldens.cjs`, `cases.cjs`, `corpus.cjs`, `craft.cjs` | The golden-file generator and its cases, described in `tests/golden/roaring/README.md`. |

## Running it

From a checkout with its dependencies installed (`pnpm install`), no build needed. One command per line:

```
node scripts/oracle/live-check.cjs
node scripts/oracle/live-check.cjs --no-bench
node scripts/oracle/live-check.cjs --cases 1000 --budget-seconds 600 --seed 7
node scripts/oracle/live-check.cjs --bench-only has --work /var/tmp
```

| option | meaning | default |
|---|---|---|
| `--work <dir>` | The folder the throwaway folder is created in. It must exist and must not be inside the repository. | the system temp folder |
| `--keep` | Do not delete the throwaway folder at the end (to look at what the install left). Delete it yourself. | off |
| `--no-bench`, `--no-goldens`, `--no-cross-check` | Skip that step. At least one step must remain. | all run |
| `--cases N`, `--seed S`, `--budget-seconds T` | The cross-check's case limit (at least 1), seed (at least 0) and time budget (at least 1); it stops at whichever comes first. | 200, 1, 120 |
| `--bench-only <text>` | Run only the codec bench cells whose names contain the text (`--only=` of the bench). | every cell |

The npm install took 1 to 5 seconds on a developer machine with a warm npm cache (measured, 2026-12-03); the rest of a run
without the bench is seconds to a minute (expected, not timed), and the bench adds a few minutes (expected) once the machine is quiet.
The workflow runs `--cases 1000 --budget-seconds 600`.

## The steps

1. **install.** `npm install roaring@2.7.0 --save-exact --ignore-scripts` in the throwaway folder, with its own empty
   user and global npm config and the public registry (`https://registry.npmjs.org/`) named on the command line, so no
   credential or setting of the machine is used. This downloads, from the npm registry, the `roaring` tarball and the 33
   packages it depends on (its installer, `node-pre-gyp`, and theirs), and runs no install script. Then
   `npm rebuild roaring` in the folder runs `roaring`'s own install step alone: it downloads the **prebuilt native
   binary** for this platform and Node version from the host `roaring` names for it (GitHub release assets); with no
   matching prebuilt it compiles from source, which is slow and whose binary never matches a recorded checksum. What
   runs is therefore `roaring`'s install step, and nothing from the other packages' install scripts. The exposure that
   remains is that node-pre-gyp's own JavaScript, which that step runs, is whatever version the registry resolves, not a
   committed one; it is accepted on a runner that is read-only, isolated and holds no secret, and committing a lockfile
   to pin it would put the `tar` 7 that node-pre-gyp pulls in back into a committed lockfile. No lockfile of the
   repository is touched: npm writes a `package-lock.json` inside the throwaway folder, which the generator reads for the
   tarball's integrity.
2. **verify.** `verify-roaring-prebuilt.cjs --from <dir> --strict --retry-download`: the binary's SHA-256 must be the
   recorded one for `2.7.0/<node ABI>-<platform>`. **A hard gate:** when it fails, nothing after it runs (no step
   loads `roaring`), the last line is `RESULT live-check: fail (verify)` and the exit status is 1. `require('roaring')`
   loads `native/<node ABI>-<platform>/roaring.node` when that file exists (measured against the installed 2.7.0 on
   2026-12-04, with a copy beside it under `build/Release/`), and only otherwise a `build/` binary; so verify also fails
   when any other `.node` file exists under the package, since that one could be the one that loads. `--strict` fails a platform or Node version with no recorded row;
   `--retry-download` redoes a failed prebuilt download once (`npm rebuild roaring`) and judges again against the same
   table, so nothing unrecorded ever passes. To add a row for a new platform: run the script without `--strict` on it,
   check the printed `RECORD` line against the upstream release, add it to the table in a pull request.
3. **goldens.** `generate-goldens.cjs --out <dir>/goldens --roaring-from <dir>` regenerates every golden file with the live
   library; the folder must equal `tests/golden/roaring/` byte for byte, apart from the committed `README.md`. A difference
   means CRoaring (or the install) changed under the goldens, or a golden was edited by hand.
4. **cross-check.** For each seeded random set (one to six chunks of the shapes the golden corpus uses, keys spread over
   the 32-bit range including its edges, container-kind boundaries and run ties among them) the codec's `serialize()`
   must equal CRoaring's bytes in both forms (as built from ids; after `optimize()` against `removeRunCompression()` then
   `runOptimize()`), the codec must decode three byte forms CRoaring wrote (plain, optimized, every container a run) to
   exactly the set, and CRoaring must decode the codec's two byte forms to exactly the set. The codec is bundled from
   `packages/roaring/src` with esbuild. The check is **bounded** by the case limit and the time budget and prints
   `ran N of M cases`; it fails when the budget stopped it before `min(cases, 100)` ran. It is a sample, not a proof, and
   a seed reproduces it.
5. **bench.** `bench/ts-codec.cjs --memory` with `roaring` resolved from the throwaway folder: the TypeScript codec
   against the native one, one operation at a time, printed as a table (the figures are never written to a committed
   file: the results path points into the throwaway folder). The bench refuses to time while the one-minute load average is
   6 or more, and the step then fails.

The steps run in this order. A failed install or verify stops the run; once verify has passed, a failing check does not
stop the later ones, so one run shows every problem. A run killed with SIGKILL (or a local timeout) leaves its throwaway
folder behind; delete it by hand (on a CI runner the machine goes away).

## What a figure from this is, and is not

The committed native figures (`bench/ts-codec-results.json`, `bench/ts-codec-comparison-results.json`,
`bench/bitmap-api-results.json`, the pages that quote them) are a **dated record** of what the native library did on the
machine and day each says. The pull-request `--check` modes of those benches need no native library: they check that
the TypeScript side runs and, for `ts-codec` and `materialize-many-counts`, that its cells or counts are the recorded ones.
Agreement with CRoaring is the golden files' and this live check's, not theirs. To take new native figures run this script, or run the bench itself with the
preload, for example:

```
ORACLE_ROARING_FROM=/path/to/folder-with-node_modules NODE_OPTIONS="--require $PWD/scripts/oracle/use-roaring-from.cjs" node --expose-gc bench/bitmap-api.cjs --all
```

## Every error it can raise

Exit codes: `0` every step passed; `1` a step failed (the last line names it); `2` it could not start or could not install.

| what you see | cause | what to do |
|---|---|---|
| `unknown option X`, `--cases needs a whole number of at least 1 ...`, `--work needs a value`, `every check is switched off: nothing would run` | a bad command line (exit 2) | fix the option |
| `the work folder ... is inside the repository` | `--work` names a folder under the checkout (exit 2); the throwaway install must be outside it so no lockfile of the repository can pick it up | name a folder elsewhere |
| `the work folder ... does not exist` | `--work` names a missing folder (exit 2) | create it or name another |
| `the install failed; nothing else can run` (with npm's own error above it) | no network, the registry refusing, or an install script failing (exit 2); a Node version with no prebuilt falls back to a source compile that needs a C++ toolchain | read npm's error; retry; use a Node version the table has a row for |
| `verify-roaring-prebuilt: attempt N: MISMATCH for <key>` with `expected`/`got` | the binary's hash is not the recorded one: usually the prebuilt download failed and the binary was compiled here (the output says "falling back to source compile"); only if a prebuilt really was downloaded is it an upstream change | re-run; if it persists, stop and investigate before touching the table |
| `unknown key <key> fails under --strict until its row is recorded` | this platform or Node ABI has no row | see step 2 |
| `no roaring.node found under ...` | the install produced no binary | read the install output |
| `a .node file the table does not cover is in the package: <paths>` | a binary other than the recorded prebuilt exists under the package (for example a `build/Release` one from a source build), so Node might load it (not retried) | investigate how it got there; do not add it to the table |
| `verify failed; no step that loads roaring was started` and `RESULT live-check: fail (verify)` | the gate above failed (exit 1) | see the two rows above |
| `cross-check: only N of M cases ran inside the T second budget; at least K must run` | the machine was too slow for the budget (exit 1) | raise `--budget-seconds` or lower `--cases` to at most 100 |
| `roaring X (CRoaring Y) is installed; the goldens are written by roaring 2.7.0 (CRoaring 4.5.0)`, `... records roaring's integrity as ...; the goldens name ...` | the generator refuses another version or a tarball whose integrity differs | the install resolved something else; do not follow a new version without the deliberate change `tests/golden/roaring/README.md` describes |
| `CRoaring decodes "<case>" to something other than its recipe`, `CRoaring refuses "<case>", which the format accepts` | a golden case no longer holds against the live library | CRoaring changed; the written rule in `docs/format.md` section 3 decides which is right |
| `goldens: <file>: <n> bytes against <m>, first difference at byte <k>`, `<file>: committed, not regenerated`, `<file>: regenerated, not committed` | the regenerated goldens differ from the committed ones | as above, or a hand edit of `tests/golden/roaring/` |
| `cross-check: case N (seed S, K ids): plain bytes, codec against CRoaring: ...`, `optimized bytes ...`, `codec reading CRoaring's <form> bytes: ...`, `CRoaring reading the codec's <form> bytes: ...`, `codec refused CRoaring's <form> bytes: ...`, `CRoaring refused the codec's <form> bytes: ...` | the codec and CRoaring disagree on that set (exit 1); the seed reproduces it with `cross-check.cjs --seed` | a real finding: reduce it to a regression test and fix the codec, or, if CRoaring is the one that moved, see the goldens row |
| `cross-check: ... is installed in <dir>; the check is written for roaring 2.7.0`, `cross-check: --roaring-from <dir> is required` | cross-check run alone with a wrong or missing folder (exit 2) | install the pinned version there |
| `bench: the bench refused to time (the machine is busy)` | the bench exited 2: the one-minute load average stayed at 6 or more | wait for a quiet machine, or `--no-bench` |
| `bench: the bench could not resolve the roaring package` | the bench exited 3: no `roaring` resolvable (the preload did not take) | report it; the throwaway folder should hold `roaring` |
| `ts-codec bench: the native codec needs the roaring package ...` | the bench was run by hand with no `roaring` resolvable | run it through this script, or with the preload above |
| `could not run <command>: ...` | a step could not start, or ran past its 30 minute limit (10 minutes for the install) and was killed | read the message; rerun |
| exit 130 | interrupted; the throwaway folder is still deleted | none |

## Alerts

The weekly and release-tag runs are `.github/workflows/oracle-live.yml`: read-only token, no secret, a 30 minute limit, no
cache writes, no pull-request trigger. A red run shows on the Actions tab (GitHub notifies the person who last changed the
cron line, as their notification settings allow); it gates nothing and cannot hold a publish. `tests/ci/oracle-live-workflow.test.ts`
holds those properties in place. Run it by hand before tagging (`RELEASING.md`).
