/*
 * Real-service probe for the registry's service clock (`rowAgeMs`) on S3 and GCS.
 *
 * Why it exists: `rowAgeMs` reads an object's own write time and the `Date` of the response that reports it, and
 * trusts the two to come from one clock. The unit tests run over stubs that answer both, so they cannot show that a
 * real service sends both headers, or that they agree. Run this against a real bucket before shipping a change to
 * either driver's `rowAgeMs`. It is NOT part of CI and NOT run by any pnpm script: it writes to a bucket.
 *
 * What it does, per service you name: prints the prefix it will use (`cloudbitmaps-service-clock-probe-<random>/`),
 * then writes one throwaway registry row under it, asks `rowAgeMs` for the row twice with a pause between, and checks
 * that the age is a number, that the first age is above zero (the driver clamps a negative age to 0, which would hide a
 * `Date` that lags the write), that it grew by about the pause, and that it is close to the time this machine saw pass
 * between the two asks (within `--tolerance-ms`, default 5000; the age and what this machine saw are both durations, so
 * this machine's own clock offset does not enter). It then reads the raw `Date` and `Last-Modified` (S3) or `updated`
 * (GCS) text by a request of its own for the one object under its prefix and prints them, rewrites the row by a
 * compare-and-swap and checks that the age dropped (a rewrite must move the time the grace starts from), and deletes the
 * row. An interrupt (Ctrl-C) deletes the row too. It prints what it saw and exits 1 when any check fails. It never
 * reads or prints a credential: both SDKs find theirs in the usual places.
 *
 * What it leaves behind, because a delete does not always remove everything: a `deleted: true` object of a few bytes
 * under the prefix where the registry keeps a tombstone (GCS by default, and S3 on a host that does not apply a delete
 * precondition); on a bucket with versioning, the row's earlier versions and a delete marker; on GCS with soft delete,
 * the deleted copies until the retention ends. All of it is under the printed prefix, which you may remove.
 *
 * Run (after `pnpm build`), with the bucket names and an explicit go:
 *
 *   node scripts/probe-service-clock.mjs --s3-bucket my-bucket --gcs-bucket my-other-bucket --yes
 *   node scripts/probe-service-clock.mjs --s3-bucket my-bucket --region eu-west-1 --yes
 *   node scripts/probe-service-clock.mjs --s3-bucket my-bucket --endpoint http://localhost:9000 --force-path-style --yes
 *
 * `--endpoint` and `--force-path-style` aim the S3 half at an S3-compatible host (MinIO, Ceph, R2).
 *
 * Without `--yes` it prints what it would do and exits 0 without touching anything.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import { parseArgs } from 'node:util';
import { S3Storage } from '../packages/s3/dist/index.js';
import { GcsStorage } from '../packages/gcs/dist/index.js';

const { values } = parseArgs({
  options: {
    's3-bucket': { type: 'string' },
    'gcs-bucket': { type: 'string' },
    region: { type: 'string' },
    endpoint: { type: 'string' },
    'force-path-style': { type: 'boolean', default: false },
    'tolerance-ms': { type: 'string', default: '5000' },
    'pause-ms': { type: 'string', default: '3000' },
    yes: { type: 'boolean', default: false },
  },
});

const toleranceMs = Number(values['tolerance-ms']);
const pauseMs = Number(values['pause-ms']);
if (!Number.isSafeInteger(toleranceMs) || !Number.isSafeInteger(pauseMs)) {
  throw new Error('--tolerance-ms and --pause-ms must be whole numbers of milliseconds');
}
const targets = [
  ...(values['s3-bucket'] === undefined ? [] : [['S3', values['s3-bucket']]]),
  ...(values['gcs-bucket'] === undefined ? [] : [['GCS', values['gcs-bucket']]]),
];
if (targets.length === 0) throw new Error('name a bucket: --s3-bucket and/or --gcs-bucket');

if (!values.yes) {
  for (const [service, bucket] of targets) {
    console.log(
      `would write and delete one probe row in the ${service} bucket ${bucket}; pass --yes to run`,
    );
  }
  process.exit(0);
}

const ref = { namespace: 'probe', segment: 'service-clock' };

// The SDKs are the drivers' own dependencies, so they are resolved from each driver package.
const requireFrom = (pkg, name) =>
  createRequire(new URL(`../packages/${pkg}/package.json`, import.meta.url))(name);

/** The raw `Date` and `Last-Modified` text S3 answers a HEAD of the one object under `prefix` with. */
async function rawS3(bucket, prefix) {
  const { S3Client, ListObjectsV2Command, HeadObjectCommand } = requireFrom(
    's3',
    '@aws-sdk/client-s3',
  );
  const client = new S3Client({
    ...(values.region === undefined ? {} : { region: values.region }),
    ...(values.endpoint === undefined ? {} : { endpoint: values.endpoint }),
    forcePathStyle: values['force-path-style'],
  });
  const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
  const keys = (listed.Contents ?? []).map((o) => o.Key);
  if (keys.length !== 1) return `expected one object under ${prefix}, found ${keys.length}`;
  const command = new HeadObjectCommand({ Bucket: bucket, Key: keys[0] });
  let headers;
  command.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      headers = result.response.headers;
      return result;
    },
    { name: 'rawHeaders', step: 'deserialize', priority: 'high' },
  );
  await client.send(command);
  return `Date: ${headers?.date}; Last-Modified: ${headers?.['last-modified']}`;
}

/** The raw `Date` text and `updated` time GCS answers a metadata request for the one object under `prefix` with. */
async function rawGcs(bucket, prefix) {
  const { Storage } = requireFrom('gcs', '@google-cloud/storage');
  const [files] = await new Storage().bucket(bucket).getFiles({ prefix });
  if (files.length !== 1) return `expected one object under ${prefix}, found ${files.length}`;
  const [meta, response] = await files[0].getMetadata();
  const headers = response?.headers;
  const date = typeof headers?.get === 'function' ? headers.get('date') : headers?.date;
  return `Date: ${date}; updated: ${meta.updated}`;
}

/** The registry row of the probe now running, for an interrupt to delete. */
let live;

/** Delete the probe's row under its own token; the prefix holds nothing else. */
async function removeRow() {
  const row = live;
  live = undefined;
  if (row === undefined) return undefined;
  try {
    await row.registry.delete(ref, row.token);
    return undefined;
  } catch (err) {
    return `could not delete the probe row under ${row.prefix}: ${err instanceof Error ? err.name : 'error'}`;
  }
}

process.on('SIGINT', () => {
  void removeRow().then((failure) => {
    if (failure !== undefined) console.log(`FAIL ${failure}`);
    process.exit(130);
  });
});

/** Probe one service's registry; returns the failures it found. */
async function probe(service, bucket) {
  const prefix = `cloudbitmaps-service-clock-probe-${randomBytes(6).toString('hex')}/`;
  console.log(`${service}: probe prefix ${prefix} in bucket ${bucket}`);
  const backend =
    service === 'S3'
      ? new S3Storage({
          bucket,
          prefix,
          ...(values.region === undefined ? {} : { region: values.region }),
          ...(values.endpoint === undefined ? {} : { endpoint: values.endpoint }),
          ...(values['force-path-style'] ? { pathStyle: true } : {}),
        })
      : new GcsStorage({ bucket, prefix });
  const registry = backend.registry;
  const failures = [];
  const { token } = await registry.create(ref, { currentGen: null });
  live = { registry, token, prefix };
  try {
    if (typeof registry.rowAgeMs !== 'function') {
      failures.push('the registry has no rowAgeMs');
      return failures;
    }
    await sleep(pauseMs);
    const first = await registry.rowAgeMs(ref);
    const askedFirst = Date.now();
    await sleep(pauseMs);
    const second = await registry.rowAgeMs(ref);
    const seen = Date.now() - askedFirst;
    console.log(
      `${service}: age ${first} ms then ${second} ms; this machine saw ${seen} ms pass between the two asks`,
    );
    console.log(`${service}: raw ${await (service === 'S3' ? rawS3 : rawGcs)(bucket, prefix)}`);
    for (const age of [first, second]) {
      if (typeof age !== 'number' || !Number.isFinite(age))
        failures.push(`age is not a number: ${String(age)}`);
      else if (age < 0) failures.push(`age is negative: ${age}`);
    }
    if (typeof first === 'number' && typeof second === 'number') {
      if (pauseMs > 0 && first === 0) {
        failures.push(
          `the first age is 0 after a ${pauseMs} ms pause: the Date may lag the write, which the driver clamps to 0`,
        );
      }
      // Whole-second timestamps on one side, so the growth is judged to a couple of seconds.
      if (Math.abs(second - first - pauseMs) > 2500) {
        failures.push(`the age grew by ${second - first} ms over a ${pauseMs} ms pause`);
      }
      if (Math.abs(second - first - seen) > toleranceMs) {
        failures.push(
          `the age grew by ${second - first} ms while this machine saw ${seen} ms pass: more than ${toleranceMs} ms apart`,
        );
      }
      // A rewrite of the row is a new write: the time a grace starts from must move with it.
      const rewritten = await registry.compareAndSwap(ref, live.token, { currentGen: 0 });
      live.token = rewritten.token;
      const afterRewrite = await registry.rowAgeMs(ref);
      console.log(`${service}: age ${afterRewrite} ms right after a compare-and-swap rewrite`);
      if (typeof afterRewrite !== 'number' || !(afterRewrite < second - pauseMs / 2)) {
        failures.push(
          `a rewrite of the row did not move its time: age ${String(afterRewrite)} ms after, ${second} ms before`,
        );
      }
    }
  } finally {
    const failure = await removeRow();
    if (failure !== undefined) failures.push(failure);
  }
  return failures;
}

let failed = false;
for (const [service, bucket] of targets) {
  try {
    const failures = await probe(service, bucket);
    for (const f of failures) console.log(`${service}: FAIL ${f}`);
    if (failures.length === 0) console.log(`${service}: ok`);
    failed ||= failures.length > 0;
  } catch (err) {
    console.log(
      `${service}: FAIL ${err instanceof Error ? `${err.name}: ${err.message}` : 'error'}`,
    );
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
