import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Every `pnpm.overrides` entry binds to something, and SECURITY.md describes exactly the entries that exist.
 *
 * WHY THIS EXISTS. An override is a security claim: *this forced version still works, and it is protecting
 * something*. Both halves rot silently. When the dependency an override was pinned for leaves the tree, the
 * override stays in the manifest, because nothing fails; and its SECURITY.md row goes on attributing it to a
 * toolchain that does not pull it in (a tool run through `pnpm dlx`, whose graph never enters this lockfile),
 * or on pinning a major that is not in the tree.
 *
 * A security document that attributes dead pins to live toolchains is worse than one that omits them: it
 * reads as a maintained inventory. So the check runs in both directions — no override without a package, and
 * no table row without an override. It binds an override to a package by name, not by major, so a pin on a
 * major the tree does not hold passes while any version of the package resolves.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It does not judge whether a *version range* is still the right one; only
 * a human reading an advisory can. It answers the cheaper question: is this entry protecting anything at
 * all?
 */

const ROOT = join(__dirname, '..', '..');

type Manifest = { pnpm?: { overrides?: Record<string, string> } };

/**
 * The two dependency graphs that carry overrides: the workspace's, and the fuzz toolchain's, which is installed
 * on its own (`pnpm fuzz:install`) with its own manifest and lockfile. Each override is checked against the
 * lockfile beside the manifest that declares it.
 */
const GRAPHS = [
  { name: 'root', dir: ROOT },
  { name: 'fuzz', dir: join(ROOT, 'fuzz') },
].map(({ name, dir }) => ({
  name,
  manifest: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest,
  lockfile: readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8'),
}));
const security = readFileSync(join(ROOT, 'SECURITY.md'), 'utf8');

/** `nanoid@3` is an override KEY carrying a major selector; the package it binds to is `nanoid`. */
const packageOf = (override: string): string => override.replace(/@\d+$/, '');

/**
 * Resolved package entries in a lockfile, as a set of bare names.
 *
 * Parsed from `  name@version:` keys in the packages/snapshots sections — NOT a substring search. The
 * `overrides:` block at the top of the lockfile echoes every override back verbatim, so a naive
 * `lockfile.includes(name)` would find every entry protecting nothing and call it live. That is precisely the
 * failure this gate exists to catch, and a substring search catches none of it.
 */
const resolvedIn = (lockfile: string): Set<string> =>
  new Set(
    [...lockfile.matchAll(/^ {2}((?:@[^/\s]+\/)?[^@\s/][^@\s]*)@\d[^:\s]*:/gm)].map(
      (m) => m[1] as string,
    ),
  );

const ENTRIES = GRAPHS.flatMap(({ name, manifest, lockfile }) => {
  const resolved = resolvedIn(lockfile);
  return Object.keys(manifest.pnpm?.overrides ?? {}).map((override) => ({
    label: `${name}: ${override}`,
    override,
    resolved,
  }));
});
const ROOT_RESOLVED = resolvedIn(GRAPHS[0]?.lockfile ?? '');

/** The package each override table row is ABOUT: the first backticked token of its first cell. */
const TABLE_ROWS = new Set(
  security
    .split('\n')
    .filter((line) => /^\| `[a-z@]/.test(line))
    .map((line) => /^\| `([^\s`]+)/.exec(line)?.[1])
    .filter((name): name is string => !!name),
);

describe('pnpm overrides are live, and SECURITY.md matches them', () => {
  it('the lockfile parsed into real package names (a zero-row sweep would prove nothing)', () => {
    expect(ROOT_RESOLVED.size).toBeGreaterThan(100);
    expect(ENTRIES.some((e) => e.label.startsWith('root: '))).toBe(true);
    expect(ENTRIES.some((e) => e.label.startsWith('fuzz: '))).toBe(true);
    // The parser must not have picked up the `overrides:` echo block, which is indented the same way but
    // carries a range rather than a resolved version.
    expect(ROOT_RESOLVED.has('adm-zip')).toBe(false);
  });

  it.each(ENTRIES)(
    '$label overrides a package that is actually installed',
    ({ override, resolved }) => {
      expect(
        resolved.has(packageOf(override)),
        `pnpm.overrides pins "${override}", but no package by that name resolves in pnpm-lock.yaml. ` +
          'An override that binds to nothing protects nothing and cannot be tested — remove it, or, if it is ' +
          'deliberately preventive, say so in SECURITY.md and add it to the exemption here with a reason.',
      ).toBe(true);
    },
  );

  it.each(ENTRIES)('$label has a row in the SECURITY.md table', ({ override }) => {
    // The package must head a TABLE ROW, not merely appear somewhere in the file. A substring search over the
    // whole document passes a pin for `vitest` because another row's prose says "`vitest` -> `vite`" — the
    // document mentions most of these names in passing, so "is it written down?" and "is it documented?" are
    // different questions and only the second one is worth asking.
    expect(
      TABLE_ROWS.has(packageOf(override)),
      `pnpm.overrides pins "${override}" but no SECURITY.md table row starts with it. The table is the only ` +
        'place the reason for an override is written down; an unlisted pin is one nobody can review.',
    ).toBe(true);
  });

  it('SECURITY.md lists no override the manifest has dropped', () => {
    const pinned = new Set(ENTRIES.map((e) => packageOf(e.override)));
    const orphans = [...TABLE_ROWS].filter((name) => !pinned.has(name));
    expect(
      orphans,
      'SECURITY.md describes overrides that package.json no longer has. A removed pin must leave the table ' +
        'in the same change, or the document becomes an inventory of protections that are not in force.',
    ).toEqual([]);
  });
});
