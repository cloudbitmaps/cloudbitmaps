# Security Policy

This page is the security document of CloudBitmaps: how to report a vulnerability, what the library defends and against
whom, what it does not defend, how to deploy it safely, and how the published packages are built. Every guarantee
below names the test file that holds it, and each limit is stated beside its guarantee rather than left for a reader to
find.

- [Reporting a vulnerability](#reporting-a-vulnerability)
- [Supported versions](#supported-versions)
- [The threat model in summary](#the-threat-model-in-summary)
- [What the library guarantees, and the limit of each](#what-the-library-guarantees-and-the-limit-of-each)
- [What is not authenticated, by design](#what-is-not-authenticated-by-design)
- [Deployment advice](#deployment-advice)
- [Dependency audit](#dependency-audit)
- [Supply chain (build, publish & provenance)](#supply-chain-build-publish--provenance)
- [Out of scope](#out-of-scope)

## Reporting a vulnerability

Report a suspected vulnerability **privately**, through GitHub Security Advisories: on this repository's Security tab,
choose **Report a vulnerability**
([open a draft advisory](https://github.com/cloudbitmaps/cloudbitmaps/security/advisories/new)). Never open a public
issue, pull request or discussion for a security report, and do not post a proof of concept anywhere public before a fix
ships.

Include what lets us reproduce it:

- the package and version (`@cloudbitmaps/core`, the flavor, the driver), and the Node.js version;
- the storage service and whether the segment is encrypted;
- what an attacker needs to be able to do (pass bytes to the API, read the bucket, write the bucket, write the
  registry row, read a key) and what they gain;
- the smallest input, object or call sequence that shows it, and what you expected instead.

**What we commit to:**

| Step | Within |
| --- | --- |
| Acknowledge your report | 3 working days |
| A first assessment: whether we reproduce it, and how severe we judge it | 10 working days |
| A fix, or a mitigation you can apply, released | 90 days of the report |
| Disclosure | A date agreed with you, with a GitHub advisory and a CVE |

**Good-faith research is welcome.** If you test against your own buckets and keys, stay within what is needed to show
the issue, do not read or keep other people's data, and report privately. Do not run tests against storage or accounts that are not yours.

## Supported versions

CloudBitmaps has no long-term-support branch. **Only the latest 1.x minor release receives security
fixes**, together with `main`; a fix lands on `main` and ships in the next release.

| Version | Security fixes |
| --- | --- |
| The `main` branch | yes |
| The latest 1.x minor release | yes |
| Any earlier 1.x minor release, and any 0.x release | no: upgrade to the latest minor |

## The threat model in summary

**What is defended (the assets).**

| Asset | Why it matters |
| --- | --- |
| **Membership data**: which ids are in which segment | An id can be a user, a subscriber or a device, so it is personal data in the usual case ([PRIVACY](PRIVACY.md)). Disclosure, tampering and a wrong answer all have a person-shaped consequence |
| **Keys**: each segment's data key, and your key-encryption keys | Whoever holds a key-encryption key can read every segment it wraps; destroying every wrapping of a data key is the erasure |
| **The erasure and privacy promises** | A false promise of erasure is the worst failure this project can have: the receipt, the crypto-shred and the in-flight bound are written down and tested |
| **The answers**: `has`, `count`, iteration, `intersect` | A wrong answer is an integrity failure even when nothing leaks |
| **The published packages** | A tampered package runs inside every consumer's process with the consumer's cloud credentials |
| **The host process**: its memory, CPU and cloud bill | A hostile object that exhausts memory or turns into unbounded requests is a denial of service or of wallet |

**Who is considered (the actors).**

| Actor | What they can do |
| --- | --- |
| **A caller passing bytes** | Calls the API with bytes, ids, names and options: a malformed bitmap, an out-of-range id, a path-shaped name, a huge payload |
| **A bucket reader** | Reads the bucket (an over-broad grant, a leaked log, a backup) and cannot write it |
| **A storage writer** | Writes objects (`.crbm` generations) but not registry rows |
| **A storage and registry writer** | Writes both. On S3, GCS and Azure Blob the registry rows are `.reg` objects in the same bucket unless the permissions split them, so this is whoever holds write access to the bucket. They can also repoint a segment's pointer, change its summary and replace its wrapped data keys. With the in-process keystore, a wrapping moved to another segment's row does not open there, and neither does one store's segment copied into another that shares its key-encryption keys, when the two keystores have different `storeId`s: each wrapped key is bound to its store id, namespace and segment. The default store id (`''`) separates no stores, and a custom keystore that ignores the segment it is passed binds nothing |
| **The key store** | Holds your key-encryption keys and unwraps data keys. It is the root of trust of encryption, so it is not an adversary here; a mistake in running it is |
| **A pull-request author** | Changes workflow files, scripts and tests that CI runs |
| **A compromised dependency** | Runs code at install or import time in a developer machine, in CI or in a consumer's install |
| **The release runner** | Code running in the publish job after approval, able to ask for the token that npm Trusted Publishing accepts. That job runs no code from the repo's dependencies; the job that does (`verify`) holds no such token and no secret |

**Where the trust boundaries are.**

```
  caller ──bytes, ids, names, options──▶ ┌──────────────────────────────────────────────┐
                                         │ B1  the API edge                              │
                                         │     names are percent-encoded, ids are        │
                                         │     checked, sizes and options are validated  │
                                         └───────────────────┬──────────────────────────┘
                                                             │
        ┌────────────────────────────────────────────────────▼─────────────────────────┐
        │ the library, in your process                                                   │
        │   cache ◀── reader ◀── B2  bytes back from storage are UNTRUSTED               │
        │   (bounded)            size cap → layout check → bounded decode → range check  │
        │                        CRC32C on cleartext, AES-256-GCM on encrypted           │
        └───────────────────┬────────────────────────────────────────────────────────────┘
                            │ driver ports: S3, GCS, Azure Blob, local files
  ═════ B3  the bucket boundary: a reader reads, a writer writes ═══════════════════════════
                            │
        ┌───────────────────▼──────────────┐   ┌──────────────────────────────────────┐
        │ objects  <ns>/segments/…crbm     │   │ registry rows  registry/<ns>/….reg   │
        │ immutable, generation-keyed      │   │ pointer, summary, generations,       │
        │                                  │   │ wrapped data keys, leases, status    │
        └──────────────────────────────────┘   └──────────────────────────────────────┘

  ═════ B4  the key boundary: key-encryption keys live in YOUR key store; the library asks it
             to wrap and unwrap and never keeps one ═══════════════════════════════════════

  ═════ B5  the supply-chain boundary: pull request ─▶ CI ─▶ release workflow (a required
             reviewer approves) ─▶ npm Trusted Publishing, with provenance ═════════════════
```

**Which guarantee holds against which actor.** A "holds" is a guarantee the library makes. A "no" is a limit, stated
plainly; each one is explained under [What is not authenticated, by design](#what-is-not-authenticated-by-design).

| Guarantee | Caller bytes | Bucket reader | Storage writer, cleartext segment | Storage writer, encrypted segment | Storage and registry writer |
| --- | --- | --- | --- | --- | --- |
| No crash, memory blow-up or code execution from bad bytes | holds | n/a | holds | holds | holds |
| Membership stays confidential | n/a | **no** on cleartext; holds on encrypted (object sizes and counts stay visible) | no: they can read what a reader reads | holds, needs a key | holds on encrypted |
| A wrong answer is detected (`has`, iteration, `intersect`) | holds | n/a | **no**: a forged object that passes the layout check answers as forged | holds | **no**: they can repoint a segment to an older, genuine generation, which authenticates, and they can clear the row's wrapped keys and plant a cleartext generation, which a store not built with `encryption: { required: true }` reads as a cleartext segment |
| **`count()` is right** | holds | n/a | no: the index is not compared with the payload | holds for the chunks and the index; the row's summary is sealed on an encrypted segment | no: they can make a count wrong, as they can repoint the generation |
| Data is gone after a crypto-shred | n/a | holds, if no copy of the data key or key-encryption key survives elsewhere | n/a | holds | holds against a load, which refuses a destroyed row; not against restoring an older copy of the row (a backup, a noncurrent version) that still holds the wrapped keys |
| An erasure receipt is honest | n/a | n/a | holds, except two generations it vouches for rest on a CRC32C identity | holds | no more than the CRC32C limit; a receipt is a return value and an audit event, not a bearer token |

No keyed identity is planned for cleartext objects; if not everyone who can write your bucket is trusted, encrypt. The limit this leaves, that a cleartext object's identity is a CRC32C checksum, is stated once, [below](#what-is-not-authenticated-by-design).

Two further actors are covered where they act: the supply chain (pull-request author, dependency, release runner) under
[Supply chain](#supply-chain-build-publish--provenance), and the key-store operator under
[Deployment advice](#deployment-advice).

## What the library guarantees, and the limit of each

Each row is a guarantee the library makes, the limit of it, and the test file that fails when it breaks. A test file
named here exists, and a check in CI (`tests/docs/security-doc.test.ts`) fails if one is renamed or removed, or if a row
stops naming one.

| Guarantee | Limit | Held by |
| --- | --- | --- |
| **Every byte from storage is checked before any decoder sees it.** An object's footer, index and chunks are length-checked and verified (CRC32C, or the AES-GCM tag on an encrypted object); a chunk is at most 1 MiB (1 MiB plus 28 bytes of nonce and tag when encrypted), the index by default at most 8 MiB, the extension block at most 4 KiB, and an entry above its cap is refused when the object is opened, before any payload is read | A cap bounds memory and work; it does not make a forged object true. See the next row and [What is not authenticated](#what-is-not-authenticated-by-design) | `tests/core/crbm/fuzz.test.ts`, `tests/core/crbm/format-extension.test.ts`, `tests/core/crbm/index-lookup.test.ts` |
| **A payload's structure is checked, then it is decoded by the library's own bounds-checked decoder** (there is no trusting variant). Containers and values are in order, runs are disjoint and inside their container, every cardinality matches the bits. The decoder copies the bytes first and reads only the copy | A hostile or corrupted object fails closed with a typed `IntegrityError`; it cannot crash the process or build a bitmap whose `has`, `size` and iteration disagree | `tests/roaring/portable-layout.test.ts`, `tests/roaring/portable-decode.test.ts`, `tests/core/crbm/fuzz-corpus.test.ts` |
| **Every decoded value is range-checked.** A chunk payload holds 16-bit remainders; one outside `[0, 65535]` is rejected rather than masked into an id in another chunk's space. Chunk keys are integers, in range and unique, in one pass | None: the checks are shared by every read path, the erasure's search for a holder and its rewrite | `tests/core/chunk-checks.test.ts`, `tests/core/chunk-value-range.test.ts`, `tests/core/erase-holds-range.test.ts` |
| **Bytes a caller loads are untrusted the same way.** A load from `{ serialized }` portable bytes, or from a `{ bitmap }`, has its own size cap (537,403,396 bytes, more than any canonical 32-bit bitmap serializes to), the same structural check and decoder, refuses bytes after the bitmap's end, reads through the typed array's own accessors, and copies a `SharedArrayBuffer` first. The load also checks every container of the bitmap again, by the same rules, as it writes it, and refuses one that does not hold what its header says with `IntegrityError` before anything is published. Ids must satisfy `v >>> 0 === v`, so NaN, fractions, negatives and values of 2^32 or more are refused. Bytes that fail are a `ValidationError` and nothing is read or written | A caller must not modify the buffer while a load reads it: a plain buffer another thread, an unfinished `fs.read` or an asynchronous call is still writing is read once, as a private copy, so what is built is consistent, but which bytes the copy holds is whatever the buffer held at that instant. Hand in a buffer that nothing else writes, or a copy | `tests/core/input-checks.test.ts`, `tests/roaring/portable-decode.test.ts`, `tests/core/chunk-value-range.test.ts` |
| **Encryption at rest (opt-in) is AES-256-GCM** with a per-segment data key wrapped under your key-encryption keys, which seals nothing itself: each object is sealed under a key derived from it for that one write, and the row's summary under another. A fresh random 96-bit nonce is drawn for every seal; the 32-byte key length is enforced and the full tag is verified; every failure is one `IntegrityError` that carries no plaintext. The data key and nonces come from the platform's secure random source, never from the injected test generator | A derived key seals one object's chunks, index and metadata (at most 65,536 chunks) and a summary key one summary per publish, so the random-nonce budget is never in reach; a custom `Aead` whose `derive` ignores its input gives that back, and its keys keep the 2^32 guidance ([how many seals one key takes](docs/guide/correctness.md#seal-count)). Object sizes and counts stay visible, so an encrypted segment still reveals roughly how large it is | `tests/crypto-vectors.test.ts`, `tests/drivers/crypto.test.ts`, `tests/core/encryption-lifecycle.test.ts` |
| **The associated data binds a chunk to where it belongs.** Every chunk, the index, the metadata section and the row's summary is sealed with associated data naming the associated-data version, namespace, segment, generation, the footer's whole interpretation header (flags, codec ids, element width, version stamp), the object's write id, scope and chunk key (a summary's header and write id are zero, because it is opened before any footer is read); a relocated or relabelled chunk fails to open. An encrypted object's header declares whether it has sealed metadata (a flag in the authenticated header), so removing the metadata section, or hiding it under another section type with the block's checksum repaired, is refused. The in-process keystore binds a wrapped data key to its key-encryption key's id, its store id, its namespace and its segment, so a wrapping cannot be relabelled to another key or moved to another segment, or to a store whose keystore has another `storeId`; a wrong store id, namespace or segment, a different key and a tampered wrapping are one failure that names none of them | The binding is to one write, not to a segment's history: someone who can write both the row and the bucket can put back an old row with its old object; see [what is not authenticated](#what-is-not-authenticated-by-design). The default `storeId` (`''`) gives no separation between stores that share a key-encryption key: set one per store. A custom keystore that ignores the segment it is passed gives up the binding of its wrappings | `tests/drivers/crypto.test.ts`, `tests/drivers/wrap-context.test.ts`, `tests/core/crbm-storage-source-encryption.test.ts` |
| **A cleartext object under a keyed segment is refused**, and an encrypted object with no key is refused; a load never mints a key for a segment that already has generations and refuses to write cleartext onto a row that carries wrappings | A store wired with a keystore leaves an existing **cleartext** segment cleartext unless it is built with `encryption: { required: true }`; set it | `tests/core/encrypted-segment-cleartext-object.test.ts`, `tests/core/erase-cleartext-object-under-key.test.ts` |
| **Erasure and crypto-shredding are honest.** A crypto-shred is one compare-and-swap that clears the wrapped keys, the summary, the generation ledger and the leases of the row; a load refuses a destroyed row, so a racing load cannot resurrect it. `eraseSubject` reports `erased: true` only after a fresh listing of the bucket and a re-read of every generation except the two it can vouch for by a recorded footer checksum; an object sealed under a key the row does not hold counts as holding the id, never as clean; any other fault propagates instead of yielding a clean receipt | A receipt proves what that call saw in the bucket it listed. It does not reach backups, replicas or noncurrent object versions, and the two vouched generations rest on CRC32C identity on a cleartext segment. A reader in another process serves the id until its own cache window ends (the in-flight bound, stated in [PRIVACY](PRIVACY.md)) | `tests/core/erase-id.test.ts`, `tests/core/gc-destroyed-resurrection.test.ts`, `tests/core/shred-lost-answer.test.ts`, `tests/docs/erasure-in-flight-bound.test.ts` |
| **Errors never carry credentials, ids or bitmap contents.** The cloud drivers replace an SDK error that holds a transport, a request or a credential with a copy that drops them and redacts credential-named fields, header lines, signatures and session tokens; keystore, cipher and summary errors name key ids, generations and segment names only; no error message names a chunk key, a remainder, a stored value or an id (a check over the source holds each message to that); keys and plaintext are never logged | A name you choose (a bucket, a namespace, a segment) appears in a message and in every `storage.get` metric event, and the library does not redact it: do not put a secret in one, and if a name carries tenant or customer meaning, pass a name that does not ([how](PRIVACY.md#audit--accountability-gdpr-art-30--art-52)). The source check reads the names interpolated into each message, so a message built another way is for review | `tests/drivers/credentials-not-in-s3-azure-errors.test.ts`, `tests/drivers/gcs/no-credential-in-error.test.ts`, `tests/drivers/s3/scrub-error.test.ts`, `tests/arch/error-messages-value-free.test.ts` |
| **Names cannot escape their place; local paths cannot escape their root.** Every segment and namespace name is percent-encoded (`/`, control characters, `%`, a leading `_`, `.` and `..`, and on the filesystem alphabet `:`, Windows device names and a trailing dot), so a name cannot invent a path or leave its component. The local driver validates before it joins, creates files owner-only with `O_EXCL` and `O_NOFOLLOW`, publishes by hard link (never overwrites) and names only the logical segment and generation in errors | The local driver assumes an operator-controlled root: a symlinked directory component of the root you configure is not defended against | `tests/core/name-codec.test.ts`, `tests/drivers/localfs/traversal-containment.test.ts`, `tests/drivers/localfs/paths.test.ts` |
| **Metadata and registry rows are parsed strictly.** A generation's metadata is strict UTF-8 and canonical JSON (string keys of at most 128 bytes, string or finite-number values, at most 1 KiB, no `__proto__`) and must be exactly its canonical text; a registry row with an undeclared field, a wrong type, a malformed token or pointer, or that names another segment is refused. No `eval`, `new Function` or dynamic import touches parsed data | A row you can write is a row you can falsify; see [What is not authenticated](#what-is-not-authenticated-by-design) | `tests/core/generation-metadata-read.test.ts`, `tests/core/crbm/format-extension.test.ts`, `tests/drivers/localfs/registry.test.ts` |
| **A segment's pointer and a generation are never overwritten in place, and a write is fenced.** Objects are immutable and generation-keyed; a publish moves the pointer by compare-and-swap, fenced on what its writer found, and a write that gets no answer is settled by reading the row ([a write that gets no answer](docs/guide/correctness.md#row-write-settled), [a rollback's swap](docs/guide/correctness.md#rollback-settles-its-swap)) | Compare-and-swap protects against concurrent writers, not against a writer who holds the registry permission. On `LocalFsStorage` the row lock is in the process: a root is for one process, and two processes on one root are not fenced | `tests/core/known-generations-publish.test.ts`, `tests/core/erase-fence-fuzz.property.test.ts`, `tests/core/first-load-race.property.test.ts` |

The shape of each guarantee is exercised by coverage-guided fuzzing (`pnpm fuzz:*`, nightly and weekly) and by the
DR drill's byte-corruption scenario (`pnpm dr-drill`, `tests/dr-drill.test.ts`).

## What is not authenticated, by design

A **cleartext** segment has no secret, so nothing in it can prove who wrote it. These limits follow from that, and each
is stated here once so you can decide with them in view.

| Limit | What it means | Who it affects |
| --- | --- | --- |
| **A cleartext object's identity is a CRC32C checksum, not a signature.** A CRC proves the bytes are the bytes that were written, which someone able to write your storage satisfies by construction | An object that passes the layout and range checks answers `has`, `count` and iteration as it was forged. The erasure receipt also skips re-reading two generations whose recorded footer checksum matches the object it opened or wrote, and on a cleartext segment the object it opened can be a same-size substitute forged to that checksum, because the 12-byte write identity in the footer is free and the CRC is linear, so four of its bytes make the checksum any value by calculation. No keyed identity is planned for cleartext objects; if not everyone who can write your bucket is trusted, encrypt. | A cleartext segment, and only someone who can **already write the bucket** |
| **The bodies of extension sections of types 2 to 255 are not authenticated.** A reader skips a section of a type it does not know, and only the extension block's checksum covers it | Adding or changing one changes the object's size, and so its fingerprint, which a row's summary or a pin refuses; with no row to hold the object to a fingerprint, an edited section body is read as written, and no read serves a member from it | An encrypted segment whose bucket has a writer you do not trust, and a row that records no summary or ledger entry |
| **An index's cardinality is not compared with its payload.** `count()` answers from the row's summary of the current generation, or from the index when the row has none it can use, without decoding a payload | An index that is internally consistent (key order and range, each cardinality in `1..65536`, payloads inside the payload region, footer totals, which are compared only on an unencrypted object) but wrong yields a wrong count. The summary is used only for the generation it names, on an active row, in the form the keys call for (a sealed summary only if it opens under its generation's associated data), and, when an object is opened anyway, the store holds the summary against it and stops using one that disagrees | A segment whose bucket has a writer you do not trust |
| **An object planted at a high generation number blocks no load's numbering and is reported by a load, never deleted by one.** A load and the erasure rewrite number past what the row names (its pointer, its ledger, its leases) and every listed object within 1,024 of that, and past a contiguous run that touches those; one listed further above is a stray, ignored when numbering and reported in `LoadResult.strays`, never deleted, overwritten or taken | A plant within 1,024 of what the row names is numbered past, and at a ledger's first window or a collection by count it can still take a slot a genuine generation would have had. A store on a bare storage driver has no row: its reads take the highest listed number as current, so a planted object is read there. A stray stays in the bucket, billed, until you delete it. An erasure reads every object left in the bucket for its receipt, so one it cannot read (junk bytes at any number) stops the erasure of that segment, failing closed, until you delete the object (`store.generations(ref)` lists the bucket); one that holds the id needs a re-run | Anyone who can write the bucket but not the registry |
| **A registry writer can repoint to an older, genuine generation.** The pointer is a plain field of a row | A read returns stale data, not forged data; on an encrypted segment the older generation authenticates | Anyone who relies on the freshness of an answer against a registry writer |
| **A registry writer can make the library's own collection delete real generations.** The pointer and the generation ledger are fields of a row, and a collection trusts them | A writer who forges a row, with a pointer above every real generation and a short ledger, makes a later load's collection delete real generations the forged row no longer names, with the application's own credentials: the pass that lists the bucket on every sixteenth generation, or on a number its listing chose, deletes each real generation below that pointer that the ledger does not name, the one that was current before the forgery included. Deny the registry's write permission to anyone you do not trust with the data, and back the registry up: restoring a row does not restore deleted objects | Anyone who can write the registry |
| **An old object put back under a reused number is refused by the write id its row records; with no record of the write it is not refused, and the checks that read only a footer are weaker.** A number can be taken again once its object is deleted ([after a rollback, or a refused rewrite's discard](docs/guide/correctness.md#erasure-number-taken-again)) | The old object is genuine: its key is derived from the write id in its own footer, so it opens, and its associated data alone does not refuse it. A read refuses it because it is held to the row summary's fingerprint (the object's size and footer checksum, and its write id when it is encrypted), or, with no usable summary, to the footer checksum and write id the row's `knownGens` records for the current generation; a different genuine write has another write id, so it never carries the recorded one. The reader refuses the ignorable bytes no writer writes (a non-zero reserved field, a zero write id on an encrypted object or a non-zero one on a cleartext object, bytes between the index and the footer, a gap between payloads, bytes after a bitmap), and an open authenticates every other byte of an encrypted footer, so no footer byte is free there; the only bytes an open of an encrypted object does not authenticate are the bodies of extension sections of types 2 to 255, which a reader skips and which change the object's size, and so its fingerprint. A comparison that reads only the footer (a pin's replaced check, a live reader's revalidation, a rollback's ledger compare and no-op check, an erasure receipt's skip, the erasure's same-object check after a failed chunk read, its footer read for whether an object is encrypted, the rollback's post-swap replaced check, the ledger seed, the settle of a write by reading it back, the consistency check) identifies the footer and proves nothing about the body: an encrypted footer's nonce, tag, counts and codec fields are free there, and a match can be calculated. None of them serves a member from a match: every path that serves ids opens the object first (the AEAD and the generation compare), and the footer-only decision is only to decide whether to keep, skip, delete or move onto an object, and never to serve a member from it. Those footer-only comparisons are a bucket-only writer's only lever (a registry writer can change the summary and needs no match). Limits that stay: someone who can write the registry can put back an old row (summary and ledger) together with its old object; a keyless rollback the pointer alone decides (a number below the pointer that the ledger does not name) records whatever write id the footer shows (trust on first read); an open with neither a usable summary nor a ledger entry is not held to a write (a registry of your own that drops the ledger, or a keyless rollback over a row that keeps none, leaves a row so) | An encrypted segment whose bucket has a writer you do not trust |

**The advice that follows: encrypt a segment when not everyone who can write the bucket is trusted.** With encryption
wired, someone who can write objects but holds no key cannot make a read return a wrong member, cannot splice chunks
between generations or segments, and cannot downgrade by planting a cleartext object. They can still delete or withhold,
and, if they can also write the registry, repoint to an older genuine generation. Where encryption is off, treat write
access to the bucket as the ability to forge answers.

## Deployment advice

**Encrypt when bucket writers are not all trusted, and require it.** Build the store with a keystore and
`encryption: { required: true }`, so that a keyed store never reads or writes a cleartext segment and a cleartext object
under a keyed segment is refused (see the guarantees above). No keyed identity is planned for cleartext objects; if not everyone who can write your bucket is trusted, encrypt. Keep key-encryption keys in a managed key store, hold a
recovery key offline in a separate place, and treat the key store as the root of trust: whoever can unwrap a data key
reads every segment it protects. Losing every key-encryption key that wraps a segment makes it unreadable, which is the
point of crypto-shred and the cost of a lost key.

**Least-privilege permissions, per driver.** Grant exactly the actions the library issues, and give a process that only
reads nothing that writes. The lists are derived from the calls each driver makes; the
[production checklist](docs/guide/production.md#permissions) has the sample policy and the optional lifecycle-check
permissions. `store.preflight()` checks them under the identity you run with, but it writes and deletes a small probe object, so it needs the loader's permissions and cannot pass for a read-only identity.

| Driver | The loader and eraser identity | A read-only identity |
| --- | --- | --- |
| **S3** | on the bucket, `s3:ListBucket`; on the objects under your prefix, `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:AbortMultipartUpload` (a KMS-encrypted bucket also needs use of its key) | `s3:ListBucket` and `s3:GetObject` (without list, S3 answers a missing key with `403`); a KMS-encrypted bucket also needs the key's decrypt permission |
| **GCS** | `storage.objects.create`, `storage.objects.get`, `storage.objects.list` and `storage.objects.delete`, or `roles/storage.objectAdmin` on the bucket (a bucket with a customer-managed key also needs use of it) | `storage.objects.get` and `storage.objects.list`, and use of a customer-managed key where the bucket has one |
| **Azure Blob** | `Storage Blob Data Contributor` on the container (blocks, block lists, blobs and properties, listing, deletes); prefer a managed identity over a connection string, which carries the account key | `Storage Blob Data Reader` on the container |
| **Local files** | read, write and delete in one directory you own: the driver creates what it stores owner-only | read of that directory |

The registry rows (`registry/` under your prefix) and the objects (`<namespace>/segments/`) share a bucket. A
**registry write is the stronger permission**: it can repoint a pointer, so grant write to the registry prefix only to the
identity that loads and erases, and read-only to every reader. A permission split between the two prefixes narrows what a
leaked reader credential can do; it does not protect a segment from the loader's own identity. The local driver trusts its
root directory: keep it out of a location another user can plant a symlink into.

**Give the store a bucket of its own, and keep it that way.** Use a bucket (or a prefix) that only this store writes to,
so another job's write, an object lifecycle rule or a replication rule cannot touch it. Do not add a lifecycle rule that
expires current objects or the `registry/` prefix ([bucket lifecycle](docs/guide/production.md#bucket-lifecycle));
`store.preflight()` looks for one where it can read the rules.

**Versioning and backups keep copies that erasure cannot reach.** Erasing an id or crypto-shredding a segment acts on the
bucket and the row as they are now. A noncurrent object version, a cross-region replica, a backup, a locked object and a
point-in-time copy of the registry keep the older bytes until their own lifecycle removes them, as does the leftover of a failed or killed write (on `LocalFsStorage` a `.tmp` file that can hold the whole object), and a restore can bring
an erased id back ([PRIVACY](PRIVACY.md), [disaster recovery](docs/guide/disaster-recovery.md)). Decide what you retain,
and plan the erasure of those copies, before you promise erasure to anyone.

**On Azure Blob, a purged registry row stays as a tombstone by default.** The Azure client retries a create it got no answer to. If the purge had removed the row for good, a first load's create replayed after it would find the name absent and write the row again under its old token, with the wrapped key a crypto-shred had removed: that undoes the shred for every ciphertext copy held elsewhere (a backup, soft delete, blob versioning) while the key-encryption key is held for other segments. So `removeRows` is off, a purge leaves a `deleted: true` row, and the client's retry of a create meets it and loses, at any time: the registry refuses a first create whose own retry meets the tombstone of its own row, so the load reports not published and the tombstone stays. The publish's own resends are held off by the grace, which the purge judges by the storage service's clock (the tombstone blob's `Last-Modified` against the `Date` of the response that reports it, one properties request per purged segment, with `removeRows` on or off) and not by the sweeper's, so a sweeper whose clock runs ahead of the process that retired the segment cannot end it early. What that costs: every later full sweep reads about two requests per purged segment that had a retention policy (its row and its due-index pointer, one more for each day its expiry moved), or one on a sweep of its namespace, for ever, and removal for good is no longer the Azure default. Setting `removeRows: true` accepts a replay window: a create sent more than the sweep's grace (at least one hour) late can restore a purged row and a shredded wrapped key. Two cases are left with the default: a single create call that outlives the grace with no try reaching the service after the purge, followed by the publish's own resend, and an in-call retry that arrives after the name was created again by another writer and purged a second time. The storage half's deletes decided from a read of that object stay conditional (`conditionalDelete`) under either value. [What the purge removes](docs/guide/correctness.md#what-the-purge-removes) and [the window](docs/guide/correctness.md#azure-remove-rows) say it in full.

**On S3 and GCS, a purge waits for the storage service's clock.** These two send a registry row's write once, so a first load whose create got no answer is sent again by the publish after a wait, and a sweeper whose clock ran ahead of the clock of the process that retired the segment by more than the grace could purge the row in between: the resend would then write the row back, wrapped key included if the load minted one, which undoes a crypto-shred for every ciphertext copy held elsewhere. The purge now asks the service how old the row is (S3's `Last-Modified`, GCS's `updated` time, each against the `Date` of the same response) and leaves a row inside its grace, so the sweeper's own clock can only delay it, except the immediate removal of an empty segment's row, which holds nothing a resend could restore; a response that lacks either value, or carries one that is not a well-formed time, leaves the row and is counted in `purgeFaults`. AWS S3 and GCS are expected to serve both times from one clock; `scripts/probe-service-clock.mjs` checks it against a real bucket (not yet run). What is left is a single publish call whose resends outlive the grace, which has a floor of one hour. On an S3-compatible host the two times are trusted as far as that host's clocks agree. [The window](docs/guide/correctness.md#service-clock-s3-gcs) says it in full.

**Key rotation, and what it does and does not re-encrypt.** To rotate, add a new key-encryption key and point
`activeKeyId` at it, and keep the old one for as long as any segment is wrapped under it. A rotation does **not**
re-encrypt any segment's data, and it does not re-wrap a segment that already exists: that segment keeps its data key and
the wrappings it was created with, so the old key still opens it. A new segment is wrapped under the active key, and the
recovery key when one is configured. To move an existing segment off an old key, load its ids into a new segment (a fresh data key), then
destroy the old one. Check a segment's wrappings by reading its row's `wrappedDeks`
([encryption](docs/guide/encryption.md#erase-a-segment-or-a-namespace-crypto-shred)).

**Bound your reads.** Set `readTimeoutMs` on `S3Storage`, `GcsStorage` and `AzureBlobStorage`: it is off by default, and
without it a request that hangs hangs its call (on a GCS 8.x or Azure Blob download it is the only bound on the body). The
library times no write, delete or listing, so bound those with a timeout on your own client
([reliability](docs/guide/production.md#reliability-retries-backoff--timeouts)).

**Limit what a caller can spend.** The memory ceiling, the intersection concurrency and the per-operation budgets are
yours to size ([production checklist](docs/guide/production.md)); a segment name a user chooses and an id a user supplies
are validated, but how many segments and how many ids you accept is a decision the library cannot make for you.

**Never log keys, ids or bitmap contents**, and never put a subject's id in a generation's metadata: erasure carries
metadata over unchanged and does not scan it.

## Dependency audit

CI runs a blocking dependency audit — [`node scripts/audit.cjs`](scripts/audit.cjs), a thin wrapper over
`pnpm audit --prod --json` — scoped to **production** dependencies at the **high** severity bar. A brand-new
advisory in a runtime dependency breaks the build. The **release workflow re-runs it** on the exact commit
being published rather than trusting CI's result, because this is the one gate whose verdict changes with no
commit at all: an advisory disclosed after `main` went green makes that unchanged tree newly vulnerable. (It is invoked as `node scripts/audit.cjs`, not bare
`pnpm audit`, which is pnpm's own built-in command.) Advisories that have been triaged as not-applicable are listed in
`package.json` → `pnpm.auditConfig.ignoreGhsas`, each with its rationale below, and are the **only** ones the
gate ignores.

### Forced transitive versions (`pnpm.overrides`)

Every advisory below sat in a transitive dependency under the blocking gate's bar: most in **development-only**
tooling, which the gate's production scope leaves out, and two (`uuid`, medium, and `fast-xml-parser`, low) under a
driver's cloud SDK, at a severity below **high**. CI stayed green, as the gate intends. They still generated alerts, and
"below the bar" is not the same as "fine", so they are **fixed rather than accepted**: `package.json` →
`pnpm.overrides` forces each to a patched version, pinned inside its current major so an override never
smuggles in a breaking change.

| forced | reached us via | note |
| --- | --- | --- |
| `minimatch >=11.0.10 <12` | `eslint` / `typescript-eslint` | |
| `brace-expansion >=5.0.12 <6` | `eslint` / `typescript-eslint`, through `minimatch` | minimatch 11 asks for the same floor itself; the override stays so a looser upstream range cannot lower it |
| `nanoid >=3.3.18 <4` | the vitest toolchain | |
| `uuid ^11.1.1` | `@google-cloud/storage` | |
| `esbuild >=0.28.2 <0.29` | a direct devDependency, and `vitest` -> `vite` | |
| `source-map-js >=1.2.2 <2` | the vitest toolchain: `vite` -> `postcss` | |
| `shell-quote >=1.11.0 <2` | the changesets CLI: `@changesets/cli` -> `launch-editor` | |
| `launch-editor >=2.14.2 <3` | the changesets CLI: `@changesets/cli` -> `launch-editor` | |
| `fast-xml-parser >=5.12.0 <6` | the Azure and GCS drivers' SDKs: `@azure/storage-blob` -> `@azure/core-xml`, and `@google-cloud/storage` | a runtime dependency of `@cloudbitmaps/azure-blob` and `@cloudbitmaps/gcs`; the SDKs' own ranges (`^5.5.9`, `^5.3.4`) allow the patched version |
| `tar >=8.0.2 <9` | the fuzz lockfile only (`fuzz/package.json` → `pnpm.overrides`): `@jazzer.js/core` -> `@jazzer.js/fuzzer` -> `cmake-js` alone | closes the open `tar` advisories (Dependabot alerts 65 to 68 and the newer ones, none withdrawn), fixed in 8; 8.0.2 is the newest version past the 7-day release-age rule on 2026-12-05, and no age exception is used. `cmake-js`'s stream-form `tar.extract` is never reached: `@jazzer.js/fuzzer@4.0.0` has no install script and loads only its shipped prebuilds (darwin-arm64, darwin-x64, linux-arm64, linux-x64, win32-x64), with no `cmake-js` fallback, so `cmake-js` never runs in CI or in `pnpm fuzz:install` and `pnpm fuzz:*`; revisit on a jazzer upgrade. It goes when `cmake-js` accepts `tar` 8, or the fuzz toolchain no longer depends on it |

The root lockfile's `tar` (through `roaring`'s native install: `@mapbox/node-pre-gyp`, `node-gyp`) cannot be overridden: `tar` 8 removed the stream form of `extract()` that `@mapbox/node-pre-gyp` 2.0.3, its latest release, calls when `roaring` installs, so the install fails. It leaves the root lockfile with `roaring` when the native test oracle is removed.

An override is a **claim that the forced version still works**, which is only worth making if it is tested, and
only meaningful while something in the tree actually resolves to it. Every row above binds to at least one
package in `pnpm-lock.yaml` (the `tar` row, in `fuzz/pnpm-lock.yaml`) — `tests/docs/override-hygiene.test.ts` fails the build otherwise, because an
override matching nothing cannot be tested by any suite and quietly becomes a claim about a package that is not
here. Each was verified against the full `pnpm test:integration` suite (against the real backends in
containers — MinIO, fake-gcs-server and Azurite), which matters most for the two under a cloud SDK: `uuid` under
`@google-cloud/storage`, on a path the unit suite never exercises, and `fast-xml-parser`, which the two SDKs use to parse
the XML responses they read.

`uuid` is deliberately pinned to `^11.1.1` rather than left open: the advisory is fixed at 11.1.1, and an
unbounded range resolved to 14.x, which is three majors of blast radius for no security benefit.

**None of these overrides reach consumers.** A `pnpm.overrides` entry applies to *this workspace's* install
tree and is not part of any published manifest, so an installed `@cloudbitmaps/*` package resolves by the
ranges its own manifest declares. What a consumer actually gets is counted **per package** — none for
`@cloudbitmaps/core` and none for `@cloudbitmaps/tools`, none for the flavor, and one cloud SDK each for `/s3`, `/gcs` and `/azure-blob`
(the table in [CONTRIBUTING](CONTRIBUTING.md#dependency-policy) is the source). Two of the packages above sit under a shipped SDK transitively, `uuid` under `@google-cloud/storage` and
`fast-xml-parser` under both `@google-cloud/storage` and `@azure/storage-blob` (through `@azure/core-xml`), at whatever
version that SDK itself resolves, which is the surface to reason about here, not our pinned one.

**A consumer's `npm audit` lists two moderate findings through `@cloudbitmaps/gcs`**: `uuid` below 11.1.1
([GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq)) and `gaxios`, which depends on it, by the
path `@cloudbitmaps/gcs` → `@google-cloud/storage` → `gaxios` → `uuid@9`. The advisory is a missing bounds check in
`uuid`'s `v3`, `v5` and `v6` when the caller passes a buffer to fill. `gaxios` calls `uuid.v4()` with no buffer
argument, to make a multipart boundary, so the flaw is not reachable here. The finding clears when the upstream SDK moves
to a `gaxios` that no longer depends on that `uuid`; a consumer that gates on `npm audit` can add
`"overrides": { "uuid": "^11.1.1" }` to its own manifest in the meantime.

**A consumer whose lockfile holds `fast-xml-parser` 5.11.2 or earlier also sees a low finding** through
`@cloudbitmaps/gcs` and `@cloudbitmaps/azure-blob`
([GHSA-474x-hrwr-fgx4](https://github.com/advisories/GHSA-474x-hrwr-fgx4)): quadratic CPU when the parser scans an
unterminated stop-node tag. The input it parses is an XML response from the storage service, so reaching it takes a service, or an
endpoint the application was pointed at, that answers with crafted XML. Both SDKs' ranges (`^5.3.4` and `^5.5.9`)
allow 5.12.0, the patched version, so a fresh resolution of the consumer's lockfile clears it. No other `@cloudbitmaps`
package, and no other SDK it installs, shows a finding.

### Triaged (accepted) advisories

**Currently empty.** No advisory is being ignored — every one the gate sees is either fixed or absent.

**The bar for adding an entry here:** a rationale that names the exact path the advisory would have to travel to
matter, plus a concrete condition under which the entry gets removed. An accepted advisory with no revisit
condition is an unmaintained one. If any accepted advisory ever becomes reachable from a runtime path, the entry
must be removed and the advisory addressed, not ignored.

## Supply chain (build, publish & provenance)

CloudBitmaps is published through a hardened pipeline so that a consumer can verify **exactly what source
produced the package they installed**. In short:

| Control | What it gives you |
| --- | --- |
| **npm Trusted Publishing, no token** | No long-lived npm credential exists to steal: the release workflow authenticates with a short-lived identity token bound to this repository, workflow and environment |
| **Provenance on every package** | A signed attestation links each tarball to the workflow, repository and commit that built it; verify with `npm audit signatures` or the "Provenance" panel on the package's npm page |
| **A required reviewer on the `release` environment** | The publish job pauses until the maintainer approves it, after the verify, pack and leak-scan jobs have passed, and nothing publishes before that approval. An administrator cannot skip it: the environment's administrator bypass is off |
| **The approval gate is checked on every run** | A small job that installs nothing reads the `release` environment before `verify` starts and refuses unless it has a required reviewer, lets no administrator bypass that reviewer, and admits deployments from the `v*.*.*` tag pattern alone; a missing, loosened or unreadable environment stops the run |
| **A release is cut from the default branch, with no pending changeset** | Before any dependency code runs, the run refuses a tagged commit that is not on the default branch and a tree that still holds a changeset |
| **What publishes is what was packed, summed and scanned** | `pack` hands the SHA-256 of the checksums file to `leak-scan` and `publish` as a job output; each recomputes it first and refuses on a mismatch, so the files scanned are the files published. This does not prove the `dist/` that `verify` built was clean: that job runs dependency code |
| **The jobs that pack and scan run no dependency code** | `pack` and `leak-scan` install nothing and restore no cache. `pack` runs Node, the package manager (pnpm at the version `packageManager` names, with lifecycle scripts off), a repository script that imports only Node's own modules, `sha256sum` and shell, over the built `dist/` folders `verify` uploaded; `leak-scan` is the one job with the leak-scan secret, and runs only Node and repository scripts that import nothing but Node's own modules, a rule a test holds |
| **The registry is read back after the publish** | Before the GitHub Release is created, a job that installs nothing and holds no publish identity asks the registry itself whether every package is there at the released version, as the tarball `publish` uploaded, with a provenance attestation, and waits out a registry that is slow to show it. It checks that an attestation exists with the SLSA provenance predicate, not its subject or its workflow identity: these packages are set to refuse token publishes (the one-time setup), so only a publish through their Trusted Publisher (this workflow, in the `release` environment) can carry provenance, which is why it checks that an attestation exists and not who signed it; that reason stops holding if token publishes were ever allowed again |
| **The npm that publishes is pinned by hash** | The publish job installs one exact npm version from a tarball it checks against an integrity pinned in the workflow, so a different tarball is refused before it runs |
| **The release scan needs its private needles** | The release run refuses, instead of scanning in the less strict mode, when the needle list is missing |
| **Every CI action pinned to a full commit SHA** | A moved or hijacked tag cannot inject code into the build |
| **Frozen installs** | `pnpm install --frozen-lockfile` in CI and release; build scripts of dependencies are limited to an allowlist |
| **The dependency audit and the leak scan** | A blocking production audit at high severity, re-run on the exact release commit; the packed tarballs are scanned for credentials, keys, emails, local paths and cloud account ids before publish |
| **CodeQL** | Static analysis on every pull request, every push to `main` and weekly |
| **Fuzzing** | Coverage-guided fuzz targets run nightly, with a longer weekly soak |
| **Least-privilege workflows** | Read-only repository access by default; the publish job cannot write to the repository, and only it can mint the publish token |
| **The publish job runs no dependency code** | The release is split: `verify` installs and tests with no publish identity, and `publish` runs only pinned actions, one exact npm and inline shell, publishing the tarballs `pack` packed and `leak-scan` scanned |

**The S3 driver's SDK range.** `@cloudbitmaps/s3` depends on `@aws-sdk/client-s3` at `>=3.700.0 <4`, so a fresh install
can resolve to the newest 3.x release, unless a lockfile pins it. Install from a lockfile, run `npm audit signatures` after
installing, and review an SDK bump before you take it.

**What a published package contains.** Each of the six packages ships only its `dist/` build, `README.md`, `LICENSE` and
`NOTICE` (the flavor also ships `PRIVACY.md`). Core has no runtime dependencies and no cloud SDK; each driver package has
one cloud SDK. A pull request cannot reach a secret: no workflow runs on `pull_request_target`, `workflow_run` or
`issue_comment`, untrusted text (a title, a branch name, an input) reaches a script only through an environment variable,
and the one secret CI holds is withheld from pull requests opened from forks.

The controls in full:

- **Static analysis.** The [CodeQL workflow](.github/workflows/codeql.yml) analyses the JavaScript and TypeScript
  source on every pull request, on every push to `main` and weekly, and reports findings as code-scanning alerts. It
  covers the packages, the scripts and bench harnesses that CI runs, and the site; it leaves out the test suite and
  the fuzz harnesses, which ship nowhere. Its action versions are pinned to commits like every other workflow's.
- **Build provenance (SLSA).** The [release workflow](.github/workflows/release.yml) publishes with `--provenance` and
  `NPM_CONFIG_PROVENANCE=true`, set at the call site rather than in the manifests. (A manifest's
  `publishConfig.provenance: true` would be strictly worse: it cannot be overridden by the CLI *or* the environment, so
  every non-CI publish — the bootstrap and the break-glass path both — would abort with
  `EUSAGE: … not supported for provider: null`. Opting in where provenance is actually achievable keeps the guarantee
  without the trap.) npm records a **signed, publicly-verifiable attestation** linking the tarball to the exact GitHub
  Actions workflow, repository, and commit that built it, minted via GitHub **OIDC** (the job runs on a GitHub-hosted
  runner, in a job with `id-token: write` and no write scope). Verify an installed copy with **`npm audit signatures`**, or
  read the "Provenance" panel on the package's npm page. A tarball whose provenance doesn't trace to this repo's release
  workflow should be treated as untrusted. A *publicly-verifiable* attestation requires the source repository to be
  public and the package published under a real version — both true of every release, so every tarball **published by
  the release workflow** carries an attestation you can check yourself. **One deliberate exception, and it is visible on
  the registry.** Creating a package name needs a first publish, and npm's Trusted Publisher cannot be bound to a name
  that does not yet exist — so a new name is bootstrapped by hand, from a laptop, which has no workflow identity and
  therefore no provenance. Those are published under the `rc` dist-tag at a throwaway prerelease of the family version
  (for example `X.Y.Z-rc.0` for family version `X.Y.Z`). The registry can point `latest` at a name's first publish, so
  until the real release ships, a plain install of a new name may serve that prerelease. If you are checking signatures,
  expect exactly those prerelease versions, and the `0.0.0-stage` stub npm creates beside a first publish, to have none,
  and treat an unattested tarball at a **real** version as untrusted.
- **Publish only a re-verified tree.** The release workflow re-runs the gate that governs the artifact
  (`lint · lint:arch · format:check · typecheck · test · audit · build · api:surface:check · smoke`, plus a `leak-scan` of the
  packed tarball) against the exact commit being published before the tarball is created — a green `main` is
  necessary but not sufficient. CI's site and fuzz-lockfile checks are not repeated here; they guard what is
  served from `main`, not what is published. The workflow publishes only from a `vX.Y.Z` tag ref, and every package's
  version must match that tag, or the release fails. A manual dispatch with `dryRun: false` publishes only when
  dispatched on a tag, where it runs the same tag/version check and release-notes check; on a branch or any other ref
  it fails before any build or publish step. That rule stops a mistaken publish from the wrong ref; it is not an access
  control, because a dispatch on a branch runs that branch's own copy of the workflow file. What stops anyone else from
  publishing is the `release` environment's required reviewer and the npm Trusted Publisher binding to this repository
  and workflow. A manual run, from any ref, creates no GitHub Release.
- **Reproducible, frozen installs.** Both CI and the release build use `pnpm install --frozen-lockfile` (fails
  on a stale lockfile). Consumers get the same guarantee with **`npm ci`** against a committed lockfile. One CI job
  installs from the registry without a lockfile, inside a container: the consumer install (the six packed tarballs
  and the cloud SDKs). `lambda-smoke` and `rss-gate` install nothing: they place the packed or built packages by hand
  and run them in a container. The consumer install's container mounts nothing writable from the host and passes no
  environment in, and its job holds no secret and restores and saves no cache; the release workflow does not run it.
- **SHA-pinned GitHub Actions.** Every third-party `uses:`, in every workflow and in the composite actions under
  `.github/actions/`, is pinned to a **full commit SHA** (with a `# vX` comment for readability), so a hijacked or
  force-moved tag on a third-party Action cannot inject code into our build. The repository's Actions settings require
  it as well, so GitHub runs no action named by a tag (the setting does not cover reusable workflows). A local action
  (`uses: ./.github/actions/…`) is read from the same commit as the workflow that uses it, so it has no tag to move.
  Bumps are deliberate (Dependabot's `github-actions` ecosystem, monthly + grouped, over the workflows and the
  composite actions).
- **The Actions cache is trusted like the code.** CI restores pnpm's store and the container images its jobs run
  from the Actions cache, and runs what it restores. Only runs on `main` write entries every run can restore; a pull
  request's runs write entries only its own later runs read. So after anything untrusted has run in a workflow on
  `main`, such as a compromised dependency or Action, delete every cache entry (`gh cache delete --all`) as well as
  reverting it: an entry it wrote would be restored by later runs. Three jobs run something unpinned inside a
  container: the consumer install runs unpinned registry code, and `lambda-smoke` and `rss-gate` run from an unpinned
  image tag (they install nothing). The consumer install shares no cache with any other job
  (it restores none and saves none), so nothing it ran can become an entry another job restores; the other two restore
  the pnpm cache and save the container-image cache, and a container escape from either is the risk this section accepts.
- **The published tarball is scanned, not just the source.** Before publishing, the release workflow packs each
  package once (in a job that runs no dependency code), and a second such job unpacks the `.tgz` and scans **what actually ships**, then publishes those same files
  ([`scripts/leak-scan-tarballs.cjs`](scripts/leak-scan-tarballs.cjs)) for credentials, private keys, real email
  addresses, absolute local machine paths, AWS account ids and ARNs. The scan skips some files by name and extension
  (its skip lists hold the lockfile and binary-looking extensions such as images, `.wasm`, `.node`, `.gz` and `.crbm`), so
  a hostile `dist/` could hide a string from it by how it names a file. A dispatch on a branch runs that branch's own
  copy of the scan scripts in `leak-scan`, with the secret, as it did before the scan moved to its own job. This is deliberately a different surface from scanning the repo:
  `dist/` is gitignored, so a source-tree or git-history scan cannot see the majority of the published bytes —
  and the sourcemaps carry every `src` comment verbatim in `sourcesContent`. It runs **before** the publish
  because an npm tarball is immutable outside the 72-hour unpublish window; there is no fixing a string that
  has already shipped.
- **Recoverable checks run before the irreversible one.** Every gate above that a run performs — the re-run test
  suite, the audit, the tag/version agreement, the release-notes check, the tarball scan — precedes the publish (and the approval),
  and [`tests/ci/release-workflow.test.ts`](tests/ci/release-workflow.test.ts) fails if the audit, the tag/version
  agreement, the release-notes check or the tarball scan is ever moved after it. A release is also never cancelled in flight (`cancel-in-progress: false`), so the six packages
  cannot be left half-published.
- **Least-privilege CI.** Workflows declare minimal `permissions:`: the workflow-level default is
  `contents: read`, and in the release workflow only the `publish` job adds `id-token: write`, for provenance and
  Trusted Publishing; the top level grants no `id-token`. **Exactly one job holds
  `contents: write`** — `github-release`, which creates the GitHub Release object and cannot publish. The job
  that *does* publish never holds it, which is the point of splitting them: the write scope lives on the job
  an attacker gains least from. Enforced, not merely stated —
  [`tests/ci/release-workflow.test.ts`](tests/ci/release-workflow.test.ts) resolves **effective** permissions
  (job-level, falling back to workflow-level) and fails if the publish job can ever write to the repo.

Releases run through the workflow, apart from the two hand-run paths named above — a new name's bootstrap
prerelease, and the [break-glass release](RELEASING.md#manual--break-glass-release) — neither of which carries
provenance. The workflow can also be dispatched by hand (`workflow_dispatch`): with `dryRun: true`, the default, it
runs as a **dry run**, which exercises the **full gate + tarball pack** without publishing — a dry run mints no
attestation, by design; with `dryRun: false` it publishes only when dispatched on a version tag, where it runs the same checks as a tag push
(see *Publish only a re-verified tree* above); on any other ref it fails before any build or publish step. Either way a
manual run creates no GitHub Release.

**One limit, stated as it is.** The release workflow's `verify` job runs `pnpm install --frozen-lockfile` and the gate,
so a malicious locked dependency could run there: not only one whose build script is on the allowlist, but any locked dependency, development or runtime, that a step of the gate imports. It holds no `id-token`, no secret and no
write scope, so it cannot ask for the publish token, publish or read the leak-scan secret, but it builds the `dist/` folders the tarballs are made from, so it can change
what they contain. It cannot change how they are made: the `pack` job, which installs nothing and runs no dependency's code, copies those folders
into a fresh checkout of the tagged commit and packs them with the package manager's lifecycle scripts off, and the `leak-scan` job, which also installs nothing, checks that the files it
scans are the files `pack` summed. The `publish` job checks the same sums against a hash `pack` handed over outside the artifact, so what is scanned is what is published.
That proves the tarballs' manifests and licences are the tagged commit's and that no step after `pack` altered them. The contents of each `dist/` are `verify`'s build; hidden files and file modes do not survive the artifact hand-off (a bin's mode is set by `pnpm pack`, and `pack` checks that each one is executable in its tarball). It does not prove the `dist/` that `verify` built was clean: a dependency that
runs in `verify` can change the built output before anything else sees it. Two things stand against that: the frozen lockfile and the allowlist, and the leak scan of the very files that are
published, which finds a leaked string but not a planted behaviour; and the reviewer's approval, which comes after the build, the pack and the scan and before anything is published. A second build in another job
would not narrow the limit, because it would run the same locked dependencies. After the publish, a job that installs nothing reads the registry back and fails unless each package carries the sha512 of the file `publish` uploaded and a
provenance attestation; that shows the registry holds what the run uploaded, not that what was built was clean. It checks that an attestation exists with the SLSA provenance predicate, and does not read its subject or its workflow identity: these packages are set to refuse token publishes (the one-time setup), so only a publish through their Trusted Publisher (this workflow, in the `release` environment) can carry provenance, which is why it checks that an attestation exists and not who signed it; that reason stops holding if token publishes were ever allowed again. `pack` trusts the tools it runs as it trusts the runner image: Node from `setup-node`, pnpm at the version `packageManager` names (installed by `pnpm/action-setup`, not pinned by hash), the hand-link script, `sha256sum` and shell. The npm in `publish` is pinned by hash because it runs with the publish identity. Any publish through the workflow needs the `release`
environment's reviewer, and the Trusted Publisher is bound to the workflow and environment. The two hand-run paths above
(a new name's bootstrap and the break-glass release) need no reviewer: only the maintainer can perform them, on the
npm account's own protections (its login and two-factor authentication).

## Out of scope

These are not vulnerabilities in CloudBitmaps. They are stated once here so a report does not turn on them.

- **Resource limits you set.** A memory ceiling, a concurrency or a budget you configure too high, a segment count or id
  count your application accepts, or a request timeout you leave off. These are configuration; [Deployment
  advice](#deployment-advice) says what to set.
- **Someone who can write your bucket forging a cleartext segment's objects.** On a cleartext segment nothing
  authenticates an object, by design ([What is not authenticated](#what-is-not-authenticated-by-design)); encrypt the
  segment.
- **Someone who holds your key-encryption key reading what it wraps**, or a key store that is mis-configured or
  compromised. The library never stores a key-encryption key.
- **Someone with write access to the registry repointing a segment** to an older genuine generation, or deleting or
  withholding objects. Permissions are what protect those.
- **Copies you keep.** Backups, versioned or replicated objects and registry copies that you retain are yours to erase
  ([Deployment advice](#deployment-advice)).
- **A caller who changes a buffer while a load reads it**, or who puts a secret in a segment name, a bucket name or a
  generation's metadata.
- **The local driver on a root another user can write to**, or whose path holds a symlink you did not intend.
- **A vulnerability in a cloud provider's service or SDK**, or in a test-only dependency that no published package
  installs. Report those upstream; the [dependency audit](#dependency-audit) covers what a published package installs.
- **Findings with no attacker capability**: a crash or wrong answer reachable only by a caller who already holds your
  credentials and the process itself.

If you are unsure whether something is in scope, report it privately; we would rather read it.
