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
6. **Wait for `verify`, then approve the deployment.** A first small job, `release-gate`, checks that the
   `release` environment is still an approval gate. `verify` then refuses a tagged commit that is not on the
   default branch and a tree with a pending changeset, re-runs the gate and the audit, checks the tag and that
   no package is private, checks the notes, packs the six tarballs and leak-scans them. It needs no approval. The `publish` job then waits on the `release` environment: open the run → _Review deployments_ →
   approve `release`. What you approve is a build that has already passed.
7. `publish` checks that the checksums file is the one `verify` hashed, then the tarballs against it, probes the registry, and publishes all six packages from
   those tarballs, tokenlessly, with a signed provenance attestation, `core` first and then the packages that
   depend on it. The last job then creates the GitHub Release, with that changelog section as its notes.

Nothing reaches npm before the approval. Everything in `verify` has passed before you are asked; after it, `publish`
checks the tarballs' sums and set and probes the registry, and any of those can still refuse the run. The publish step
is the one that cannot be taken back.

## Security checklist before the tag

Walk this list on the commit the tag will go on, before step 5 above. Each line is a thing to look at, not a gate that
runs for you, except where a line says what the run already checks.

- [ ] **Dependency audit clean.** `node scripts/audit.cjs` (the release job runs it again and refuses what it refuses).
- [ ] **CodeQL clean on `main`.** Read the default branch's code-scanning alerts: a pull request's check shows only the
      lines it changed.
- [ ] **The nightly fuzz is green on the release code.** The latest scheduled `fuzz-nightly` run on `main` ran on a
      commit that holds the code being released, not on an earlier one.
- [ ] **The live CRoaring check is green on the release code.** The weekly `oracle-live` run on `main` (or one you start
      by hand from the Actions tab, or `node scripts/oracle/live-check.cjs` locally) installed the pinned `roaring` in a
      throwaway folder, regenerated the golden files byte for byte, and cross-checked the codec against it. The same
      workflow also starts on the tag push, beside the release workflow and never as a step of it: it cannot hold or
      change a publish, so a red run there is a reason to look, not a gate.
- [ ] **The leak scan is clean,** on the tracked tree (`pnpm leak-scan`) and on the packed tarballs (the release job scans
      them too).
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

A pushed `v*.*.*` tag starts a workflow of four jobs, in this order:

```
  release-gate ──▶ verify ───────────────▶ publish ───────────────▶ github-release
  contents: read   contents: read          environment: release     contents: write
  actions: read    no id-token, no         id-token: write          (tag pushes only)
  installs         approval                waits for the reviewer;  creates the Release
  nothing; reads   runs every dependency's runs NO repo or          from the changelog
  the `release`    code: install, gate,    dependency code:
  environment      pack, leak scan         checks, publishes
                   uploads the tarballs +  the tarballs
                   SHA256SUMS; outputs
                   the hash of SHA256SUMS
```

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
It holds no publish identity, so a dependency that runs in it cannot publish; it can change the tarballs it
uploads, which is why the leak scan reads those very files and why the reviewer approves after `verify`, on a build
that has already passed (neither the scan nor the approval would notice code a dependency injects into a tarball in `verify`):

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
  merge commit and waits for that run. The tarball's own `leak-scan` DOES run here. The **dependency audit** is repeated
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
- **Packs the six tarballs** with `pnpm pack` (which builds each package and writes the exact versions of the
  family into the packed `package.json`), **leak-scans those files** (`pnpm leak-scan:tarballs`, here as
  `--from <dir>`, which fails on a missing or extra tarball), writes a `SHA256SUMS` over them, records the SHA-256 of
  that sums file as a job output for `publish`, and uploads them
  as one artifact with a short retention (7 days: it only has to outlive the approval; if it has expired, re-run the
  workflow, which re-verifies) and lists each tarball's name and SHA-256 sum on the run's summary page, so the reviewer can read what
  `publish` will upload before approving; `publish` checks the same sums. The scan is a different surface from the everyday `pnpm leak-scan`: `dist/` is gitignored,
  so the tracked-file and history modes structurally cannot see the bytes a consumer downloads, and the
  sourcemaps carry every `src` comment verbatim via `sourcesContent`. The `LEAK_SCAN_EXTRA` repo secret holds the private
  needle list and the scan runs in strict snapshot mode with it. The release scan passes `--require-extra`, so a run
  with no needles (the secret empty or missing, and no `.leak-needles`) stops with `leak-scan-tarballs:
  --require-extra, but no needles were supplied` instead of falling back to the less strict mode, where only
  credentials, private keys, real email addresses and absolute local paths fail. Set the secret and re-run. The
  pull-request scan in `ci.yml` does not pass the flag, because a pull request from a fork has no secrets.

`publish` then runs, after the approval. It checks out nothing and installs no dependency, so no code from the
repo's dependency tree runs in the one job that can mint the publish token:

- **Checks that the sums file is the one `verify` hashed**, first, before it reads anything else from the
  download: it recomputes the SHA-256 of `SHA256SUMS` and compares it with the value `verify` computed right after
  writing the file and exposed as a job output, which reaches `publish` outside the artifact. It refuses on any
  mismatch and on an empty or malformed value (`verify did not hand over a SHA-256 for SHA256SUMS`, or `SHA256SUMS
  in the artifact hashes to … but verify recorded …`; either way nothing was published, and "Re-run all jobs"
  rebuilds the artifact). **What this proves:** `publish` uploads exactly the files `verify` summed after its scan,
  because a changed sums file, or a changed tarball whose sums were rewritten to match, no longer hashes to the
  recorded value. **What it does not prove:** that `verify`'s own environment was clean. That job runs every
  dependency's code, so a dependency could change what is packed before the scan and the sums see it; the
  approval after `verify`, and the scan of the packed bytes, are what stand in front of that.
- **Checks the tarballs against `SHA256SUMS`**, next, and refuses a directory that holds anything the sums do
  not list. With the sums file itself held to the recorded hash, these sums are the ones `verify` wrote.
- **Installs one exact npm** (`npm@11.21.1`; Trusted Publishing needs 11.5.1 or newer).
  It is exact, not a floor, because this is the job that holds the publish identity and the npm that runs in it is
  code with that identity: a new npm is a reviewed edit (see [Bumping npm](#bumping-npm)).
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

**The ordering is the design, not an accident.** Everything before the publish is recoverable; the publish is
not — an npm tarball is immutable outside a 72-hour unpublish window. So every check that can still be *fixed*
runs before the one step that cannot be undone. (Creating the GitHub Release before its publish succeeds would
announce a version that never reached npm;
[`tests/ci/release-workflow.test.ts`](tests/ci/release-workflow.test.ts) asserts this ordering.)

The last job, `github-release`, runs only after a tag push whose publish job succeeded, and creates the GitHub
Release with the same changelog section as its notes. It holds the file's one `contents: write`, which neither
`verify` nor `publish` has. The file's top level grants only `contents: read`, and `id-token: write` is on `publish`
alone; [`tests/ci/release-workflow.test.ts`](tests/ci/release-workflow.test.ts) fails if either moves.

The workflow also declares `concurrency: cancel-in-progress: false` — the opposite of CI. Cancelling a build is
free; cancelling a release part-way through leaves npm holding a half-published family — some of the six
packages up, the rest not — that cannot be taken back.

Every `uses:` is pinned to a full commit SHA, so a moved tag can't inject code. Dependabot bumps the SHA and
the human-readable version comment together, monthly. The npm upgrade the OIDC publish needs is pinned to an
**exact version**, so the npm that runs beside the publish identity is never whatever shipped that morning.

### Bumping npm

Dependabot does not see the npm version (it is in a shell command, not a manifest), so a bump is a deliberate pull
request: read the npm the last release published with (`npm view @cloudbitmaps/core@<version> _npmVersion`), pick the
newer one from `npm view npm versions`, read its changelog, and edit the one line `npm install -g npm@<version>` in the
`publish` job of `release.yml`. The change is that one line, reviewed like any other. Keep it at or above 11.5.1, which Trusted Publishing needs; the release
workflow test fails on a range, a tag or a version below that, and accepts any exact version at or above it.

## A manual run

_Actions → Release → Run workflow_ starts the same jobs by hand, on the ref you pick, with one input, `dryRun`,
which defaults to `true`. `verify` runs without approval; `publish` waits for the same approval as a tag push.

- **A dry run** (the default) runs `release-gate`, then `verify` (the gate, the pack and the tarball leak scan), then `publish` checks
  the tarballs and ends with `npm publish <tarball> --dry-run` for each, which uploads nothing and mints no
  attestation. npm refuses a dry run of a version that is already on the registry, so the step skips each such
  package and says so; it exercises npm only on a version not yet released. The `release` environment admits
  only version tags, so a dry run reaches `publish` on a tag, which is a released version once the release has
  gone out, and every step up to the publish step runs. It skips the still-private check and the registry probes.
  No dry run of this workflow is possible before it is merged: a dispatch runs the workflow file at its ref,
  and a tag carries the file it was made with. Nor can a dry run on a release's tag come before that release's
  run: pushing the tag starts the real run, and a run dispatched on the same tag joins its concurrency group,
  which does not cancel a run in progress, so it waits until the real run has finished. So a change to
  `publish` is first exercised by the next release's real run, because the `release` environment admits only
  version tags. A change to `verify` can be proved before the tag: once it has merged, a dry run dispatched on
  `main` runs every `verify` step but the checks that key on a tag (the branch case below), and the environment then
  refuses `publish`. On the real run, read the `verify` log before approving: `publish` still checks the
  tarballs' sums, their set and the registry before its publish step, and refuses before anything is uploaded.
- **`dryRun: false` publishes for real, and only from a version tag.** Dispatched on a tag ref (`refs/tags/v…`) it
  runs the tag/version check, the release-notes check, the gate, the still-private check and the tarball leak scan in
  `verify`, then the checksum check, the registry probes and the publish in `publish`, and publishes the version the
  manifests carry (which the tag check has proved equals the tag). Dispatched on a branch, or on any ref that is not a
  version tag, it fails in the first step of `verify`, before the checkout, the install or the build, so nothing is
  installed, packed or published, and `publish` never starts, so no approval is asked for.
- **A dry run on a branch runs `release-gate` and `verify` in full; its `publish` job is refused by the `release`
  environment, which admits only version tags.** That policy must stay the tag pattern alone: `release-gate`
  refuses any other policy, so `main` is never added to it. On a branch `verify` skips the tag check, the
  default-branch and changeset check (`--tree`) and the release-notes check, which key on a tag ref; on a tag ref
  all run (a dispatch on a tag runs `--tree` too). A branch dry run therefore proves the environment check, the
  gate, the pack and the scan, and cannot reach the sums-hash check, `publish`'s `setup-node` and the
  node-version wiring from `release-gate`, or any other step of `publish`; the first run to exercise those is a
  dispatch on a tag or the real release. Only `publish` holds the `id-token: write` permission, and it runs no
  code from the repo's dependencies, on a branch dry run too; `verify`, which runs them, has no `id-token`.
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
| `release-gate` fails | The `release` environment is no longer an approval gate for version tags; the error names which rule. See [What the automation does](#what-the-automation-does) for each message and the fix. Nothing was packed or published: fix the setting, then use **"Re-run failed jobs"** on the run (the gate runs again, then `verify`). |
| `verify` fails at the default-branch or changeset check | The tag is on a commit that is not on the default branch, or a changeset is still in `.changeset/`. Delete the tag (`git push origin --delete vX.Y.Z && git tag -d vX.Y.Z`), land the release pull request, and tag the merged commit. |
| The tarball scan says `--require-extra, but no needles were supplied` | The `LEAK_SCAN_EXTRA` secret is empty or missing. Set it and re-run. |
| The run never pauses for approval | The `release` environment has no required reviewer — the gate is the reviewer, not the environment. |
| Provenance missing on the published package | `id-token: write` was dropped from the `publish` job, or the job ran on a self-hosted runner. Provenance needs a GitHub-hosted runner's OIDC identity. |
| A publish failed PART-WAY through the family | Some packages are on the registry at this version, immutably, and the rest are not. **Do not re-run the workflow**, whether "Re-run all jobs" or "Re-run failed jobs": the registry probe refuses, correctly, because those packages' version now exists, so a re-run publishes nothing more. Nor can the stragglers ship alone at the next patch: the workflow refuses a tag any manifest disagrees with, and the `fixed` group moves all six together. Recovery is a **patch release of the whole family**: fix what failed first (the log names the package), then a patch changeset and the [TL;DR](#tldr--cutting-a-release) at `X.Y.Z+1`, with a changelog section that says why. Every package publishes at the new version, and the partial one stays on the registry beside it. Expensive and untidy; not fatal. |
| `publish` fails at the download, or at the sums-file, checksum or tarball-set check | The artifact expired before the approval (it is kept 7 days), it does not hold exactly the six tarballs and their `SHA256SUMS`, or its `SHA256SUMS` is not the file `verify` hashed. Nothing was published: use "Re-run all jobs", which re-verifies, packs again and replaces the artifact. |
| `gh release create` failed after a successful publish | Use GitHub's **"Re-run failed jobs"**, which skips the already-green `verify` and `publish` jobs. A full re-run cannot work: it stops at the already-on-the-registry guard, by design. |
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
