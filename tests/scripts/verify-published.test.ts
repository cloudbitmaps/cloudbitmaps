import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Guards `scripts/verify-published.cjs`, the read-back the release workflow runs after the publish and before the
// GitHub Release: the registry itself is asked whether every package of the family is there at its version, as
// the very tarball the publish job uploaded, with a provenance attestation. Each defect is planted below and
// the good registry is the look-alike that must stay quiet. The registry is a fake `fetch` on a fake clock.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(ROOT, 'scripts', 'verify-published.cjs');

interface Entry {
  name: string;
  version: string;
  integrity: string;
}
interface Doc {
  name: string;
  version: string;
  dist?: {
    integrity?: string;
    attestations?: { url?: string; provenance?: { predicateType?: string } };
  };
}
interface Outcome {
  problems: string[];
  ok: string[];
}
const lib = createRequire(import.meta.url)(SCRIPT) as {
  REGISTRY_WAIT_MS: number;
  POLL_MS: number;
  compareSets: (published: unknown, expected: unknown, tagVersion?: string) => string[];
  checkDocument: (entry: Entry, doc: Doc) => string[];
  readFamily: (root: string) => { name: string; version: string }[];
  resolveVersion: (
    name: string,
    version: string,
    options: Record<string, unknown>,
  ) => Promise<Doc & { __error?: string; __attestationPending?: boolean }>;
  verifyPublished: (options: Record<string, unknown>) => Promise<Outcome>;
  versionUrl: (name: string, version: string) => string;
};

const sri = (seed: string): string => `sha512-${Buffer.alloc(64, seed).toString('base64')}`;
const NAMES = ['@cloudbitmaps/core', '@cloudbitmaps/roaring', '@cloudbitmaps/s3'];
const published: Entry[] = NAMES.map((name, i) => ({
  name,
  version: '1.0.1',
  integrity: sri(String.fromCharCode(97 + i)),
}));
const expected = NAMES.map((name) => ({ name, version: '1.0.1' }));
const goodDoc = (e: Entry): Doc => ({
  name: e.name,
  version: e.version,
  dist: {
    integrity: e.integrity,
    attestations: {
      url: `https://registry.npmjs.org/-/npm/v1/attestations/${e.name}@${e.version}`,
      provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
    },
  },
});

type Reply = { status: number; body?: unknown } | Error;
/**
 * A fake registry on a fake clock. `replies` maps a URL to the answers it gives in turn (the last repeats). Time
 * moves only when the code under test sleeps, so a wait of twelve minutes costs nothing.
 */
function fakeRegistry(replies: Record<string, Reply[]>) {
  let t = 0;
  const calls: string[] = [];
  const seen: Record<string, number> = {};
  return {
    calls,
    clock: () => t,
    options: {
      now: () => t,
      sleep: (ms: number) => {
        t += ms;
        return Promise.resolve();
      },
      fetch: (url: string) => {
        calls.push(url);
        const list = replies[url];
        if (list === undefined) throw new Error(`unexpected request ${url}`);
        const i = Math.min(seen[url] ?? 0, list.length - 1);
        seen[url] = (seen[url] ?? 0) + 1;
        const r = list[i] as Reply;
        if (r instanceof Error) return Promise.reject(r);
        return Promise.resolve({
          ok: r.status >= 200 && r.status < 300,
          status: r.status,
          json: () => Promise.resolve(r.body),
        });
      },
    },
  };
}
const url = (e: Entry) => lib.versionUrl(e.name, e.version);
const allGood = (): Record<string, Reply[]> =>
  Object.fromEntries(published.map((e) => [url(e), [{ status: 200, body: goodDoc(e) }]]));

describe('verify-published: compareSets', () => {
  it('passes when the reported set is the declared set, in any order', () => {
    expect(lib.compareSets([...published].reverse(), expected)).toEqual([]);
  });

  it('fails closed on an empty declared list, whatever was published', () => {
    expect(lib.compareSets(published, [])[0]).toMatch(/nothing to verify/);
    expect(lib.compareSets([], [])[0]).toMatch(/nothing to verify/);
    expect(lib.compareSets(published, undefined)[0]).toMatch(/nothing to verify/);
  });

  it('fails when nothing was reported published', () => {
    expect(lib.compareSets([], expected)[0]).toMatch(/reported no published package/);
  });

  it('names a declared package the run did not publish', () => {
    const out = lib.compareSets(published.slice(1), expected);
    expect(out.join('\n')).toMatch(
      /@cloudbitmaps\/core is declared by the tree but was not reported/,
    );
  });

  it('names a published package the tree does not declare', () => {
    const extra = [...published, { name: 'evil', version: '1.0.1', integrity: sri('z') }];
    expect(lib.compareSets(extra, expected).join('\n')).toMatch(/evil was reported published/);
  });

  it('names a wrong version', () => {
    const wrong = published.map((p, i) => (i === 1 ? { ...p, version: '1.0.0' } : p));
    expect(lib.compareSets(wrong, expected).join('\n')).toMatch(
      /roaring: the tree declares version 1\.0\.1 but 1\.0\.0 was published/,
    );
  });

  it('names a package reported twice', () => {
    expect(lib.compareSets([...published, published[0]], expected).join('\n')).toMatch(
      /core is reported published twice/,
    );
  });

  it('holds the tree to the tag, and says nothing when there is no tag', () => {
    expect(lib.compareSets(published, expected, '1.0.1')).toEqual([]);
    expect(lib.compareSets(published, expected, '1.0.2').join('\n')).toMatch(
      /the tag is v1\.0\.2 but the tree declares 1\.0\.1/,
    );
  });

  it.each(['', 'sha1-abc', 'sha512-short', undefined])(
    'refuses a reported integrity that is not a sha512 value (%j)',
    (integrity) => {
      const bad = published.map((p, i) => (i === 0 ? { ...p, integrity } : p));
      expect(lib.compareSets(bad, expected).join('\n')).toMatch(/not a sha512 value/);
    },
  );
});

describe('verify-published: checkDocument', () => {
  const e = published[0] as Entry;

  it('accepts the document of the uploaded tarball with a provenance attestation', () => {
    expect(lib.checkDocument(e, goodDoc(e))).toEqual([]);
  });

  it('refuses a missing attestation', () => {
    const doc = goodDoc(e);
    delete (doc.dist as { attestations?: unknown }).attestations;
    expect(lib.checkDocument(e, doc).join('\n')).toMatch(/WITHOUT a provenance attestation/);
  });

  it('refuses an attestation that is not provenance', () => {
    const doc = goodDoc(e);
    (doc.dist?.attestations as { provenance: unknown }).provenance = {
      predicateType: 'https://example.invalid/other',
    };
    expect(lib.checkDocument(e, doc).join('\n')).toMatch(/WITHOUT a provenance attestation/);
  });

  it('refuses an attestation with no URL', () => {
    const doc = goodDoc(e);
    delete (doc.dist?.attestations as { url?: string }).url;
    expect(lib.checkDocument(e, doc).join('\n')).toMatch(/WITHOUT a provenance attestation/);
  });

  it('refuses a tarball that is not the one the publish job uploaded', () => {
    const doc = goodDoc(e);
    (doc.dist as { integrity: string }).integrity = sri('q');
    const problems = lib.checkDocument(e, doc);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(
      `holds a tarball of integrity ${sri('q')}, not the ${e.integrity}`,
    );
    // An irreversible publish is never reported as a failed one without saying it succeeded.
    expect(problems[0]).toMatch(/The publish itself succeeded/);
  });

  it('refuses a document with no dist at all, for both the tarball and the attestation', () => {
    const problems = lib.checkDocument(e, { name: e.name, version: e.version });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(
      /the registry holds a tarball of integrity undefined, not the sha512-/,
    );
    expect(problems[1]).toMatch(/was published WITHOUT a provenance attestation/);
  });

  it('refuses an answer for another version, and one for another name at the same version', () => {
    const otherVersion = lib.checkDocument(e, { ...goodDoc(e), version: '9.9.9' });
    expect(otherVersion).toEqual([
      `${e.name}@${e.version}: the registry answered for ${e.name}@9.9.9`,
    ]);
    const otherName = lib.checkDocument(e, { ...goodDoc(e), name: 'evil' });
    expect(otherName).toEqual([
      `${e.name}@${e.version}: the registry answered for evil@${e.version}`,
    ]);
  });
});

describe('verify-published: resolveVersion, the registry wait', () => {
  const e = published[0] as Entry;

  it('returns the document at once when the registry has it', async () => {
    const reg = fakeRegistry({ [url(e)]: [{ status: 200, body: goodDoc(e) }] });
    const doc = await lib.resolveVersion(e.name, e.version, { ...reg.options, deadline: 60_000 });
    expect(doc.version).toBe('1.0.1');
    expect(reg.calls).toHaveLength(1);
  });

  it('waits out "not visible yet" and then succeeds', async () => {
    const reg = fakeRegistry({
      [url(e)]: [
        { status: 404 },
        { status: 404 },
        { status: 502 },
        { status: 200, body: goodDoc(e) },
      ],
    });
    const doc = await lib.resolveVersion(e.name, e.version, {
      ...reg.options,
      deadline: lib.REGISTRY_WAIT_MS,
    });
    expect(doc.__error).toBeUndefined();
    expect(reg.calls).toHaveLength(4);
    expect(reg.clock()).toBe(3 * lib.POLL_MS);
  });

  it('retries a network error and an answer that is not JSON', async () => {
    const reg = fakeRegistry({
      [url(e)]: [new Error('socket hang up'), { status: 200, body: goodDoc(e) }],
    });
    expect(
      (await lib.resolveVersion(e.name, e.version, { ...reg.options, deadline: 60_000 })).name,
    ).toBe(e.name);
    const reg2 = fakeRegistry({ [url(e)]: [{ status: 200, body: undefined }] });
    const bad = {
      ...reg2.options,
      fetch: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new SyntaxError('bad json')),
        }),
    };
    expect(
      (await lib.resolveVersion(e.name, e.version, { ...bad, deadline: 30_000 })).__error,
    ).toBe('bad json');
  });

  it('gives up only at the deadline, and names the last failure', async () => {
    const reg = fakeRegistry({ [url(e)]: [{ status: 404 }] });
    const doc = await lib.resolveVersion(e.name, e.version, {
      ...reg.options,
      deadline: 60_000,
      pollMs: 20_000,
    });
    expect(doc.__error).toBe('HTTP 404');
    // 60 s at one poll per 20 s: the polls at 0, 20, 40 and 60 s, then the next would pass the deadline.
    expect(reg.calls).toHaveLength(4);
    expect(reg.clock()).toBeLessThanOrEqual(60_000);
  });

  it('waits out an answer that is JSON but not an object, as it waits out one that is not JSON', async () => {
    for (const body of [null, [], 'text', 7]) {
      const reg = fakeRegistry({
        [url(e)]: [
          { status: 200, body },
          { status: 200, body: goodDoc(e) },
        ],
      });
      const doc = await lib.resolveVersion(e.name, e.version, { ...reg.options, deadline: 60_000 });
      expect(doc.name, JSON.stringify(body)).toBe(e.name);
      expect(reg.calls).toHaveLength(2);
    }
    const never = fakeRegistry({ [url(e)]: [{ status: 200, body: null }] });
    const out = await lib.resolveVersion(e.name, e.version, {
      ...never.options,
      deadline: 60_000,
    });
    expect(out.__error).toBe('the answer was not a JSON object');
  });

  it('waits out a document that does not list its attestation yet, then returns the one that does', async () => {
    const bare = goodDoc(e);
    delete (bare.dist as { attestations?: unknown }).attestations;
    const reg = fakeRegistry({
      [url(e)]: [
        { status: 200, body: bare },
        { status: 200, body: bare },
        { status: 200, body: goodDoc(e) },
      ],
    });
    const doc = await lib.resolveVersion(e.name, e.version, {
      ...reg.options,
      integrity: e.integrity,
      deadline: lib.REGISTRY_WAIT_MS,
    });
    expect(doc.__error).toBeUndefined();
    expect(doc.dist?.attestations?.url).toBeDefined();
    expect(reg.calls).toHaveLength(3);
    expect(reg.clock()).toBe(2 * lib.POLL_MS);
  });

  it('gives up on a missing attestation only at the deadline, and says it was the attestation', async () => {
    const bare = goodDoc(e);
    delete (bare.dist as { attestations?: unknown }).attestations;
    const reg = fakeRegistry({ [url(e)]: [{ status: 200, body: bare }] });
    const out = await lib.resolveVersion(e.name, e.version, {
      ...reg.options,
      integrity: e.integrity,
      deadline: 60_000,
      pollMs: 20_000,
    });
    expect(out.__attestationPending).toBe(true);
    expect(out.__error).toBe('the document lists no provenance attestation yet');
    expect(reg.calls).toHaveLength(4);
  });

  it('does not wait on a document that is wrong: another name, version or tarball is returned at once', async () => {
    // None lists an attestation, so only its being wrong can end the wait.
    const bare = (): Doc => {
      const doc = goodDoc(e);
      delete (doc.dist as { attestations?: unknown }).attestations;
      return doc;
    };
    const otherTarball = bare();
    (otherTarball.dist as { integrity: string }).integrity = sri('q');
    for (const body of [
      { ...bare(), name: 'evil' },
      { ...bare(), version: '9.9.9' },
      otherTarball,
    ]) {
      const reg = fakeRegistry({ [url(e)]: [{ status: 200, body }] });
      const doc = await lib.resolveVersion(e.name, e.version, {
        ...reg.options,
        integrity: e.integrity,
        deadline: lib.REGISTRY_WAIT_MS,
      });
      expect(doc.__error).toBeUndefined();
      expect(reg.calls).toHaveLength(1);
      expect(reg.clock()).toBe(0);
    }
  });

  it('cuts off a request that gets no answer, retries it, and fails with the timeout at the deadline', async () => {
    const calls: number[] = [];
    // A fetch that settles only when its signal aborts: without a per-request timeout it hangs for ever.
    const hanging = (_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        calls.push(calls.length);
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    let t = 0;
    const doc = await lib.resolveVersion(e.name, e.version, {
      fetch: hanging,
      now: () => t,
      sleep: (ms: number) => {
        t += ms;
        return Promise.resolve();
      },
      timeoutMs: 5,
      pollMs: 20_000,
      deadline: 30_000,
    });
    expect(calls).toHaveLength(2);
    expect(doc.__error).toMatch(/timeout/i);
  }, 10_000);

  it('asks the primary registry for the exact version, with a scoped name escaped', () => {
    expect(lib.versionUrl('@cloudbitmaps/core', '1.0.1')).toBe(
      'https://registry.npmjs.org/@cloudbitmaps%2fcore/1.0.1',
    );
  });
});

describe('verify-published: verifyPublished', () => {
  it('passes when every package resolves, matches its tarball and carries provenance', async () => {
    const reg = fakeRegistry(allGood());
    const out = await lib.verifyPublished({ published, expected, ...reg.options });
    expect(out.problems).toEqual([]);
    expect(out.ok).toEqual(published.map((p) => `${p.name}@${p.version}`));
  });

  it('waits out a package that is not visible yet, under one shared deadline', async () => {
    const replies = allGood();
    const second = published[1] as Entry;
    replies[url(second)] = [
      { status: 404 },
      { status: 404 },
      { status: 200, body: goodDoc(second) },
    ];
    const reg = fakeRegistry(replies);
    const out = await lib.verifyPublished({ published, expected, ...reg.options });
    expect(out.problems).toEqual([]);
    expect(reg.clock()).toBe(2 * lib.POLL_MS);
  });

  it('fails for a package that never appears, after the wait, and still reports the others', async () => {
    const replies = allGood();
    const missing = published[1] as Entry;
    replies[url(missing)] = [{ status: 404 }];
    const reg = fakeRegistry(replies);
    const out = await lib.verifyPublished({ published, expected, ...reg.options });
    expect(out.problems.join('\n')).toMatch(
      /roaring@1\.0\.1 is NOT resolvable on the registry \(HTTP 404\)/,
    );
    expect(out.ok).toEqual(['@cloudbitmaps/core@1.0.1', '@cloudbitmaps/s3@1.0.1']);
    expect(reg.clock()).toBeGreaterThanOrEqual(lib.REGISTRY_WAIT_MS - lib.POLL_MS);
    expect(reg.clock()).toBeLessThanOrEqual(lib.REGISTRY_WAIT_MS);
  });

  it('shares one deadline: a second missing package does not get a fresh wait', async () => {
    const replies = allGood();
    for (const i of [0, 1]) replies[url(published[i] as Entry)] = [{ status: 404 }];
    const reg = fakeRegistry(replies);
    const out = await lib.verifyPublished({ published, expected, ...reg.options });
    expect(out.problems).toHaveLength(2);
    expect(reg.clock()).toBeLessThanOrEqual(lib.REGISTRY_WAIT_MS);
  });

  it('fails for a wrong version in the registry answer', async () => {
    const replies = allGood();
    const e = published[0] as Entry;
    replies[url(e)] = [{ status: 200, body: { ...goodDoc(e), version: '1.0.0' } }];
    const out = await lib.verifyPublished({
      published,
      expected,
      ...fakeRegistry(replies).options,
    });
    expect(out.problems.join('\n')).toMatch(/answered for @cloudbitmaps\/core@1\.0\.0/);
  });

  it('fails for an attestation that never appears, after the wait', async () => {
    const replies = allGood();
    const e = published[2] as Entry;
    const doc = goodDoc(e);
    delete (doc.dist as { attestations?: unknown }).attestations;
    replies[url(e)] = [{ status: 200, body: doc }];
    const reg = fakeRegistry(replies);
    const out = await lib.verifyPublished({ published, expected, ...reg.options });
    expect(out.problems).toHaveLength(1);
    expect(out.problems[0]).toMatch(
      /^@cloudbitmaps\/s3@1\.0\.1 is on the registry, but its provenance attestation did not appear within 12 minutes/,
    );
    expect(out.ok).toEqual(['@cloudbitmaps/core@1.0.1', '@cloudbitmaps/roaring@1.0.1']);
    expect(reg.clock()).toBeGreaterThanOrEqual(lib.REGISTRY_WAIT_MS - lib.POLL_MS);
    expect(reg.clock()).toBeLessThanOrEqual(lib.REGISTRY_WAIT_MS);
  });

  it('passes when the attestation appears while the wait is still running', async () => {
    const replies = allGood();
    const e = published[2] as Entry;
    const bare = goodDoc(e);
    delete (bare.dist as { attestations?: unknown }).attestations;
    replies[url(e)] = [
      { status: 200, body: bare },
      { status: 200, body: goodDoc(e) },
    ];
    const out = await lib.verifyPublished({
      published,
      expected,
      ...fakeRegistry(replies).options,
    });
    expect(out.problems).toEqual([]);
  });

  it('fails a wrong tarball at once, without waiting for an attestation', async () => {
    const replies = allGood();
    const e = published[0] as Entry;
    const doc = goodDoc(e);
    (doc.dist as { integrity: string }).integrity = sri('q');
    delete (doc.dist as { attestations?: unknown }).attestations;
    replies[url(e)] = [{ status: 200, body: doc }];
    const reg = fakeRegistry(replies);
    const out = await lib.verifyPublished({ published, expected, ...reg.options });
    expect(out.problems.join('\n')).toMatch(
      /core@1\.0\.1: the registry holds a tarball of integrity/,
    );
    expect(reg.clock()).toBe(0);
  });

  it('treats a 200 with a null body as not visible yet, and fails it at the deadline', async () => {
    const replies = allGood();
    replies[url(published[0] as Entry)] = [{ status: 200, body: null }];
    const out = await lib.verifyPublished({
      published,
      expected,
      ...fakeRegistry(replies).options,
    });
    expect(out.problems).toEqual([
      '@cloudbitmaps/core@1.0.1 is NOT resolvable on the registry (the answer was not a JSON object) after 12 minutes',
    ]);
  });

  it('asks the registry nothing when the declared list is empty, and fails', async () => {
    const reg = fakeRegistry({});
    const out = await lib.verifyPublished({ published, expected: [], ...reg.options });
    expect(out.problems[0]).toMatch(/nothing to verify/);
    expect(reg.calls).toEqual([]);
  });

  it('asks the registry nothing when the sets disagree', async () => {
    const reg = fakeRegistry({});
    const out = await lib.verifyPublished({
      published: published.slice(1),
      expected,
      ...reg.options,
    });
    expect(out.problems).toEqual([
      '@cloudbitmaps/core is declared by the tree but was not reported published',
    ]);
    expect(reg.calls).toEqual([]);
  });
});

describe('verify-published: the command', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  function tree(manifests: Record<string, Record<string, unknown>>): string {
    const root = mkdtempSync(join(tmpdir(), 'cbm-verify-published-'));
    dirs.push(root);
    for (const [dir, manifest] of Object.entries(manifests)) {
      mkdirSync(join(root, 'packages', dir), { recursive: true });
      writeFileSync(join(root, 'packages', dir, 'package.json'), JSON.stringify(manifest));
    }
    return root;
  }
  const run = (env: Record<string, string>) => {
    const r = spawnSync('node', [SCRIPT], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...env },
      timeout: 30_000,
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const two = tree({
    core: { name: 'a', version: '1.0.1' },
    roaring: { name: 'b', version: '1.0.1' },
    internal: { name: 'c', version: '1.0.1', private: true },
  });

  it('reads the declared family from the manifests and leaves out a private package', () => {
    expect(lib.readFamily(two)).toEqual([
      { name: 'a', version: '1.0.1' },
      { name: 'b', version: '1.0.1' },
    ]);
    expect(lib.readFamily(join(two, 'nowhere'))).toEqual([]);
  });

  it('refuses a PUBLISHED that is not JSON', () => {
    const r = run({ VERIFY_PUBLISHED_ROOT: two, EXPECTED_PACKAGES: '2', PUBLISHED: 'nope' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/PUBLISHED was not JSON/);
  });

  it('refuses an unset or malformed EXPECTED_PACKAGES', () => {
    for (const count of ['', 'six', '0']) {
      const r = run({ VERIFY_PUBLISHED_ROOT: two, EXPECTED_PACKAGES: count, PUBLISHED: '[]' });
      expect(r.status, count).toBe(1);
      expect(r.out).toMatch(/EXPECTED_PACKAGES is not a count/);
    }
    expect(run({ VERIFY_PUBLISHED_ROOT: two, PUBLISHED: '[]' }).status).toBe(1);
  });

  it('refuses when the tree declares another number of packages than the workflow expects', () => {
    const r = run({ VERIFY_PUBLISHED_ROOT: two, EXPECTED_PACKAGES: '6', PUBLISHED: '[]' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/declares 2 publishable package\(s\), the workflow expects 6/);
  });

  it('refuses a tree that declares no package, an empty report included', () => {
    const empty = tree({});
    const r = run({ VERIFY_PUBLISHED_ROOT: empty, EXPECTED_PACKAGES: '1', PUBLISHED: '[]' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/declares 0 publishable package\(s\), the workflow expects 1/);
    // A count of nothing is refused too, so an empty declared list cannot meet an expected count of zero.
    const zero = run({ VERIFY_PUBLISHED_ROOT: empty, EXPECTED_PACKAGES: '0', PUBLISHED: '[]' });
    expect(zero.status).toBe(1);
    expect(zero.out).toMatch(/EXPECTED_PACKAGES is not a count/);
  });

  it('refuses a report that does not match the tree, before asking the registry anything', () => {
    const r = run({
      VERIFY_PUBLISHED_ROOT: two,
      EXPECTED_PACKAGES: '2',
      PUBLISHED: JSON.stringify([{ name: 'a', version: '1.0.1', integrity: sri('a') }]),
    });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/b is declared by the tree but was not reported/);
  });

  it('refuses a tag that is not the tree’s version', () => {
    const r = run({
      VERIFY_PUBLISHED_ROOT: two,
      EXPECTED_PACKAGES: '2',
      GITHUB_REF: 'refs/tags/v1.0.2',
      GITHUB_REF_NAME: 'v1.0.2',
      PUBLISHED: JSON.stringify([
        { name: 'a', version: '1.0.1', integrity: sri('a') },
        { name: 'b', version: '1.0.1', integrity: sri('b') },
      ]),
    });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/the tag is v1\.0\.2 but the tree declares 1\.0\.1/);
  });
});
