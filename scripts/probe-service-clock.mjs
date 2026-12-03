/*
 * Real-service probe for the registry's service clock (`rowAgeMs`) on S3 and GCS.
 *
 * Why it exists: `rowAgeMs` reads an object's own write time and the `Date` of the response that reports it, and
 * trusts the two to come from one clock. The unit tests run over stubs that answer both, so they cannot show that a
 * real service sends both headers, or that they agree. Run this against a real bucket before shipping a change to
 * either driver's `rowAgeMs`. It is NOT part of CI and NOT run by any pnpm script: it writes to a bucket.
 *
 * What it does, per service you name: writes one throwaway registry row under a prefix of its own
 * (`cloudbitmaps-service-clock-probe-<random>/`), asks `rowAgeMs` for it twice with a pause between, checks that the
 * age is a number, that it is not negative, that it grew by about the pause, and that it is close to the time this
 * machine saw pass since the write (within `--tolerance-ms`, default 120000, so a machine clock that is off by a few
 * seconds still passes while one an hour off does not), and then deletes the row it wrote (where the registry leaves a tombstone, as GCS does by default, a
 * `deleted: true` object of a few bytes stays under the probe's prefix, which you may remove). It prints what it saw and
 * exits 1 when any check fails. It never reads or prints a credential: both SDKs find theirs in the usual places.
 *
 * Run (after `pnpm build`), with the bucket names and an explicit go:
 *
 *   node scripts/probe-service-clock.mjs --s3-bucket my-bucket --gcs-bucket my-other-bucket --yes
 *   node scripts/probe-service-clock.mjs --s3-bucket my-bucket --region eu-west-1 --yes
 *
 * Without `--yes` it prints what it would do and exits 0 without touching anything.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { S3Storage } from '../packages/s3/dist/index.js';
import { GcsStorage } from '../packages/gcs/dist/index.js';

const { values } = parseArgs({
  options: {
    's3-bucket': { type: 'string' },
    'gcs-bucket': { type: 'string' },
    region: { type: 'string' },
    'tolerance-ms': { type: 'string', default: '120000' },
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

/** Probe one service's registry; returns the failures it found. */
async function probe(service, bucket) {
  const prefix = `cloudbitmaps-service-clock-probe-${randomBytes(6).toString('hex')}/`;
  const backend =
    service === 'S3'
      ? new S3Storage({
          bucket,
          prefix,
          ...(values.region === undefined ? {} : { region: values.region }),
        })
      : new GcsStorage({ bucket, prefix });
  const registry = backend.registry;
  const failures = [];
  const { token } = await registry.create(ref, { currentGen: null });
  const wrote = Date.now();
  try {
    if (typeof registry.rowAgeMs !== 'function') {
      failures.push('the registry has no rowAgeMs');
      return failures;
    }
    await sleep(pauseMs);
    const first = await registry.rowAgeMs(ref);
    await sleep(pauseMs);
    const second = await registry.rowAgeMs(ref);
    const seen = Date.now() - wrote;
    console.log(
      `${service}: age ${first} ms then ${second} ms; this machine saw ${seen} ms since the write`,
    );
    for (const age of [first, second]) {
      if (typeof age !== 'number' || !Number.isFinite(age))
        failures.push(`age is not a number: ${String(age)}`);
      else if (age < 0) failures.push(`age is negative: ${age}`);
    }
    if (typeof first === 'number' && typeof second === 'number') {
      // Whole-second timestamps on one side, so the growth is judged to a couple of seconds.
      if (Math.abs(second - first - pauseMs) > 2500) {
        failures.push(`the age grew by ${second - first} ms over a ${pauseMs} ms pause`);
      }
      if (Math.abs(second - seen) > toleranceMs) {
        failures.push(
          `the age (${second} ms) is more than ${toleranceMs} ms from the time seen here (${seen} ms)`,
        );
      }
    }
  } finally {
    // The row this run wrote, deleted under its own token; the prefix holds nothing else.
    await registry.delete(ref, token).catch((err) => {
      failures.push(
        `could not delete the probe row under ${prefix}: ${err instanceof Error ? err.name : 'error'}`,
      );
    });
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
