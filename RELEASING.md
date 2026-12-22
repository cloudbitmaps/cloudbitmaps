# Releasing CloudBitmaps

New versions of all six packages — `@cloudbitmaps/core`, `@cloudbitmaps/roaring`, the
`@cloudbitmaps/s3` · `/gcs` · `/azure-blob` driver packages and `@cloudbitmaps/tools` — are published by an **automated, tokenless,
human-gated** pipeline — you never run `npm publish` by hand. This is the map to that pipeline, which lives in
[`.github/workflows/release.yml`](.github/workflows/release.yml).

All six packages release **in lockstep**: one version number, one tag, everything published together (a
`fixed` group in `.changeset/config.json`, so no release bumps one alone) —
`core`, the `roaring` flavor, the `s3` / `gcs` / `azure-blob` driver packages and the `tools` package. Each of the
five depends on `core`, and the publish job publishes the tarballs in dependency order (worked out from the packed
manifests) so `core` lands first. None of the workflow's steps names a package: they glob `packages/*/package.json`
or read the packed tarballs, and the one count the workflow carries (`EXPECTED_PACKAGES`) is asserted against the real
number of manifests by
[`tests/ci/release-workflow.test.ts`](tests/ci/release-workflow.test.ts).

**Adding a package is not free**, and most of the cost is not in this file. Its **name must be
bootstrapped** before the tokenless pipeline can publish it at all (see
[Bootstrapping a name](#bootstrapping-a-name)); the rest is a checklist of the places that enumerate the
driver packages by hand, which lives in
[CONTRIBUTING → Adding a storage driver package](CONTRIBUTING.md#adding-a-storage-driver-package). The checklist
says what fails when each place is missed: most fail a local gate long before a publish step, and a few fail
nothing at all, so those are an edit to remember rather than one a gate will ask for.

## Table of contents

- [TL;DR — cutting a release](#tldr--cutting-a-release)
- [Security checklist before the tag](#security-checklist-before-the-tag)
- [The version bump](#the-version-bump)
- [What the automation does](#what-the-automation-does)
- [A manual run](#a-manual-run)
- [Why tokenless](#why-tokenless)
- [One-time setup](#one-time-setup)
- [Bootstrapping a name](#bootstrapping-a-name)
- [Manual / break-glass release](#manual--break-glass-release)
- [Troubleshooting](#troubleshooting)

## TL;DR — cutting a release

`main` is protected and squash-merged, so the version bump reaches it through a pull request like any other
change, and the tag goes on the commit that pull request makes on `main`.

1. **Land everything on `main`** with the gate green, each change's entry under `## [Unreleased]` in
   `CHANGELOG.md`, and a [changeset](#the-version-bump) per change that needs one.
2. **On a `chore/release-<version>` branch, bump every version with one command** — `pnpm version:packages`. It runs
   `changeset version`, which moves all six `packages/*/package.json` together and deletes the changesets it
   consumed, then refreshes the lockfile. They must all match the tag exactly;
   the workflow globs `packages/*/package.json` and refuses the release if any one disagrees, so a missed
   package costs a failed run rather than a partial publish.
3. **Cut the changelog section.** Rename `## [Unreleased]` to `## [<version>] — <YYYY-MM-DD>`, the version the
   manifests now carry, and open a new, empty `## [Unreleased]` above it. The release notes are that section:
   `scripts/changelog-section.cjs` quotes it, and refuses a tag with no `## [<version>]` heading, or an empty
   one, before anything is published. Then update every version the site, the READMEs and `docs/` state:
   `tests/docs/version-claims.test.ts` names each one that still disagrees with the manifests. Two more edits belong in
   the same change, and no test names them: in `docs/ROADMAP.md`, each row that says "in the next release" becomes
   **shipped** and the line that says which release "a bare shipped" means names this one; and `api-surface/allowed.json`
   is emptied to `[]`, because a row the release base already has excuses nothing (the next change adds its own rows).
   Drop each "unreleased" note the pages put beside the new version: the "; unreleased" or " (unreleased)" tail of a
   parenthetical, or the clause that says it. `tests/docs/unreleased-notes.test.ts` reads every tracked `.md`,
   `.html` and `.txt` page outside `tests/` and fails on each note that still marks the manifests' version, or a
   lower one, as unreleased or "until it is published". A page may name the next release only with that word
   beside it, and `tests/docs/version-claims.test.ts` then holds it.
4. **Open the pull request, and squash-merge it** once the gate is green and it is approved.
5. **Tag the merge commit and push the tag**, once its CI run on `main` is green. Tag it by SHA, so a pull
   request that lands after it cannot take the tag instead: `gh pr view <number> --json mergeCommit -q
   .mergeCommit.oid` prints it, then `git fetch origin && git tag v<version> <sha> && git push origin
   v<version>`.
6. **Wait for `verify`, `pack` and `leak-scan`, then approve the deployment.** A first small job, `release-gate`,
   checks that the `release` environment is still an approval gate. `verify` then refuses a tagged commit that is
   not on the default branch and a tree with a pending changeset, re-runs the gate and the audit, builds, checks the
   tag and that no package is private, checks the notes and hands on the built `dist/` folders. `pack`, which runs no
   dependency code, packs the six tarballs from them, and `leak-scan`, which runs none either, scans those tarballs.
   None of the three needs approval. The `publish` job then waits on the `release` environment: open the run →
   _Review deployments_ → approve `release`. What you approve is a build that has already passed.
7. `publish` checks that the checksums file is the one `pack` hashed, then the tarballs against it, probes the
   registry, and publishes all six packages from those tarballs, tokenlessly, with a signed provenance attestation,
   `core` first and then the packages that depend on it. `read-back` then asks the registry itself whether all six are
   there at that version, as those tarballs, with provenance. The last job creates the GitHub Release, with that
   changelog section as its notes, only after `read-back` has passed.

Nothing reaches npm before the approval. Everything in `verify`, `pack` and `leak-scan` has passed before you are
asked; after it, `publish` checks the tarballs' sums and set and probes the registry, and any of those can still refuse
the run. The publish step is the one that cannot be taken back, and `read-back` is how the run proves it landed.

## Security checklist before the tag

Walk this list on the commit the tag will go on, before step 5 above. Each line is a thing to look at, not a gate that
runs for you, except where a line says what the run already checks.

- [ ] **Dependency audit clean.** `node scripts/audit.cjs` (`verify` runs it again and refuses what it refuses).
- [ ] **CodeQL clean on `main`.** Read the default branch's code-scanning alerts: a pull request's check shows only the
      lines it changed.
- [ ] **The nightly fuzz is green on the release code.** The latest scheduled `fuzz-nightly` run on `main` ran on a
      commit that holds the code being released, not on an earlier one.
- [ ] **The live CRoaring check is green on the release code.** The weekly `oracle-live` run on `main` (or one you start
      by hand from the Actions tab, or `node scripts/oracle/live-check.cjs` locally) installed the pinned `roaring` in a
      throwaway folder, regenerated the golden files byte for byte, and cross-checked the codec against it. The same
      workflow also starts on the tag push, beside the release workflow and never as a step of it: it cannot hold or
      change a publish, so a red run there is a reason to look, not a gate.
- [ ] **The leak scan is clean,** on the tracked tree (`pnpm leak-scan`) and on the packed tarballs (the `leak-scan` job scans
      them too).
- [ ] **A changed `release.yml` was rehearsed.** If `release.yml` changed since the last release, dispatch a dry run of
      it on `main` before tagging and read the `verify`, `pack` and `leak-scan` logs (`publish` is refused by the
      `release` environment on a dry run, and `read-back` follows a real publish, so a real run is their first exercise).
- [ ] **No new `api-surface/allowed.json` row is unexplained.** Every row the release adds names the change and why it
      was agreed.
- [ ] **The workflows' permissions are unchanged,** or each change was reviewed: compare the `permissions:` blocks of
      `.github/workflows/release.yml` and the others with the previous tag.
- [ ] **No administrator can bypass the `release` environment's reviewer** (repository settings, Environments: the
      administrators' bypass is off, so an administrator waits for the reviewer like anyone else). The run's `release-gate` job refuses a
      release while it is on, as it does when the environment is missing, has no required reviewer, or admits
      anything but the `v*.*.*` tag pattern; looking here first saves a refused run.

## The version bump

`pnpm version:packages` is the whole bump:

```
changeset version            # all six manifests move together
pnpm install --lockfile-only # the lockfile follows the manifests
```

**Changesets is used here as a version bumper and nothing else**, and two of its defaults are deliberately
off. The reasoning lives in [`.changeset/README.md`](.changeset/README.md); the short version:

- **It generates no changelogs** (`"changelog": false`). This project keeps one curated root `CHANGELOG.md`
  and `scripts/changelog-section.cjs` quotes a single version's section into the GitHub Release notes, so the
  two cannot drift. Per-package generated changelogs would split that source of truth and leave the root file
  — the one the release notes are read from — unmanaged. **So write the user-facing entry under
  `[Unreleased]` yourself, in the same change as the code.** A changeset carries the bump *type*, not the
  prose.
- **`changeset publish` is not used.** Publishing stays in `release.yml`, which is tokenless, provenance-
  signed, human-gated, and carries pre-flight probes that `changeset publish` does not have — including the
  one that refuses a version already on the registry, which would otherwise fail the publish part-way through the family.

All six packages are a **`fixed` group**, matched by the glob `@cloudbitmaps/*` rather than named
individually, so a seventh package is covered on the day it is created rather than the day someone remembers
this file. `tests/index.test.ts` enforces lockstep independently, reading the package list off the
filesystem, and it fails if any one manifest lags a bump.

Adding a changeset:

```
pnpm changeset
```

From `1.0` the bump follows SemVer: a breaking change is a **major** bump, a feature a **minor** one and a fix a **patch**. Choose the bump for the family, since they move together.

`@cloudbitmaps/core`'s main entry and `/node` are internal and outside the stability promise, so a change to either gets
no CHANGELOG Breaking entry. All six packages publish at one version and pin each other exactly (`workspace:*` in the source, which
pnpm packs as `X.Y.Z`), so a published `roaring` never resolves a later `core` than the one it was built with, and
core's internal entry may change freely between releases. A user who mixes versions of the family (a `roaring` of one release with an `s3` of another) gets two copies of `core` and no
install warning: a TypeScript build refuses `storage: new S3Storage(...)` with `TS2322 ... [STORAGE_BACKEND_BRAND]`, and
`instanceof` does not hold across the copies (`errorKind` still classifies). `npm ls @cloudbitmaps/core` shows the copies,
and `pnpm up --latest '@cloudbitmaps/*'` aligns them. Mixed versions of any kind put two copies of `core` in the tree. Read the diff of `api-surface/internal.json` since the last tag anyway. `scripts/smoke.cjs`
fails if a source manifest ranges another `@cloudbitmaps/*` package, and `scripts/leak-scan-tarballs.cjs` fails if a
packed one does.

## What the automation does

A pushed `v*.*.*` tag starts a workflow of seven jobs, in this order:

```
  release-gate ─▶ verify ─▶ pack ─▶ leak-scan ─▶ publish ─▶ read-back ─▶ github-release
                    │         │         │            │            │
        dist/ ──────┘         │         │            │            └─ asks registry.npmjs.org: every package there,
                              │         │            │               as the uploaded tarball, with provenance
        tarballs + SHA256SUMS ┘         │            │
        (hash of SHA256SUMS as a job output, apart from the artifact)
                                        └─ scans the very files ──────┘ publish uploads
```

| Job | Holds | Runs dependency code | What it does, and what it hands on |
| --- | --- | --- | --- |
| `release-gate` | `contents: read`, `actions: read` | no (no install) | Reads the `release` environment and refuses unless it is an approval gate for version tags. |
| `verify` | `contents: read` | **yes** (install, gate, build) | Re-runs the gate against the tagged commit, makes the tag, notes and private-package checks, builds, and uploads each package's `dist/` folder, and nothing else. |
| `pack` | `contents: read` | no (no install, no cache, scripts off) | Copies the built `dist/` folders into a fresh checkout, packs the six tarballs, writes `SHA256SUMS` and uploads the tarballs with it. Outputs the SHA-256 of `SHA256SUMS`. |
| `leak-scan` | `contents: read` and **the leak-scan secret**, on one step | no (no install, no cache) | Checks the downloaded files against `pack`'s hash and sums, then leak-scans those tarballs. |
| `publish` | `id-token: write`, the `release` environment | no (no checkout, no install, no repo script) | Checks the files again, installs one exact npm, probes the registry, publishes with provenance, and reports each package with the sha512 of the tarball it uploaded. |
| `read-back` | `contents: read` | no (no install) | Reads the registry back; see below. |
| `github-release` | `contents: write` | no | Creates the GitHub Release from the changelog section. |

`release-gate` runs first, on every run (a dry run on a branch included, so a dry run proves the check against the
real settings). It installs nothing and runs one script, `scripts/check-release.cjs --environment`, which reads the
`release` environment and its deployment policies with the run's token. It is its own job so that its one extra
scope, `actions: read`, is not held by `verify`, which runs every dependency's install scripts. It refuses unless
the environment exists, has a required-reviewers rule naming at least one reviewer, lets no administrator bypass
that rule (`can_admins_bypass` is `false`), and has a custom deployment policy that admits exactly the tag pattern
`v*.*.*` (no branch entry, nothing broader, no protected-branches shortcut). It does not require
`prevent_self_review`: one maintainer approves their own release. Anything it cannot classify (an unexpected shape,
an error status, an incomplete policy list, a `can_admins_bypass` that is missing or not a boolean) is a refusal.
What a maintainer sees, and what to do:

| `::error::` begins | What to do |
| --- | --- |
| ``… has no `release` environment`` | Create it as in [One-time setup](#one-time-setup). GitHub would otherwise have created it empty, with no reviewer. |
| `… has no required reviewer` | Add the maintainer as a required reviewer of `release`. |
| `… lets administrators bypass its protection rules …` | Untick _Allow administrators to bypass configured protection rules_ on `release`. |
| ``… did not report `can_admins_bypass` as `false` …`` | Not evidence either way, so it refuses. Read the field with `gh api repos/cloudbitmaps/cloudbitmaps/environments/release --jq .can_admins_bypass`; it must be `false`. |
| `… does not use a custom deployment policy` | Set _Deployment branches and tags_ to _Selected branches and tags_. |
| ``… admits [...], not exactly `tag v*.*.*` `` | Remove every other entry; keep the one tag pattern `v*.*.*`. |
| `GitHub answered <status> …`, `came back in a shape …`, `could not read the complete list …`, `could not reach the GitHub API …` | Not evidence either way, so it refuses. Re-run the job; if it persists, read the environment's JSON with `gh api repos/cloudbitmaps/cloudbitmaps/environments/release` and its policies at `…/release/deployment-branch-policies`. |

`verify` does the following, in order (a run started by hand skips some of these; see [A manual run](#a-manual-run)).
It holds no publish identity and no secret, so a dependency that runs in it cannot publish and cannot read the
leak-scan secret; it can change the `dist/` it builds, which is why the leak scan reads the packed bytes and why the
reviewer approves after the scan, on a build that has already passed (neither the scan nor the approval would notice
code a dependency injects into `dist/` in `verify`). It cannot change how the tarballs are packed, summed or scanned,
because those happen in jobs that run none of its code:

- **Re-runs the gate that governs the artifact** against the exact commit being published — `lint · lint:arch ·
  format:check · typecheck · test · audit · build · api:surface:check · smoke`. A green `main` is necessary but not
  sufficient; the tagged commit is re-verified from scratch on a clean runner with `--frozen-lockfile`. It is not
  literally every check CI runs. The `build & test` job's checks of the site and the benchmark pages against their
  sources (`site:replay:check`, `bench:scale:check`, `site:figures`, `site-classes.py`, `site-links.py`,
  `bench:sizing:check`, `bench:range-counts:check`, `bench:materialize-many-counts:check`,
  `bench:expected-figures:check`, `bench:event-loop:check`, `bench:load-input:check`, `bench:check`), its tracked-tree
  `leak-scan` and its fuzz lockfile check stay in CI, because they guard the site, the docs and the tracked tree rather
  than what goes in the tarball. CI's other jobs do guard the artifact — integration against the emulators, the smoke
  test on the Node floor, the Lambda smoke, the RSS ceiling and the install, build and smoke on three operating systems — and they
  are not re-run here either: the tag goes on a `main` commit whose CI run is green, which is why the TL;DR tags the
  merge commit and waits for that run. The tarball's own leak scan DOES run, in `leak-scan` below. The **dependency audit** is repeated
  here rather than trusted from CI because it is the one gate whose verdict changes with *no commit at all*: an advisory
  published after `main` went green makes the same tree newly vulnerable.
- **Refuses a tagged commit that is not on the default branch, and a pending changeset**, before the install, so
  before any dependency code has run (`scripts/check-release.cjs --tree`, on tag runs). The commit must be an ancestor
  of `origin/<default branch>` (the branch name comes from the event, not from the file; the checkout holds the whole
  history), and `.changeset/` must hold no `.md` file but its README: the version bump consumes every changeset, so one
  still there means the tagged tree is not the bumped one. The errors read `the tagged commit <sha> is not on
  origin/<branch>` (merge it there and tag the merged commit), `could not tell whether <sha> is on origin/<branch>`
  (git could not answer; it refuses), and `<n> changeset(s) are still pending (<files>)` (merge the release pull
  request and tag that commit).
- **Refuses a mistagged release** — every publishable package's `version` must equal the tag, or the run fails.
- **Refuses a still-private package.** npm will not publish a package with `"private": true`, and the run
  should fail before the approval, not after the first packages have gone out. No package carries `private` — only
  the workspace ROOT manifest does, and that is never published — so this guards against one being added.
- **Refuses to publish without release notes** — `scripts/changelog-section.cjs` must find a non-empty section
  for the tag. The notes are *used* later, by the `github-release` job; they are *checked* here, before the
  publish, because that is the last moment a missing section is still a two-line edit rather than a permanent
  gap next to an immutable tarball.
- **Does not repeat the consumer install.** The packed packages are installed with npm into a clean project and run on
  every pull request and on every push to `main`, and the tag goes on a `main` commit whose push run is green (the TL;DR
  waits for it), so the tagged commit has been through it. It is not in this workflow because it runs third-party install
  scripts, which do not belong beside the job that can publish.
- **Builds, and hands on only the built output.** `pnpm build` writes each package's `dist/`, and the job copies each
  into one folder named for its package and uploads that as the `built-dist` artifact (short retention, replaced on a
  re-run). It uploads no tarball, no sum and no manifest: `pack` reads those from its own checkout.

`pack` then runs, with no approval. It runs no code from the repo's dependencies: it checks out the tagged commit, sets
up Node and the pinned `pnpm`, downloads `built-dist` and installs nothing (no `node_modules`, no cache). It refuses a
`built-dist` that is not exactly one folder per package, that holds a link, or that would land on a `dist/` the
checkout already has (`the artifact holds … package folders for … packages`, `the artifact has no dist/ for it, or the
checkout already holds one`, `… neither a file nor a directory`).

- **Links the workspace packages to each other, and packs the six tarballs.** `pnpm pack` finds the exact version it
  writes in place of a `workspace:*` dependency by following that dependency's link in the package's `node_modules`,
  and stops (`ERR_PNPM_CANNOT_RESOLVE_WORKSPACE_PROTOCOL`) without one; an install would make the links but would also
  fetch every dependency. So `scripts/link-workspace-packages.cjs`, which imports only Node's own modules, makes just those
  links (it refuses a package folder that already has a `node_modules`). `pnpm pack --config.ignore-scripts=true` then
  packs each package: the packages' own `prepack` (a build) does not run, because the built `dist/` is already in place
  and a build is code from the dependencies. (`pnpm pack` has no `--ignore-scripts` flag; the setting does the same.) The
  packed `package.json` carries the exact versions of the family. A count other than six refuses the run.
- **Checks every packed `bin` is executable.** File modes do not survive the artifact hand-off, so the step reads each
  tarball's own listing (nothing is unpacked into the checkout) and refuses a `bin` entry of a packed manifest that is
  missing from its tarball or not executable there (`the bin "<name>" (package/…) is not executable in the tarball`).
- **What `pack` proves.** The tarballs' manifests and licences are the tagged commit's, and the exact family versions
  are in each packed manifest. The contents of each `dist/` are `verify`'s build, and hidden files and file modes do not
  survive the artifact hand-off (a bin's mode is set by `pnpm pack` and checked in the step above). `pack` runs Node,
  pnpm at the version `packageManager` names (installed by `pnpm/action-setup`, not pinned by hash), the hand-link script,
  `sha256sum` and shell, and trusts them as it trusts the runner image; the npm in `publish` is pinned by hash because it
  runs with the publish identity.
- **Writes a `SHA256SUMS` over them, and hands its SHA-256 to the later jobs** as a job output, which reaches them
  outside the artifact. It lists each tarball's name and sum on the run's summary page, so the reviewer can read what
  `publish` will upload before approving, and uploads the tarballs and the sums as the `release-tarballs` artifact with a
  short retention (7 days: it only has to outlive the approval; if it has expired, re-run the workflow, which
  re-verifies).

`leak-scan` then runs, with no approval, and runs no dependency code either: a checkout, Node, no install. It is the only
job that holds the `LEAK_SCAN_EXTRA` secret, and the secret is on the one step that scans.

- **Checks the files it downloaded are the ones `pack` wrote**, before the secret is in play: the SHA-256 of
  `SHA256SUMS` equals `pack`'s output, every tarball matches its sum, and the folder holds the tarballs the sums list and
  nothing else (`pack did not hand over a SHA-256 for SHA256SUMS`, `SHA256SUMS in the artifact hashes to … but pack
  recorded …`, `the artifact is not exactly the tarballs listed in SHA256SUMS`).
- **Leak-scans those very tarballs** (`scripts/leak-scan-tarballs.cjs --from <dir>`, which fails on a missing or extra
  tarball, and reads a packed manifest too). The scan is a different surface from the everyday `pnpm leak-scan`: `dist/`
  is gitignored, so the tracked-file and history modes structurally cannot see the bytes a consumer downloads, and the
  sourcemaps carry every `src` comment verbatim via `sourcesContent`. The `LEAK_SCAN_EXTRA` repo secret holds the
  private needle list and the scan runs in strict snapshot mode with it. The release scan passes `--require-extra`, so a
  run with no needles (the secret empty or missing, and no `.leak-needles`) stops with `leak-scan-tarballs:
  --require-extra, but no needles were supplied` instead of falling back to the less strict mode, where only
  credentials, private keys, real email addresses and absolute local paths fail. Set the secret and re-run. The
  pull-request scan in `ci.yml` does not pass the flag, because a pull request from a fork has no secrets.
- **Its limits.** The scan reads the packed bytes, but it skips some files by name and extension (its skip lists hold
  the lockfile and binary-looking extensions such as images, `.wasm`, `.node`, `.gz` and `.crbm`), so a hostile `dist/`
  could hide a string from it by how it names a file. A dispatch on a branch runs that branch's own copy of the scan
  scripts in `leak-scan`, with the secret, as it did before the scan moved to its own job.

`publish` then runs, after the approval. It checks out nothing and installs no dependency, so no code from the
repo's dependency tree runs in the one job that can mint the publish token:

- **Checks that the sums file is the one `pack` hashed**, first, before it reads anything else from the
  download: it recomputes the SHA-256 of `SHA256SUMS` and compares it with the value `pack` computed right after
  writing the file and exposed as a job output, which reaches `publish` outside the artifact. It refuses on any
  mismatch and on an empty or malformed value (`pack did not hand over a SHA-256 for SHA256SUMS`, or `SHA256SUMS
  in the artifact hashes to … but pack recorded …`; either way nothing was published, and "Re-run all jobs"
  rebuilds the artifact). **What this proves:** `publish` uploads exactly the files `pack` summed, which are the files
  `leak-scan` held to the same hash and scanned, because a changed sums file, or a changed tarball whose sums were
  rewritten to match, no longer hashes to the recorded value. **What it does not prove:** that the `dist/` `verify`
  built was clean. That job runs every dependency's code, so a dependency could change what it built before the
  packing, the scan and the sums see it; the approval after the scan, and the scan of the packed bytes, are what stand
  in front of that.
- **Checks the tarballs against `SHA256SUMS`**, next, and refuses a directory that holds anything the sums do
  not list. With the sums file itself held to the recorded hash, these sums are the ones `pack` wrote.
- **Installs one exact npm** (`npm@11.21.1`; Trusted Publishing needs 11.5.1 or newer), from a tarball it checks. The
  step downloads `https://registry.npmjs.org/npm/-/npm-<version>.tgz`, computes its sha512 and compares it with the
  integrity pinned in the workflow beside the version, and installs from that file (with lifecycle scripts off) only
  when they are equal; otherwise it stops with `the npm … tarball hashes to …, not the pinned …`. It is exact, not a
  floor, because this is the job that holds the publish identity and the npm that runs in it is code with that
  identity: a new npm is a reviewed edit of both values (see [Bumping npm](#bumping-npm)).
- **Checks the tarball set**: exactly `EXPECTED_PACKAGES` tarballs, one per name, none private, all at one version
  (the tag's, on a tag ref). It reads each tarball's own `package.json` and works out the publish order from them, a
  package after every family package it depends on, so `core` lands first. A missing or extra tarball fails the run
  here.
- **Refuses a name the registry does not have, and a version it already does.** Both produce a *partial*
  release of a family that ships in lockstep, and neither is visible in the log. A brand-new package name has
  no Trusted Publisher and this pipeline is tokenless, so publishing would put the packages that do exist on the
  registry — immutably — and then fail on the new one. And a version already on the registry is rejected on
  the publish, after the packages before it have gone out. Two read-only registry probes (`npm view`) catch both
  before anything irreversible happens. **Adding a package to the family means
  bootstrapping its name first** — see [Bootstrapping a name](#bootstrapping-a-name).
- **Publishes tokenlessly with provenance**: `npm publish <tarball> --provenance --access public` for each tarball,
  in that order, so the attestation is verifiable on npm. Provenance is attached the same way as for a package
  published from a directory: npm signs a statement whose subject is the package URL and the sha512 of the tarball
  it uploads, with the source and build information (repository, commit, workflow file and run) taken from the
  job's OIDC identity, not from a working tree. The Trusted Publisher is bound to the workflow file name
  (`release.yml`) and the `release` environment, and both are unchanged, so the same binding authorises this job.
- **Reports what it published**, after the last publish: each package, its version and the sha512 of the tarball it
  uploaded (computed from the tarballs themselves), as a job output for `read-back`. It is empty unless a real publish ran.

`read-back` then runs, after a real publish (a tag push, or a dispatch on a tag with `dryRun: false`) and before the
GitHub Release is created. It checks out the tagged commit, sets up Node, installs nothing, and holds no publish
identity, no secret and no environment. `scripts/verify-published.cjs` asks `registry.npmjs.org` directly, not `npm
view`, which reads a replica that lags for minutes. For every package it requires:

1. the set `publish` reported is exactly the set of publishable packages `packages/*/package.json` declares, that
   many as `EXPECTED_PACKAGES`, each at the version its manifest carries, and the tag's on a tag ref;
2. the version resolves on the registry;
3. its `dist.integrity` is the sha512 of the tarball `publish` uploaded (the 1.0.0 release is the evidence that the registry stores the uploaded bytes: it was published with `npm publish <tarball>`, and the provenance attestation's subject digest, which the npm client computes from the file it publishes, equals the registry's `dist.integrity`); and
4. it carries a provenance attestation (an attestation URL and a `https://slsa.dev/provenance/` predicate). This checks
   that an attestation exists with the SLSA provenance predicate; it does not read the attestation's subject or its
   workflow identity. That is enough here because these packages are set to refuse token publishes (the one-time
   setup), so only a publish through their Trusted Publisher (this workflow, in the `release` environment) can carry
   provenance; the reason stops holding if token publishes were ever allowed again.

A version that is not visible yet (a 404, a 5xx, a timed-out request, an answer that is not a JSON object, or a document
that does not list its attestation yet) is waited out, polling every 20 seconds, under
**one deadline of 12 minutes shared by all six packages**, and only then is it a failure; the job's timeout is 25
minutes, later than that. An empty declared list, an empty report and a malformed `EXPECTED_PACKAGES` fail: asked to
prove nothing, it does not pass. It reads a version's metadata and not its tarball, because the `.tgz` URL can still
answer 404 for minutes after `latest` moves, so an install test run after this must poll the tarball URL first.
Every problem is reported, one line per package, each starting `verify-published:`:

| Message | What it means, and what to do |
| --- | --- |
| `<name>@<version> is NOT resolvable on the registry (<reason>) after 12 minutes` | The registry never served that version in time. The reason in the parentheses varies: an HTTP status (`HTTP 404`), a socket error, the timeout text, or `the answer was not a JSON object`. Check npmjs.com and the `publish` log: if the package did publish, re-run only the failed job with "Re-run failed jobs" on the run (the read-back runs again and keeps `publish`'s output; the publish job is not repeated); if it did not, treat it as a [partial release](#troubleshooting). |
| `<name>@<version> is on the registry, but its provenance attestation did not appear within 12 minutes` | The registry serves the version but does not list its attestation yet. Re-running only `read-back` ("Re-run failed jobs") helps if the registry was slow, and keeps `publish`'s output. If it fails again, or the `publish` log shows no provenance was signed, first open the version's `dist.attestations.url` (or its Provenance panel on npmjs.com). If the attestation is there, the read-back is what is wrong: create the GitHub Release by hand (the break-glass steps) and fix the read-back. If it is not, the version was published without provenance: it cannot be republished, so cut a new patch release. |
| `<name>@<version>: the registry holds a tarball of integrity …, not the … the publish job uploaded` | The publish itself succeeded: the version is on the registry and cannot be replaced, and the check says the registry's tarball is not the file the run uploaded. Do not announce the release. Compare the registry's `dist.integrity` (`npm view <name>@<version> dist.integrity`, or the registry URL) with the integrity the `publish` job printed in its `Report what was published` step, and read the `publish` log for that package; treat it as a security incident until explained. Re-running `read-back` does not help: it reads the same registry and fails the same way, so investigate and settle it before announcing anything. |
| `<name>@<version> was published WITHOUT a provenance attestation` (printed beside another problem for the same version) | The document the registry served is also wrong in another way, so the check did not wait for the attestation; settle the other problem first (an integrity mismatch is the row above). Check that `publish` still has `id-token: write` and runs on a GitHub-hosted runner. A version published without provenance cannot be republished: cut a new patch release. |
| `<name> is declared by the tree but was not reported published`, `… was reported published but the tree does not declare it`, `… the tree declares version … but … was published` | The set or a version `publish` reported is not what the tagged tree declares. Read the `publish` log; the run did not publish what the tree says. |
| `the tag is v… but the tree declares …` | The tag and a manifest disagree, which `verify` should have refused; read the run. |
| `the expected package list is empty`, `the publish job reported no published package`, `PUBLISHED was not JSON`, `EXPECTED_PACKAGES is not a count` | The list that should have reached the job did not. Not evidence either way, so it refuses. Re-run the failed job; if it persists, read the `publish` job's `Report what was published` step, then check the six versions on the registry by hand and create the Release as the break-glass steps do. |

A failed `read-back` leaves the packages on npm and creates no GitHub Release. Re-running only `read-back` ("Re-run failed
jobs", which then runs `github-release` too) helps when a version was not visible in time or its attestation did not
appear in time; it does not help for an integrity mismatch or a version published without provenance. An integrity
mismatch is an incident to investigate before anything is announced; a version without provenance is fixed by cutting a
new patch release. Never re-publish a version that is already on the registry.

**The ordering is the design, not an accident.** Everything before the publish is recoverable; the publish is
not — an npm tarball is immutable outside a 72-hour unpublish window. So every check that can still be *fixed*
runs before the one step that cannot be undone. (Creating the GitHub Release before its publish succeeds would
announce a version that never reached npm;
[`tests/ci/release-workflow.test.ts`](tests/ci/release-workflow.test.ts) asserts this ordering.)

The last job, `github-release`, runs only after a tag push whose publish and read-back jobs succeeded, and creates the
GitHub Release with the same changelog section as its notes. It holds the file's one `contents: write`, which no other job
has. The file's top level grants only `contents: read`, and `id-token: write` is on `publish`
alone; [`tests/ci/release-workflow.test.ts`](tests/ci/release-workflow.test.ts) fails if either moves.

The workflow also declares `concurrency: cancel-in-progress: false` — the opposite of CI. Cancelling a build is
free; cancelling a release part-way through leaves npm holding a half-published family — some of the six
packages up, the rest not — that cannot be taken back.

Every `uses:` is pinned to a full commit SHA, so a moved tag can't inject code. Dependabot bumps the SHA and
the human-readable version comment together, monthly. The npm upgrade the OIDC publish needs is pinned to an
**exact version**, so the npm that runs beside the publish identity is never whatever shipped that morning.

### Bumping npm

Dependabot does not see the npm version or its integrity (they are in the workflow's step, not a manifest), so a bump is
a deliberate pull request: read the npm the last release published with (`npm view @cloudbitmaps/core@<version>
_npmVersion`), pick the newer one from `npm view npm versions`, read its changelog, and read the new version's integrity
from the registry (`npm view npm@<version> dist.integrity`). Edit the two values `NPM_VERSION` and `NPM_INTEGRITY` in the
`Install the exact npm for Trusted Publishing` step of the `publish` job in `release.yml`, together. The change is those
two lines, reviewed like any other: the reviewer reads the integrity again from the registry. Keep the version at or
above 11.5.1, which Trusted Publishing needs; the release workflow test fails on a range, a tag, a version below that or
an integrity that is not a sha512 value. If the integrity is wrong, the step stops before installing anything.

## A manual run

_Actions → Release → Run workflow_ starts the same jobs by hand, on the ref you pick, with one input, `dryRun`,
which defaults to `true`. `verify`, `pack` and `leak-scan` run without approval; `publish` waits for the same approval as a tag push.

- **A dry run** (the default) runs `release-gate`, then `verify` (the gate and the build), `pack` (the tarballs) and
  `leak-scan` (the tarball leak scan), then `publish` checks the tarballs and ends with `npm publish <tarball> --dry-run` for each, which uploads nothing and mints no
  attestation. npm refuses a dry run of a version that is already on the registry, so the step skips each such
  package and says so; it exercises npm only on a version not yet released. The `release` environment admits
  only version tags, so a dry run reaches `publish` on a tag, which is a released version once the release has
  gone out, and every step up to the publish step runs. It skips the still-private check and the registry probes, and
  `read-back` does not run (it follows a real publish).
  No dry run of this workflow is possible before it is merged: a dispatch runs the workflow file at its ref,
  and a tag carries the file it was made with. Nor can a dry run on a release's tag come before that release's
  run: pushing the tag starts the real run, and a run dispatched on the same tag joins its concurrency group,
  which does not cancel a run in progress, so it waits until the real run has finished. So a change to
  `publish` or `read-back` is first exercised by the next release's real run, because the `release` environment
  admits only version tags. A change to `verify`, `pack` or `leak-scan` can be proved before the tag: once it has
  merged, a dry run dispatched on `main` runs every step of those jobs but the checks that key on a tag (the branch
  case below), and the environment then refuses `publish`. On the real run, read the `verify`, `pack` and `leak-scan`
  logs before approving: `publish` still checks the
  tarballs' sums, their set and the registry before its publish step, and refuses before anything is uploaded.
- **`dryRun: false` publishes for real, and only from a version tag.** Dispatched on a tag ref (`refs/tags/v…`) it
  runs the tag/version check, the release-notes check, the gate and the still-private check in `verify`, the pack in
  `pack`, the tarball leak scan in `leak-scan`, then the checksum check, the registry probes and the publish in
  `publish`, and publishes the version the manifests carry (which the tag check has proved equals the tag). Its
  `read-back` runs too, and no GitHub Release follows. Dispatched on a branch, or on any ref that is not a
  version tag, it fails in the first step of `verify`, before the checkout, the install or the build, so nothing is
  installed, packed or published, and `publish` never starts, so no approval is asked for.
- **A dry run on a branch runs `release-gate`, `verify`, `pack` and `leak-scan` in full; its `publish` job is refused by the `release`
  environment, which admits only version tags.** That policy must stay the tag pattern alone: `release-gate`
  refuses any other policy, so `main` is never added to it. On a branch `verify` skips the tag check, the
  default-branch and changeset check (`--tree`) and the release-notes check, which key on a tag ref; on a tag ref
  all run (a dispatch on a tag runs `--tree` too). A branch dry run therefore proves the environment check, the
  gate, the build, the hand-off of the built folders, the pack and the scan, and cannot reach `publish`'s sums-hash check, `publish`'s `setup-node` and the
  node-version wiring from `release-gate`, or any other step of `publish`; the first run to exercise those is a
  dispatch on a tag or the real release. Only `publish` holds the `id-token: write` permission, and it runs no
  code from the repo's dependencies, on a branch dry run too; `verify`, which runs them, has no `id-token`, and
  `pack` and `leak-scan` run none of them.
- **No run started by hand creates a GitHub Release**: that job runs only on a tag push. After a real manual
  publish, create it yourself, as the [break-glass](#manual--break-glass-release) steps do.

So a real publish always starts from a version tag: a pushed tag, or a dispatch on that tag with `dryRun: false`.

## Why tokenless

There is **no `NPM_TOKEN`** anywhere — not in the repo, not in Actions secrets, not on a laptop. npm
authenticates the publish directly from this workflow's GitHub **OIDC identity** ("Trusted Publishing").

That matters for three reasons:

- **There is no secret to leak.** A long-lived publish token is the single highest-value credential a library
  repo holds: it can ship arbitrary code to every consumer. The safest version of it is one that doesn't exist.
- **It survives a compromised dependency.** A malicious postinstall in CI can read environment secrets. It
  cannot mint an OIDC token bound to this workflow and environment.
- **It's what makes the npm hardening usable.** Each package is set to *"require two-factor authentication and
  disallow tokens"*, which **rejects an automation-token publish outright**. Token auth and that setting are
  mutually exclusive; Trusted Publishing isn't a token, so it passes. Choosing the token model would have meant
  silently dropping the hardening — the trap this pipeline is built to avoid.

## One-time setup

Configured once, outside this file; documented here so the pipeline can be rebuilt or audited.

**npm** — per published package (`@cloudbitmaps/core`, `@cloudbitmaps/roaring`, `@cloudbitmaps/s3`,
`@cloudbitmaps/gcs`, `@cloudbitmaps/azure-blob`, `@cloudbitmaps/tools`). **A newly created package name starts with none of this**,
so the hardening below is part of first-publishing one, not an afterthought:

- Account-level 2FA enabled — ideally a passkey or hardware key. Once tokens are gone, the account is the root
  of trust.
- Publishing access set to **"Require two-factor authentication and disallow tokens"**.
- A **Trusted Publisher** bound to repo `cloudbitmaps/cloudbitmaps`, workflow `release.yml`, environment
  `release`, with **Allowed actions** set to publish: npm's form always allows `npm stage publish`, and **"Allow
  npm publish" is a separate checkbox that must be ticked**, because this pipeline publishes directly. With it
  unticked, the run publishes the packages it reaches first and then fails at that name, leaving part of the
  family on the registry. Leave **"Allow npm dist-tag" off**. Verify each name with `npm trust list <name>`,
  which needs a fresh 2FA approval and must show `permissions: publish, stage publish`.

> **Bootstrap: the package must exist before you can bind a publisher to it.** A Trusted Publisher is a
> per-package setting, so there is nothing to configure until the name is on the registry: **publish the
> first version manually with interactive 2FA, then bind the publisher, then every release after that is
> automated.** This is not only a launch step — it applies to **every package ever added to the family**.
> See [Bootstrapping a name](#bootstrapping-a-name).

**GitHub:**

- A **`release` environment** with the maintainer as a **required reviewer** — that reviewer is the approval
  gate; without it the publish job runs unpaused. Untick _Allow administrators to bypass configured protection
  rules_, so an administrator cannot skip the reviewer (`release-gate` refuses while it is ticked). Limit its
  deployment branches and tags to the `v*.*.*` tag pattern alone (_Selected branches and tags_), so a tag push can
  deploy and nothing else can. A manual run from a branch is refused at `publish` (it still proves `release-gate`
  and `verify`), and the policy stays the tag pattern alone because `release-gate` refuses any other: start a
  manual run that must reach `publish` from a tag.
- Actions settings: tick **Require actions to be pinned to a full-length commit SHA**, so GitHub runs no action
  named by a tag (every `uses:` here is pinned already; the setting does not cover reusable workflows).
- `main` **branch-protected**: PRs required, force-pushes and deletions blocked.
- Account 2FA.

## Bootstrapping a name

**Every package name has to be created by hand once, because a Trusted Publisher cannot be bound to a package
that does not exist yet.** `pnpm release:bootstrap` runs once for each new package name, **including one added to
a family whose other packages are already on npm**, and publishes only the names the registry does not have.
Any package added to the family after `@cloudbitmaps/tools` is such a name until the first release that ships it: run
`pnpm release:bootstrap` and bind its Trusted Publisher before that release is tagged.

> [!WARNING]
> **Do this before tagging, not after.** The release pipeline is tokenless: it authenticates by OIDC against
> a per-package Trusted Publisher, which a brand-new name does not have. The publish job walks the
> packages in dependency order and stops at the first failure, so tagging with an unbootstrapped name in the tree
> publishes `@cloudbitmaps/core` at the new version, and any package reached before the new one — immutably,
> outside a 72-hour window — and then dies there. The family ships in lockstep; that leaves part of it on the
> registry with no way back. `release.yml`'s registry probe refuses such a run before its publish step, once the run is approved
> and the gate has passed, but the refusal is a backstop for this procedure, not a replacement for it.

A manual publish carries **no provenance attestation** — provenance attests to a *workflow* identity, and a
laptop has none. So the bootstrap creates the name at a **throwaway prerelease** and the real version still
ships through the gated, attested pipeline. `pnpm release:bootstrap` derives that prerelease from the family
version (`X.Y.Z` → `X.Y.Z-rc.0`), publishes under `--tag rc`, and puts the manifests back afterwards.

That indirection is not fastidiousness. Publishing the real version by hand would burn it: the pipeline's
registry probe then refuses the real tag, because that version is already on the registry — which it checks
because npm would reject that version part-way through the family, after the packages before it had gone out — so the family has to move to the
next version.

> [!IMPORTANT]
> **`--tag rc` is not optional, and it is also not sufficient.** `npm publish` defaults `--tag` to `latest`
> *unconditionally* — check `npm config get tag` — and it is **not** semver-aware. "Prereleases aren't installed
> by default" is a property of *range resolution*, and it only holds while `latest` points somewhere else. On a
> package's **first** publish there is nothing else for it to point at.
>
> Passing `--tag rc` states the intent and is what the automation asserts. But a registry may *also* point
> `latest` at a first publish regardless — verified against a real registry, where it does — and there is no
> undo: npm refuses to remove the `latest` tag. So the honest position is that the prerelease may briefly be
> what a plain `npm i <name>` serves, and **the fix is to finish the remaining steps promptly**, because the
> real version claims `latest` and the window closes. `pnpm release:bootstrap` reports which of the two
> happened rather than guessing.

Two things the sequence relies on are repo-wide and in place for every name: the GitHub repo is public, so the
packages' `repository`/`homepage` links resolve and provenance has a public source to attest to; and the
`release` environment has its required reviewer, from the [one-time setup](#one-time-setup).

**The sequence** (each step gates the next — this order is not incidental):

1. **Land the new package on `main`**, with its version matching the rest of the family. Nothing to clear:
   packages carry no `private` flag.
2. **Create the names**, with interactive 2FA. The helper publishes **only the names the registry lacks** and
   skips the ones it has, so it is safe to run against a family that is already published:

   ```sh
   npm login                            # interactive 2FA — npm's own auth, not something pnpm wraps
   pnpm release:bootstrap               # dry run: checks everything, publishes nothing
   pnpm release:bootstrap --confirm
   ```

   It reports each name it created, and verifies the dist-tag landed. Confirm with
   `npm access get status <name>` rather than `npm view` — `npm view` reads a replica that lags for minutes
   after a first publish (see the troubleshooting table), so a 404 there proves nothing either way. If the verification fails with `rc is (unset)` after a `PUT 200`, that is
   replica lag, not a failed publish (see the troubleshooting table).

   A first publish through npm's browser-approval flow also creates a `0.0.0-stage` version on the name: a stub with
   `"stub": true` and no code, npm's placeholder for staged publishing. It is harmless: leave it, and do not try to
   remove it.
3. **Bind a Trusted Publisher to each new name** and set its publishing access to *require 2FA and disallow
   tokens* — the [one-time setup](#one-time-setup), per package. **Until this is done the tokenless pipeline
   cannot publish that name**, so creating the name is only half the job. Tick "Allow npm publish" (see the
   one-time setup) and check it with `npm trust list <name>` before tagging.
4. **Ship the real release** by tag — the normal [TL;DR](#tldr--cutting-a-release) flow. The run runs the full gate,
   waits for your approval, re-probes the registry, and publishes **tokenlessly with provenance**.

Outside this procedure the manual path is never used, except as
[break-glass](#manual--break-glass-release).

## Manual / break-glass release

Only if the pipeline is down and a release genuinely cannot wait. Requires npm ≥ 11.5.1 and your **interactive
npm 2FA** — automation tokens are disallowed by design, so there is no unattended fallback, deliberately.

Run it on the `main` commit the version bump made — the [TL;DR](#tldr--cutting-a-release)'s steps 1–4 still
apply. This path runs only what you type, so it types the checks the workflow runs around the publish: the
gate, the audit, the check that every manifest carries `<version>` and none is private, the release-notes check
and the tarball leak scan. It has neither check that `release-gate` and `--tree` make, so check by hand that the
`release` environment is still the gate and that the commit is on `main` with no changeset pending. Set `LEAK_SCAN_EXTRA` to the
needle list, as the workflow's secret does, and pass `--require-extra`, so the scan refuses rather than running in the less strict mode.

```sh
pnpm install --frozen-lockfile
pnpm lint && pnpm lint:arch && pnpm format:check && pnpm typecheck && pnpm test && pnpm build && pnpm api:surface:check && pnpm smoke
node scripts/audit.cjs                                      # the dependency audit
node -e 'for (const d of require("fs").readdirSync("packages")) { const m = require(`./packages/${d}/package.json`);
  if (m.version !== process.argv[1] || m.private) throw new Error(`${m.name}@${m.version}`); }' <version>
node scripts/changelog-section.cjs v<version> > /dev/null   # the release notes exist
pnpm leak-scan:tarballs --require-extra                     # packs each package and scans the tarball
pnpm -r --filter './packages/**' publish --access public
git tag v<version> && git push origin v<version>
node scripts/changelog-section.cjs v<version> > notes.md
gh release create v<version> --title v<version> --notes-file notes.md --verify-tag
```

It has **none of the registry probes**, the one refusal left out. `pnpm publish` skips a version already on the registry and exits 0, so
check first that no package is on the registry at `<version>` (`npm view <name>@<version> version` fails with a
404 for each). Pushing the tag starts `release.yml`, which waits for approval: reject that deployment, since
every package is on the registry by then and the run's probe would refuse it anyway.

Note this path publishes **without provenance** (there is no workflow identity to attest to), so prefer the
automated flow. This exists so a broken pipeline never blocks a critical security fix.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `tag vX.Y.Z does not match <pkg> version …` | A package version and the tag disagree. Every package releases in lockstep, so all six must equal the tag. Fix the manifests through a pull request, delete the tag (`git push origin --delete vX.Y.Z && git tag -d vX.Y.Z`), and tag the merge commit. |
| `… still has "private": true` | Someone added `private` to a package manifest. Only the workspace root is private; every package under `packages/` publishes. |
| Publish rejected: token not permitted | Something re-introduced token auth. The packages disallow tokens; the workflow must authenticate via OIDC. |
| `npm error unable to authenticate` on a fresh package | The Trusted Publisher binding is missing, its repo/workflow/environment don't match exactly, or its "Allow npm publish" box is unticked: check with `npm trust list <name>`, which must show `permissions: publish, stage publish`. |
| `release-gate` fails | The `release` environment is no longer an approval gate for version tags; the error names which rule. See [What the automation does](#what-the-automation-does) for each message and the fix. Nothing was built, packed or published: fix the setting, then use **"Re-run failed jobs"** on the run (the gate runs again, then `verify`). |
| `verify` fails at the default-branch or changeset check | The tag is on a commit that is not on the default branch, or a changeset is still in `.changeset/`. Delete the tag (`git push origin --delete vX.Y.Z && git tag -d vX.Y.Z`), land the release pull request, and tag the merged commit. |
| `pack` fails at the placing step, or at `pnpm pack` | The artifact `verify` uploaded does not hold exactly one `dist/` folder per package, holds a link, or a package's tarball could not be written; the error names which. Nothing was published: use "Re-run all jobs", which builds again and replaces the artifact. |
| `leak-scan` fails at `Check the downloaded tarballs are the ones pack recorded` | The artifact is not the one `pack` summed, or it holds a tarball the sums do not list. Nothing was scanned or published: use "Re-run all jobs". |
| The tarball scan says `--require-extra, but no needles were supplied` | The `LEAK_SCAN_EXTRA` secret is empty or missing. Set it and re-run: "Re-run failed jobs" runs `leak-scan` again. |
| `read-back` fails | The registry does not show a package as `publish` uploaded it, with provenance. The packages are on npm and no GitHub Release was made. See the table under `read-back` in [What the automation does](#what-the-automation-does) for each message; once fixed, "Re-run failed jobs" runs it again and then creates the Release. |
| The run never pauses for approval | The `release` environment has no required reviewer — the gate is the reviewer, not the environment. |
| Provenance missing on the published package | `id-token: write` was dropped from the `publish` job, or the job ran on a self-hosted runner. Provenance needs a GitHub-hosted runner's OIDC identity. `read-back` reports it as `its provenance attestation did not appear within 12 minutes`. Re-run `read-back` once ("Re-run failed jobs"): that helps only if the registry was slow. If it fails again, first open the version's `dist.attestations.url` or its Provenance panel on npmjs.com: if the attestation is there, the read-back is what is wrong, so create the GitHub Release by hand (the break-glass steps) and fix the read-back; if not, the version has no provenance and cannot be republished: cut a new patch release. |
| A publish failed PART-WAY through the family | Some packages are on the registry at this version, immutably, and the rest are not. **Do not re-run the workflow**, whether "Re-run all jobs" or "Re-run failed jobs": the registry probe refuses, correctly, because those packages' version now exists, so a re-run publishes nothing more. Nor can the stragglers ship alone at the next patch: the workflow refuses a tag any manifest disagrees with, and the `fixed` group moves all six together. Recovery is a **patch release of the whole family**: fix what failed first (the log names the package), then a patch changeset and the [TL;DR](#tldr--cutting-a-release) at `X.Y.Z+1`, with a changelog section that says why. Every package publishes at the new version, and the partial one stays on the registry beside it. Expensive and untidy; not fatal. |
| `publish` fails at the download, or at the sums-file, checksum or tarball-set check | The artifact expired before the approval (it is kept 7 days), it does not hold exactly the six tarballs and their `SHA256SUMS`, or its `SHA256SUMS` is not the file `pack` hashed. Nothing was published: use "Re-run all jobs", which re-verifies, packs again and replaces the artifact. |
| `gh release create` failed after a successful publish | Use GitHub's **"Re-run failed jobs"**, which skips the already-green `verify`, `pack`, `leak-scan`, `publish` and `read-back` jobs. A full re-run cannot work: it stops at the already-on-the-registry guard, by design. |
| `npm i @cloudbitmaps/s3` fails to resolve `@cloudbitmaps/core@X.Y.Z` | **Expected, and it is why the bootstrap window is time-sensitive.** The bootstrap rewrites only the MISSING packages' versions to `-rc.0`; `packages/core/package.json` keeps the real version, so pnpm rewrites the rc tarballs' `workspace:*` dependency to `X.Y.Z` — a version the registry does not have until the real release, when the bootstrap runs after the version bump. (When core's version is already on the registry, the rc tarballs resolve.) The rc tarballs exist to create the NAME so a Trusted Publisher can bind to it; they are not installable and are not meant to be. Ship the real version promptly. |
| `npm i @cloudbitmaps/roaring` serves a prerelease | `latest` landed on the bootstrap version — either because `--tag` was omitted (`npm publish` defaults to `latest` and is not semver-aware) or because the registry assigned it to the package's first version anyway. **Do not chase `npm dist-tag rm … latest`** — npm refuses to remove `latest`. Ship the real release; it claims `latest` and closes the window. |
| `EUSAGE: Automatic provenance generation not supported for provider: null` | Something is asking for provenance outside CI. Provenance needs a workflow's OIDC identity, so it is opt-in at the call site (`--provenance`, in `release.yml` only) and deliberately **not** set via `publishConfig.provenance`, which cannot be overridden from the CLI or the environment and would make every manual publish impossible. |
| `bootstrap-publish: every package already exists on the registry` | Working as intended — there is nothing to create. Ship the version by tag through the pipeline instead. |
| `<pkg> does not exist on the registry` during a release | A package was added to the workspace without bootstrapping its name. The tokenless pipeline cannot create a name. Run `pnpm release:bootstrap`, bind the Trusted Publisher, then re-tag. The guard fired *before* anything was published, which is the point. |
| `<pkg>@<version> is already on the registry` during a release | That version was published before — most likely by hand. npm would reject it on the publish, after the packages before it had gone out. Bump the version. |
| A publish logs `PUT 200` but `npm view` 404s for minutes | npm ACKs on the write path and serves reads from a replica that lags — **measured at ~7 minutes** for a brand-new package. The publish succeeded. Confirm with `npm access get status <pkg>`, which reads the authoritative API; `npm view --prefer-online` only defeats npm's *local* cache, not the replica. The bootstrap waits this out rather than reporting a failure. |
| The run publishes some packages, then fails to publish one that has a Trusted Publisher | That name's Trusted Publisher has "Allow npm publish" unticked (npm's form always allows `npm stage publish`; publish is a separate checkbox). Tick it, check with `npm trust list <name>` (fresh 2FA; must show `permissions: publish, stage publish`), then follow the part-way recovery row above: the packages already published cannot be re-published. |
| `pnpm release:bootstrap` ends with `✗ <name>: rc is (unset), expected …` after a successful publish | The registry's read replica lags the write: it knows the name but not yet the dist-tag, so the verification fails although `PUT 200` was returned. Confirm the name exists with `npm access get status <name>`, and re-check the tag with `npm view <name> dist-tags --prefer-online` a few minutes later. Do not publish again: the version is already there. |
| `npm view <name> versions` lists `0.0.0-stage` | npm's placeholder for staged publishing, created by a first publish through the browser-approval flow: a stub with `"stub": true` and no code. Harmless; leave it. |
