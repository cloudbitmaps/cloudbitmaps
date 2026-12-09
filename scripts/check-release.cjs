#!/usr/bin/env node
'use strict';

// Checks the release workflow makes about its own setting, each of which fails CLOSED: output it cannot classify
// is a refusal, never a pass. Two modes, both run from `.github/workflows/release.yml`.
//
//   --environment   The `release` environment is the approval gate, but the workflow only names it. GitHub
//                   creates a referenced environment that does not exist, with no protection rules, so a deleted
//                   or loosened environment would let the publish job run with nobody asked. This reads the
//                   environment and its deployment policies with the run's token and refuses unless the
//                   environment exists, has a required-reviewers rule with at least one reviewer, lets no
//                   administrator bypass that rule (`can_admins_bypass` is `false`; an answer without the field
//                   is refused), and admits deployments only from the one tag pattern a release uses
//                   (`v*.*.*`): a custom policy that holds that tag entry and nothing else (no branch entry, no
//                   broader pattern). `prevent_self_review` is neither read nor required: a repository with one
//                   maintainer approves its own release, so a self-review block would make every release
//                   unapprovable.
//
//   --tree          Two facts about the tagged commit that the tag name alone does not prove, both checked
//                   before anything is packed: the commit is on the default branch (a tag can be pushed on a
//                   commit that never went through review), and no changeset is pending (the version bump
//                   consumes every changeset, so one still on disk means the tree was not the bumped one).
//
// Usage (the workflow sets the variables):
//   GITHUB_REPOSITORY=owner/repo GITHUB_TOKEN=… node scripts/check-release.cjs --environment
//   GITHUB_SHA=<commit> DEFAULT_BRANCH=main node scripts/check-release.cjs --tree
// `CHECK_RELEASE_ROOT` points `--tree` at another checkout (the tests use temporary repositories).

const { execFileSync } = require('node:child_process');
const { existsSync, readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const ENVIRONMENT = 'release';
/** The one pattern the environment's deployment policy may admit: a version tag. */
const TAG_PATTERN = 'v*.*.*';

/**
 * Classify what GitHub answered about the `release` environment. Returns a list of problems; empty means the
 * gate is there.
 *
 * - `status`: the HTTP status of `GET /repos/{slug}/environments/release`.
 * - `body`: that response's JSON (when it was a 200).
 * - `policiesBody`: the JSON of `GET …/environments/release/deployment-branch-policies`, or `undefined` when
 *   it could not be read.
 */
function evaluateEnvironment({ status, body, slug, policiesBody }) {
  if (status === 404) {
    return [
      `${slug} has no \`${ENVIRONMENT}\` environment, but release.yml's publish job declares ` +
        `\`environment: ${ENVIRONMENT}\`. GitHub creates a referenced environment that does not exist, with ` +
        'no protection rules, so the publish job would run without pausing for an approval. Create it ' +
        '(RELEASING.md, "One-time setup").',
    ];
  }
  if (status !== 200) {
    return [
      `GitHub answered ${String(status)} for the \`${ENVIRONMENT}\` environment of ${slug}: refusing to ` +
        'assume the gate exists. An error that is not a 404 is no evidence either way.',
    ];
  }
  if (typeof body !== 'object' || body === null || !Array.isArray(body.protection_rules)) {
    return [
      `the \`${ENVIRONMENT}\` environment of ${slug} came back in a shape this check does not recognise ` +
        '(no protection_rules list): refusing to assume the gate exists.',
    ];
  }

  const problems = [];
  const rules = body.protection_rules;
  const reviewers = rules
    .filter((r) => r !== null && typeof r === 'object' && r.type === 'required_reviewers')
    .flatMap((r) => (Array.isArray(r.reviewers) ? r.reviewers : []));
  if (reviewers.length === 0) {
    problems.push(
      `the \`${ENVIRONMENT}\` environment of ${slug} has no required reviewer, so the publish job pauses ` +
        'for nobody. Add one under Settings, Environments, release.',
    );
  }
  // With the bypass on, an administrator can publish without the reviewer's approval, which makes the reviewer a
  // suggestion. Checked before the policy, whose problems end the list early. A missing field, or one that is not
  // a boolean, is no answer.
  if (body.can_admins_bypass !== false) {
    problems.push(
      `the \`${ENVIRONMENT}\` environment of ${slug} ` +
        (body.can_admins_bypass === true
          ? 'lets administrators bypass its protection rules, so an administrator could publish without the ' +
            "required reviewer's approval."
          : 'did not report `can_admins_bypass` as `false`, so an administrator bypass cannot be ruled out.') +
        ' Untick "Allow administrators to bypass configured protection rules" under Settings, Environments, ' +
        'release.',
    );
  }

  const advice =
    `Limit deployments to the \`${TAG_PATTERN}\` tag pattern: Settings, Environments, release, ` +
    'Deployment branches and tags, Selected branches and tags (RELEASING.md, "One-time setup").';
  const policy = body.deployment_branch_policy;
  const custom =
    rules.some((r) => r !== null && typeof r === 'object' && r.type === 'branch_policy') &&
    policy !== null &&
    typeof policy === 'object' &&
    policy.custom_branch_policies === true &&
    policy.protected_branches === false;
  if (!custom) {
    problems.push(
      `the \`${ENVIRONMENT}\` environment of ${slug} does not use a custom deployment policy, so a release ` +
        `tag is refused (protected branches only) or admitted from any ref (no restriction). ${advice}`,
    );
    return problems;
  }

  const list = policiesBody?.branch_policies;
  if (!Array.isArray(list) || policiesBody.total_count !== list.length) {
    problems.push(
      `could not read the complete list of deployment policies of the \`${ENVIRONMENT}\` environment of ` +
        `${slug}: refusing to assume it admits the version tag and nothing else.`,
    );
    return problems;
  }
  const admitted = list.map((p) => `${String(p?.type)} ${String(p?.name)}`);
  const onlyTheTag =
    list.length > 0 && list.every((p) => p?.type === 'tag' && p?.name === TAG_PATTERN);
  if (!onlyTheTag) {
    problems.push(
      `the \`${ENVIRONMENT}\` environment of ${slug} admits [${admitted.join(', ')}], not exactly ` +
        `\`tag ${TAG_PATTERN}\`: a branch entry or a broader pattern lets a ref that is not a version tag ` +
        `be approved for a publish. ${advice}`,
    );
  }
  return problems;
}

/** The pending changesets under `<root>/.changeset`: every `.md` file but the folder's README. */
function pendingChangesets(root) {
  const dir = join(root, '.changeset');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .sort();
}

/**
 * Problems with the tagged commit's place in history and the tree it carries. `git merge-base --is-ancestor`
 * answers by exit status: 0 an ancestor, 1 not, anything else an error, which refuses as well.
 */
function evaluateTree({ root, sha, defaultBranch }) {
  const problems = [];
  if (!sha) problems.push('GITHUB_SHA is not set: cannot tell which commit is being released.');
  if (!defaultBranch) {
    problems.push('DEFAULT_BRANCH is not set: cannot tell which branch a release must be on.');
  }
  if (sha && defaultBranch) {
    const ref = `origin/${defaultBranch}`;
    let code = 0;
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', sha, ref], {
        cwd: root,
        stdio: 'ignore',
      });
    } catch (err) {
      code = typeof err.status === 'number' ? err.status : 128;
    }
    if (code === 1) {
      problems.push(
        `the tagged commit ${sha} is not on ${ref}. A release is cut only from a commit that is on the ` +
          `default branch (${defaultBranch}); merge it there and tag the merged commit.`,
      );
    } else if (code !== 0) {
      problems.push(
        `could not tell whether ${sha} is on ${ref} (git exited ${code}): refusing to release. The checkout ` +
          'needs the whole history and the default branch.',
      );
    }
  }
  const pending = pendingChangesets(root);
  if (pending.length > 0) {
    problems.push(
      `${pending.length} changeset(s) are still pending (${pending.join(', ')}). The version bump consumes ` +
        'every changeset, so the tagged tree was not the bumped one. Merge the release pull request ' +
        'and tag that commit.',
    );
  }
  return problems;
}

/** GET with a short backoff on a throttle or a 5xx. A 200 and a 404 are answers; nothing else is. */
async function probe(url, headers, backoffMs) {
  let last;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await globalThis.fetch(url, { headers });
      if (res.status === 200 || res.status === 404) return res;
      last = res;
    } catch (err) {
      last = err;
    }
    if (attempt < 4) await sleep(backoffMs * 2 ** (attempt - 1));
  }
  if (last instanceof Error) throw last;
  return last;
}

async function checkEnvironment(env, backoffMs = 1000) {
  const slug = env.GITHUB_REPOSITORY;
  if (!slug) return ['GITHUB_REPOSITORY is not set: cannot tell which repository to check.'];
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'check-release' };
  if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  const base = `https://api.github.com/repos/${slug}/environments/${ENVIRONMENT}`;
  try {
    const res = await probe(base, headers, backoffMs);
    const body = res.status === 200 ? await res.json() : undefined;
    let policiesBody;
    if (res.status === 200) {
      try {
        const list = await probe(`${base}/deployment-branch-policies`, headers, backoffMs);
        if (list.status === 200) policiesBody = await list.json();
      } catch {
        // left undefined: reported as unreadable, never as fine
      }
    }
    return evaluateEnvironment({ status: res.status, body, slug, policiesBody });
  } catch (err) {
    return [
      `could not reach the GitHub API to check the \`${ENVIRONMENT}\` environment: refusing to assume it ` +
        `exists. ${err.message}`,
    ];
  }
}

async function main(argv, env, backoffMs = 1000) {
  const modes = argv.filter((a) => a === '--environment' || a === '--tree');
  if (modes.length === 0 || modes.length !== argv.length) {
    console.error('usage: node scripts/check-release.cjs (--environment | --tree)');
    return 2;
  }
  const problems = [];
  if (argv.includes('--environment')) problems.push(...(await checkEnvironment(env, backoffMs)));
  if (argv.includes('--tree')) {
    problems.push(
      ...evaluateTree({
        root: resolve(env.CHECK_RELEASE_ROOT ?? join(__dirname, '..')),
        sha: env.GITHUB_SHA,
        defaultBranch: env.DEFAULT_BRANCH,
      }),
    );
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(`::error::${p}`);
    console.error(`check-release: ${problems.length} problem(s), refusing to release`);
    return 1;
  }
  console.log(`check-release: ${argv.join(' ')} ok`);
  return 0;
}

module.exports = {
  ENVIRONMENT,
  TAG_PATTERN,
  checkEnvironment,
  evaluateEnvironment,
  evaluateTree,
  main,
  pendingChangesets,
};

if (require.main === module) {
  main(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`check-release: ${err.stack ?? err}`);
      process.exit(1);
    },
  );
}
