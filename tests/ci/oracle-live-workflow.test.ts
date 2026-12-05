import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ROOT } from '../helpers/workflows';

/**
 * The live CRoaring check's workflow keeps the properties that make it safe to run beside a release: it is read-only,
 * holds no secret, runs on a schedule, on demand and on the release's own tag, gates nothing on a pull request, and
 * runs the one script that does the work.
 *
 * The generic workflow sweeps (action pins, job time limits, Node version policy, Dependabot coverage) already apply to
 * this file because they read every workflow; this adds what only this workflow promises.
 */
const text = readFileSync(join(ROOT, '.github', 'workflows', 'oracle-live.yml'), 'utf8');
const doc = parse(text) as {
  on: {
    schedule?: { cron: string }[];
    workflow_dispatch?: unknown;
    push?: { tags?: string[]; branches?: string[] };
    pull_request?: unknown;
    pull_request_target?: unknown;
  };
  permissions?: Record<string, string>;
  jobs: Record<
    string,
    {
      permissions?: Record<string, string>;
      environment?: unknown;
      'timeout-minutes'?: number;
      steps: { run?: string; uses?: string; env?: Record<string, string> }[];
    }
  >;
};
const release = parse(readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8')) as {
  on: { push: { tags: string[] } };
};

describe('the live CRoaring check workflow', () => {
  it('runs weekly, on demand and on the tag the release workflow publishes from', () => {
    expect(doc.on.schedule).toHaveLength(1);
    // Weekly: day-of-week is the fifth field and the day-of-month and month are wildcards.
    const fields = (doc.on.schedule?.[0]?.cron ?? '').split(' ');
    expect(fields).toHaveLength(5);
    expect(fields.slice(2, 4)).toEqual(['*', '*']);
    expect(fields[4]).toMatch(/^[0-6]$/);
    expect('workflow_dispatch' in doc.on).toBe(true);
    expect(doc.on.push?.tags).toEqual(release.on.push.tags);
    expect(doc.on.push?.branches).toBeUndefined();
  });

  it('gates nothing on a pull request', () => {
    expect(doc.on.pull_request).toBeUndefined();
    expect(doc.on.pull_request_target).toBeUndefined();
  });

  it('is read-only: contents read at the top, no job widens it, no id-token, no environment', () => {
    expect(doc.permissions).toEqual({ contents: 'read' });
    for (const [name, job] of Object.entries(doc.jobs)) {
      expect(job.permissions, `${name} sets its own permissions`).toBeUndefined();
      expect(job.environment, `${name} runs in an environment`).toBeUndefined();
    }
    expect(text).not.toMatch(/id-token/);
  });

  it('holds no secret and passes none to a step', () => {
    expect(text).not.toMatch(/\bsecrets\./);
    expect(text).not.toMatch(/\bGITHUB_TOKEN\b/);
  });

  it('writes no cache: the workflow refuses cache writes and no step saves one', () => {
    expect(text).toMatch(/^cache-mode: read$/m);
    expect(text).not.toMatch(/actions\/cache(\/save)?@/);
    expect(text).not.toMatch(/upload-artifact/);
  });

  it('has a time limit, installs without running install scripts, and runs the live check', () => {
    const jobs = Object.values(doc.jobs);
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job?.['timeout-minutes']).toBeGreaterThan(0);
    const runs = (job?.steps ?? []).map((s) => s.run ?? '');
    expect(runs).toContain('pnpm install --frozen-lockfile --ignore-scripts');
    const line = runs.find((r) => /^node scripts\/oracle\/live-check\.cjs\b/.test(r));
    expect(line).toBeDefined();
    // Every check runs, at the size the README states: no switch turns one off.
    expect(line).not.toMatch(/--no-/);
    expect(line).toContain('--cases 1000 --budget-seconds 600');
  });

  it('never changes what publishes: it is not part of the release workflow', () => {
    const releaseText = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    expect(releaseText).not.toContain('oracle-live');
    expect(releaseText).not.toContain('live-check');
  });
});
