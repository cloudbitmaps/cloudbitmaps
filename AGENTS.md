# AGENTS.md — CloudBitmaps

> The operating manual for AI agents working in this repo. `CLAUDE.md` is a symlink to this file, so every
> agent reads the same one: edit `AGENTS.md`, never the link. It says how to work here; how the system behaves is in
> the docs it links to.

Distributed, cloud-native Roaring Bitmaps. A segment is a set of **write-once `.crbm` generations** in object
storage behind one registry pointer, read through a bounded in-RAM **cache** over that immutable **storage** tier,
with a TypeScript implementation of the portable Roaring format for the bit math (held to CRoaring by committed
golden files of its bytes, reads and operation results, a simple set model, and a weekly live check that installs
`roaring` in a throwaway folder, outside every lockfile). Data enters by **loading** a new generation, never by
mutating a stored one. The crown jewel is **serverless chunk-skipping intersection**: `A ∩ B` fetches only the chunks
that can possibly contribute.

Start with the [README](README.md), then the [getting-started guide](docs/guide/getting-started.md) and the
[API reference](docs/guide/api-reference.md), the complete callable surface, kept in sync with the exports by CI.
[`docs/ROADMAP.md`](docs/ROADMAP.md) is what's shipped and what's next; [`docs/benchmarks.md`](docs/benchmarks.md)
carries the published cost and memory figures and how each was measured or modelled.

## Repo layout

A pnpm workspace of six packages, versioned in lockstep: `packages/core` (`@cloudbitmaps/core`: the codec-agnostic
engine, the `.crbm` format, the write path and the driver ports, with zero runtime dependencies and no cloud SDK),
`packages/roaring` (the flavor and the `CloudRoaring` facade), one driver package per storage service,
`packages/{s3,gcs,azure-blob}`, and `packages/tools` (`@cloudbitmaps/tools`: offline tools, the cost model). Users
install two packages, a flavor and a driver; core arrives transitively. Tests live at the repo root under `tests/`, and
every gate command runs from the root. Detail:
[CONTRIBUTING](CONTRIBUTING.md#repo-layout-a-pnpm-workspace-of-six-packages).

## Principles

Build by these:

- **SOLID** — one responsibility per module; extend by composition and new driver implementations, not edits; substitutable implementations (one conformance suite); small interfaces; depend on abstractions (inject drivers, `Clock`, `Rng`).
- **DRY** — one source of truth; **derive state, don't duplicate it**; reuse before adding.
- **KISS / YAGNI — simplicity and performance are non-negotiable.** The simplest thing that works, built for today's requirement (reserve format space for the future, build it when real). **Never ship something that hurts performance**: a feature most users won't use must not tax the hot path (`has`/`count`/`iterate`/`intersect`) everyone pays for; push it to wiring time, load time, an admin call, a recipe or the docs. Over-engineering is itself a failure.
- **Fail fast, typed errors** — validate at boundaries; typed errors (`WriteConflictError`, `IntegrityError`, …) over thrown strings; never silently swallow.
- **Security by default** — all tier bytes are untrusted; least privilege; never log keys, PII or bitmap contents.
- **Determinism** — inject `Clock`/`Rng`; keep `packages/core/src/core/` pure: no I/O, time, randomness, global object or run-time loading. `pnpm lint` refuses each way round it; [`eslint.config.js`](eslint.config.js) is the list.
- **Readable over clever; boy-scout rule** — leave code cleaner than you found it; delete dead code and assets.

## Working process & conventions

**Canonical: [`CONTRIBUTING.md`](CONTRIBUTING.md)** (branching and merge, the full process, code style).

**Ask before consequential decisions.** For any choice that is hard to reverse, precedent-setting, or
outward-facing — public API/exports, the on-disk/wire **format**, **dependencies** and how they're packaged, or
architecture — present the options (trade-offs + industry norm + a recommendation) and get agreement **before**
building. Decide reversible/internal details yourself with a sensible default, and say which ones you chose so
they can be vetoed. The public signatures are held by a gate: `pnpm api:surface:check` compares the built declarations with `api-surface/surface.json` (an entry a package lists in `cloudbitmaps.internalEntries`, today core's main entry and `@cloudbitmaps/core/node`, is outside the stability promise and diffed in `api-surface/internal.json` instead), and a pull request fails on a removed, changed or added promised entry (a type a public signature starts to name without exporting it included) unless it adds a row with its reason to `api-surface/allowed.json`. Add that row only for a change or an addition that was agreed.

The essentials, in order:

1. **Branch off `main` for every change, docs included** — `feature/`/`fix/`/`chore/`. Nothing goes straight to
   `main`, and every PR waits for an explicit approval before it merges.
2. **Build with tests, not after** — new behavior ships with tests in the same commit; each
   [hard invariant](#hard-correctness-invariants) gets named tests (property tests over loaded generations, and
   crash/race tests for the write-then-publish path).
3. **Run the full local gate green** — `lint · lint:arch · format:check · typecheck · test · build · api:surface:check · smoke`, and
   `test:integration` against the docker-compose backends ([the gate](CONTRIBUTING.md#commands-the-gate)). CI runs
   all of them. **`pnpm typecheck` is required exactly like `test`/`lint`**: zero errors and zero editor red
   squiggles, never deferred or `@ts-ignore`-d.
4. **Run the adversarial review gate — MANDATORY, on every pull request before it merges.** **Spawn multiple
   parallel adversarial subagents**, one per lens (correctness · bug-hunt · security · scale & perf · code
   quality · testing quality · docs fidelity), against the whole component **end to end**, not just the diff.
   Self-review does not satisfy this and neither does your own mutation testing: both target the code you
   were already reasoning about, which is precisely the blind spot. Fix the real findings in the same change,
   or record each with a severity and a deferral; after substantive fixes, re-review. *A change can pass the
   full green gate and every CI job with blockers in it, including ones that break compliance guarantees this
   repo makes in writing; this review is what finds them.*
5. **Keep docs current in the same change** — the [guide](docs/guide/getting-started.md),
   [API reference](docs/guide/api-reference.md), [README](README.md), `CHANGELOG.md` (`[Unreleased]`,
   newest-first), and [`docs/ROADMAP.md`](docs/ROADMAP.md). Docs must never lag reality. **This file holds
   instructions, not reference**: how the system behaves goes in the docs, and this file links to it.
6. **Commit + push**; open the PR **in the shape of
   [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md)** — `What & why` · `How it was
   tested` · the checklist. The template auto-fills in the web UI but **not** for `gh pr create --body` or
   `--fill`, which is how most of these are opened, so it has to be applied deliberately there. **Squash-merge**, then delete
   the branch.
7. **Never** `git commit --no-verify` / `git push --no-verify`, and never `HUSKY=0`: each skips the hooks. The pre-commit
   hook formats and lints the staged files; the pre-push hook runs the public-text check over the commits being pushed
   (see [CONTRIBUTING](CONTRIBUTING.md)).
8. **Agent history** is working history, not documentation — durable conclusions land in tracked docs. Keeping the transcripts themselves is machine setup, not project setup: set your agent's transcript retention explicitly and back the agent config directory up to a private remote.

Releases are automated, tokenless and human-gated — see [`RELEASING.md`](RELEASING.md).

## Hard correctness invariants

The protocol rules the design *must* honor. Each one shapes the data model, each has named tests, and code, tests and
docs cite them by number. Each rule below is what you must not break; the linked docs say exactly how the code keeps it.

1. **Write-once generations; the pointer only moves forward — within one incarnation of a row.** A write never touches a stored object: it writes a new generation and moves the registry pointer forward by compare-and-swap. Only `rollbackSegment` moves it down. It moves the pointer, either way, only onto a generation the row's `knownGens` names and whose object's footer checksum is the one recorded there, unless its caller passes `allowUnknown`, or the target is below the pointer and the row has no `knownGens` it can use or the target is numbered below a full list's bound (a list of 128 entries or more, leased ones included; its bound is its least recently current entry that no lease names). A purged and re-created row starts again at `0`, so a segment's identity is its row's OCC **token**, never its generation number. Every publish is fenced on what its writer found: a load on the row's token when it found a row, or on that absence when it found none, and, when guarded, also on the pointer it judged; a writer that derived its content from a generation on that generation too (`expectFrom` with `expectToken`). A registry write that got no answer is settled by reading the row, deleting nothing until it is. Detail: [how a load stays correct](docs/guide/correctness.md#how-a-load-stays-correct) and [a write that gets no answer](docs/guide/correctness.md#when-a-write-is-throttled-or-gets-no-answer).
2. **Storage objects are immutable and generation-keyed** (`segment.<gen>.crbm`), and the pointer is moved by compare-and-swap. Never overwrite in place: a number is never taken while an object holds it. A number can be taken again once its object is deleted, so a generation is identified by its number with the row's `pointerId` (the token of the last write that named a field a read resolves through), by its object's fingerprint (a pin; an encrypted object's carries its write id), or by its number with the footer checksum the row's `knownGens` records for it and, for an encrypted object, the write id recorded beside it (a rollback onto a generation the row knows, or an erasure's receipt skipping a generation it read clean; one with `allowUnknown`, or one the pointer alone decides, takes the number the operator names and, where the row keeps a ledger, records the checksum and write id its footer shows), and never by its number alone except in the last case here: a live open of the row's current generation is held to the object's fingerprint the row's summary records where the store can use the summary (for an encrypted object, its size, footer checksum and write id), else to the footer checksum and, for an encrypted object, the write id the row's usable `knownGens` (its last entry the pointer) records for that generation, and on a row with neither to nothing: any object under the number that opens is read as the row's. On an active row, a write that decides to delete a generation the row knows removes it from `knownGens` before the delete: a load's publish for the generations it evicts, an erasure's rewrite or its write to the row for the ones it deletes. An erasure that found the id has the row's `pointerId` or `knownGens` changed since it read the row before it deletes (by its own prune or renewal, or by another writer's write of either), so a load that read the row before the erasure began is refused. A delete decided from a read of one object (an erasure's delete of a holder above the pointer or on a row with no pointer, its delete by name of an object it cannot search, a refused rewrite's discard of its own object above the winner's pointer, and a refused load's reclaim of an object it proved its own) or from the one listing that named the object (the generation collection a load runs by listing, the collection under a tombstone, an erasure's collection on an active row, and a drop's sweep, each of which takes the listing's `version` of every object with the listing, and never from a read made after it) passes that version (`delete(key, { ifVersion })`), so a storage driver that applies the condition (it reports `conditionalDelete`, and then lists a `version` on every entry) removes only that object, or one stored with the same bytes where its versions derive from them, and a delete refused for another object under the number leaves it. A driver that ignores the condition removes whatever is under the number, and so does every delete decided from a row alone: a load's eviction by name from its kept window, a refused rewrite's discard under a `destroyed` row, and a refused load's reclaim under a row that is unchanged, changed only in its leases, or `destroyed`; on such a driver the listing-based deletes above go by number too. Detail: [how a load stays correct](docs/guide/correctness.md#how-a-load-stays-correct) and [how a pin stays correct](docs/guide/correctness.md#how-a-pin-stays-correct).
3. **Every chunk comes from one whole generation; a read is never torn.** A read resolves the segment's current generation once, before any fan-out, and each chunk is a whole, checksum-verified, immutable generation object, never a merge of two sources. A long call can re-resolve mid-call and so describe two instants, within a stated bound on what it serves of the earlier one; only a snapshot handle (`seg.pin()`) gives one instant. That bound is a written privacy guarantee, held by `tests/docs/erasure-in-flight-bound.test.ts`: change it only with the docs that state it. Detail: [how soon a reader sees a new load](docs/guide/reading.md#how-soon-a-reader-sees-a-new-load), [reading one fixed point in time](docs/guide/reading.md#read-one-fixed-point-in-time) and [how a pin stays correct](docs/guide/correctness.md#how-a-pin-stays-correct).
4. **GC never touches the current generation.** Only generations strictly below the pointer are collectable, beyond the `keep` window; the sole exception is a `destroyed` segment (crypto-shredded, destroyed in the clear or dropped), where every generation is garbage because no read resolves a generation through a destroyed row. The window is what the row's `knownGens` names below the pointer: each load's publish keeps there, of the generations below its own that the row names, the `keep` most recently current (at most 127) and every one a live lease holds by its clock, and carries those a rollback left numbered above its own while the list holds fewer than 128, which no collection pass takes and which take no slot of `keep` (an erasure's rewrite keeps none: it writes its own generation alone; and an erasure deletes a holder of its id wherever it is numbered). A pass that deletes by name deletes only the names its publish removed from `knownGens`, and stops at any name the row knows when it re-reads it. A pass that collects by a `keep` count (a `keep` above 64, a `knownGens` naming more than 64 below the pointer that no lease holds, a publish over a pointed row with no usable `knownGens`, the superseded object found gone, a publish whose write was settled by reading the row after its last attempt) keeps `keep` of the generations present below the pointer: the ones `knownGens` names first (the 127 most recently current at most), most recently current first, then the newest by number, or, on a row with no `knownGens` it can use, the generation the load superseded first, then the newest by number. A load's collection also spares a generation a live lease holds, beside the window, and every pass by a `keep` count on an active row (a load's when it counts, an erasure's) spares every generation the row names when it re-reads the row before a delete. A load's listing pass that deletes what the row does not name (every sixteenth generation, or a number the listing chose) stops at a name the row now names. `knownGens` is started from the bucket only on a row that has a pointer and no `knownGens` it can use. A collection pass re-proves the row before every delete, because the pointer can move down: on an active segment its bound is the lower of the pointers read before and after the listing, and on a `destroyed` segment any change of the row's token refuses the pass. Its returned list is not a receipt: a caller that needs one verifies the generation is gone from the bucket. Detail: [generations and `keep`](docs/guide/loading.md#generations-and-keep) and [how a load stays correct](docs/guide/correctness.md#how-a-load-stays-correct).
5. **All tier bytes are untrusted input.** Use the **safe** roaring deserializer (the layout check, then the decode) plus a hard size cap before any decoder sees the bytes (there is no trusting variant), and range-check every chunk key and payload value that comes back from storage, through the shared checks in `packages/core/src/core/chunk-checks.ts`: a new read path calls them rather than writing its own.
6. **Bounded memory & cost, always.** Hard LRU ceiling; bounded intersection concurrency; per-op budgets. The headline cost story must be honest (the published read crossover against an always-on Redis cluster).
7. **Storage-agnostic *and* runtime-agnostic core.** `packages/core/src/core/` imports no cloud SDK, no driver implementation, no flavor package and no `node:*` builtin. Core's main entry, with every module it reaches, names no cloud SDK, and it and `driver-kit` import no `node:*` builtin, so the seam loads where no builtin exists (a V8 isolate); randomness, time and I/O arrive through injected seams (`Clock`, `Rng`, `BlobReader`, the driver ports), and anything needing a builtin belongs in a driver, exported from `@cloudbitmaps/core/node` or a driver package and never from the main entry. `pnpm lint` enforces the source rules and `pnpm lint:arch` (`tests/arch`) proves each rule fires and that the import graph is acyclic; `pnpm smoke` checks the built entries, and `tests/arch` fires its detectors at planted inputs.
