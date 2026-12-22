#!/usr/bin/env node
'use strict';

// Read back, from the registry itself, that a release landed.
//
// A green publish step is not proof. `npm publish` can exit 0 having published less than the run meant to, and a
// job that only reports success says nothing about what a consumer can now install. So this checks the registry,
// not the log, for every package of the family:
//   1. the set the publish job reports is exactly the set the checked-out tree declares, each at the version
//      its manifest carries (and the tag's, on a tag ref);
//   2. every one resolves on the registry at that exact version;
//   3. the registry's `dist.integrity` for it is the sha512 of the very tarball the publish job uploaded (evidence
//      from the 1.0.0 release: published with `npm publish <tarball>`, the provenance attestation's subject digest,
//      which the npm client computes from the file it publishes, equals the registry's `dist.integrity`, so the
//      registry stores the uploaded bytes);
//   4. every one carries a provenance attestation, the point of the tokenless pipeline, which is lost silently if
//      the publish job stops holding `id-token: write` or runs on a self-hosted runner.
//
// It reads `registry.npmjs.org` directly and not `npm view`, which reads a replica that can lag for minutes after
// a publish and would report a good release as missing. Even on the primary a new version can take minutes to
// appear, so every package shares one deadline, REGISTRY_WAIT_MS from the start of the run, before "not visible
// yet" becomes a failure (a document that does not list its attestation yet counts as not visible yet, since the
// registry can serve a version a moment before it lists the attestation; a wrong name, version or tarball fails
// at once); the job that runs this must time out later than that. It reads a version's metadata
// and not its tarball: right after publish the `.tgz` URL can still answer 404.
//
// It imports only Node's own modules and runs in a job that installs nothing and holds no publish identity. A
// list that is empty fails closed: asked to prove nothing, it must not report a pass.
//
// Usage (the release workflow): PUBLISHED='[{"name":…,"version":…,"integrity":…}]' EXPECTED_PACKAGES=6 \
//   node scripts/verify-published.cjs
// The expected set is read from `packages/*/package.json` of the checkout (`VERIFY_PUBLISHED_ROOT` names another
// root, for tests).

const { existsSync, readFileSync, readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

/** How long, in all, the registry gets to serve every published version before the check fails. */
const REGISTRY_WAIT_MS = 12 * 60_000;
const POLL_MS = 20_000;
/** One request that gets no answer is cut off, so a hung socket cannot outlast the shared deadline. */
const REQUEST_TIMEOUT_MS = 20_000;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

/**
 * The publishable packages of a checkout, `{ name, version }` each, from `packages/*\/package.json`. A private
 * package is not published and is left out. Returns `[]` when the folder holds none; the caller refuses that.
 */
function readFamily(root) {
  const dir = join(root, 'packages');
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = join(dir, entry.name, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    if (pkg.private === true) continue;
    found.push({ name: pkg.name, version: pkg.version });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Compare what the publish job reports with what the tree declares. Returns a list of problems, empty when they
 * agree. An EMPTY expected list is itself a problem: `[]` equals `[]`, so a declared list that never arrived would
 * otherwise let the check pass having checked nothing. A published entry whose `integrity` is not a sha512 value
 * is a problem too, since the registry's integrity is compared to it later.
 */
function compareSets(published, expected, tagVersion) {
  const problems = [];
  if (!Array.isArray(expected) || expected.length === 0) {
    problems.push(
      'the expected package list is empty, so there is nothing to verify. That is not a pass: it means the ' +
        'declared list did not reach this step.',
    );
    return problems;
  }
  if (!Array.isArray(published) || published.length === 0) {
    problems.push(
      'the publish job reported no published package, so the release cannot be read back',
    );
    return problems;
  }
  const want = new Map(expected.map((p) => [p.name, p.version]));
  const got = new Map();
  for (const p of published) {
    if (got.has(p.name)) problems.push(`${p.name} is reported published twice`);
    got.set(p.name, p);
  }
  for (const [name, version] of want) {
    const p = got.get(name);
    if (p === undefined)
      problems.push(`${name} is declared by the tree but was not reported published`);
    else if (p.version !== version) {
      problems.push(`${name}: the tree declares version ${version} but ${p.version} was published`);
    }
    if (tagVersion !== undefined && version !== tagVersion) {
      problems.push(`${name}: the tag is v${tagVersion} but the tree declares ${version}`);
    }
  }
  for (const [name] of got) {
    if (!want.has(name))
      problems.push(`${name} was reported published but the tree does not declare it`);
  }
  for (const p of published) {
    if (typeof p.integrity !== 'string' || !INTEGRITY.test(p.integrity)) {
      problems.push(`${p.name}@${p.version}: the reported integrity is not a sha512 value`);
    }
  }
  return problems;
}

/** The registry URL of one exact version's metadata. */
function versionUrl(name, version) {
  return `https://registry.npmjs.org/${name.replaceAll('/', '%2f')}/${version}`;
}

/** True when a version's document lists a provenance attestation (a URL and an SLSA provenance predicate). */
function hasAttestation(doc) {
  const attestations = doc.dist?.attestations;
  const predicate = attestations?.provenance?.predicateType;
  return (
    typeof attestations?.url === 'string' &&
    typeof predicate === 'string' &&
    predicate.startsWith('https://slsa.dev/provenance/')
  );
}

/**
 * True when a document's identity is wrong for what was published: another name or version, or (when `integrity`
 * is given) another tarball. Such a document is a failure at once; waiting does not change it.
 */
function isMismatch(name, version, integrity, doc) {
  return (
    doc.name !== name ||
    doc.version !== version ||
    (integrity !== undefined && doc.dist?.integrity !== integrity)
  );
}

/**
 * Poll the registry for one exact version until it answers or `deadline` (a `now()` time) passes. Returns the
 * version's document, or `{ __error }` naming the last failure (with `__attestationPending: true` when the last
 * thing seen was a document that does not list its attestation yet). A 404 is almost always a version npm is still
 * processing; a 5xx, a refused or timed-out request, an answer that is not a JSON object and a document that does
 * not list its provenance attestation yet are worth another try too, because the registry can serve a version's
 * document a moment before it lists the attestation. A document with the wrong name, version or (given
 * `integrity`) tarball is returned at once. `fetch`, `sleep` and `now` are injectable so a test runs the wait on a
 * fake clock.
 */
async function resolveVersion(
  name,
  version,
  {
    deadline,
    integrity,
    pollMs = POLL_MS,
    fetch: get = globalThis.fetch,
    sleep = (ms) => delay(ms),
    now = Date.now,
    timeoutMs = REQUEST_TIMEOUT_MS,
  },
) {
  const url = versionUrl(name, version);
  let last;
  for (;;) {
    let attestationPending = false;
    try {
      const res = await get(url, {
        headers: { accept: 'application/json' },
        signal: globalThis.AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const doc = await res.json();
        if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
          last = 'the answer was not a JSON object';
        } else if (hasAttestation(doc) || isMismatch(name, version, integrity, doc)) {
          return doc;
        } else {
          last = 'the document lists no provenance attestation yet';
          attestationPending = true;
        }
      } else {
        last = `HTTP ${res.status}`;
      }
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (now() + pollMs > deadline)
      return { __error: last, __attestationPending: attestationPending };
    await sleep(pollMs);
  }
}

/**
 * What one version's registry document must say about a published package. Returns problems, empty when it is
 * what the publish job uploaded and carries a provenance attestation.
 */
function checkDocument(entry, doc) {
  const label = `${entry.name}@${entry.version}`;
  const problems = [];
  if (doc.name !== entry.name || doc.version !== entry.version) {
    problems.push(`${label}: the registry answered for ${doc.name}@${doc.version}`);
  }
  const integrity = doc.dist?.integrity;
  if (integrity !== entry.integrity) {
    problems.push(
      `${label}: the registry holds a tarball of integrity ${String(integrity)}, not the ${entry.integrity} the ` +
        'publish job uploaded. The publish itself succeeded: this version is on the registry and cannot be ' +
        'replaced. Do not announce it. Compare the registry integrity with the one the publish job printed in its ' +
        '"Report what was published" step, and read the publish log for this package.',
    );
  }
  if (!hasAttestation(doc)) {
    problems.push(
      `${label} was published WITHOUT a provenance attestation. Check that the publish job still has ` +
        '`id-token: write` and ran on a GitHub-hosted runner: a self-hosted runner has no OIDC identity to ' +
        'attest to and costs the attestation silently.',
    );
  }
  return problems;
}

/**
 * Read every published package back from the registry under one shared deadline. Returns `{ problems, ok }`:
 * `ok` lists the packages that passed, `problems` every reason a package did not (all are collected, so one run
 * reports every package that is wrong).
 */
async function verifyPublished({
  published,
  expected,
  tagVersion,
  waitMs = REGISTRY_WAIT_MS,
  pollMs = POLL_MS,
  fetch: get = globalThis.fetch,
  sleep,
  now = Date.now,
}) {
  const problems = compareSets(published, expected, tagVersion);
  if (problems.length > 0) return { problems, ok: [] };
  const deadline = now() + waitMs;
  const ok = [];
  for (const entry of published) {
    const doc = await resolveVersion(entry.name, entry.version, {
      deadline,
      integrity: entry.integrity,
      pollMs,
      fetch: get,
      sleep,
      now,
    });
    if (doc.__error !== undefined) {
      const minutes = Math.round(waitMs / 60_000);
      problems.push(
        doc.__attestationPending
          ? `${entry.name}@${entry.version} is on the registry, but its provenance attestation did not appear ` +
              `within ${minutes} minutes. If the publish job ran with \`id-token: write\` on a GitHub-hosted ` +
              'runner, the registry may list it later: re-run only this job. If it still does not appear, open the ' +
              "version's dist.attestations.url or its Provenance panel on npmjs.com: if the attestation is there, " +
              'the read-back is what is wrong (create the GitHub Release by hand and fix it); if not, ' +
              'the version was published without provenance.'
          : `${entry.name}@${entry.version} is NOT resolvable on the registry (${doc.__error}) after ` +
              `${minutes} minutes`,
      );
      continue;
    }
    const bad = checkDocument(entry, doc);
    if (bad.length > 0) problems.push(...bad);
    else ok.push(`${entry.name}@${entry.version}`);
  }
  return { problems, ok };
}

async function main() {
  const fail = (message) => {
    console.error(`verify-published: ${message}`);
    process.exit(1);
  };
  let published;
  try {
    published = JSON.parse(process.env.PUBLISHED ?? '');
  } catch (err) {
    return fail(`PUBLISHED was not JSON: ${err.message}`);
  }
  const root = process.env.VERIFY_PUBLISHED_ROOT
    ? resolve(process.env.VERIFY_PUBLISHED_ROOT)
    : resolve(__dirname, '..');
  const expected = readFamily(root);
  const count = Number(process.env.EXPECTED_PACKAGES);
  if (!Number.isInteger(count) || count < 1) return fail('EXPECTED_PACKAGES is not a count');
  if (expected.length !== count) {
    return fail(
      `the tree declares ${expected.length} publishable package(s), the workflow expects ${count}`,
    );
  }
  const ref = process.env.GITHUB_REF ?? '';
  const tagVersion = ref.startsWith('refs/tags/v')
    ? (process.env.GITHUB_REF_NAME ?? '').replace(/^v/, '')
    : undefined;
  const { problems, ok } = await verifyPublished({ published, expected, tagVersion });
  for (const name of ok)
    console.log(`  ok   ${name} resolvable, tarball matches, provenance attested`);
  for (const problem of problems) console.error(`verify-published: ${problem}`);
  process.exit(problems.length > 0 ? 1 : 0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`verify-published: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

module.exports = {
  POLL_MS,
  REGISTRY_WAIT_MS,
  checkDocument,
  compareSets,
  hasAttestation,
  readFamily,
  resolveVersion,
  verifyPublished,
  versionUrl,
};
