import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, parseAllDocuments } from 'yaml';

// The workspace is pinned to pnpm 10 on purpose. pnpm 11 and later refuse to run against the pin unless told to ignore
// it; run that way, they stop reading the `pnpm` block of `package.json`, where the overrides, the audit triage and the
// install-script allowance live, and when they manage their own version they write `pnpm-lock.yaml` as two YAML
// documents (an environment document first, then the dependency graph), of which GitHub's dependency graph and
// Dependabot read only the first, so they would see no dependencies. A change to the pin, or a lockfile of that
// shape, is caught here, before Dependabot is.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

interface Manifest {
  packageManager?: string;
  pnpm?: { onlyBuiltDependencies?: string[]; overrides?: unknown; auditConfig?: unknown };
}

/** Why the lockfile text is not the one-document, pnpm-10-shaped file Dependabot reads, or `null` when it is. */
function lockfileProblem(text: string): string | null {
  const docs = parseAllDocuments(text);
  if (docs.length !== 1) return `${docs.length} YAML documents, not one`;
  const root = docs[0]!.toJS() as {
    lockfileVersion?: unknown;
    packageManagerDependencies?: unknown;
  } | null;
  if (root === null || typeof root !== 'object') return 'not a YAML mapping';
  if ('packageManagerDependencies' in root) return 'has a packageManagerDependencies block';
  if (root.lockfileVersion !== '9.0')
    return `lockfileVersion is ${String(root.lockfileVersion)}, not '9.0'`;
  return null;
}

/** The pinned pnpm major, or `null` when `packageManager` does not pin one. */
function pinnedMajor(manifest: Manifest): number | null {
  const major = /^pnpm@(\d+)\.\d+\.\d+$/.exec(manifest.packageManager ?? '')?.[1];
  return major === undefined ? null : Number(major);
}

/** Whether the manifest lets `roaring` run its install script, the way pnpm 10 reads it. */
function allowsRoaring(manifest: Manifest): boolean {
  return manifest.pnpm?.onlyBuiltDependencies?.includes('roaring') === true;
}

/**
 * Why the workspace's minimum release age and Dependabot's cooldown for the root npm entry are not the same number
 * of days, or `null` when they are. `minimumReleaseAge` is in minutes, the cooldown in days.
 */
function releaseAgeProblem(workspaceText: string, dependabotText: string): string | null {
  const minutes = (parse(workspaceText) as { minimumReleaseAge?: unknown } | null)
    ?.minimumReleaseAge;
  if (typeof minutes !== 'number') return 'pnpm-workspace.yaml sets no numeric minimumReleaseAge';
  const days = dependabotCooldownDays(dependabotText, '/');
  if (typeof days !== 'number') return 'the root npm entry in dependabot.yml sets no cooldown';
  return minutes === days * 24 * 60
    ? null
    : `minimumReleaseAge is ${minutes} minutes but the cooldown is ${days} days (${days * 24 * 60} minutes)`;
}

/** The cooldown, in days, of the npm entry for `directory` in dependabot.yml, whatever else precedes it. */
function dependabotCooldownDays(dependabotText: string, directory: string): unknown {
  const entry = (
    parse(dependabotText) as {
      updates?: {
        'package-ecosystem'?: string;
        directory?: string;
        cooldown?: { 'default-days'?: unknown };
      }[];
    } | null
  )?.updates?.find((u) => u['package-ecosystem'] === 'npm' && u.directory === directory);
  return entry?.cooldown?.['default-days'];
}

/** Why `fuzz/.npmrc` does not set `minimum-release-age` to `minutes` on a line of its own, or `null` when it does. */
function fuzzNpmrcProblem(npmrcText: string, minutes: number): string | null {
  return new RegExp(`^minimum-release-age=${minutes}\\r?$`, 'm').test(npmrcText)
    ? null
    : `fuzz/.npmrc does not set minimum-release-age=${minutes}`;
}

const EXACT_ENTRY = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * Why an entry of `minimumReleaseAgeExclude` breaks the policy (exact `name@version` entries only, each a version the
 * lockfile holds, so a stale entry fails), or `null` when every entry, or the absence of the list, is fine.
 */
function excludeProblem(workspaceText: string, lockfileText: string): string | null {
  const list = (parse(workspaceText) as { minimumReleaseAgeExclude?: unknown } | null)
    ?.minimumReleaseAgeExclude;
  if (list === undefined || list === null) return null;
  if (!Array.isArray(list)) return 'minimumReleaseAgeExclude is not a list';
  const held = new Set(
    Object.keys(
      (parse(lockfileText) as { packages?: Record<string, unknown> } | null)?.packages ?? {},
    ),
  );
  for (const entry of list) {
    if (typeof entry !== 'string' || !EXACT_ENTRY.test(entry))
      return `minimumReleaseAgeExclude entry ${JSON.stringify(entry)} is not an exact name@version`;
    if (!held.has(entry))
      return `minimumReleaseAgeExclude entry ${entry} names a version pnpm-lock.yaml does not hold`;
  }
  return null;
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Manifest;
const lockfile = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8');
const workspace = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
const fuzzNpmrc = readFileSync(join(ROOT, 'fuzz', '.npmrc'), 'utf8');
const dependabot = readFileSync(join(ROOT, '.github', 'dependabot.yml'), 'utf8');

describe('the workspace stays on pnpm 10, whose lockfile Dependabot can read', () => {
  it('pins pnpm 10', () => {
    expect(pinnedMajor(manifest)).toBe(10);
  });

  it('has a lockfile of one YAML document, version 9.0, with no packageManagerDependencies block', () => {
    expect(lockfileProblem(lockfile)).toBeNull();
  });

  it('lets roaring run its install script, or `require("roaring")` throws after a clean install', () => {
    expect(allowsRoaring(manifest)).toBe(true);
  });

  it('keeps the overrides and the audit triage in the `pnpm` block pnpm 10 and Dependabot read', () => {
    expect(manifest.pnpm?.overrides).toBeDefined();
    expect(manifest.pnpm?.auditConfig).toBeDefined();
  });
});

describe('a package is installable only once Dependabot would take it', () => {
  it('holds the workspace minimum release age equal to the Dependabot cooldown', () => {
    expect(releaseAgeProblem(workspace, dependabot)).toBeNull();
  });

  it('applies the same age to fuzz/, whose install ignores the workspace file', () => {
    const days = dependabotCooldownDays(dependabot, '/fuzz');
    expect(typeof days).toBe('number');
    expect(fuzzNpmrcProblem(fuzzNpmrc, (days as number) * 24 * 60)).toBeNull();
  });

  it('excludes only exact versions the lockfile holds', () => {
    expect(excludeProblem(workspace, lockfile)).toBeNull();
  });

  it('is 7 days, 10080 minutes', () => {
    expect((parse(workspace) as { minimumReleaseAge?: number }).minimumReleaseAge).toBe(10080);
  });
});

describe('each check fails on a planted copy and passes on the legitimate look-alike', () => {
  const body = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n";

  it('a second YAML document in the lockfile', () => {
    expect(lockfileProblem(`${body}---\n${body}`)).toMatch(/2 YAML documents/);
    expect(lockfileProblem(`---\n${body}---\n${body}`)).toMatch(/2 YAML documents/);
  });

  it('a packageManagerDependencies block', () => {
    expect(
      lockfileProblem(`${body}packageManagerDependencies:\n  pnpm:\n    version: 11.0.0\n`),
    ).toMatch(/packageManagerDependencies/);
  });

  it('a lockfile version other than 9.0', () => {
    expect(lockfileProblem("lockfileVersion: '6.0'\n")).toMatch(/lockfileVersion/);
  });

  it('a lockfile that merely mentions the words, and a lone document marker, pass', () => {
    expect(
      lockfileProblem(`${body}importers:\n  .:\n    note: "--- packageManagerDependencies"\n`),
    ).toBeNull();
    expect(lockfileProblem(`---\n${body}`)).toBeNull();
  });

  it('a pinned major other than 10', () => {
    expect(pinnedMajor({ packageManager: 'pnpm@9.0.0' })).toBe(9);
    expect(pinnedMajor({ packageManager: 'pnpm@11.28.2' })).toBe(11);
    expect(pinnedMajor({ packageManager: 'pnpm@12.11.2' })).toBe(12);
    expect(pinnedMajor({})).toBeNull();
    expect(pinnedMajor({ packageManager: 'pnpm@10.34.6' })).toBe(10);
  });

  it('a manifest that does not allow roaring', () => {
    expect(allowsRoaring({})).toBe(false);
    expect(allowsRoaring({ pnpm: { onlyBuiltDependencies: [] } })).toBe(false);
    expect(allowsRoaring({ pnpm: { onlyBuiltDependencies: ['esbuild'] } })).toBe(false);
    expect(allowsRoaring({ pnpm: { onlyBuiltDependencies: ['roaring'] } })).toBe(true);
  });

  it('a minimum release age and a cooldown that disagree, or one that is missing', () => {
    const bot = (days: string) =>
      `updates:\n  - package-ecosystem: npm\n    directory: /\n    cooldown:\n      default-days: ${days}\n`;
    expect(releaseAgeProblem('minimumReleaseAge: 10080\n', bot('7'))).toBeNull();
    expect(releaseAgeProblem('minimumReleaseAge: 1440\n', bot('7'))).toMatch(/1440 minutes/);
    expect(releaseAgeProblem('minimumReleaseAge: 10080\n', bot('3'))).toMatch(/3 days/);
    expect(releaseAgeProblem('packages: []\n', bot('7'))).toMatch(/no numeric/);
    expect(releaseAgeProblem('minimumReleaseAge: 10080\n', 'updates: []\n')).toMatch(/no cooldown/);
  });

  it('a decoy entry with another cooldown ahead of the root npm entry does not decide the verdict', () => {
    const bot =
      'updates:\n' +
      '  - package-ecosystem: github-actions\n    directory: /\n    cooldown:\n      default-days: 3\n' +
      '  - package-ecosystem: npm\n    directory: /fuzz\n    cooldown:\n      default-days: 3\n' +
      '  - package-ecosystem: npm\n    directory: /\n    cooldown:\n      default-days: 7\n';
    expect(releaseAgeProblem('minimumReleaseAge: 10080\n', bot)).toBeNull();
    expect(releaseAgeProblem('minimumReleaseAge: 4320\n', bot)).toMatch(/4320 minutes/);
  });

  it('a commented minimumReleaseAge, or one nested under another key, is missing', () => {
    const bot =
      'updates:\n  - package-ecosystem: npm\n    directory: /\n    cooldown:\n      default-days: 7\n';
    expect(releaseAgeProblem('# minimumReleaseAge: 10080\npackages: []\n', bot)).toMatch(
      /no numeric/,
    );
    expect(releaseAgeProblem('settings:\n  minimumReleaseAge: 10080\n', bot)).toMatch(/no numeric/);
  });

  it('a fuzz/.npmrc setting that is commented, another number, or ends in CRLF', () => {
    expect(fuzzNpmrcProblem('#minimum-release-age=10080\n', 10080)).toMatch(/does not set/);
    expect(fuzzNpmrcProblem('# note\nminimum-release-age=1440\n', 10080)).toMatch(/does not set/);
    expect(fuzzNpmrcProblem('minimum-release-age=10080\n', 10080)).toBeNull();
    expect(fuzzNpmrcProblem('# note\r\nminimum-release-age=10080\r\n', 10080)).toBeNull();
  });

  it('an exclude entry that is not an exact version, or names one the lockfile lacks', () => {
    const ws = (...entries: string[]) =>
      `minimumReleaseAge: 10080\nminimumReleaseAgeExclude:\n${entries.map((e) => `  - '${e}'\n`).join('')}`;
    const lock = "lockfileVersion: '9.0'\n\npackages:\n  cross-spawn@7.1.2:\n    resolution: {}\n";
    expect(excludeProblem(ws('cross-spawn'), lock)).toMatch(/"cross-spawn" is not an exact/);
    expect(excludeProblem(ws('cross-*@1.0.0'), lock)).toMatch(/"cross-\*@1\.0\.0" is not an exact/);
    expect(excludeProblem(ws('cross-spawn@^7'), lock)).toMatch(/"cross-spawn@\^7" is not an exact/);
    expect(excludeProblem(ws('cross-spawn@~7.1.2'), lock)).toMatch(/is not an exact/);
    expect(excludeProblem(ws('cross-spawn@7.1.2'), "lockfileVersion: '9.0'\n")).toMatch(
      /cross-spawn@7\.1\.2 names a version/,
    );
    expect(excludeProblem(ws('cross-spawn@7.1.2'), 'packages:\n  cross-spawn@7.0.6: {}\n')).toMatch(
      /cross-spawn@7\.1\.2 names a version/,
    );
  });

  it('an exact exclude entry the lockfile holds, an empty list and an absent key pass', () => {
    const lock = "packages:\n  cross-spawn@7.1.2: {}\n  '@scope/pkg@1.2.3': {}\n";
    const ws = (entries: string) => `minimumReleaseAge: 10080\n${entries}`;
    expect(
      excludeProblem(ws('minimumReleaseAgeExclude:\n  - cross-spawn@7.1.2\n'), lock),
    ).toBeNull();
    expect(
      excludeProblem(ws("minimumReleaseAgeExclude:\n  - '@scope/pkg@1.2.3'\n"), lock),
    ).toBeNull();
    expect(excludeProblem(ws('minimumReleaseAgeExclude: []\n'), lock)).toBeNull();
    expect(excludeProblem(ws(''), lock)).toBeNull();
  });
});
