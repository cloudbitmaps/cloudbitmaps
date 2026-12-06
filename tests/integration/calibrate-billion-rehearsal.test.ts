import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';

// The billion suite, assembled: `bench/calibrate-aws.cjs --rehearse --suite billion` against the MinIO in docker-compose.yml,
// at a smoke size (10,000,000 ids a segment, the wide shape over 2,048 chunks, one cold read of each verb). The unit tests in
// `tests/bench/calibrate-billion.test.ts` hold the pieces over fakes; only a run shows that the suite's real path works
// against an S3 API: that a generator-fed sorted load of the wide shape goes multipart through the S3 driver, that every read
// is held to the exact intersection and to the requests the engine is expected to make, and that teardown leaves no object
// and no incomplete multipart upload, after a clean run, after a signal in the middle of a multipart load, and after a kill
// that gives it no chance to, which `--cleanup <runId>` then removes. A rehearsal touches no cloud account and is spawned
// with `--rehearse`, never `--run`.
//
// What each check can and cannot show. The last check of each case is that the bucket is gone. That alone does not prove
// that teardown aborted the incomplete multipart uploads: MinIO deletes a bucket that still holds uploads, so a teardown that
// skipped the abort would leave the same empty answer. The abort is therefore shown by the harness's own record: teardown
// lists the incomplete uploads right before its abort step and writes `teardown.uploadsListed` and `teardown.uploadsAborted`
// into the results. The signal case waits until this test has itself seen an upload open, sends SIGINT, and requires exit
// code 130 and at least one upload aborted, so a mutant that drops the abort fails on a count of 0. MinIO cannot show the
// dropped abort from the bucket's final state, only through that count; a real S3 refuses to delete a bucket that holds
// uploads, which no run here can show.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const HARNESS = join(ROOT, 'bench', 'calibrate-aws.cjs');
const RESULTS = join(ROOT, 'bench', 'calibrate-aws-rehearsal-billion.json');
const BUILT = ['core', 'roaring', 's3'].map((p) => join(ROOT, 'packages', p, 'dist', 'index.js'));

type Bound = { put: number; get: number };
type Stage = {
  requests: Bound;
  discarded: { requests: Bound }[];
  expectedPuts?: number;
  expectedGets?: number;
  perLoad?: { segment: string; kind: string; parts: number }[];
  shapes?: { shape: string; runs: number }[];
};
type Results = {
  suite?: string;
  teardown?: { uploadsListed: number | null; uploadsAborted: number };
  runId: string;
  target: string;
  partial: boolean;
  expectedMissed?: string[];
  projectionExceeded?: string[];
  phases: Record<string, Stage>;
};
const billion = require_(join(ROOT, 'bench', 'lib', 'calibrate-billion-stages.cjs')) as {
  BILLION_STAGES: string[];
};

const { SMOKE_IDS, SMOKE_WIDE_CHUNKS: SMOKE_CHUNKS } = require_(
  join(ROOT, 'bench', 'lib', 'billion-shapes.cjs'),
) as { SMOKE_IDS: number; SMOKE_WIDE_CHUNKS: number };

const OFFLINE_HOME = mkdtempSync(join(tmpdir(), 'calib-billion-rehearsal-'));
afterAll(() => rmSync(OFFLINE_HOME, { recursive: true, force: true }));

const client = new S3Client({
  endpoint: 'http://127.0.0.1:9000',
  region: 'us-east-1',
  credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
  forcePathStyle: true,
});

// The smoke size, and a stop rule loose enough for a shared runner: the rule is held by its own tests, and a busy runner's
// load average is not what this test is about.
const SMOKE_ENV = {
  CR_CALIBRATE_BILLION_IDS: String(SMOKE_IDS),
  CR_CALIBRATE_BILLION_WIDE_CHUNKS: String(SMOKE_CHUNKS),
  CR_CALIBRATE_BILLION_READS: '1',
  CR_CALIBRATE_BILLION_STOP_RULE: JSON.stringify({ loadMax: 1_000, memoryFreeMinPct: 1 }),
};

const harnessEnv = (extra: Record<string, string>) => ({
  PATH: process.env.PATH ?? '',
  HOME: OFFLINE_HOME,
  AWS_CONFIG_FILE: join(OFFLINE_HOME, 'no-config'),
  AWS_SHARED_CREDENTIALS_FILE: join(OFFLINE_HOME, 'no-credentials'),
  AWS_EC2_METADATA_DISABLED: 'true',
  ...extra,
});
const newRunId = () => `${new Date().toISOString().slice(0, 10)}-it-${randomUUID().slice(0, 8)}`;

function rehearse(extraEnv: Record<string, string> = {}) {
  const runId = newRunId();
  const out = spawnSync(process.execPath, [HARNESS, '--rehearse', '--suite', 'billion'], {
    cwd: ROOT,
    env: harnessEnv({ ...SMOKE_ENV, CR_CALIBRATE_RUN_ID: runId, ...extraEnv }),
    encoding: 'utf8',
    timeout: 540_000,
  });
  const results = JSON.parse(readFileSync(RESULTS, 'utf8')) as Results;
  expect(results.runId, `the rehearsal wrote no results:\n${out.stderr}`).toBe(runId);
  return { ...out, results, bucket: `cloudbitmaps-calib-${runId}` };
}

beforeAll(async () => {
  for (const file of BUILT) {
    if (!existsSync(file)) {
      throw new Error(
        `${file} is missing: the harness imports the built packages, so run \`pnpm build\` first`,
      );
    }
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await client.send(new ListBucketsCommand({}));
      break;
    } catch (err) {
      if (attempt >= 30) throw err;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}, 60_000);

const bucketsNow = async (): Promise<string[]> =>
  ((await client.send(new ListBucketsCommand({}))).Buckets ?? []).map((b) => b.Name ?? '');

const kept = (s: Stage): Bound => ({
  put: s.requests.put - s.discarded.reduce((n, d) => n + d.requests.put, 0),
  get: s.requests.get - s.discarded.reduce((n, d) => n + d.requests.get, 0),
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What a bucket holds right now: its objects and its incomplete multipart uploads, or `null` once it is gone. */
async function holdings(bucket: string): Promise<{ objects: number; uploads: number } | null> {
  try {
    const objects = await client.send(new ListObjectsV2Command({ Bucket: bucket }));
    const uploads = await client.send(new ListMultipartUploadsCommand({ Bucket: bucket }));
    return { objects: objects.KeyCount ?? 0, uploads: uploads.Uploads?.length ?? 0 };
  } catch (err) {
    if ((err as { name?: string }).name === 'NoSuchBucket') return null;
    throw err;
  }
}

/** Start a rehearsal and wait until a multipart upload of its is in flight; returns the child and what it left to find. */
async function startUntilUploading(runId: string) {
  let stderr = '';
  let stdout = '';
  const child = spawn(process.execPath, [HARNESS, '--rehearse', '--suite', 'billion'], {
    cwd: ROOT,
    env: harnessEnv({ ...SMOKE_ENV, CR_CALIBRATE_RUN_ID: runId }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString();
  });
  child.stdout?.on('data', (d: Buffer) => {
    stdout += d.toString();
  });
  const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
  const bucket = `cloudbitmaps-calib-${runId}`;
  const deadline = Date.now() + 120_000;
  for (;;) {
    const held = await holdings(bucket);
    if (held !== null && held.uploads > 0) {
      return { child, exited, bucket, held, output: () => ({ stdout, stderr }) };
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`no multipart upload was seen in flight within 120 s:\n${stderr}`);
    }
    await sleep(15);
  }
}

describe('the billion suite, rehearsed against MinIO at a smoke size', () => {
  it('goes multipart on the wide shape, holds every stage to its exact requests and results, and tears everything down', async () => {
    const { status, stderr, stdout, results, bucket } = rehearse();
    expect(status, stderr).toBe(0);
    expect(stderr).not.toMatch(/EXPECTED COUNT MISSED|PROJECTION EXCEEDED|FAILED|LEFTOVERS/);
    expect(stdout).toMatch(/suite: billion \(named by --suite\)/);
    expect(stdout).toContain(`teardown: removed ${bucket}`);
    expect(results.suite).toBe('billion');
    expect(results.target).toMatch(/minio/);
    expect(results.partial).toBe(false);
    // A clean run leaves no upload open: teardown found none to abort.
    expect(results.teardown).toEqual({ uploadsListed: 0, uploadsAborted: 0 });
    expect(results.expectedMissed).toBeUndefined();
    expect(results.projectionExceeded).toBeUndefined();
    expect(Object.keys(results.phases)).toEqual(billion.BILLION_STAGES);
    for (const name of billion.BILLION_STAGES) {
      const stage = results.phases[name] as Stage;
      expect(stage.expectedPuts, name).toBeDefined();
      expect(stage.expectedGets, name).toBeDefined();
      expect(kept(stage), name).toEqual({ put: stage.expectedPuts, get: stage.expectedGets });
    }
    // The wide shape's two objects (16.8 MB: three parts of 8 MiB) are loaded multipart, from a generator; the others are not.
    const loads = results.phases.billionLoad?.perLoad ?? [];
    expect(loads.map((l) => l.segment)).toEqual([
      'billion-wide-0',
      'billion-wide-1',
      'billion-dense-0',
      'billion-dense-1',
      'billion-run-0',
      'billion-run-1',
    ]);
    for (const l of loads) {
      expect(l.kind, l.segment).toBe(l.segment.startsWith('billion-wide') ? 'multipart' : 'single');
      if (l.kind === 'multipart') expect(l.parts, l.segment).toBeGreaterThanOrEqual(2);
    }
    for (const name of ['billionIntersect', 'billionCount']) {
      const shapes = results.phases[name]?.shapes ?? [];
      expect(shapes.map((s) => s.shape)).toEqual(['wide', 'dense', 'run']);
      for (const s of shapes) expect(s.runs, `${name} ${s.shape}`).toBe(1);
    }
    // The bucket is gone, with every object and every upload the suite made.
    expect(await bucketsNow()).not.toContain(bucket);
    expect(await holdings(bucket)).toBeNull();
  }, 600_000);

  it('leaves no object and no incomplete multipart upload when a signal arrives in the middle of a multipart load', async () => {
    const runId = newRunId();
    const { child, exited, bucket, held, output } = await startUntilUploading(runId);
    // The signal is sent only after this test listed the bucket and saw an upload open.
    expect(held.uploads, 'an upload was in flight when the signal was sent').toBeGreaterThan(0);
    child.kill('SIGINT');
    const code = await exited;
    expect(code, `an interrupted run exits 130:\n${output().stderr}`).toBe(130);
    // The abort itself: teardown listed the open uploads right before its abort step and aborted each of them.
    const results = JSON.parse(readFileSync(RESULTS, 'utf8')) as Results;
    expect(results.runId).toBe(runId);
    expect(
      results.teardown?.uploadsListed,
      'teardown listed an open upload',
    ).toBeGreaterThanOrEqual(1);
    expect(results.teardown?.uploadsAborted, 'and aborted every one it listed').toBe(
      results.teardown?.uploadsListed,
    );
    expect(output().stdout).toMatch(/teardown: aborted \d+ of \d+ incomplete multipart uploads/);
    // Only that the bucket is gone: see the header for why this alone does not show the abort.
    expect(await holdings(bucket), 'teardown left the bucket, or something in it').toBeNull();
    expect(await bucketsNow()).not.toContain(bucket);
  }, 300_000);

  it('is cleaned up by --cleanup after a kill that gave teardown no chance to run', async () => {
    const runId = newRunId();
    const { child, exited, bucket, held } = await startUntilUploading(runId);
    child.kill('SIGKILL');
    await exited;
    // The kill left what it was holding: the bucket, with the upload that was in flight.
    const left = await holdings(bucket);
    expect(left, 'the killed run left its bucket for the cleanup to find').not.toBeNull();
    expect(held.uploads).toBeGreaterThan(0);
    const cleanup = spawnSync(process.execPath, [HARNESS, '--rehearse', '--cleanup', runId], {
      cwd: ROOT,
      env: harnessEnv({}),
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(cleanup.status, cleanup.stderr).toBe(0);
    expect(cleanup.stdout).toContain(`teardown: removed ${bucket}`);
    expect(await holdings(bucket)).toBeNull();
    expect(await bucketsNow()).not.toContain(bucket);
  }, 300_000);
});

describe('the billion suite, projected', () => {
  it('projects a billion ids without touching anything, and refuses a rehearsal at that size', () => {
    const projected = spawnSync(process.execPath, [HARNESS, '--suite', 'billion'], {
      cwd: ROOT,
      env: harnessEnv({}),
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(projected.status, projected.stderr).toBe(0);
    expect(projected.stdout).toMatch(/PROJECTION ONLY — nothing created, no credentials read/);
    for (const name of billion.BILLION_STAGES) expect(projected.stdout, name).toContain(name);
    const refused = spawnSync(process.execPath, [HARNESS, '--rehearse', '--suite', 'billion'], {
      cwd: ROOT,
      env: harnessEnv({ CR_CALIBRATE_BILLION_IDS: '1000000000' }),
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toMatch(new RegExp(`loads at most ${SMOKE_IDS} ids`));
    expect(refused.stdout).not.toMatch(/created bucket/);
  }, 130_000);
});
