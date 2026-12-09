import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Guards `scripts/check-release.cjs`, the two checks the release workflow makes about its own setting: that the
// `release` environment really is an approval gate for version tags only, and that the tagged commit is on the
// default branch with no changeset pending. Each must fail closed. The environment cases run against the shapes
// GitHub returns, captured from this repository (see the fixture's `capture` line) and then loosened one rule at
// a time; the tree cases run against real temporary git repositories.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(ROOT, 'scripts', 'check-release.cjs');
const require_ = createRequire(import.meta.url);
const { evaluateEnvironment, evaluateTree, pendingChangesets } = require_(SCRIPT) as {
  evaluateEnvironment: (a: {
    status: number | null;
    body?: unknown;
    slug: string;
    policiesBody?: unknown;
  }) => string[];
  evaluateTree: (a: { root: string; sha?: string; defaultBranch?: string }) => string[];
  pendingChangesets: (root: string) => string[];
};

interface Fixture {
  capture: string;
  environment: Record<string, unknown> & {
    protection_rules: Array<Record<string, unknown>>;
    deployment_branch_policy: Record<string, unknown>;
  };
  policies: { total_count: number; branch_policies: Array<{ name: string; type: string }> };
}
const real = JSON.parse(
  readFileSync(join(ROOT, 'tests/fixtures/release-environment/release-environment.json'), 'utf8'),
) as Fixture;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const SLUG = 'owner/repo';

function check(env: unknown = real.environment, policies: unknown = real.policies, status = 200) {
  return evaluateEnvironment({ status, body: env, slug: SLUG, policiesBody: policies });
}

describe('the release environment check', () => {
  it('records when and how its fixture was captured, with no real login in it', () => {
    expect(real.capture).toMatch(/Captured \d{4}-\d{2}-\d{2} with two read-only calls/);
    expect(JSON.stringify(real)).toContain('REVIEWER_LOGIN');
  });

  it('passes the shape GitHub returns for a correctly set up environment', () => {
    expect(check()).toEqual([]);
  });

  it('does not require self-review prevention or an admin lock: one maintainer approves their own release', () => {
    const env = clone(real.environment);
    expect(env.can_admins_bypass).toBe(true);
    expect(env.protection_rules[0]?.prevent_self_review).toBe(false);
    expect(check(env)).toEqual([]);
  });

  it('fails when the environment does not exist', () => {
    const [problem] = check(undefined, undefined, 404);
    expect(problem).toMatch(/has no `release` environment/);
  });

  it.each([401, 403, 429, 500, null])('fails closed on status %s, which is no answer', (status) => {
    expect(check(undefined, undefined, status as number)).toHaveLength(1);
  });

  it('fails when the required-reviewers rule is missing', () => {
    const env = clone(real.environment);
    env.protection_rules = env.protection_rules.filter((r) => r.type !== 'required_reviewers');
    expect(check(env).join('\n')).toMatch(/no required reviewer/);
  });

  it('fails when the required-reviewers rule names nobody', () => {
    const env = clone(real.environment);
    for (const r of env.protection_rules) if (r.type === 'required_reviewers') r.reviewers = [];
    expect(check(env).join('\n')).toMatch(/no required reviewer/);
  });

  it('fails when the policy is "protected branches only" or "no restriction"', () => {
    const protectedOnly = clone(real.environment);
    protectedOnly.deployment_branch_policy = {
      protected_branches: true,
      custom_branch_policies: false,
    };
    expect(check(protectedOnly).join('\n')).toMatch(/does not use a custom deployment policy/);
    const open = clone(real.environment);
    open.deployment_branch_policy = null as unknown as Record<string, unknown>;
    open.protection_rules = open.protection_rules.filter((r) => r.type !== 'branch_policy');
    expect(check(open).join('\n')).toMatch(/does not use a custom deployment policy/);
  });

  it('fails when protected_branches is true beside the custom policy', () => {
    const env = clone(real.environment);
    env.deployment_branch_policy = { protected_branches: true, custom_branch_policies: true };
    expect(check(env).join('\n')).toMatch(/does not use a custom deployment policy/);
  });

  it('fails when a branch policy is admitted beside the tag', () => {
    const policies = clone(real.policies);
    policies.branch_policies.push({ name: 'main', type: 'branch' });
    policies.total_count = 2;
    expect(check(real.environment, policies).join('\n')).toMatch(/not exactly `tag v\*\.\*\.\*`/);
  });

  it.each(['v*', '*', 'v*.*', 'release-*'])('fails when the tag pattern is %s', (name) => {
    const policies = clone(real.policies);
    policies.branch_policies = [{ name, type: 'tag' }];
    expect(check(real.environment, policies).join('\n')).toMatch(/not exactly `tag v\*\.\*\.\*`/);
  });

  it('fails when the only policy is a branch of the same name', () => {
    const policies = clone(real.policies);
    policies.branch_policies = [{ name: 'v*.*.*', type: 'branch' }];
    expect(check(real.environment, policies)).toHaveLength(1);
  });

  it('fails when the custom policy admits nothing', () => {
    const policies = { total_count: 0, branch_policies: [] };
    expect(check(real.environment, policies)).toHaveLength(1);
  });

  it('fails when the policy list is unreadable or incomplete', () => {
    expect(check(real.environment, null).join('\n')).toMatch(/could not read the complete list/);
    const paged = clone(real.policies);
    paged.total_count = 31;
    expect(check(real.environment, paged).join('\n')).toMatch(/could not read the complete list/);
  });

  it.each([
    ['null', null],
    ['a string', 'ok'],
    ['an empty object', {}],
    ['rules that are not a list', { protection_rules: 'none' }],
  ])('fails closed on an unexpected shape: %s', (_name, body) => {
    expect(check(body)).toHaveLength(1);
  });

  it('survives junk inside the rules without passing', () => {
    const env = clone(real.environment);
    env.protection_rules = [null as unknown as Record<string, unknown>, { type: 7 }];
    expect(check(env).length).toBeGreaterThan(0);
  });
});

// A real repository with a default branch `main`, as a clone sees it (`origin/main`), built in a temp folder.
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
}
/** A clone with `origin/main` and one commit on a side branch that is not on main. */
function repo(): { root: string; onMain: string; offMain: string } {
  const base = mkdtempSync(join(tmpdir(), 'cbm-check-release-'));
  dirs.push(base);
  const origin = join(base, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  writeFileSync(join(origin, 'a.txt'), 'a');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'one');
  git(origin, 'checkout', '-q', '-b', 'side');
  writeFileSync(join(origin, 'b.txt'), 'b');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'side');
  const offMain = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'checkout', '-q', 'main');
  const onMain = git(origin, 'rev-parse', 'HEAD');
  const root = join(base, 'clone');
  git(base, 'clone', '-q', origin, root);
  git(root, 'fetch', '-q', 'origin', 'side');
  return { root, onMain, offMain };
}
const writeChangeset = (root: string, name: string) => {
  mkdirSync(join(root, '.changeset'), { recursive: true });
  writeFileSync(join(root, '.changeset', name), '---\n"x": patch\n---\n\nnote\n');
};

describe('the tagged-tree check', () => {
  it('passes a commit on the default branch with no changeset pending', () => {
    const { root, onMain } = repo();
    expect(evaluateTree({ root, sha: onMain, defaultBranch: 'main' })).toEqual([]);
  });

  it('refuses a commit that is not on the default branch', () => {
    const { root, offMain } = repo();
    expect(evaluateTree({ root, sha: offMain, defaultBranch: 'main' }).join('\n')).toMatch(
      /is not on origin\/main/,
    );
  });

  it('follows the default branch it is given, not a hard-coded name', () => {
    const { root, onMain } = repo();
    // `main`'s commit is an ancestor of `side`, so it is on either branch; `side`'s own commit is on `side` only.
    expect(evaluateTree({ root, sha: onMain, defaultBranch: 'side' })).toEqual([]);
    const { root: r2, offMain } = repo();
    expect(evaluateTree({ root: r2, sha: offMain, defaultBranch: 'side' })).toEqual([]);
    expect(evaluateTree({ root: r2, sha: offMain, defaultBranch: 'main' })).toHaveLength(1);
  });

  it('fails closed when git cannot answer: no such branch, no such commit, no repository', () => {
    const { root, onMain } = repo();
    expect(evaluateTree({ root, sha: onMain, defaultBranch: 'nope' }).join('\n')).toMatch(
      /could not tell whether/,
    );
    expect(evaluateTree({ root, sha: 'f'.repeat(40), defaultBranch: 'main' }).join('\n')).toMatch(
      /could not tell whether/,
    );
    const bare = mkdtempSync(join(tmpdir(), 'cbm-check-release-nogit-'));
    dirs.push(bare);
    expect(evaluateTree({ root: bare, sha: onMain, defaultBranch: 'main' }).join('\n')).toMatch(
      /could not tell whether/,
    );
  });

  it('fails when the commit or the default branch is not given', () => {
    const { root, onMain } = repo();
    expect(evaluateTree({ root, defaultBranch: 'main' }).join('\n')).toMatch(
      /GITHUB_SHA is not set/,
    );
    expect(evaluateTree({ root, sha: onMain }).join('\n')).toMatch(/DEFAULT_BRANCH is not set/);
  });

  it('refuses a pending changeset, and names it', () => {
    const { root, onMain } = repo();
    writeChangeset(root, 'brave-lions.md');
    const problems = evaluateTree({ root, sha: onMain, defaultBranch: 'main' });
    expect(problems.join('\n')).toMatch(/1 changeset\(s\) are still pending \(brave-lions\.md\)/);
  });

  it('does not count the changeset folder README, its config or a folder without changesets', () => {
    const { root, onMain } = repo();
    mkdirSync(join(root, '.changeset'));
    writeFileSync(join(root, '.changeset', 'README.md'), 'readme');
    writeFileSync(join(root, '.changeset', 'config.json'), '{}');
    expect(pendingChangesets(root)).toEqual([]);
    expect(evaluateTree({ root, sha: onMain, defaultBranch: 'main' })).toEqual([]);
  });

  it('reports both problems together', () => {
    const { root, offMain } = repo();
    writeChangeset(root, 'a.md');
    expect(evaluateTree({ root, sha: offMain, defaultBranch: 'main' })).toHaveLength(2);
  });

  it('exits non-zero from the command line on a refusal and zero on a pass', () => {
    const { root, onMain, offMain } = repo();
    const run = (sha: string) =>
      spawnSync(process.execPath, [SCRIPT, '--tree'], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          CHECK_RELEASE_ROOT: root,
          GITHUB_SHA: sha,
          DEFAULT_BRANCH: 'main',
        },
      });
    expect(run(onMain).status).toBe(0);
    const refused = run(offMain);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('::error::');
  });

  it('exits 2 on no mode or an unknown one', () => {
    for (const args of [[], ['--nope']]) {
      expect(spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' }).status).toBe(2);
    }
  });
});
