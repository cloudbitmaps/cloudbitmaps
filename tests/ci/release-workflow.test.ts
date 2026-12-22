import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { parse } from 'yaml';

// Guards the SHAPE of the release workflow, which is a safety property and not a style preference.
//
// The shape can break with every other check green. `NPM_CONFIG_PROVENANCE: true` appears TWICE in the file,
// once under the dry-run step and once under the real one, so an edit anchored on it can land a job
// (`github-release`, say) BETWEEN the two publish steps, and YAML then re-parents `Publish (real)` into it.
//
// Nothing else catches it. The file still parses, the job names are still right, and a shallow check that
// lists job names and permissions passes. The failure appears only on a real tag: `github-release` has no
// pnpm, so a publish step inside it dies with `pnpm: command not found` — after the release object has been
// created for a version that never reaches npm. Exactly the state `needs: publish` exists to prevent,
// defeated by the step living in the wrong job.
//
// So the assertions below are about job MEMBERSHIP and PERMISSIONS, not the presence of strings.
//
// The workflow is split into jobs on purpose: `verify` runs every dependency's code and holds no publish identity;
// `pack` and `leak-scan` run no dependency code (`leak-scan` alone holds the leak-scan secret); `publish` holds
// `id-token: write` and runs nothing from the repo; `read-back` asks the registry what landed. Most of what is
// asserted below is one side of one of those splits.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

interface Step {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  id?: string;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
  shell?: string;
}
interface Job {
  needs?: string | string[];
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  environment?: string;
  'runs-on'?: string;
  'timeout-minutes'?: number;
  defaults?: unknown;
  steps: Step[];
}

const wf = parse(readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')) as {
  env?: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  defaults?: unknown;
  jobs: Record<string, Job>;
};

/** Fetch a job by name, failing loudly if it vanished — a missing job is itself a regression. */
function job(name: string): Job {
  const j = wf.jobs[name];
  if (!j) throw new Error(`release.yml has no "${name}" job`);
  return j;
}
/** Permissions as GitHub actually resolves them: job-level block wins, else the workflow-level one. */
function effectivePermissions(name: string): Record<string, string> {
  return job(name).permissions ?? wf.permissions ?? {};
}
const stepNames = (j: Job) => j.steps.map((s) => s.name ?? s.uses ?? s.run ?? '');
const hasStep = (j: Job, name: string) => stepNames(j).some((n) => n === name);
/** The index of the step with this name in a job, failing loudly when it is missing. */
function at(jobName: string, stepName: string): number {
  const i = stepNames(job(jobName)).indexOf(stepName);
  expect(i, `"${stepName}" is missing from the ${jobName} job`).toBeGreaterThan(-1);
  return i;
}
/** The steps of every job, each with the name of its job. */
const everyStep = () =>
  Object.entries(wf.jobs).flatMap(([name, j]) => j.steps.map((s) => ({ job: name, step: s })));
/** A step of the pipeline's jobs, by name (a name is unique across the file). */
function stepOf(stepName: string): Step {
  const found = everyStep().filter((e) => e.step.name === stepName);
  if (found.length !== 1) throw new Error(`${found.length} steps are named "${stepName}"`);
  return (found[0] as { step: Step }).step;
}
/**
 * The command that runs a step's script the way Actions does. With no `shell:` on the step and no `defaults` in the
 * file, Actions runs `bash -e {0}`: no `pipefail`. A file that starts naming a shell fails here, so the harness is
 * read again rather than quietly running the steps in another shell than the real one.
 */
function shellArgv(step: Step): string[] {
  const hasDefaults = wf.defaults !== undefined || Object.values(wf.jobs).some((j) => j.defaults);
  if (step.shell !== undefined || hasDefaults) {
    throw new Error(
      `release.yml names a shell (step "${step.name}", or a defaults block): teach shellArgv its flags`,
    );
  }
  return ['bash', '-e', '-c', step.run ?? ''];
}
/** True when this machine has GNU `sha256sum` (Linux, as the runner has); macOS has `shasum` only. */
const HAS_SHA256SUM = spawnSync('sh', ['-c', 'command -v sha256sum']).status === 0;
/** A folder to put first on PATH: a `sha256sum` over `shasum` where the real one is absent, else nothing. */
function sumsShimBin(keep: string[]): string {
  const bin = mkdtempSync(join(tmpdir(), 'cbm-wf-bin-'));
  keep.push(bin);
  if (!HAS_SHA256SUM) {
    writeFileSync(
      join(bin, 'sha256sum'),
      '#!/bin/sh\nargs=""\nfor a in "$@"; do [ "$a" = "--" ] || args="$args $a"; done\nexec shasum -a 256 $args\n',
    );
    chmodSync(join(bin, 'sha256sum'), 0o755);
  }
  return bin;
}
/** Run a step's script in the shell Actions uses, with this PATH prefix and these variables. */
function runShell(
  step: Step,
  opts: { bin: string; env: Record<string, string>; cwd?: string },
): { status: number | null; out: string } {
  const [cmd, ...args] = shellArgv(step);
  const r = spawnSync(cmd as string, args, {
    encoding: 'utf8',
    cwd: opts.cwd,
    env: {
      PATH: [opts.bin, process.env.PATH ?? ''].filter((d) => d !== '').join(':'),
      ...opts.env,
    },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const sha256Hex = (bytes: string | Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');
/** Make a `.tgz` the way `pnpm pack` lays one out (everything under `package/`); returns its path. */
function makeTarball(
  into: string,
  file: string,
  manifest: Record<string, unknown>,
  files: Record<string, { body: string; mode: number }> = {},
): string {
  const stage = mkdtempSync(join(tmpdir(), 'cbm-wf-stage-'));
  try {
    mkdirSync(join(stage, 'package'));
    writeFileSync(join(stage, 'package', 'package.json'), JSON.stringify(manifest));
    for (const [rel, { body, mode }] of Object.entries(files)) {
      mkdirSync(dirname(join(stage, 'package', rel)), { recursive: true });
      writeFileSync(join(stage, 'package', rel), body);
      chmodSync(join(stage, 'package', rel), mode);
    }
    const out = join(into, file);
    const r = spawnSync('tar', ['-czf', out, '-C', stage, 'package']);
    if (r.status !== 0) throw new Error(`tar failed: ${String(r.stderr)}`);
    return out;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
const verifyPublished = createRequire(import.meta.url)(
  join(ROOT, 'scripts', 'verify-published.cjs'),
) as { REGISTRY_WAIT_MS: number };
const NPM_EXACT = 'Install the exact npm for Trusted Publishing';

describe('release workflow shape', () => {
  it('has exactly the seven jobs, in the order release-gate, verify, pack, leak-scan, publish, read-back, github-release', () => {
    expect(Object.keys(wf.jobs).sort()).toEqual([
      'github-release',
      'leak-scan',
      'pack',
      'publish',
      'read-back',
      'release-gate',
      'verify',
    ]);
    expect([job('publish').needs].flat().sort()).toEqual(['leak-scan', 'pack', 'release-gate']);
    expect(job('github-release').needs).toEqual(['publish', 'read-back']);
    expect(job('read-back').needs).toBe('publish');
    expect([job('leak-scan').needs].flat().sort()).toEqual(['pack', 'release-gate']);
    expect([job('pack').needs].flat().sort()).toEqual(['release-gate', 'verify']);
    expect(job('verify').needs).toBe('release-gate');
    expect(job('release-gate').needs).toBeUndefined();
  });

  it('publishes ONLY from the publish job', () => {
    // The shape described at the top: `Publish (real)` re-parented into github-release.
    expect(hasStep(job('publish'), 'Publish (real)')).toBe(true);
    expect(hasStep(job('publish'), 'Publish (dry-run)')).toBe(true);
    expect(hasStep(job('github-release'), 'Publish (real)')).toBe(false);

    const publishesElsewhere = Object.entries(wf.jobs)
      .filter(([name]) => name !== 'publish')
      .flatMap(([name, job]) => job.steps.map((s) => [name, s.run ?? ''] as const))
      .filter(([, run]) => /\b(pnpm|npm|yarn|npx)\b[\s\S]*\bpublish\b/.test(run));
    expect(publishesElsewhere).toEqual([]);
  });

  it('keeps contents:write off the job that publishes — EFFECTIVE, not just job-level', () => {
    // Read at the job level alone, `job('publish').permissions?.contents` is `undefined`, because the publish
    // job declares no job-level block — so `.not.toBe('write')` passes without inspecting anything, and a
    // `contents: write` added at the WORKFLOW level, which the publish job inherits, leaves it green: the
    // exact opposite of its purpose. Permissions resolve job-level first, falling back to workflow-level, so
    // the assertion must too.
    for (const name of Object.keys(wf.jobs)) {
      if (name === 'github-release') expect(effectivePermissions(name).contents).toBe('write');
      else expect(effectivePermissions(name).contents, `${name} must not write`).not.toBe('write');
    }
    // The publish job's whole justification is that it holds the OIDC token and nothing else.
    expect(effectivePermissions('publish')['id-token']).toBe('write');
  });

  it('grants id-token: write to the publish job alone, and not at the top level', () => {
    // The point of the split. A top-level `id-token: write` is inherited by every job without a block of its
    // own, so the job that installs and runs every dependency would be able to mint the token again; and a
    // job-level block on `verify` or `github-release` would do the same. Read EFFECTIVE permissions, as above.
    expect(wf.permissions?.['id-token']).toBeUndefined();
    expect(wf.permissions).toEqual({ contents: 'read' });
    for (const name of Object.keys(wf.jobs)) {
      const grants = effectivePermissions(name)['id-token'];
      if (name === 'publish') expect(grants).toBe('write');
      else expect(grants, `${name} must not hold id-token`).toBeUndefined();
    }
    for (const name of ['verify', 'pack', 'leak-scan', 'read-back']) {
      expect(job(name).permissions, name).toEqual({ contents: 'read' });
    }
    expect(job('publish').permissions).toEqual({ 'id-token': 'write', contents: 'read' });
  });

  it('keeps the job that holds the publish identity free of dependency code', () => {
    // `publish` holds `id-token: write`, so anything it runs can publish as this repo. Nothing from the repo's
    // dependency tree may run there: no checkout (so no repo scripts or lockfile), no package manager, no
    // script from the repo, no cache restore. It may run the runner's tools, pinned actions, the one exact npm
    // and inline shell, and `node` only on a script given on its own standard input. Known limit: an action it
    // `uses` is trusted code by SHA, and the allow-list below is what a new one has to be added to.
    const steps = job('publish').steps;
    const allowedUses = ['actions/download-artifact', 'actions/setup-node'];
    for (const s of steps) {
      if (s.uses !== undefined) {
        expect(
          allowedUses.some((a) => s.uses?.startsWith(`${a}@`)),
          `publish uses ${s.uses}`,
        ).toBe(true);
        expect(s.with?.cache, `${s.uses} restores a cache in the publish job`).toBeUndefined();
        expect(s.with?.['package-manager-cache']).not.toBe(true);
      }
      const run = s.run ?? '';
      expect(run, `"${s.name}" runs a package manager`).not.toMatch(
        /(^|[\s;&|(])(pnpm|yarn|npx|corepack|bun)(\s|$)/,
      );
      expect(run, `"${s.name}" runs a repo script`).not.toMatch(/(^|[\s;&|(])\.{0,2}\/?scripts\//);
      expect(run, `"${s.name}" runs a repo file`).not.toMatch(/(^|\s)(\.\/|\.\.\/)\S/);
      // `node` only reading its program from stdin (`node - <<'EOF'`), never a file.
      for (const m of run.matchAll(/(^|[\s;&|(])node(\s+\S+)?/g)) {
        expect(m[2]?.trim(), `"${s.name}" runs node on something other than stdin`).toBe('-');
      }
      // The only `npm` that installs anything is the exact-version step.
      for (const line of run
        .split('\n')
        .filter((l) => /\bnpm\s+(i|install|ci|add|exec|run)\b/.test(l))) {
        expect(s.name, `"${line.trim()}"`).toBe(NPM_EXACT);
      }
    }
  });

  it('pins every action to a full commit SHA', () => {
    const uses = Object.values(wf.jobs).flatMap((j) => j.steps.map((s) => s.uses ?? ''));
    expect(uses.filter((u) => u !== '').length).toBeGreaterThan(4);
    for (const u of uses.filter((x) => x !== '')) {
      expect(u, `${u} is not pinned to a 40-hex commit`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    }
  });

  it('keeps the human approval gate wired to the publish job', () => {
    // `environment: release` is the single line that makes a publish require a reviewer, and RELEASING.md
    // says of that approval that "nothing reaches npm before it". Deleting it fails SILENTLY: every other
    // test stays green, CI is green, and the next tag publishes with no prompt — and a run that never
    // pauses is indistinguishable from one whose reviewer approved quickly. Worse than a red job.
    expect(job('publish').environment).toBe('release');
  });

  it('publishes only from a GitHub-hosted runner, because provenance needs its OIDC identity', () => {
    // A self-hosted runner has no OIDC identity to attest to, so the publish would succeed and silently
    // lose the attestation — RELEASING.md lists exactly this as a symptom.
    expect(job('publish')['runs-on']).toBe('ubuntu-latest');
  });

  it('every job that runs pnpm also installs pnpm', () => {
    // The failure mode described at the top: a job holding a pnpm step without pnpm/action-setup.
    for (const [name, job] of Object.entries(wf.jobs)) {
      const usesPnpm = job.steps.some((s) => /(^|\s)pnpm\s/.test(s.run ?? ''));
      if (!usesPnpm) continue;
      const setsUpPnpm = job.steps.some((s) => (s.uses ?? '').startsWith('pnpm/action-setup'));
      expect(setsUpPnpm, `job "${name}" runs pnpm without pnpm/action-setup`).toBe(true);
    }
  });

  it('gates the real publish on a tag push or an explicit non-dry-run dispatch', () => {
    const real = job('publish').steps.find((s) => s.name === 'Publish (real)');
    expect(real?.run).toMatch(/--provenance/);
    // Guards that a dispatch cannot publish while dryRun is still true.
    expect(String((real as unknown as { if: string }).if)).toContain("github.event_name == 'push'");
    expect(String((real as unknown as { if: string }).if)).toContain('!inputs.dryRun');
  });

  it('keeps the tag/version and still-private guards ahead of publishing', () => {
    // Both guards are in `verify`, which `pack` needs, and `publish` needs `pack`: a failed guard stops the run
    // before the reviewer is asked, and before the publish job exists.
    expect([job('publish').needs].flat().sort()).toEqual(['leak-scan', 'pack', 'release-gate']);
    expect([job('pack').needs].flat()).toContain('verify');
    at('verify', 'Verify tag matches every package version');
    at('verify', 'Refuse to "publish" a still-private package');
    at('publish', 'Publish (real)');
    const names = stepNames(job('verify'));
    const iUpload = names.findIndex((n) => n.startsWith('actions/upload-artifact'));
    expect(names.indexOf('Verify tag matches every package version')).toBeLessThan(iUpload);
    expect(names.indexOf('Refuse to "publish" a still-private package')).toBeLessThan(iUpload);
  });

  it('runs no native-binary checksum step: the install holds no native binary', () => {
    const runs = job('verify').steps.map((s) => s.run ?? '');
    expect(
      runs.findIndex((r) => /^pnpm install\b/.test(r)),
      'the install step is missing',
    ).toBeGreaterThan(-1);
    expect(runs.filter((r) => r.includes('verify-roaring-prebuilt'))).toEqual([]);
  });

  it('runs EVERY recoverable precondition before the irreversible step', () => {
    // The ordering rule this file exists to defend, stated once for all of them: an npm publish cannot be
    // undone outside a 72-hour window, so anything that can still be FIXED has to fail first. The
    // release-notes check is the most instructive — the notes are extracted in `github-release`, which by
    // construction runs after the publish, so without a precondition here a missing CHANGELOG section is only
    // ever discovered once nothing can be done about it. That is the shape described at the top, a GitHub
    // Release for a version that never published, pointing the other way.
    // In `verify`, ahead of the step that uploads what `publish` will publish: so a failure of any of them
    // happens before the approval prompt and before the publish job exists.
    const verifyNames = stepNames(job('verify'));
    const iUpload = verifyNames.findIndex((n) => n.startsWith('actions/upload-artifact'));
    expect(iUpload, 'verify does not upload the built output').toBeGreaterThan(-1);
    for (const precondition of [
      'Require release notes to exist before publishing',
      'Verify the tagged commit is on the default branch and no changeset is pending',
      'node scripts/audit.cjs',
      'Verify tag matches every package version',
      'Refuse to "publish" a still-private package',
    ]) {
      const i = verifyNames.indexOf(precondition);
      expect(i, `"${precondition}" is missing from the verify job`).toBeGreaterThan(-1);
      expect(i, `"${precondition}" must run before the upload`).toBeLessThan(iUpload);
    }
    // The tarball scan is its own job, which `publish` needs: it too runs before the approval.
    expect(stepNames(job('leak-scan'))).toContain('Leak-scan the packed tarballs');
    expect([job('publish').needs].flat()).toContain('leak-scan');
    // In `publish`, ahead of the first publish: the registry probes and the checks of what was downloaded.
    const names = stepNames(job('publish'));
    const firstPublish = Math.min(
      names.indexOf('Publish (dry-run)'),
      names.indexOf('Publish (real)'),
    );
    for (const precondition of [
      'Check the checksums file is the one pack recorded',
      'Check the tarball checksums',
      'Check the tarball set and work out the publish order',
      'Refuse to publish an unbootstrapped name or a version already on the registry',
    ]) {
      const i = names.indexOf(precondition);
      expect(i, `"${precondition}" is missing from the publish job`).toBeGreaterThan(-1);
      expect(i, `"${precondition}" must run before the first publish`).toBeLessThan(firstPublish);
    }
  });

  it('probes the registry before publishing, for both partial-release shapes', () => {
    // Both failures produce a PARTIAL release of a lockstep family, and neither shows up in the log: a name
    // with no Trusted Publisher cannot be published by this tokenless workflow at all (it would publish the
    // packages that DO exist, then fail), and a version already on the registry is rejected by npm part-way
    // through the family, after the packages before it have gone out. Both are read-only probes,
    // so they belong ahead of the irreversible step rather than in a runbook.
    const step = job('publish').steps.find(
      (s) =>
        s.name === 'Refuse to publish an unbootstrapped name or a version already on the registry',
    );
    expect(step, 'the registry precondition is missing').toBeDefined();
    // Two different checks; asserting only one would let the other be deleted silently.
    expect(step?.run).toMatch(/npm view "\$NAME" version/);
    expect(step?.run).toMatch(/npm view "\$NAME@\$VER" version/);
    // It must cover the dispatch path too — that is the one the tag guard is documented as skipping.
    const cond = String((step as unknown as { if?: string }).if ?? '');
    expect(cond).toContain("github.event_name == 'push'");
    expect(cond).toContain('!inputs.dryRun');
  });

  it('audits dependencies on the release commit, not just on a green main', () => {
    // The audit is the ONE gate whose verdict changes with no commit: an advisory published after main went
    // green makes this exact tree newly-vulnerable. Re-running lint/test/build on the release commit while
    // trusting a days-old audit would leave precisely that hole open.
    expect(job('verify').steps.some((s) => (s.run ?? '').includes('scripts/audit.cjs'))).toBe(true);
  });

  it('checks out the whole history, because the suite it runs reads the history of a file', () => {
    // `calibration-reports` proves each committed calibration evidence file was written once and never edited,
    // which reads the file's history out of git, and a shallow checkout carries none. It fails loudly rather
    // than passing vacuously, so this job, which re-runs the complete gate, checks out as `ci.yml` does.
    const checkout = job('verify').steps.find((s) => (s.uses ?? '').includes('actions/checkout'));
    expect(checkout, 'the verify job no longer checks out').toBeDefined();
    expect(
      (checkout as unknown as { with?: { 'fetch-depth'?: number } }).with?.['fetch-depth'],
      'release.yml must check out with fetch-depth: 0 — a shallow clone has no history, and the suite the ' +
        'verify job runs includes a gate that reads it',
    ).toBe(0);
  });

  it('scans the packed tarballs, which is the only artifact the other leak-scan modes cannot see', () => {
    // dist/ is gitignored, so neither the tracked-file nor the history enumeration covers the bytes a consumer
    // actually downloads — and sourcemaps carry every src comment verbatim via sourcesContent.
    const step = stepOf('Leak-scan the packed tarballs');
    expect(step.run).toContain('leak-scan-tarballs');
    // No `if:` — a dry run exists to prove the pipeline, so it must exercise the gates rather than skip them.
    expect((step as unknown as { if?: string }).if).toBeUndefined();
    expect((job('leak-scan') as unknown as { if?: string }).if).toBeUndefined();
    // It scans the files that are uploaded and published, not a second pack of the same sources.
    expect(step.run).toMatch(/--from "\$RUNNER_TEMP\/release-tarballs"/);
    // The job that scans is the one that downloads them, and it checks them against what pack recorded first.
    expect(
      at('leak-scan', 'Check the downloaded tarballs are the ones pack recorded'),
    ).toBeLessThan(at('leak-scan', 'Leak-scan the packed tarballs'));
  });

  it('places the built output, packs once with scripts off, checksums, and only then uploads', () => {
    const iPlace = at('pack', 'Place the built output in each package');
    const iLink = at('pack', 'Link the workspace packages to each other');
    const iPack = at('pack', 'Pack every package to a tarball');
    const iSums = at('pack', 'Record the tarball checksums');
    const iUpload = stepNames(job('pack')).findIndex((n) =>
      n.startsWith('actions/upload-artifact'),
    );
    expect(iPlace).toBeLessThan(iPack);
    expect(iLink).toBeLessThan(iPack);
    expect(stepOf('Link the workspace packages to each other').run).toBe(
      'node scripts/link-workspace-packages.cjs',
    );
    expect(iPack).toBeLessThan(iSums);
    expect(iSums).toBeLessThan(iUpload);
    expect(stepOf('Pack every package to a tarball').run).toMatch(
      /pnpm pack --config\.ignore-scripts=true --pack-destination "\$dest"/,
    );
    expect(stepOf('Record the tarball checksums').run).toContain('SHA256SUMS');
    expect(stepOf('Record the tarball checksums').id).toBe('sums');
    expect(job('pack').outputs?.['sums-sha256']).toBe('${{ steps.sums.outputs.sha256 }}');
    // The approver reads the names and sums on the run's summary page.
    expect(stepOf('Record the tarball checksums').run).toContain('GITHUB_STEP_SUMMARY');
    const upload = job('pack').steps[iUpload];
    expect(upload?.with?.name).toBe('release-tarballs');
    expect(upload?.with?.['if-no-files-found']).toBe('error');
    // A re-run of every job replaces the artifact instead of failing on its name.
    expect(upload?.with?.overwrite).toBe(true);
    expect(Number(upload?.with?.['retention-days'])).toBeGreaterThan(0);
    expect(Number(upload?.with?.['retention-days'])).toBeLessThanOrEqual(14);
    // `verify` hands on the built folders and nothing that is a tarball, a sum or a scan.
    const verifyUpload = job('verify').steps.filter((s) =>
      (s.uses ?? '').startsWith('actions/upload-artifact'),
    );
    expect(verifyUpload).toHaveLength(1);
    expect(verifyUpload[0]?.with?.name).toBe('built-dist');
    expect(verifyUpload[0]?.with?.['if-no-files-found']).toBe('error');
    expect(verifyUpload[0]?.with?.overwrite).toBe(true);
    for (const s of job('verify').steps) {
      expect(`${s.run ?? ''}${s.name ?? ''}`, `verify step "${s.name}"`).not.toMatch(
        /pnpm pack|npm pack|sha256sum|SHA256SUMS|leak-scan/,
      );
    }
    const download = job('publish').steps.find((s) =>
      (s.uses ?? '').startsWith('actions/download-artifact'),
    );
    expect(download?.with?.name).toBe('release-tarballs');
    const placeDownload = job('pack').steps.find((s) =>
      (s.uses ?? '').startsWith('actions/download-artifact'),
    );
    expect(placeDownload?.with?.name).toBe('built-dist');
  });

  it('checks the artifact against its sums before anything else uses it', () => {
    // The checksums are the first thing `publish` does with the files: before the registry probes, the
    // tarball-set check (which opens them), and either publish.
    const names = stepNames(job('publish'));
    const iDownload = names.findIndex((n) => n.startsWith('actions/download-artifact'));
    // After the check that the sums file is the one `pack` hashed (the next test).
    const iSums = at('publish', 'Check the tarball checksums');
    expect(iSums).toBe(iDownload + 2);
    const run = stepOf('Check the tarball checksums').run ?? '';
    expect(run).toMatch(/sha256sum --check --strict SHA256SUMS/);
    // No tarball may sit in the directory without a sum, or it would be published unchecked.
    expect(run).toMatch(/!= "\$present"/);
    for (const later of [
      'Check the tarball set and work out the publish order',
      'Refuse to publish an unbootstrapped name or a version already on the registry',
      'Publish (dry-run)',
      'Publish (real)',
    ]) {
      expect(iSums, `the sums must be checked before "${later}"`).toBeLessThan(
        at('publish', later),
      );
    }
  });

  it('publishes each tarball by file, with provenance, in the order worked out from the tarballs', () => {
    for (const name of ['Publish (dry-run)', 'Publish (real)']) {
      const step = stepOf(name);
      expect(step.run, name).toMatch(
        /npm publish "\$RUNNER_TEMP\/release-tarballs\/\$FILE" --provenance --access public/,
      );
      expect(step.run, name).toContain('publish-order.tsv');
      expect(step.env?.NPM_CONFIG_PROVENANCE, name).toBe(true);
    }
    expect(stepOf('Publish (dry-run)').run).toContain('--dry-run');
    // npm refuses a dry run of a version already on the registry, so the dry run skips such a tarball.
    const dry = stepOf('Publish (dry-run)').run ?? '';
    expect(dry).toMatch(/if npm view "\$NAME@\$VER" version >\/dev\/null 2>&1; then/);
    expect(dry).toContain('already on the registry');
    expect(dry).toMatch(/continue\s+fi\s+npm publish/);
    expect(stepOf('Publish (real)').run).not.toContain('--dry-run');
    // The set check counts against EXPECTED_PACKAGES and writes the order; it must see missing and extra files.
    const set = stepOf('Check the tarball set and work out the publish order').run ?? '';
    expect(set).toContain('EXPECTED_PACKAGES');
    expect(set).toMatch(/files\.length !== expected/);
    expect(set).toContain('writeFileSync');
  });

  it('bounds each job on purpose: short for the ones with no wait, long only on publish, past the registry wait on read-back', () => {
    expect(job('verify')['timeout-minutes']).toBe(60);
    expect(job('pack')['timeout-minutes']).toBe(15);
    expect(job('leak-scan')['timeout-minutes']).toBe(15);
    expect(job('publish')['timeout-minutes']).toBe(360);
    expect(job('verify').environment).toBeUndefined();
    // The read-back waits up to REGISTRY_WAIT_MS for the registry to serve every package, so a job that times
    // out first would report a slow registry as a hung job. It must outlast the wait with room for the checkout.
    const waitMinutes = verifyPublished.REGISTRY_WAIT_MS / 60_000;
    expect(Number(job('read-back')['timeout-minutes'])).toBeGreaterThanOrEqual(waitMinutes + 5);
    expect(Number(job('read-back')['timeout-minutes'])).toBeLessThan(60);
  });

  describe('the npm that publishes is one exact, integrity-pinned tarball', () => {
    const dirs: string[] = [];
    afterAll(() => {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    });
    const step = () => stepOf(NPM_EXACT);
    const envOf = (name: string): string => String(step().env?.[name] ?? '');

    it('names one exact version at or above what Trusted Publishing needs, and its sha512 integrity', () => {
      // A range or a tag makes the npm that runs beside the publish identity whatever shipped that morning.
      // It is a deliberate, reviewed edit of these two values (RELEASING.md says how).
      expect(job('publish').steps).toContain(step());
      const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(envOf('NPM_VERSION'));
      expect(m, `not an exact npm version: ${envOf('NPM_VERSION')}`).not.toBeNull();
      const [major, minor, patch] = [Number(m?.[1]), Number(m?.[2]), Number(m?.[3])];
      const atLeast = major !== 11 ? major > 11 : minor * 1000 + patch >= 5001;
      expect(atLeast, 'below npm 11.5.1, which Trusted Publishing needs').toBe(true);
      expect(envOf('NPM_INTEGRITY')).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
      // And no step of any job installs an npm by a range or a name.
      for (const { step: other } of everyStep()) {
        if (other !== step()) expect(other.run ?? '').not.toMatch(/npm@/);
      }
    });

    it('checks the downloaded file against the pin before it installs anything from it', () => {
      const run = step().run ?? '';
      expect(run).toContain('registry.npmjs.org/npm/-/npm-${NPM_VERSION}.tgz');
      const iCheck = run.indexOf('!= "$NPM_INTEGRITY"');
      const iInstall = run.indexOf('npm install -g');
      expect(iCheck).toBeGreaterThan(-1);
      expect(iInstall).toBeGreaterThan(iCheck);
      expect(run).toMatch(/npm install -g --ignore-scripts "\$file"/);
      expect(run).not.toMatch(/npm install -g npm@/);
    });

    /** Run the step's shell with a fake `curl` that writes `bytes`, and a fake `npm` that records its calls. */
    function runStep(bytes: string, integrity: string, shimVersion?: string) {
      const dir = mkdtempSync(join(tmpdir(), 'cbm-npm-pin-'));
      dirs.push(dir);
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'curl'),
        '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "--output" ]; then out="$2"; fi; shift; done\nprintf %s "$PIN_BYTES" > "$out"\n',
      );
      writeFileSync(
        join(bin, 'npm'),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${SHIM_NPM_VERSION:-$NPM_VERSION}"; exit 0; fi\necho "$@" >> "$NPM_LOG"\n',
      );
      for (const f of ['curl', 'npm']) chmodSync(join(bin, f), 0o755);
      const log = join(dir, 'npm.log');
      writeFileSync(log, '');
      const r = runShell(step(), {
        bin,
        env: {
          RUNNER_TEMP: dir,
          NPM_VERSION: envOf('NPM_VERSION'),
          NPM_INTEGRITY: integrity,
          PIN_BYTES: bytes,
          NPM_LOG: log,
          ...(shimVersion === undefined ? {} : { SHIM_NPM_VERSION: shimVersion }),
        },
      });
      return { status: r.status, out: r.out, installs: readFileSync(log, 'utf8'), dir };
    }
    const sri = (bytes: string) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

    it('installs from the file when it hashes to the pin', () => {
      const r = runStep('the reviewed tarball', sri('the reviewed tarball'));
      expect(r.status, r.out).toBe(0);
      expect(r.installs).toContain(
        `install -g --ignore-scripts ${r.dir}/npm-${envOf('NPM_VERSION')}.tgz`,
      );
    });

    it('fails with the found and the expected version when the installed npm reports another', () => {
      const r = runStep('the reviewed tarball', sri('the reviewed tarball'), '0.0.1');
      expect(r.status).not.toBe(0);
      expect(r.out).toContain(`::error::npm is 0.0.1, not ${envOf('NPM_VERSION')}`);
    });

    it('refuses a tarball that does not hash to the pin, and runs no install', () => {
      const r = runStep('a different tarball', sri('the reviewed tarball'));
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('Refusing to install it.');
      expect(r.installs).toBe('');
    });

    it('refuses an empty pin and an empty download', () => {
      expect(runStep('x', '').status).not.toBe(0);
      expect(runStep('x', '').installs).toBe('');
      expect(runStep('', sri('x')).installs).toBe('');
    });
  });

  it('never cancels a release in flight', () => {
    // Opposite of the CI workflow on purpose. Cancelling a build is free; cancelling a release part-way
    // through leaves npm holding a half-published family that cannot be unpublished.
    expect(wf.concurrency?.['cancel-in-progress']).toBe(false);
    expect(wf.concurrency?.group).toBeTruthy();
  });

  it('guards the packages/* glob against matching nothing', () => {
    // An unmatched glob expands to the LITERAL string in bash, so the loop would run once on a path that does
    // not exist rather than zero times — a rename of packages/ would turn both guards into theatre.
    for (const name of [
      'Verify tag matches every package version',
      'Refuse to "publish" a still-private package',
      'Stage the built output of every package',
      'Place the built output in each package',
      'Pack every package to a tarball',
    ]) {
      const run = stepOf(name).run ?? '';
      expect(run, `${name} must set nullglob`).toContain('shopt -s nullglob');
      expect(run, `${name} must assert the match count`).toMatch(/\$\{#pkgs\[@\]\}/);
      // The COMPARISON specifically, not just a mention: the error message also interpolates the variable,
      // so a `toContain` over the whole block stays green when the `-lt` compares against a literal.
      expect(run, `${name} must compare the count against EXPECTED_PACKAGES`).toMatch(
        /-lt\s+"\$EXPECTED_PACKAGES"/,
      );
    }
  });

  describe('a real publish runs only from a version tag', () => {
    type Ctx = { event: 'push' | 'workflow_dispatch'; ref: string; dryRun: boolean };
    const tagPush: Ctx = { event: 'push', ref: 'refs/tags/v1.2.3', dryRun: false };
    const tagDispatchReal: Ctx = {
      event: 'workflow_dispatch',
      ref: 'refs/tags/v1.2.3',
      dryRun: false,
    };
    const tagDispatchDry: Ctx = {
      event: 'workflow_dispatch',
      ref: 'refs/tags/v1.2.3',
      dryRun: true,
    };
    const branchDispatchReal: Ctx = {
      event: 'workflow_dispatch',
      ref: 'refs/heads/main',
      dryRun: false,
    };
    const branchDispatchDry: Ctx = {
      event: 'workflow_dispatch',
      ref: 'refs/heads/main',
      dryRun: true,
    };
    // A tag that is not a version tag: loosening a condition from `refs/tags/v` to any tag must go red.
    const nonVersionTagContexts: Ctx[] = ['refs/tags/foo', 'refs/tags/release-1'].map((ref) => ({
      event: 'workflow_dispatch',
      ref,
      dryRun: false,
    }));
    const badRefContexts = [branchDispatchReal, ...nonVersionTagContexts];
    const allContexts = [
      tagPush,
      tagDispatchReal,
      tagDispatchDry,
      branchDispatchDry,
      ...badRefContexts,
    ];
    /** Evaluate a step's `if:` for one trigger. The grammar is the small one this workflow uses; anything else throws. */
    function runs(step: Step, ctx: Ctx): boolean {
      if (step.if === undefined) return true;
      const expr = String(step.if);
      const js = expr.replace(
        /startsWith\(\s*github\.ref\s*,\s*('[^']*')\s*\)/g,
        'ref.startsWith($1)',
      );
      const rest = js
        .replace(/ref\.startsWith\('[^']*'\)/g, '')
        .replace(/github\.event_name|inputs\.dryRun|'[^']*'|==|&&|\|\||!|[()\s]/g, '');
      if (rest !== '') throw new Error(`unsupported if expression: ${expr}`);
      const fn = new Function(
        'ref',
        'github',
        'inputs',
        `return Boolean(${js.replace(/github\.ref/g, 'ref')});`,
      ) as (ref: string, github: object, inputs: object) => boolean;
      return fn(ctx.ref, { event_name: ctx.event }, { dryRun: ctx.dryRun });
    }
    const named = (n: string): Step => stepOf(n);
    const allSteps = () => everyStep().map((e) => e.step);

    it('runs every publish-capable step only on a tag ref', () => {
      // A step is publish-capable when it publishes for real (a `publish` command of pnpm, npm, yarn or npx,
      // on one line or several, or an action named for publishing, without --dry-run) or is one of the guards
      // that exist only for a real publish. The job holds `id-token: write`, so these are the steps that can
      // use it to publish. Known limit: a publish done through a script or an action not named for it is not
      // found by this detector.
      const capable = allSteps().filter(
        (s) =>
          ((/\b(pnpm|npm|yarn|npx)\b[\s\S]*\bpublish\b/.test(s.run ?? '') ||
            /publish/i.test(s.uses ?? '')) &&
            !/--dry-run/.test(s.run ?? '')) ||
          s.name === 'Refuse to "publish" a still-private package' ||
          s.name ===
            'Refuse to publish an unbootstrapped name or a version already on the registry',
      );
      expect(capable.map((s) => s.name)).toContain('Publish (real)');
      for (const step of capable) {
        for (const ctx of allContexts) {
          if (!ctx.ref.startsWith('refs/tags/v')) {
            // Covers a branch and a tag that is not a version tag.
            expect(
              runs(step, ctx),
              `"${step.name}" must not run on ${ctx.ref} (${ctx.event})`,
            ).toBe(false);
          }
        }
      }
    });

    it('publishes for real on a tag push or a tag dispatch with dryRun=false, never on a dry run', () => {
      const real = named('Publish (real)');
      expect(runs(real, tagPush)).toBe(true);
      expect(runs(real, tagDispatchReal)).toBe(true);
      expect(runs(real, tagDispatchDry)).toBe(false);
      expect(runs(real, branchDispatchDry)).toBe(false);
      for (const ctx of badRefContexts) expect(runs(real, ctx), ctx.ref).toBe(false);
    });

    it('runs the tag/version check on every tag ref, including a dispatch with dryRun=false', () => {
      const check = named('Verify tag matches every package version');
      for (const ctx of [tagPush, tagDispatchReal, tagDispatchDry])
        expect(runs(check, ctx)).toBe(true);
      for (const ctx of [branchDispatchDry, ...badRefContexts])
        expect(runs(check, ctx)).toBe(false);
    });

    it('checks the release notes on every version tag ref and on no other ref', () => {
      const notes = named('Require release notes to exist before publishing');
      for (const ctx of [tagPush, tagDispatchReal, tagDispatchDry])
        expect(runs(notes, ctx)).toBe(true);
      for (const ctx of [branchDispatchDry, ...badRefContexts])
        expect(runs(notes, ctx)).toBe(false);
    });

    it('fails a dispatch with dryRun=false off a version tag before checkout, install and build', () => {
      const steps = job('verify').steps;
      const failing = steps.findIndex(
        (s) =>
          /\bexit 1\b/.test(s.run ?? '') &&
          badRefContexts.every((c) => runs(s, c)) &&
          !allContexts.filter((c) => !badRefContexts.includes(c)).some((c) => runs(s, c)),
      );
      expect(failing, 'no step fails a dispatch with dryRun=false off a tag').toBeGreaterThan(-1);
      // It must really stop the run: a failing step that may continue lets the later steps start.
      expect(
        (steps[failing] as unknown as { 'continue-on-error'?: unknown })['continue-on-error'],
      ).toBeUndefined();
      const firstWork = steps.findIndex((s) => s.uses !== undefined || /^pnpm /.test(s.run ?? ''));
      expect(failing).toBeLessThan(firstWork);
    });

    it('still dry-runs from a branch, with the guard quiet', () => {
      const dry = named('Publish (dry-run)');
      expect(runs(dry, branchDispatchDry)).toBe(true);
      expect(runs(dry, tagDispatchDry)).toBe(true);
      expect(runs(dry, branchDispatchReal)).toBe(false);
      expect(runs(dry, tagPush)).toBe(false);
      // Nothing that is gated and fails a run starts on a dry run from a branch.
      for (const s of allSteps().filter(
        (x) => /\bexit 1\b/.test(x.run ?? '') && x.if !== undefined,
      )) {
        expect(
          runs(s, branchDispatchDry),
          `"${s.name}" must not run on a dry run from a branch`,
        ).toBe(false);
      }
    });

    it('reads the release back after a real publish, on a tag push or a tag dispatch with dryRun=false', () => {
      const readBack = { if: (job('read-back') as unknown as { if: string }).if } as Step;
      const real = named('Publish (real)');
      for (const ctx of allContexts)
        expect(runs(readBack, ctx), `${ctx.ref} ${ctx.event}`).toBe(runs(real, ctx));
      expect(runs(readBack, tagPush)).toBe(true);
      expect(runs(readBack, tagDispatchReal)).toBe(true);
      expect(runs(readBack, tagDispatchDry)).toBe(false);
      for (const ctx of badRefContexts) expect(runs(readBack, ctx), ctx.ref).toBe(false);
    });

    it('creates the GitHub Release only after the read-back, on a tag push', () => {
      expect([job('github-release').needs].flat()).toContain('read-back');
      const release = { if: (job('github-release') as unknown as { if: string }).if } as Step;
      expect(runs(release, tagPush)).toBe(true);
      for (const ctx of [tagDispatchReal, tagDispatchDry, branchDispatchDry, ...badRefContexts])
        expect(runs(release, ctx), `${ctx.ref} ${ctx.event}`).toBe(false);
    });

    it('passes no event text into a run script', () => {
      for (const s of Object.values(wf.jobs).flatMap((j) => j.steps)) {
        expect(s.run ?? '').not.toMatch(/\$\{\{\s*github\.event\./);
      }
    });
  });

  it('expects as many package manifests as the workspace actually has', () => {
    // A hardcoded count goes stale when a package is added: a count of `2` in a six-package workspace passes
    // a tag that ships core and roaring and silently leaves the driver packages and the tools behind — a PARTIAL
    // publish of a family that releases in lockstep, which is the one npm state that cannot be undone. The
    // number is a policy claim about the workspace, and nothing in the workflow can see the workspace, so the
    // comparison has to happen here.
    const packages = readdirSync(join(ROOT, 'packages'), { withFileTypes: true }).filter(
      (e) => e.isDirectory() && existsSync(join(ROOT, 'packages', e.name, 'package.json')),
    );
    expect(packages.length).toBeGreaterThan(1);
    expect(Number(wf.env?.EXPECTED_PACKAGES)).toBe(packages.length);
  });
  describe('the sums file is tied to what pack recorded', () => {
    // The steps run in the shell Actions uses, with the real `sha256sum` where the machine has one (Linux, as the
    // runner does). Only a machine without it (macOS) gets a one-line shim over `shasum`.
    const dirs: string[] = [];
    afterAll(() => {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    });
    function runStep(stepName: string, temp: string, env: Record<string, string>) {
      return runShell(stepOf(stepName), {
        bin: sumsShimBin(dirs),
        env: { RUNNER_TEMP: temp, ...env },
      });
    }
    function artifact(): string {
      const temp = mkdtempSync(join(tmpdir(), 'cbm-wf-temp-'));
      dirs.push(temp);
      const dir = join(temp, 'release-tarballs');
      mkdirSync(dir);
      writeFileSync(join(dir, 'a-1.0.0.tgz'), 'tarball a');
      writeFileSync(join(dir, 'b-1.0.0.tgz'), 'tarball b');
      return temp;
    }
    /** Run the `pack` step that records the sums; returns the output it wrote and the temp folder. */
    function record(): { temp: string; hash: string } {
      const temp = artifact();
      const output = join(temp, 'github-output');
      writeFileSync(output, '');
      const r = runStep('Record the tarball checksums', temp, {
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(temp, 'summary'),
      });
      expect(r.status, r.out).toBe(0);
      const m = /^sha256=([0-9a-f]{64})$/m.exec(readFileSync(output, 'utf8'));
      expect(m, 'the step wrote no sha256 output').not.toBeNull();
      return { temp, hash: (m as RegExpExecArray)[1] as string };
    }
    const check = (temp: string, expected: string) =>
      runStep('Check the checksums file is the one pack recorded', temp, {
        EXPECTED_SUMS_SHA256: expected,
      });

    it('exposes the sums file hash as a pack job output, set by the step that writes the sums', () => {
      expect(job('pack').outputs?.['sums-sha256']).toBe('${{ steps.sums.outputs.sha256 }}');
      expect(job('verify').outputs?.['sums-sha256']).toBeUndefined();
      expect(stepOf('Record the tarball checksums').id).toBe('sums');
    });

    it('hands the hash of the file as written, and publish accepts exactly that file', () => {
      const { temp, hash } = record();
      const r = check(temp, hash);
      expect(r.status, r.out).toBe(0);
    });

    it('refuses a sums file that changed after pack hashed it, even when its tarballs still match', () => {
      const { temp, hash } = record();
      const sums = join(temp, 'release-tarballs', 'SHA256SUMS');
      // A replaced artifact: new tarball, and a sums file rewritten to match it.
      writeFileSync(join(temp, 'release-tarballs', 'a-1.0.0.tgz'), 'tarball a, replaced');
      const r0 = runStep('Record the tarball checksums', temp, {
        GITHUB_OUTPUT: join(temp, 'second-output'),
        GITHUB_STEP_SUMMARY: join(temp, 'summary'),
      });
      expect(r0.status, r0.out).toBe(0);
      expect(readFileSync(sums, 'utf8')).toContain('a-1.0.0.tgz');
      const r = check(temp, hash);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('is not the one pack built');
    });

    it.each(['', 'not-a-hash', 'ABCDEF'.repeat(11).slice(0, 64), 'a'.repeat(63)])(
      'refuses an empty or malformed expected hash (%j)',
      (expected) => {
        const { temp } = record();
        const r = check(temp, expected);
        expect(r.status).not.toBe(0);
        expect(r.out).toContain('did not hand over a SHA-256');
      },
    );

    describe('the leak-scan job reads the same files, so it holds them to the same sums', () => {
      const SCAN_CHECK = 'Check the downloaded tarballs are the ones pack recorded';
      const scanCheck = (temp: string, expected: string) =>
        runStep(SCAN_CHECK, temp, { EXPECTED_SUMS_SHA256: expected });

      it('reads the hash pack handed over, as a job output', () => {
        expect(stepOf(SCAN_CHECK).env?.EXPECTED_SUMS_SHA256).toBe(
          '${{ needs.pack.outputs.sums-sha256 }}',
        );
      });

      it('accepts exactly the files pack summed', () => {
        const { temp, hash } = record();
        const r = scanCheck(temp, hash);
        expect(r.status, r.out).toBe(0);
      });

      it.each(['', 'not-a-hash', 'a'.repeat(63)])(
        'refuses an empty or malformed hash (%j)',
        (bad) => {
          const { temp } = record();
          const r = scanCheck(temp, bad);
          expect(r.status).not.toBe(0);
          expect(r.out).toContain('did not hand over a SHA-256');
        },
      );

      it('refuses a sums file rewritten to match a replaced tarball', () => {
        const { temp, hash } = record();
        writeFileSync(join(temp, 'release-tarballs', 'a-1.0.0.tgz'), 'tarball a, replaced');
        runStep('Record the tarball checksums', temp, {
          GITHUB_OUTPUT: join(temp, 'second-output'),
          GITHUB_STEP_SUMMARY: join(temp, 'summary'),
        });
        const r = scanCheck(temp, hash);
        expect(r.status).not.toBe(0);
        expect(r.out).toContain('is not the one pack built');
      });

      it('refuses a tarball that changed under an unchanged sums file, naming the file', () => {
        const { temp, hash } = record();
        writeFileSync(join(temp, 'release-tarballs', 'b-1.0.0.tgz'), 'tarball b, replaced');
        const r = scanCheck(temp, hash);
        expect(r.status).not.toBe(0);
        expect(r.out).toContain('b-1.0.0.tgz: FAILED');
        expect(r.out).not.toContain('a-1.0.0.tgz: FAILED');
      });

      it('refuses a tarball the sums do not list, and a missing sums file', () => {
        const { temp, hash } = record();
        writeFileSync(join(temp, 'release-tarballs', 'c-1.0.0.tgz'), 'an extra tarball');
        const r = scanCheck(temp, hash);
        expect(r.status).not.toBe(0);
        expect(r.out).toContain('not exactly the tarballs listed in SHA256SUMS');
        const fresh = record();
        rmSync(join(fresh.temp, 'release-tarballs', 'SHA256SUMS'));
        const missing = scanCheck(fresh.temp, fresh.hash);
        expect(missing.status).not.toBe(0);
        expect(missing.out).toMatch(/SHA256SUMS in the artifact hashes to '', but pack recorded/);
      });
    });

    it('refuses an artifact with no sums file', () => {
      const { temp, hash } = record();
      rmSync(join(temp, 'release-tarballs', 'SHA256SUMS'));
      const r = check(temp, hash);
      expect(r.status).not.toBe(0);
      expect(r.out).toMatch(/SHA256SUMS in the artifact hashes to '', but pack recorded/);
    });

    it('runs first after the download, ahead of every use of the files', () => {
      const names = stepNames(job('publish'));
      const iDownload = names.findIndex((n) => n.startsWith('actions/download-artifact'));
      expect(at('publish', 'Check the checksums file is the one pack recorded')).toBe(
        iDownload + 1,
      );
      const step = stepOf('Check the checksums file is the one pack recorded');
      expect(step.env?.EXPECTED_SUMS_SHA256).toBe('${{ needs.pack.outputs.sums-sha256 }}');
    });
  });

  describe('the approval gate is asserted by the run', () => {
    it('reads the environment in its own job that installs nothing, with the one extra scope it needs', () => {
      const gate = job('release-gate');
      expect(gate.permissions).toEqual({ contents: 'read', actions: 'read' });
      for (const s of gate.steps) {
        expect(s.run ?? '', `"${s.name}" installs`).not.toMatch(
          /(^|[\s;&|(])(pnpm|yarn|npx|corepack|bun|npm)(\s|$)/,
        );
        expect(s.with?.cache, `${s.uses} caches`).toBeUndefined();
      }
      const script = gate.steps.filter((s) => s.run !== undefined);
      expect(script.map((s) => s.run)).toEqual(['node scripts/check-release.cjs --environment']);
      expect(script[0]?.env?.GITHUB_TOKEN).toBe('${{ github.token }}');
      // The checkout keeps no credentials in the repository's git config.
      const checkout = gate.steps.find((s) => (s.uses ?? '').startsWith('actions/checkout'));
      expect(checkout?.with?.['persist-credentials']).toBe(false);
    });

    it('runs on every run, a dry run on a branch included, and `verify` waits for it', () => {
      const gate = job('release-gate');
      for (const s of gate.steps)
        expect(s.if, `"${s.name ?? s.uses}" is conditional`).toBeUndefined();
      expect((gate as unknown as { if?: string }).if).toBeUndefined();
      expect(job('verify').needs).toBe('release-gate');
    });

    it('keeps the `actions` scope off every job but the one that reads the environment', () => {
      for (const name of Object.keys(wf.jobs).filter((n) => n !== 'release-gate')) {
        expect(effectivePermissions(name).actions, name).toBeUndefined();
      }
      expect(wf.permissions?.actions).toBeUndefined();
    });
  });

  describe('the tag, the history and the tree agree', () => {
    it('checks the commit and the changesets on tag runs, before the install and any pack', () => {
      const name = 'Verify the tagged commit is on the default branch and no changeset is pending';
      const step = stepOf(name);
      expect(step.if).toBe("startsWith(github.ref, 'refs/tags/v')");
      expect(step.run).toBe('node scripts/check-release.cjs --tree');
      // The default branch comes from the event, never a literal.
      expect(step.env?.DEFAULT_BRANCH).toBe('${{ github.event.repository.default_branch }}');
      const names = stepNames(job('verify'));
      const install = names.indexOf('pnpm install --frozen-lockfile');
      expect(install).toBeGreaterThan(-1);
      expect(at('verify', name)).toBeLessThan(install);
      expect(at('verify', name)).toBeLessThan(
        at('verify', 'Stage the built output of every package'),
      );
    });

    it('keeps the full history the merge-base check reads', () => {
      const checkout = job('verify').steps.find((s) => (s.uses ?? '').includes('actions/checkout'));
      expect(checkout?.with?.['fetch-depth']).toBe(0);
    });

    it('leaves no token in the git config of the job that runs the dependencies', () => {
      // The history arrives during the checkout itself, and no later step of `verify` reads the remote.
      const checkout = job('verify').steps.find((s) => (s.uses ?? '').includes('actions/checkout'));
      expect(checkout?.with?.['persist-credentials']).toBe(false);
    });
  });

  describe('the release scan refuses without the private needles', () => {
    it('passes --require-extra in the release workflow and not in the pull-request workflow', () => {
      expect(stepOf('Leak-scan the packed tarballs').run).toContain('--require-extra');
      const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
      expect(ci).toContain('leak-scan-tarballs.cjs');
      expect(ci).not.toContain('--require-extra');
    });
  });

  describe('the runtime comes from .nvmrc', () => {
    it('names no literal node-version, and every setup-node reads .nvmrc or the version release-gate read from it', () => {
      const raw = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
      expect(raw).not.toMatch(/^\s*node-version:\s*['"]?\d/m);
      const setups = Object.values(wf.jobs).flatMap((j) =>
        j.steps.filter((s) => (s.uses ?? '').startsWith('actions/setup-node@')),
      );
      expect(setups).toHaveLength(7);
      for (const s of setups) {
        const fromFile = s.with?.['node-version-file'] === '.nvmrc';
        const fromGate =
          s.with?.['node-version'] === '${{ needs.release-gate.outputs.node-version }}';
        expect(fromFile || fromGate, 'a setup-node pins its own runtime').toBe(true);
      }
    });

    it('gives publish its version from release-gate, which installs nothing, and never from verify', () => {
      // `publish` has no checkout, so it cannot read the file. `verify` runs every dependency's code, and what
      // `publish` (the job with the publish identity) trusts must not come from its outputs.
      const publishSetup = job('publish').steps.find((s) =>
        (s.uses ?? '').startsWith('actions/setup-node@'),
      );
      expect(publishSetup?.with?.['node-version']).toBe(
        '${{ needs.release-gate.outputs.node-version }}',
      );
      expect(job('release-gate').outputs?.['node-version']).toBe(
        '${{ steps.node.outputs.node-version }}',
      );
      expect(
        job('release-gate').steps.find((s) => s.id === 'node')?.with?.['node-version-file'],
      ).toBe('.nvmrc');
      expect(job('verify').outputs?.['node-version']).toBeUndefined();
      const raw = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
      expect(raw).not.toMatch(/needs\.verify\.outputs\.node-version/);
    });
  });
  describe('the jobs that pack, scan and read back run no dependency code', () => {
    const PM_OR_INSTALL = /(^|[\s;&|(])(pnpm|yarn|npx|corepack|bun|npm)(\s|$)/;

    it('install nothing and restore no cache, in pack, leak-scan and read-back', () => {
      for (const name of ['pack', 'leak-scan', 'read-back']) {
        for (const s of job(name).steps) {
          expect(s.run ?? '', `${name}: "${s.name}"`).not.toMatch(/\b(install|ci|add)\b/);
          expect(s.with?.cache, `${name}: ${s.uses} restores a cache`).toBeUndefined();
          // Explicitly off: with the input absent, setup-node turns the cache on when the manifest names a
          // package manager, which the checkout's root manifest does.
          if ((s.uses ?? '').startsWith('actions/setup-node@')) {
            expect(s.with?.['package-manager-cache'], `${name}: ${s.uses}`).toBe(false);
          }
          expect(String(s.run ?? ''), `${name}: "${s.name}" reads node_modules`).not.toContain(
            'node_modules',
          );
        }
      }
    });

    it('lets only `pack` run a package manager, and only `pnpm pack` with scripts off', () => {
      for (const name of ['leak-scan', 'read-back']) {
        for (const s of job(name).steps)
          expect(s.run ?? '', `${name}: "${s.name}"`).not.toMatch(PM_OR_INSTALL);
      }
      for (const s of job('pack').steps) {
        for (const line of (s.run ?? '').split('\n').filter((l) => /(^|[\s;&|(])pnpm\s/.test(l))) {
          expect(line, `pack runs "${line.trim()}"`).toMatch(
            /pnpm pack --config\.ignore-scripts=true /,
          );
        }
      }
      expect(job('pack').steps.some((s) => (s.uses ?? '').startsWith('pnpm/action-setup@'))).toBe(
        true,
      );
    });

    it('use only the pinned actions that fetch tools or files, none that run a build', () => {
      const allowed: Record<string, string[]> = {
        pack: [
          'actions/checkout',
          'pnpm/action-setup',
          'actions/setup-node',
          'actions/download-artifact',
          'actions/upload-artifact',
        ],
        'leak-scan': ['actions/checkout', 'actions/setup-node', 'actions/download-artifact'],
        'read-back': ['actions/checkout', 'actions/setup-node'],
      };
      for (const [name, list] of Object.entries(allowed)) {
        for (const s of job(name).steps) {
          if (s.uses !== undefined) {
            expect(
              list.some((a) => s.uses?.startsWith(`${a}@`)),
              `${name} uses ${s.uses}`,
            ).toBe(true);
          }
        }
      }
    });

    it('check out without keeping credentials, and run only the repo scripts that import nothing but Node', () => {
      for (const name of ['pack', 'leak-scan', 'read-back']) {
        const checkout = job(name).steps.find((s) =>
          (s.uses ?? '').startsWith('actions/checkout@'),
        );
        expect(checkout?.with?.['persist-credentials'], name).toBe(false);
      }
      const scripts = new Set<string>();
      for (const name of ['release-gate', 'pack', 'leak-scan', 'read-back']) {
        for (const s of job(name).steps) {
          for (const m of (s.run ?? '').matchAll(/node (scripts\/[\w./-]+\.cjs)/g))
            scripts.add(m[1] as string);
        }
      }
      expect([...scripts].sort()).toEqual([
        'scripts/check-release.cjs',
        'scripts/leak-scan-tarballs.cjs',
        'scripts/link-workspace-packages.cjs',
        'scripts/verify-published.cjs',
      ]);
      // Every module those scripts load, transitively, is Node's own or another repo script of the same kind. A
      // computed `require` could name anything, so it fails too.
      const seen = new Set<string>();
      const visit = (rel: string): void => {
        if (seen.has(rel)) return;
        seen.add(rel);
        const text = readFileSync(join(ROOT, rel), 'utf8');
        const literal = [...text.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map(
          (m) => m[1] as string,
        );
        const calls = (text.match(/\brequire\(/g) ?? []).length;
        expect(calls, `${rel} has a require that is not a plain string`).toBe(literal.length);
        expect(text, `${rel} imports with import`).not.toMatch(/^\s*import\s.+from\s/m);
        expect(text, `${rel} loads code at run time`).not.toMatch(/\bimport\(/);
        for (const spec of literal) {
          if (spec.startsWith('node:')) continue;
          expect(
            spec,
            `${rel} requires "${spec}", which is not a Node module or a repo script`,
          ).toMatch(/^\.\.?\//);
          visit(join(dirname(rel), spec).split('\\').join('/'));
        }
      };
      for (const script of scripts) visit(script);
      // `leak-scan-tarballs.cjs` runs the file scan as a child process, so no `require` names it.
      visit('scripts/leak-scan.cjs');
      expect([...seen]).toContain('scripts/leak-scan.cjs');
      expect([...seen]).toContain('scripts/lib/family-manifest.cjs');
    });

    it('hold the leak-scan secret in `leak-scan` alone, on the one step that scans', () => {
      for (const [name, j] of Object.entries(wf.jobs)) {
        const secretSteps = j.steps.filter((s) => JSON.stringify(s).includes('secrets.'));
        if (name !== 'leak-scan') {
          expect(secretSteps, `${name} reads a secret`).toEqual([]);
          continue;
        }
        expect(secretSteps.map((s) => s.name)).toEqual(['Leak-scan the packed tarballs']);
        expect(JSON.stringify({ ...j, steps: [] })).not.toContain('secrets.');
      }
      const raw = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
      expect([...raw.matchAll(/secrets\.[A-Z_]+/g)].map((m) => m[0])).toEqual([
        'secrets.LEAK_SCAN_EXTRA',
      ]);
    });

    it('give the read-back no publish identity, no environment and no secret', () => {
      const j = job('read-back');
      expect(j.environment).toBeUndefined();
      expect(effectivePermissions('read-back')).toEqual({ contents: 'read' });
      const step = stepOf('Verify the release landed on the registry');
      expect(step.run).toBe('node scripts/verify-published.cjs');
      // The published list comes from the publish job's output, through the environment and not the script text.
      expect(step.env?.PUBLISHED).toBe('${{ needs.publish.outputs.published }}');
      expect(job('publish').outputs?.published).toBe('${{ steps.report.outputs.published }}');
      expect(stepOf('Report what was published').id).toBe('report');
    });

    it('report the published list from the file the set check wrote, after the real publish', () => {
      const names = stepNames(job('publish'));
      expect(names.indexOf('Report what was published')).toBeGreaterThan(
        names.indexOf('Publish (real)'),
      );
      expect(stepOf('Report what was published').run).toContain('published.json');
      expect(stepOf('Check the tarball set and work out the publish order').run).toMatch(
        /published\.json[\s\S]*integrity/,
      );
    });
  });

  describe('the steps that hand the built output from verify to pack', () => {
    const dirs: string[] = [];
    afterAll(() => {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    });
    /** A checkout with these packages (each a folder with a manifest), and a runner temp folder. */
    function fixture(pkgs: string[], dist: string[]): { cwd: string; temp: string } {
      const cwd = mkdtempSync(join(tmpdir(), 'cbm-wf-co-'));
      const temp = mkdtempSync(join(tmpdir(), 'cbm-wf-rt-'));
      dirs.push(cwd, temp);
      for (const p of pkgs) {
        mkdirSync(join(cwd, 'packages', p), { recursive: true });
        writeFileSync(join(cwd, 'packages', p, 'package.json'), '{}');
      }
      for (const p of dist) {
        mkdirSync(join(cwd, 'packages', p, 'dist', 'sub'), { recursive: true });
        writeFileSync(join(cwd, 'packages', p, 'dist', 'sub', 'index.js'), `built ${p}`);
      }
      return { cwd, temp };
    }
    const sh = (stepName: string, cwd: string, temp: string, count: string) =>
      runShell(stepOf(stepName), {
        bin: '',
        cwd,
        env: { RUNNER_TEMP: temp, EXPECTED_PACKAGES: count },
      });
    const STAGE = 'Stage the built output of every package';
    const PLACE = 'Place the built output in each package';

    it('stages each package dist under its folder name, and places it back in a fresh checkout', () => {
      const built = fixture(['a', 'b'], ['a', 'b']);
      const staged = sh(STAGE, built.cwd, built.temp, '2');
      expect(staged.status, staged.out).toBe(0);
      expect(
        readFileSync(join(built.temp, 'built-dist', 'b', 'dist', 'sub', 'index.js'), 'utf8'),
      ).toBe('built b');
      const fresh = fixture(['a', 'b'], []);
      const placed = sh(PLACE, fresh.cwd, built.temp, '2');
      expect(placed.status, placed.out).toBe(0);
      expect(
        readFileSync(join(fresh.cwd, 'packages', 'a', 'dist', 'sub', 'index.js'), 'utf8'),
      ).toBe('built a');
    });

    it('refuses to stage when a package has no dist, or fewer packages than expected', () => {
      const one = fixture(['a', 'b'], ['a']);
      expect(sh(STAGE, one.cwd, one.temp, '2').out).toContain('has no dist/ after the build');
      const short = fixture(['a'], ['a']);
      const r = sh(STAGE, short.cwd, short.temp, '2');
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('expected 2 publishable package manifests, matched 1');
      expect(sh(STAGE, short.cwd, short.temp, '').status).not.toBe(0);
    });

    function stagedTemp(pkgs: string[]): string {
      const built = fixture(pkgs, pkgs);
      expect(sh(STAGE, built.cwd, built.temp, String(pkgs.length)).status).toBe(0);
      return built.temp;
    }

    it('refuses to place a folder the checkout has no package for, and a package with no folder', () => {
      const temp = stagedTemp(['a', 'b']);
      const fewer = fixture(['a'], []);
      expect(sh(PLACE, fewer.cwd, temp, '1').out).toContain(
        'the artifact holds 2 package folders for 1 packages',
      );
      const other = fixture(['a', 'c'], []);
      const r = sh(PLACE, other.cwd, temp, '2');
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('the artifact has no dist/ for it');
    });

    it('refuses to place over a dist the checkout already holds', () => {
      const temp = stagedTemp(['a']);
      const dirty = fixture(['a'], ['a']);
      const r = sh(PLACE, dirty.cwd, temp, '1');
      expect(r.status).not.toBe(0);
      expect(r.out).toContain(
        'the artifact has no dist/ for it, or the checkout already holds one',
      );
    });

    it('refuses a built output that holds a symbolic link', () => {
      const temp = stagedTemp(['a']);
      symlinkSync('/etc/hosts', join(temp, 'built-dist', 'a', 'dist', 'link'));
      const fresh = fixture(['a'], []);
      const r = sh(PLACE, fresh.cwd, temp, '1');
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('neither a file nor a directory');
      expect(existsSync(join(fresh.cwd, 'packages', 'a', 'dist'))).toBe(false);
    });
  });

  describe('the pack job checks that every packed bin is executable', () => {
    const BINS = 'Check every packed bin is executable';
    const dirs: string[] = [];
    afterAll(() => {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    });
    /** A runner temp folder holding the given tarballs under `release-tarballs`. */
    function temp(
      tarballs: {
        manifest: Record<string, unknown>;
        files: Record<string, { body: string; mode: number }>;
      }[],
    ): string {
      const t = mkdtempSync(join(tmpdir(), 'cbm-wf-bins-'));
      dirs.push(t);
      mkdirSync(join(t, 'release-tarballs'));
      tarballs.forEach((x, i) =>
        makeTarball(join(t, 'release-tarballs'), `p${i}-1.0.0.tgz`, x.manifest, x.files),
      );
      return t;
    }
    const run = (t: string) => runShell(stepOf(BINS), { bin: '', env: { RUNNER_TEMP: t } });
    const script = { body: '#!/usr/bin/env node\n', mode: 0o755 };

    it('runs after the tarballs exist and before they are summed', () => {
      expect(at('pack', 'Pack every package to a tarball')).toBeLessThan(at('pack', BINS));
      expect(at('pack', BINS)).toBeLessThan(at('pack', 'Record the tarball checksums'));
    });

    it('accepts a tarball whose bin keeps its executable mode, in either form of the field', () => {
      const t = temp([
        {
          manifest: { name: 'a', version: '1.0.0', bin: { run: './dist/run.js' } },
          files: { 'dist/run.js': script },
        },
        {
          manifest: { name: 'b', version: '1.0.0', bin: 'dist/b.js' },
          files: { 'dist/b.js': script },
        },
        { manifest: { name: 'c', version: '1.0.0' }, files: {} },
      ]);
      const r = run(t);
      expect(r.status, r.out).toBe(0);
    });

    it('refuses a bin that is not executable in its tarball, and names it', () => {
      const t = temp([
        {
          manifest: { name: 'a', version: '1.0.0', bin: { run: './dist/run.js' } },
          files: { 'dist/run.js': script },
        },
        {
          manifest: { name: 'b', version: '1.0.0', bin: { tool: './dist/tool.js' } },
          files: { 'dist/tool.js': { body: '#!/usr/bin/env node\n', mode: 0o644 } },
        },
      ]);
      const r = run(t);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain(
        'p1-1.0.0.tgz: the bin "tool" (package/dist/tool.js) is not executable',
      );
      expect(r.out).not.toContain('p0-1.0.0.tgz');
    });

    it('refuses a bin the tarball does not hold, and a folder with no tarball', () => {
      const t = temp([
        { manifest: { name: 'a', version: '1.0.0', bin: { run: './dist/run.js' } }, files: {} },
      ]);
      const r = run(t);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('names package/dist/run.js, which the tarball does not hold');
      const none = run(temp([]));
      expect(none.status).not.toBe(0);
      expect(none.out).toContain('no tarball to check');
    });
  });

  describe('the publish job checks the tarballs it downloaded, run for real', () => {
    const SUMS = 'Check the tarball checksums';
    const SET = 'Check the tarball set and work out the publish order';
    const dirs: string[] = [];
    afterAll(() => {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    });
    type Pkg = {
      name: string;
      version?: string;
      private?: boolean;
      dependencies?: Record<string, string>;
    };
    const FAMILY: Pkg[] = [
      { name: '@x/s3', dependencies: { '@x/core': '1.0.1', other: '^1.0.0' } },
      { name: '@x/core' },
      { name: '@x/roaring', dependencies: { '@x/core': '1.0.1' } },
    ];
    /** A runner temp folder with `release-tarballs` holding one tarball per package and a matching sums file. */
    function artifact(
      pkgs: Pkg[],
      withSums = true,
    ): { temp: string; dir: string; files: string[] } {
      const temp = mkdtempSync(join(tmpdir(), 'cbm-wf-pub-'));
      dirs.push(temp);
      const dir = join(temp, 'release-tarballs');
      mkdirSync(dir);
      const files = pkgs.map((p, i) => {
        const file = `${p.name.replace(/[@/]/g, '')}-${i}.tgz`;
        makeTarball(dir, file, { version: '1.0.1', ...p });
        return file;
      });
      if (withSums) {
        writeFileSync(
          join(dir, 'SHA256SUMS'),
          files.map((f) => `${sha256Hex(readFileSync(join(dir, f)))}  ${f}\n`).join(''),
        );
      }
      return { temp, dir, files };
    }
    const runPublish = (name: string, temp: string, env: Record<string, string> = {}) =>
      runShell(stepOf(name), {
        bin: sumsShimBin(dirs),
        env: { RUNNER_TEMP: temp, EXPECTED_PACKAGES: String(FAMILY.length), ...env },
      });

    it('accepts the tarballs listed in the sums file, and nothing else', () => {
      const { temp } = artifact(FAMILY);
      const r = runPublish(SUMS, temp);
      expect(r.status, r.out).toBe(0);
    });

    it('refuses a tarball that changed under an unchanged sums file, naming it', () => {
      const { temp, dir, files } = artifact(FAMILY);
      writeFileSync(join(dir, files[1] as string), 'replaced');
      const r = runPublish(SUMS, temp);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain(`${files[1]}: FAILED`);
    });

    it('refuses a tarball the sums do not list, and an empty sums file', () => {
      const { temp, dir } = artifact(FAMILY);
      writeFileSync(join(dir, 'extra.tgz'), 'not listed');
      const extra = runPublish(SUMS, temp);
      expect(extra.status).not.toBe(0);
      expect(extra.out).toContain('the artifact is not exactly the tarballs listed in SHA256SUMS');
      expect(extra.out).toContain('Present: ');
      const empty = artifact(FAMILY);
      writeFileSync(join(empty.dir, 'SHA256SUMS'), '');
      const r = runPublish(SUMS, empty.temp);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('the artifact is not exactly the tarballs listed in SHA256SUMS');
    });

    it('works out the publish order and writes what read-back holds the registry to', () => {
      const { temp, dir, files } = artifact(FAMILY);
      const r = runPublish(SET, temp);
      expect(r.status, r.out).toBe(0);
      const order = readFileSync(join(temp, 'publish-order.tsv'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => l.split('\t'));
      // core before every package that depends on it; each line is name, version, file.
      expect(order[0]).toEqual(['@x/core', '1.0.1', files[1]]);
      expect(order.map((o) => o[0]).sort()).toEqual(['@x/core', '@x/roaring', '@x/s3']);
      expect(order.map((o) => o[2]).sort()).toEqual([...files].sort());
      const published = JSON.parse(readFileSync(join(temp, 'published.json'), 'utf8')) as {
        name: string;
        version: string;
        integrity: string;
      }[];
      expect(published.map((p) => p.name)).toEqual(order.map((o) => o[0]));
      for (const entry of published) {
        const file = (order.find((o) => o[0] === entry.name) as string[])[2] as string;
        const sha512 = createHash('sha512')
          .update(readFileSync(join(dir, file)))
          .digest('base64');
        expect(entry.integrity).toBe(`sha512-${sha512}`);
        expect(entry.version).toBe('1.0.1');
      }
    });

    it('accepts a tag that names the tarballs version, and refuses one that does not', () => {
      const { temp } = artifact(FAMILY);
      const ok = runPublish(SET, temp, {
        GITHUB_REF: 'refs/tags/v1.0.1',
        GITHUB_REF_NAME: 'v1.0.1',
      });
      expect(ok.status, ok.out).toBe(0);
      const bad = runPublish(SET, temp, {
        GITHUB_REF: 'refs/tags/v1.0.2',
        GITHUB_REF_NAME: 'v1.0.2',
      });
      expect(bad.status).not.toBe(0);
      expect(bad.out).toContain("tag v1.0.2 does not match the tarballs' version 1.0.1");
    });

    it('refuses a set of another size than EXPECTED_PACKAGES, and a count that is not one', () => {
      const { temp, files } = artifact(FAMILY);
      const few = runPublish(SET, temp, { EXPECTED_PACKAGES: '4' });
      expect(few.status).not.toBe(0);
      expect(few.out).toContain(
        `expected 4 tarballs, the artifact has 3: ${[...files].sort().join(', ')}`,
      );
      const many = runPublish(SET, temp, { EXPECTED_PACKAGES: '2' });
      expect(many.out).toContain('expected 2 tarballs, the artifact has 3');
      for (const count of ['', 'six', '0']) {
        const r = runPublish(SET, temp, { EXPECTED_PACKAGES: count });
        expect(r.status, count).not.toBe(0);
      }
      expect(runPublish(SET, temp, { EXPECTED_PACKAGES: 'six' }).out).toContain(
        'EXPECTED_PACKAGES is not a count',
      );
    });

    it('refuses two tarballs of one package name', () => {
      const { temp } = artifact([{ name: '@x/core' }, { name: '@x/core' }, { name: '@x/s3' }]);
      const r = runPublish(SET, temp);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('two tarballs carry the same package name');
    });

    it('refuses a private package', () => {
      const { temp } = artifact([
        { name: '@x/core' },
        { name: '@x/s3', private: true },
        { name: '@x/roaring' },
      ]);
      const r = runPublish(SET, temp);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('@x/s3 is private: it cannot be published');
    });

    it('refuses tarballs at more than one version', () => {
      const { temp } = artifact([
        { name: '@x/core' },
        { name: '@x/s3', version: '1.0.2' },
        { name: '@x/roaring' },
      ]);
      const r = runPublish(SET, temp);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('the tarballs are at more than one version: 1.0.1, 1.0.2');
    });

    it('refuses a dependency cycle', () => {
      const { temp } = artifact([
        { name: '@x/a', dependencies: { '@x/b': '1.0.1' } },
        { name: '@x/b', dependencies: { '@x/a': '1.0.1' } },
        { name: '@x/c' },
      ]);
      const r = runPublish(SET, temp);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('the packages depend on each other in a cycle');
    });

    it('refuses a tarball with no name or version', () => {
      const { temp } = artifact([{ name: '@x/core' }, { name: '@x/s3' }, { name: '' }]);
      const r = runPublish(SET, temp);
      expect(r.status).not.toBe(0);
      expect(r.out).toMatch(/has no name or version/);
    });
  });
});
