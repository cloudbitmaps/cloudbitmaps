import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GcsRegistryDriver } from '@/gcs/registry';
import { IntegrityError, ValidationError } from '@/core/errors';
import { publishGenerationKept } from '@/core/publish';
import { setSegmentRetention } from '@/core/retention';
import { retireExpired, type RetireExpiredResult } from '@/core/retention-sweep';
import type { SegmentRef } from '@/core/ports';
import { MemoryStorageDriver } from '@/drivers/memory';
import { STUB_GCS_BUCKET, StubGcsService } from '../../helpers/gcs-stub';

/**
 * The retention sweep judges a purged row's grace by GCS's own clock, through a real `@google-cloud/storage` client
 * over a stub of the JSON API.
 *
 * A registry row is written once, and a throttled first create can land after the load's publish has read the row as
 * absent. The publish then waits and sends again, and in that time another process can retire the row and purge it to
 * a tombstone, which the resend writes over. A sweeper whose clock runs ahead of the service's by more than the grace
 * would purge a row the service says is seconds old, and the resend would write the row again, wrapped key and all,
 * over a purge that had crypto-shredded it. `rowAgeMs` is the service's answer: the object's `updated` against the
 * `Date` of the same response.
 */

const ref: SegmentRef = { namespace: 'ns', segment: 's' };
const DAY = 86_400_000;
const T0 = 1_790_000_000_000;
const RETENTION = 2 * DAY;
const GRACE = 10 * DAY;
const W = { keyId: 'k', wrapped: 'd3JhcHBlZA==' };
const isRow = (n: string): boolean => n.startsWith('registry/');

let stub: StubGcsService;
beforeEach(async () => {
  stub = new StubGcsService();
  await stub.start();
});
afterEach(async () => {
  await stub.stop();
});

function registryOver(options: { prefix?: string; now?: () => number } = {}) {
  return new GcsRegistryDriver({ storage: stub.client(), bucket: STUB_GCS_BUCKET, ...options });
}

/**
 * A first create throttled and held, then landed while the publish waits to send again, with a sweeper whose clock runs
 * `GRACE + 1` ahead retiring the row and purging it in that wait. `keyed` gives the publish a wrapped key to record.
 */
async function replayedAfterPurge(keyed: boolean) {
  let t = T0;
  const registry = registryOver({ now: () => t });
  const storage = new MemoryStorageDriver();
  await storage.putImmutable({ ...ref, generation: 0 }, (sink) => sink.write(new Uint8Array([1])));
  const sweeps: RetireExpiredResult[] = [];
  stub.arm({ status: 429, hold: true, name: isRow });
  const out = await publishGenerationKept(
    registry,
    { ...ref, generation: 0 },
    {
      row: null,
      expectAbsent: true,
      ...(keyed ? { wrappedDeks: [W] } : {}),
      footerCrc: 1,
      clock: {
        sleep: async () => {
          stub.landHeld();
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
  const rowName = [...stub.objects.keys()].find(isRow);
  const rowText =
    rowName === undefined ? undefined : stub.objects.get(rowName)!.body.toString('utf8');
  return { out, sweeps, registry, storage, rowText };
}

describe('GCS: a sweeper whose clock is ahead cannot purge a row the service says is new', () => {
  it('a keyed first create that lands in the wait is not written back over its purge', async () => {
    const { out, sweeps, registry, rowText } = await replayedAfterPurge(true);
    expect(sweeps.map((s) => s.retired)).toEqual([1, 0]);
    expect(out.published).toBe(false);
    expect(sweeps[1]!.tombstonesPurged).toBe(0);
    expect((await registry.get(ref))?.status).toBe('destroyed');
    expect(rowText).not.toContain('wrappedDeks');
  });

  it('a cleartext first create that lands in the wait is not written back over a deleted object', async () => {
    const { out, sweeps, registry, storage } = await replayedAfterPurge(false);
    expect(out.published).toBe(false);
    expect(sweeps[1]!.tombstonesPurged).toBe(0);
    expect((await registry.get(ref))?.status).toBe('destroyed');
    const left: number[] = [];
    for await (const k of storage.list(ref)) left.push(k.generation);
    expect(left).toEqual([]);
  });
});

describe("GCS: a row's age by the service's clock", () => {
  const seed = async (registry: GcsRegistryDriver) => {
    await registry.create(ref, { currentGen: 0 });
    stub.serviceNow += 3_000;
  };

  it("is the answer's Date minus the object's updated time, whatever the caller's clock says", async () => {
    const registry = registryOver({ now: () => 0 });
    await seed(registry);
    expect(await registry.rowAgeMs!(ref)).toBe(3_000);
  });

  it('is null when there is no object', async () => {
    expect(await registryOver().rowAgeMs!(ref)).toBeNull();
  });

  it("asks for the row's own object, under the registry's prefix", async () => {
    const registry = registryOver({ prefix: 'p/' });
    await seed(registry);
    await registry.rowAgeMs!(ref);
    const rowName = [...stub.objects.keys()].find((k) => k.includes('registry/'))!;
    expect(rowName.startsWith('p/')).toBe(true);
    expect(stub.sent.filter((s) => s.op === 'metadata').map((s) => s.name)).toEqual([rowName]);
  });

  it('refuses a ref the registry would not take, as every other call does', async () => {
    const registry = registryOver();
    const typo = { segment: 'a', namspace: 'eu' } as unknown as SegmentRef;
    await expect(registry.rowAgeMs!(typo)).rejects.toBeInstanceOf(ValidationError);
    await expect(registry.rowAgeMs!(typo)).rejects.toThrow(
      'unknown key "namspace" in the segment ref',
    );
  });

  it('is refused, not read as zero, when the answer carries no Date', async () => {
    const registry = registryOver();
    await seed(registry);
    stub.omitDate = true;
    await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
  });

  it('is refused, not read as an age, when the metadata carries no updated time', async () => {
    const registry = registryOver();
    await seed(registry);
    stub.omitUpdated = true;
    await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
  });

  it("is never negative: a service Date before the object's updated time is an age of zero", async () => {
    const registry = registryOver();
    await seed(registry);
    stub.serviceNow -= 10_000;
    expect(await registry.rowAgeMs!(ref)).toBe(0);
  });

  it('is a method of the registry, not a field of an instance, so no base class shadows it', () => {
    const registry = registryOver();
    expect(Object.prototype.hasOwnProperty.call(registry, 'rowAgeMs')).toBe(false);
    expect(typeof registry.rowAgeMs).toBe('function');
  });
});
