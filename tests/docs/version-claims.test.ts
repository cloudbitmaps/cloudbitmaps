import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { removeAll } from '../helpers/prose';

// The site's version badge drifts silently.
//
// Cutting a release bumps the manifests, which `tests/index.test.ts` holds to one version. The site pages carry the same number in two places each, and without this nothing reads them: a page
// can go on advertising the release before and nobody would notice — the pages render fine, CI is green, and the
// only symptom is a visitor being told the current release is one they cannot install the features of.
//
// Documentation that is WRONG is worse than documentation that is missing, and a version badge is the single
// most load-bearing number on a landing page — it is what a reader checks to decide whether a feature they
// just read about exists yet. So it gets the same treatment as every other public claim in this repo: pinned
// by a test rather than by remembering.
//
// It covers two surfaces, `site/` and the markdown docs, because a stale version can sit in either. See
// MARKDOWN_DOCS for why the second half is scoped differently from the first.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = join(ROOT, 'site');

const version = (
  JSON.parse(readFileSync(join(ROOT, 'packages/roaring/package.json'), 'utf8')) as {
    version: string;
  }
).version;

/**
 * A version-ish string. The `v` is optional on purpose — see {@link FOREIGN_VERSIONS}.
 */
const VERSION_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/g;

/**
 * The same badge written with two components, as in `v0.10`.
 *
 * The `v` is REQUIRED here, and that is the whole reason this is a second pattern rather than a loosening of
 * the one above. Two bare numbers separated by a dot are everywhere in these pages — `Node ≥ 22.12`,
 * `TypeScript 5.9`, `^7 || ^8` — and every one of them belongs to somebody else. A leading `v` is what makes
 * a token a version BADGE rather than a number, so it is what this matches.
 *
 * Compared against the release's own `major.minor`, not its full version: `v0.10` is an honest way to name
 * the 0.10 line and must not be flagged, while an older line's two-component badge on a hero is exactly the
 * stale badge that a three-component pattern cannot see.
 */
const SHORT_VERSION_RE = /\bv(\d+\.\d+)(?![.\d])/g;

/** The release's `major.minor`, which is what a two-component badge names. */
const MAJOR_MINOR = version.split('.').slice(0, 2).join('.');

/**
 * Is `mm` an OLDER line than this release?
 *
 * Only a backwards badge is stale. `v1.0` appears throughout the README and the roadmap as the format freeze
 * this project is working towards — a forward reference, and flagging it would red the docs for describing
 * their own plan. An older line's badge on a hero is the defect: a line that has shipped and moved on.
 */
function isOlderLine(mm: string): boolean {
  const [a = 0, b = 0] = mm.split('.').map((n) => Number.parseInt(n, 10));
  const [x = 0, y = 0] = MAJOR_MINOR.split('.').map((n) => Number.parseInt(n, 10));
  return a < x || (a === x && b < y);
}

/**
 * Versions on the site that are deliberately NOT ours, each with the reason it is here.
 *
 * This allowlist is the whole design. Identifying our badges by what sits NEAR them under-reaches whatever
 * the anchor:
 *
 *   1. `pre-1.0` sits on the same line as a version on one page only, `benchmarks.html`.
 *   2. `Apache-2.0` reaches every page and still misses the hero eyebrows (`roaring shipped · v<version>`,
 *      `Usage · @cloudbitmaps/roaring v<version>`), which name the release with neither anchor beside them,
 *      and a version written BARE (`Shipped <version>`), which a `v`-prefixed regex cannot see at all. Those
 *      are then kept right by hand, which is exactly the property a gate is supposed to remove.
 *
 * Both are an opt-IN match, where a version is only checked if it looks the way the test author expected.
 * New copy is then unguarded by default and nothing says so. So the polarity is
 * inverted — every version-shaped token on a site page is assumed to be OURS and must equal the release, and
 * the exceptions are enumerated here. New copy is guarded by default; the failure mode is a loud false
 * positive that gets an entry added, not silent staleness.
 */
const FOREIGN_VERSIONS = new Map<string, string>([
  [
    '4.12.1',
    'the @smithy/node-http-handler release the production guide checked its S3 client-timeout sample on: there ' +
      '`requestTimeout` alone only logs a warning, so the sample sets `socketTimeout`. A third-party version, not a ' +
      'claim about our release',
  ],
  [
    '8.0.1',
    "the @google-cloud/storage release below the floor of @cloudbitmaps/gcs's dependency: it passes the driver's unit " +
      'tests and fails one integration test, in the package README. A third-party version, not a claim about our release',
  ],
  [
    '8.0.0',
    "the @google-cloud/storage release below the floor of @cloudbitmaps/gcs's dependency, which fails the driver's own " +
      'unit tests, in the package README. A third-party version, not a claim about our release',
  ],
  [
    '7.0.0',
    "the oldest @google-cloud/storage 7.x release the driver's unit tests were run on (the newest, 7.22.0, is below), " +
      'in the package README. A third-party version, not a claim about our release',
  ],
  [
    '8.1.0',
    "the floor of @cloudbitmaps/gcs's dependency on @google-cloud/storage (the lowest version its unit and integration " +
      'tests pass on), the version the lockfile resolves, and the release the GCS download-retry crash was checked on ' +
      '(with 7.22.0). A third-party version, not a claim about our release',
  ],
  [
    '7.22.0',
    "the @google-cloud/storage release the GCS download-retry crash was checked on (with 8.1.0), in the GCS package's " +
      'README, the API reference and the production guide. A third-party version, not a claim about our release',
  ],
  [
    '5.0.6',
    "the Redis OSS version from which ElastiCache allows up to 500 nodes a cluster, in the getting-started guide's " +
      'note on the node quota the estimator prices past. A third-party version, not a claim about our release',
  ],
  [
    '3.699.0',
    "the last @aws-sdk/client-s3 version whose PutObject serializer omits If-Match, in the s3 README's and the " +
      "production guide's reason for the 3.700.0 floor: the registry's compare-and-swap goes out unconditionally on " +
      'it and every version before. A third-party version, not a claim about our release',
  ],
  [
    '3.697.0',
    "the last @aws-sdk/client-s3 version whose DeleteObject serializer omits If-Match, named in the production guide's " +
      'list of what preflight does not check. A third-party version, not a claim about our release',
  ],
  [
    '3.698.0',
    'the first @aws-sdk/client-s3 version whose DeleteObject serializer sends If-Match, named in the production guide as ' +
      'the header the registry checks for before it removes a row with a conditional delete. A third-party version, not ' +
      'a claim about our release',
  ],
  [
    '12.0.0',
    "an @azure/storage-blob release below the floor of @cloudbitmaps/azure-blob's dependency that the driver's own " +
      'unit tests were run on and fail, listed in the package README. A third-party version, not a claim about our release',
  ],
  [
    '12.12.0',
    "an @azure/storage-blob release below the floor of @cloudbitmaps/azure-blob's dependency that the driver's own " +
      'unit tests were run on and fail, listed in the package README. A third-party version, not a claim about our release',
  ],
  [
    '12.17.0',
    "an @azure/storage-blob release below the floor of @cloudbitmaps/azure-blob's dependency that the driver's own " +
      'unit tests were run on and fail, listed in the package README. A third-party version, not a claim about our release',
  ],
  [
    '12.18.0',
    "the newest @azure/storage-blob release below the floor of @cloudbitmaps/azure-blob's dependency, which fails the " +
      "driver's own unit tests, in the package README. A third-party version, not a claim about our release",
  ],
  [
    '12.23.0',
    "the floor of @cloudbitmaps/azure-blob's dependency on @azure/storage-blob: the lowest version the driver's own " +
      'unit tests pass on, in the package README and the site. A third-party version, not a claim about our release',
  ],
  [
    '3.723.0',
    'the first @aws-sdk/client-s3 version whose request handler sends an `Expect: 100-continue` upload outside the ' +
      'pool `maxSockets` sets, in the s3 README. A third-party version, not a claim about our release',
  ],
  [
    '3.700.0',
    "the floor of @cloudbitmaps/s3's dependency on @aws-sdk/client-s3, in that package's README. It is a " +
      'correctness floor, not a preference: an SDK drops a conditional header it does not model, and up to ' +
      "3.699.0 PutObject's serializer omits If-Match, so the registry's compare-and-swap goes out " +
      'unconditionally; 3.700.0 is the first version that sends it',
  ],
  [
    '3.640.0',
    'the last @aws-sdk/client-s3 that SILENTLY OVERWRITES on a conditional write, named in ' +
      "@cloudbitmaps/s3's README as the reason its floor is a correctness floor rather than a preference. " +
      'A third-party version and a measurement, not a claim about our release',
  ],
  [
    '3.641.0',
    'the first @aws-sdk/client-s3 that correctly REJECTS a colliding conditional write — the measured ' +
      "boundary @cloudbitmaps/s3's floor sits just above. A third-party version, not a claim about ours",
  ],
  [
    '2.7.0',
    "the version of the `roaring` package @cloudbitmaps/roaring pins, in the loading guide's `pnpm add roaring@2.7.0` " +
      'for the samples that import it. A third-party version, not a claim about our release; ' +
      '`docs-claims.test.ts` holds it to the pin',
  ],
  [
    '24.18.1',
    'the Node version in the benchmarks methodology — a fact about the measurement, not a release',
  ],
  [
    '24.22.1',
    'the Node version the TypeScript-codec comparison ran on, in the benchmarks page, the site benchmarks page and the codec ' +
      'page — a fact about the measurement, not a release',
  ],
  [
    '24.22.3',
    'the Node version the local billion-id run ran on, in the benchmarks page — a fact about the measurement, not a release',
  ],
  [
    '24.24.0',
    'the Node version the billion-id run on S3 ran on, in the benchmarks page — a fact about the measurement, not a release',
  ],
]);

/**
 * The next minor, which pages may legitimately name as a FORWARD reference.
 *
 * A page may say what lands in the next release and that it is not out yet. That is a true statement about a
 * version that is not current, and it is the one kind of non-current version this file must not treat as a stale
 * badge.
 *
 * It is computed, not allowlisted, which is what keeps it safe: `FOREIGN_VERSIONS` would exempt the string
 * `0.11.0` permanently, so a badge left reading `0.11.0` after `0.12.0` shipped would sail through — the exact
 * drift this file exists to catch. As a computed next-minor the exemption moves with the version and can only
 * ever excuse a reference to the release that has not happened yet. Once it ships it becomes `version` itself
 * and is checked normally.
 *
 * It is also scoped to the words beside the version, not the page: a hero eyebrow reading "roaring shipped ·
 * v0.11.0", a release that is not out, must not pass because an unrelated "unreleased" sits somewhere else on the
 * page. Every legitimate mention of the next minor says, beside it, that it is not out.
 */
const NEXT_MINOR = ((): string => {
  const [major = 0, minor = 0] = version.split('.').map((n) => Number.parseInt(n, 10));
  return `${major}.${minor + 1}.0`;
})();

/**
 * A line may name the next minor only if it says, on that same line, that the version is not out.
 *
 * Keyed on the CLAIM rather than on one exact sentence: a note on what the next release carries and a status line
 * saying which release is published both legitimately name an unreleased version, and an exemption tied to a single
 * string would force honest prose to quote it verbatim. What it must never
 * excuse is a bare badge, which is the whole point of this file.
 */
const MARKS_UNRELEASED = /\b(not on npm yet|unreleased|not yet released|is not published)\b/i;

/**
 * The one use of an earlier release that is not a claim about the current one: the benchmarks page says which
 * published release a calibration run measured. Only this phrase is dropped before matching, and only in
 * {@link MEASUREMENT_FILE}, so the same number anywhere else, on a page, in `llms.txt` or in any other markdown file, is
 * still read as a stale badge.
 */
const MEASUREMENT_FILE = 'docs/benchmarks.md';
const MEASUREMENT_PHRASE = /through\s+the\s+published\s+`\d+\.\d+\.\d+`\s+packages/g;

/**
 * Version tokens a reader can actually see, excluding HTML comments.
 *
 * Comments are stripped because they are not rendered, so they cannot mislead anyone — and because they may
 * legitimately discuss other releases, which a bare-token match would otherwise flag forever.
 *
 * `file` is the repo-relative path of a markdown file; the measurement phrase is dropped only from
 * {@link MEASUREMENT_FILE}.
 */
function badgeVersions(html: string, file = ''): string[] {
  const visible = removeAll(html, /<!--[\s\S]*?-->/g);
  return (file === MEASUREMENT_FILE ? removeAll(visible, MEASUREMENT_PHRASE) : visible)
    .split('\n')
    .flatMap((line) => {
      const short = [...line.matchAll(SHORT_VERSION_RE)]
        .filter((m) => isOlderLine(m[1] as string))
        .map(
          (m) => `${m[1] as string} (a stale two-component badge; this release is ${MAJOR_MINOR})`,
        );
      return [
        ...short,
        ...[...line.matchAll(VERSION_RE)]
          .filter((m) => {
            const v = m[1] as string;
            if (FOREIGN_VERSIONS.has(v)) return false;
            if (v !== NEXT_MINOR) return true;
            // ADJACENT, not merely same-line. On an HTML page a "line" can be a whole markup region, so a
            // stray "unreleased" anywhere on it would exempt a stale badge.
            const at = m.index ?? 0;
            const near = line.slice(Math.max(0, at - 80), at + 80);
            // The marker must be adjacent AND the version must not also be claimed as shipped. Proximity alone
            // cannot tell "this version is unreleased" from "see the unreleased notes": a hero reading
            // `roaring shipped · v<next minor>` would pass with an unrelated "unreleased" span beside it. A
            // version cannot be both shipped and not out, so the contradiction is the thing to reject.
            if (/\b(shipped|ships|available|released|out now)\b/i.test(near)) return true;
            return !MARKS_UNRELEASED.test(near);
          })
          .map((m) => m[1] as string),
      ];
    });
}

/**
 * Every page under `site/`, nested ones included.
 *
 * A depth-one `readdirSync(SITE)` is correct only while the site is flat. It drops `site/flavors/roaring.html`
 * (where the `/flavors/roaring` URL the page advertises as its canonical resolves) out of this suite entirely:
 * the loop below would pass over the top-level pages and leave the flagship flavor page free to advertise any
 * version at all. A directory move opens the same hole a wording change does, so the enumeration is structural
 * rather than depth-one.
 */
function htmlPagesUnder(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return htmlPagesUnder(join(dir, entry.name), rel);
    return entry.name.endsWith('.html') ? [rel] : [];
  });
}

/** Same walk, for any set of extensions. */
function filesUnder(dir: string, exts: readonly string[], prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return filesUnder(join(dir, entry.name), exts, rel);
    return exts.some((e) => entry.name.endsWith(e)) ? [rel] : [];
  });
}

const pages = htmlPagesUnder(SITE);

/**
 * Non-HTML files under `site/` that must name the release.
 *
 * `llms.txt` is the machine-readable summary served to crawlers and assistants. A suite that reads only
 * `*.html` leaves it naming whatever version it was written with, release after release: a version gate that
 * covers some of the files carrying a version is a gate with a hole in it. Every other `.txt`, `.xml`, `.js` and
 * `.json` file served from `site/` is read below, derived rather than listed.
 */
const VERSIONED_TEXT_FILES = ['llms.txt'];

/**
 * Every other non-HTML file served from `site/`.
 *
 * These are held to the weaker half of the rule — if one names a version it must be ours — because none of
 * them is obliged to carry a version at all. `llms.txt` above is, which is why it keeps the stronger
 * "must name it" assertion; asserting that of `robots.txt` would be asserting something untrue.
 *
 * Derived rather than listed. A list of `['llms.txt']` alone leaves `demo.js`, `theme.js`, `robots.txt` and
 * `sitemap.xml` unread — all served from the same origin. None carries a version today, and a hardcoded list
 * is precisely what stops being true on the day one does. Enumerating the directory means a new served file is
 * covered on the day it is added.
 */
const OTHER_SERVED_FILES = filesUnder(SITE, ['.txt', '.xml', '.js', '.json']).filter(
  (f) => !VERSIONED_TEXT_FILES.includes(f),
);

/**
 * Markdown that describes the CURRENT release, and therefore must name the current release.
 *
 * A version gate covering *some* of the files carrying a version is a gate with a hole in it, whether the file
 * missed is not `*.html` (`llms.txt`) or sits where a walk does not reach (a nested page). The markdown is the
 * rest of that hole: `README.md` and the getting-started guide name the release, and a gate that never opens a
 * `.md` leaves them naming whatever version they were written with.
 *
 * The site half's polarity does **not** transfer wholesale, and that is the part worth reading. On the site
 * every version token is a badge — a claim about what you can install right now — so "assume ours, allowlist
 * the exceptions" is right. In markdown it is not: at the repo root `CHANGELOG.md`, `RELEASING.md` and
 * `SECURITY.md` are a release history, worked examples, and third-party advisory pins respectively. Pointing an assume-ours rule at
 * those yields nothing but false positives, and the allowlist absorbing them would grow until it exempted the
 * numbers that actually matter.
 *
 * So the scope is per-FILE and by kind — files whose job is to describe the library as it is *now*. Inside
 * them the site polarity applies unchanged, the roadmap included. The set is derived by walking `docs/` rather
 * than enumerated, so a new page is covered the day it is added.
 */

function markdownUnder(dir: string, prefix: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) return markdownUnder(join(dir, entry.name), rel);
    return entry.name.endsWith('.md') ? [rel] : [];
  });
}

/**
 * The per-package READMEs — one `README.md` per directory under `packages/`.
 *
 * (Spelled out rather than written as a glob: the glob's `*` followed by `/` closes this very comment.)
 *
 * These are the npm landing pages: the first thing anyone evaluating a package reads, and arguably the
 * most-seen prose in the project. The scope above reaches `README.md` at the repo root and everything under
 * `docs/`, and neither of those is this.
 *
 * A README with no version token in it is harmless today, but "currently harmless" is not the same as
 * "covered": without this, a badge added to one tomorrow would be guarded by nobody.
 *
 * Derived by walking `packages/`, so a new package is covered the day it exists rather than the day someone
 * remembers to add it here.
 */
function packageReadmes(): string[] {
  const dir = join(ROOT, 'packages');
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'README.md')))
    .map((e) => `packages/${e.name}/README.md`);
}

const MARKDOWN_DOCS = [
  'README.md',
  ...packageReadmes(),
  ...markdownUnder(join(ROOT, 'docs'), 'docs'),
];

describe('site version badges', () => {
  it('finds the pages at all, so a rename cannot turn this suite into a no-op', () => {
    // Without this, moving or renaming site/ leaves zero pages, every it.each below generates zero cases,
    // and the file passes while checking nothing — the vacuous-guard failure mode.
    expect(pages.length).toBeGreaterThan(0);
  });

  it('reaches pages in subdirectories, not just the top level', () => {
    // Named explicitly because a depth-one walk passes while silently excluding a nested page. "Every page"
    // has to mean every page at any depth, and the assertion that says so should fail if the
    // walk ever regresses to one level — not merely cover fewer files without comment.
    const nested = pages.filter((p) => p.includes('/'));
    expect(
      nested.length,
      `no nested page found under site/ — did the walk stop recursing?`,
    ).toBeGreaterThan(0);
  });

  it.each(VERSIONED_TEXT_FILES)('%s advertises the current version', (file) => {
    // Same line-scoped forward-reference rule as the HTML pages: see NEXT_MINOR.
    const found = badgeVersions(readFileSync(join(SITE, file), 'utf8'));
    expect(
      found.length,
      `${file} names no version at all — did its wording change?`,
    ).toBeGreaterThan(0);
    for (const v of found) {
      expect(v, `${file} names v${v}, but the packages are at ${version}`).toBe(version);
    }
  });

  it.each(OTHER_SERVED_FILES)('%s names no version but ours', (file) => {
    for (const v of badgeVersions(readFileSync(join(SITE, file), 'utf8'))) {
      expect(
        v,
        `${file} names ${v}, but the packages are at ${version}. It is served from the same origin as the ` +
          `pages, so a stale version here is as public as one in a hero.`,
      ).toBe(version);
    }
  });

  it.each(pages)('%s advertises the current version everywhere it names one', (page) => {
    const found = badgeVersions(readFileSync(join(SITE, page), 'utf8'));
    for (const v of found) {
      expect(
        v,
        `${page} names ${v}, but the packages are at ${version}. If ${v} is a third-party version ` +
          `rather than ours, add it to FOREIGN_VERSIONS with the reason.`,
      ).toBe(version);
    }
  });

  it('every page carries the release at least once', () => {
    // Guards the inverse mistake: the per-page loop above is vacuously true for a page with no badge at all,
    // so deleting one would pass. Every page currently names the release in a footer line, and a page that
    // stops doing so is either a copy regression or a deliberate change that should come here first.
    for (const p of pages) {
      // A redirect stub (a meta refresh to the page that took its content) is not a page a reader stays on, so it
      // carries no footer; every page a reader can stay on does.
      if (/<meta http-equiv="refresh"/.test(readFileSync(join(SITE, p), 'utf8'))) continue;
      expect(
        badgeVersions(readFileSync(join(SITE, p), 'utf8')).length,
        `${p} names no version anywhere — was a footer badge dropped?`,
      ).toBeGreaterThan(0);
    }
  });

  it('every FOREIGN_VERSIONS entry is still somewhere it is needed', () => {
    // An allowlist nobody prunes is how the check quietly widens: the day the benchmark methodology is re-run
    // on a newer Node, `24.18.1` stops appearing and its entry starts silently exempting nothing — or worse,
    // exempts that number if it ever becomes OUR version. Entries must justify themselves every run.
    //
    // Read across BOTH surfaces, because the map is shared by both. Scoped to the site alone this would fail
    // the moment a markdown-only exemption was added, and the tempting fix — a second parallel allowlist — is
    // how one rule becomes two that drift.
    const all = [
      ...[...pages, ...VERSIONED_TEXT_FILES, ...OTHER_SERVED_FILES].map((f) =>
        readFileSync(join(SITE, f), 'utf8'),
      ),
      ...MARKDOWN_DOCS.map((f) => readFileSync(join(ROOT, f), 'utf8')),
    ].join('\n');
    for (const [v, why] of FOREIGN_VERSIONS) {
      expect(all, `FOREIGN_VERSIONS has a stale entry: ${v} (${why}) no longer appears`).toContain(
        v,
      );
      expect(
        v,
        `FOREIGN_VERSIONS exempts ${v}, which is now OUR version — remove the entry`,
      ).not.toBe(version);
    }
  });
});

describe('markdown version claims', () => {
  it('reaches the two front doors, so a move cannot silently shrink the scope', () => {
    // README and the getting-started guide are the files a reader meets first. The derived walk protects
    // against a page being ADDED and missed; this protects against one being MOVED and dropped, which the walk
    // cannot see, so a rename has to fail loudly here rather than quietly reduce what is checked.
    expect(MARKDOWN_DOCS).toContain('README.md');
    expect(MARKDOWN_DOCS).toContain('docs/guide/getting-started.md');
    // The npm landing pages. Named individually rather than counted, so renaming a package directory fails
    // here instead of silently dropping the page an evaluating user actually reads first.
    expect(MARKDOWN_DOCS).toContain('packages/core/README.md');
    expect(MARKDOWN_DOCS).toContain('packages/roaring/README.md');
  });

  it('is not vacuous — the covered docs name a version somewhere', () => {
    // Every per-file assertion below is a loop over the tokens found, so a scope that matched only
    // version-free files would pass while checking nothing. A scope that checks nothing is how a surface goes
    // unguarded, so it gets an assertion rather than an assumption.
    const total = MARKDOWN_DOCS.reduce(
      (n, f) => n + badgeVersions(readFileSync(join(ROOT, f), 'utf8'), f).length,
      0,
    );
    expect(
      total,
      'no covered markdown doc names a version — is the scope still right?',
    ).toBeGreaterThan(0);
  });

  it.each(MARKDOWN_DOCS)('%s names the current version wherever it names one', (file) => {
    for (const v of badgeVersions(readFileSync(join(ROOT, file), 'utf8'), file)) {
      expect(
        v,
        `${file} names ${v}, but the packages are at ${version}. If ${v} is a third-party or historical ` +
          `version rather than a claim about the current release, add it to FOREIGN_VERSIONS with the reason.`,
      ).toBe(version);
    }
  });
});

describe('the measurement phrase is the one exempt use of an earlier release', () => {
  const PHRASE = 'through the published `0.27.0` packages';

  it('reports a stale badge on a site page', () => {
    expect(badgeVersions('<p class="eyebrow">roaring shipped · v0.27.0</p>')).toContain('0.27.0');
  });

  it('reports a bare earlier version in a README', () => {
    expect(badgeVersions('Current release: 0.27.0\n')).toContain('0.27.0');
  });

  it('reports a stale badge on the line of the phrase, and only that one', () => {
    expect(badgeVersions(`<p>v0.27.0 · measured ${PHRASE}.</p>`, MEASUREMENT_FILE)).toEqual([
      '0.27.0',
    ]);
  });

  it('lets the phrase itself pass in the benchmarks page, wrapped or not', () => {
    expect(badgeVersions(`Measured ${PHRASE}.`, MEASUREMENT_FILE)).toEqual([]);
    expect(
      badgeVersions('Measured through the published\n`0.27.0` packages.', MEASUREMENT_FILE),
    ).toEqual([]);
  });

  it('reports the phrase on any other page', () => {
    const stale = 'Measured through the published `0.26.0` packages.';
    expect(badgeVersions(stale, 'docs/guide/getting-started.md')).toContain('0.26.0');
    expect(badgeVersions(stale, 'README.md')).toContain('0.26.0');
    expect(badgeVersions(stale)).toContain('0.26.0');
  });

  it('lets the benchmarks page name the release its calibration runs measured', () => {
    const page = readFileSync(join(ROOT, 'docs/benchmarks.md'), 'utf8');
    expect(page.match(/through the published `0\.27\.0` packages/g)?.length).toBeGreaterThanOrEqual(
      1,
    );
    expect(badgeVersions(page, MEASUREMENT_FILE)).not.toContain('0.27.0');
  });
});
