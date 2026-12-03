import { describe, expect, it } from 'vitest';
import { S3RegistryDriver } from '@/s3/registry';
import { IntegrityError, TransientError, ValidationError } from '@/core/errors';
import { publishGenerationKept } from '@/core/publish';
import { setSegmentRetention } from '@/core/retention';
import { retireExpired, type RetireExpiredResult } from '@/core/retention-sweep';
import type { SegmentRef } from '@/core/ports';
import { MemoryStorageDriver } from '@/drivers/memory';
import { STUB_BUCKET, StubS3Bucket } from '../../helpers/s3-bucket-stub';

/**
 * The retention sweep judges a purged row's grace by S3's own clock, through the real SDK over a stub transport.
 *
 * A registry row is written once, and a throttled first create can land after the load's publish has read the row as
 * absent. The publish then waits and sends again, and in that time another process can retire the row and purge it.
 * A sweeper whose clock runs ahead of the service's by more than the grace would purge a row the service says is
 * seconds old, and the publish's resend would write the row again, wrapped key and all, over a purge that had
 * crypto-shredded it. `rowAgeMs` is the service's answer: `Last-Modified` against the `Date` of the same response.
 */

const ref: SegmentRef = { namespace: 'ns', segment: 's' };
const DAY = 86_400_000;
const T0 = 1_790_000_000_000;
const RETENTION = 2 * DAY;
const GRACE = 10 * DAY;
const W = { keyId: 'k', wrapped: 'd3JhcHBlZA==' };
const isRow = (k: string): boolean => k.startsWith('registry/');

function registryOver(
  bucket: StubS3Bucket,
  options: { prefix?: string; now?: () => number; conditionalDelete?: boolean } = {},
) {
  return new S3RegistryDriver({
    client: bucket.client(),
    bucket: STUB_BUCKET,
    conditionalDelete: true,
    ...options,
  });
}

/**
 * A first create throttled and held, then landed while the publish waits to send again, with a sweeper whose clock runs
 * `GRACE + 1` ahead retiring the row and purging it in that wait. `keyed` gives the publish a wrapped key to record.
 */
async function replayedAfterPurge(keyed: boolean, conditionalDelete = true) {
  const bucket = new StubS3Bucket();
  let t = T0;
  const registry = registryOver(bucket, { now: () => t, conditionalDelete });
  const storage = new MemoryStorageDriver();
  await storage.putImmutable({ ...ref, generation: 0 }, (sink) => sink.write(new Uint8Array([1])));
  const sweeps: RetireExpiredResult[] = [];
  bucket.arm('PutObject', 'throttle-and-hold', isRow);
  const out = await publishGenerationKept(
    registry,
    { ...ref, generation: 0 },
    {
      row: null,
      expectAbsent: true,
      ...(keyed ? { wrappedDeks: [W], writeId: 'ab'.repeat(16) } : {}),
      footerCrc: 1,
      clock: {
        sleep: async () => {
          await bucket.landHeld();
          await setSegmentRetention(ref, { registry }, { expiresAt: t + RETENTION });
          t += RETENTION + 1;
          sweeps.push(
            await retireExpired({ registry, storage }, { now: t, tombstoneGraceMs: GRACE }),
          );
          t += GRACE + 1; // the sweeper's clock, ahead of the service's, which did not move
          sweeps.push(
            await retireExpired({ registry, storage }, { now: t, tombstoneGraceMs: GRACE }),
          );
        },
      },
    },
  );
  const rowKey = [...bucket.objects.keys()].find(isRow);
  const rowText =
    rowKey === undefined ? undefined : new TextDecoder().decode(bucket.objects.get(rowKey)!.body);
  /** One more sweep, the service's own clock moved on by `serviceMs` first. */
  const sweepAfter = async (serviceMs: number): Promise<RetireExpiredResult> => {
    bucket.serviceNow += serviceMs;
    return retireExpired({ registry, storage }, { now: t, tombstoneGraceMs: GRACE });
  };
  return { out, sweeps, registry, storage, rowText, sweepAfter };
}

describe('S3: a sweeper whose clock is ahead cannot purge a row the service says is new', () => {
  it('a keyed first create that lands in the wait is not written back over its purge', async () => {
    const { out, sweeps, registry, rowText } = await replayedAfterPurge(true);
    expect(sweeps.map((s) => s.retired)).toEqual([1, 0]);
    expect(out.published).toBe(false);
    expect(sweeps[1]!.tombstonesPurged).toBe(0);
    // Left because the service says the row is young, not because its age could not be read.
    expect(sweeps[1]!.purgeFaults).toBe(0);
    expect((await registry.get(ref))?.status).toBe('destroyed');
    expect(rowText).not.toContain('wrappedDeks');
  });

  it('purges the same row once the service itself says the grace has passed', async () => {
    const { sweeps, sweepAfter } = await replayedAfterPurge(true);
    expect(sweeps[1]!.tombstonesPurged).toBe(0);
    const later = await sweepAfter(GRACE);
    expect(later.purgeFaults).toBe(0);
    expect(later.tombstonesPurged).toBe(1);
  });

  it('holds with a registry that keeps tombstones, and purges once the service agrees', async () => {
    const { out, sweeps, registry, rowText, sweepAfter } = await replayedAfterPurge(true, false);
    expect(out.published).toBe(false);
    expect(sweeps[1]!.tombstonesPurged).toBe(0);
    expect(sweeps[1]!.purgeFaults).toBe(0);
    expect((await registry.get(ref))?.status).toBe('destroyed');
    expect(rowText).not.toContain('wrappedDeks');
    expect((await sweepAfter(GRACE)).tombstonesPurged).toBe(1);
  });

  it('a cleartext first create that lands in the wait is not written back over a deleted object', async () => {
    const { out, sweeps, registry, storage } = await replayedAfterPurge(false);
    expect(out.published).toBe(false);
    expect(sweeps[1]!.tombstonesPurged).toBe(0);
    expect(sweeps[1]!.purgeFaults).toBe(0);
    expect((await registry.get(ref))?.status).toBe('destroyed');
    const left: number[] = [];
    for await (const k of storage.list(ref)) left.push(k.generation);
    expect(left).toEqual([]);
  });
});

describe("S3: a row's age by the service's clock", () => {
  const seed = async (bucket: StubS3Bucket, registry: S3RegistryDriver) => {
    await registry.create(ref, { currentGen: 0 });
    bucket.serviceNow += 3_000;
  };

  it("is the answer's Date minus the object's Last-Modified, whatever the caller's clock says", async () => {
    const bucket = new StubS3Bucket();
    const registry = registryOver(bucket, { now: () => 0 });
    await seed(bucket, registry);
    expect(await registry.rowAgeMs!(ref)).toBe(3_000);
  });

  it('is null when there is no object', async () => {
    expect(await registryOver(new StubS3Bucket()).rowAgeMs!(ref)).toBeNull();
  });

  it("asks for the row's own key, under the registry's prefix", async () => {
    const bucket = new StubS3Bucket();
    const registry = registryOver(bucket, { prefix: 'p/' });
    await seed(bucket, registry);
    await registry.rowAgeMs!(ref);
    const rowKey = [...bucket.objects.keys()].find((k) => k.includes('registry/'))!;
    expect(rowKey.startsWith('p/')).toBe(true);
    expect(bucket.sent.filter((s) => s.op === 'HeadObject').map((s) => s.key)).toEqual([rowKey]);
  });

  it('refuses a ref the registry would not take, as every other call does', async () => {
    const bucket = new StubS3Bucket();
    const registry = registryOver(bucket);
    const typo = { segment: 'a', namspace: 'eu' } as unknown as SegmentRef;
    await expect(registry.rowAgeMs!(typo)).rejects.toBeInstanceOf(ValidationError);
    await expect(registry.rowAgeMs!(typo)).rejects.toThrow(
      'unknown key "namspace" in the segment ref',
    );
  });

  it('is refused, not read as zero, when the answer carries no Date', async () => {
    const bucket = new StubS3Bucket();
    const registry = registryOver(bucket);
    await seed(bucket, registry);
    bucket.omitDate = true;
    await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
  });

  it('is refused, not read as an age, when the answer carries no Last-Modified', async () => {
    const bucket = new StubS3Bucket();
    const registry = registryOver(bucket);
    await seed(bucket, registry);
    bucket.omitLastModified = true;
    await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
  });

  it('is refused when the Date cannot be parsed', async () => {
    const bucket = new StubS3Bucket();
    const registry = registryOver(bucket);
    await seed(bucket, registry);
    bucket.dateText = 'not a date';
    await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
  });

  it.each(['2099', '1', 'Thu, 03 Dec 2026 10:00:07'])(
    'is refused when the Date or the Last-Modified text is %j, not an HTTP date',
    async (text) => {
      const bucket = new StubS3Bucket();
      const registry = registryOver(bucket);
      await seed(bucket, registry);
      bucket.dateText = text;
      await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
      bucket.dateText = undefined;
      bucket.lastModifiedText = text;
      await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
    },
  );

  it('reads the Date of the final response when a throttled request is retried', async () => {
    const bucket = new StubS3Bucket();
    const registry = registryOver(bucket);
    await seed(bucket, registry);
    bucket.arm('HeadObject', 'throttle');
    expect(await registry.rowAgeMs!(ref)).toBe(3_000);
    expect(bucket.count('HeadObject')).toBe(2);
  });

  it('is cut off at readTimeoutMs, and the request carries an abort signal', async () => {
    const bucket = new StubS3Bucket();
    const client = bucket.client();
    const options: unknown[] = [];
    client.send = ((_command: unknown, o: unknown) => {
      options.push(o);
      return new Promise(() => undefined);
    }) as never;
    const registry = new S3RegistryDriver({ client, bucket: STUB_BUCKET, readTimeoutMs: 5 });
    await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(TransientError);
    expect((options[0] as { abortSignal?: AbortSignal }).abortSignal).toBeInstanceOf(AbortSignal);
  });

  it("is never negative: a service Date before the object's Last-Modified is an age of zero", async () => {
    const bucket = new StubS3Bucket();
    const registry = registryOver(bucket);
    await seed(bucket, registry);
    bucket.serviceNow -= 10_000;
    expect(await registry.rowAgeMs!(ref)).toBe(0);
  });

  it('is a method of the registry, not a field of an instance, so no base class shadows it', () => {
    const registry = registryOver(new StubS3Bucket());
    expect(Object.prototype.hasOwnProperty.call(registry, 'rowAgeMs')).toBe(false);
    expect(typeof registry.rowAgeMs).toBe('function');
  });

  it('works on a client built with cacheMiddleware, which reuses a handler it resolved first', async () => {
    const bucket = new StubS3Bucket();
    const registry = new S3RegistryDriver({
      client: bucket.client({ cacheMiddleware: true }),
      bucket: STUB_BUCKET,
      conditionalDelete: true,
    });
    await seed(bucket, registry);
    expect(await registry.rowAgeMs!(ref)).toBe(3_000);
    expect(await registry.rowAgeMs!(ref)).toBe(3_000);
  });
});
