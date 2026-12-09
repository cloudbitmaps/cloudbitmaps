## What & why

<!-- The change and the reason. Link issues: `Closes #123` — or `see #123` to reference without auto-closing. -->

## How it was tested

<!-- Commands run + cases covered. New behavior ships with tests in the same commit. -->

## Checklist

- [ ] Full gate green locally: `lint` · `lint:arch` · `format:check` · `typecheck` · `test` · `build` · `api:surface:check` · `smoke`
- [ ] Touches a driver? `pnpm test:integration` green against the docker-compose backends
- [ ] **Adversarial review gate run** — multiple parallel reviewers, one per lens, against the whole
      component end to end; real findings fixed here, or recorded with a severity and a deferral
- [ ] Docs updated in the same change (see [CONTRIBUTING → Documentation](https://github.com/cloudbitmaps/cloudbitmaps/blob/main/CONTRIBUTING.md#documentation--keeping-it-current)):
      README / `docs/guide/` / `CHANGELOG.md` (top of its `[Unreleased]` subsection, newest-first) / roadmap
- [ ] Changes or adds a public signature? `pnpm api:surface:check` and the `api-surface-base` workflow fail it unless
      `api-surface/allowed.json` carries a reason row this PR adds, agreed with the maintainer before building
- [ ] Moves the version? A changeset from `pnpm changeset` records the bump type for the family (a breaking
      change is a major, a feature a minor, a fix a patch); a change to docs, tests or tooling alone needs none
- [ ] Consequential + hard to reverse (public exports, `.crbm` format, a dependency)? Say so in the PR body,
      with the options and the trade-offs, so the decision is reviewable rather than implied
- [ ] Hot path (`has` / `count` / `iterate` / `intersect`) not taxed for a feature most users won't use
- [ ] No secrets or personal data; nothing logs keys, PII, or bitmap contents
- [ ] Nothing points somewhere a reader cannot follow — no private links, no bare internal citations
      (code comments included: they ship in the `.d.ts` and reach users on hover)
- [ ] I've read and agree to follow the [Code of Conduct](https://github.com/cloudbitmaps/cloudbitmaps/blob/main/CODE_OF_CONDUCT.md)
