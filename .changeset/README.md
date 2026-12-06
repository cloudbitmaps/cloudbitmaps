# Changesets

This directory holds unreleased change descriptions. `pnpm changeset` adds one; `pnpm version:packages`
consumes every file here, bumps all six manifests, and deletes them.

**Changesets is used here as a version bumper and nothing else.** Two of its defaults are deliberately off,
and both would be regressions if switched on:

- **`"changelog": false`.** This project keeps **one curated root `CHANGELOG.md`** in Keep-a-Changelog form,
  and `scripts/changelog-section.cjs` extracts a single version's section from it for the GitHub Release
  notes — so the release body and the changelog cannot drift, because the tag just quotes the file. Letting
  changesets generate six per-package changelogs would leave the root file unmanaged, split the source of
  truth in two, and point the release notes at a half nobody writes by hand. One curated section is also what
  the size check can hold: GitHub refuses a release body over 125,000 characters, and only when the release is
  created, after the packages are published, so `scripts/changelog-section.cjs` refuses a section over 120,000
  before the publish step.

  **So a changeset's body is not published anywhere.** Write the user-facing entry under `[Unreleased]` in
  the root `CHANGELOG.md`, in the same change. The changeset file exists to carry the *bump type*.

- **`changeset publish` is not used.** Publishing goes through `.github/workflows/release.yml`, which is
  tokenless (OIDC against a Trusted Publisher), provenance-signed, gated on a human approval, and carries
  pre-flight probes that refuse an unbootstrapped name or a version already on the registry — because
  npm would reject a version that is already there part-way through the family, after the packages before it had gone out. Those guards are what stop a
  partial release; `changeset publish` has none of them.

## `"fixed"` is a glob on purpose

`[["@cloudbitmaps/*"]]` rather than the six names written out. All six packages ship in **lockstep** — one
version across the family — and `tests/index.test.ts` enforces that by reading the package list off the
filesystem. A hand-kept list in this file would be the one copy that does *not* re-derive, so a seventh package
would silently version on its own. The glob covers it on the day it is created, and changesets warns if the
pattern matches nothing at all.

## Adding one

```
pnpm changeset          # pick the bump type; every package moves together
```

Choose the bump for the **family**, since they are fixed together. From `1.0` the bump follows SemVer for every entry except the main entry of `@cloudbitmaps/core` and its `/node` entry: a breaking change is a major, a feature a minor and a fix a patch. The `.crbm` format moves only by [its versioning policy](../docs/format.md#11-versioning-and-compatibility).
