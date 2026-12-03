import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { ContainerClient } from '@azure/storage-blob';
import { AzureBlobStorage, AZURE_BLOB_STORAGE_OPTION_KEYS } from '@/azure-blob/backend';
import { AzureBlobRegistryDriver, AzureBlobRegistryStore } from '@/azure-blob/registry';
import { ObjectStoreRegistry } from '@/drivers/_shared/object-registry';
import { CountingObjectStore } from '../../helpers/counting';
import { registryObjectKey } from '@/drivers/_shared/object-registry-keys';
import {
  IntegrityError,
  ValidationError,
  WriteConflictError,
  isUnsettledConflict,
} from '@/core/errors';
import { publishGenerationKept } from '@/core/publish';
import type { GenKey, SegmentRef } from '@/core/ports';

/**
 * What an Azure deployment does with a purged registry row, and with an object delete, under each option value.
 *
 * The Azure client retries a create it got no answer to. A row removed for good lets a retried first create that
 * arrives after the purge write the row again under its old token, wrapped key included. So the default keeps a
 * `deleted: true` tombstone, which a create-only write meets and loses to, and removing the row is an opt-out.
 * The object store's own delete stays conditional either way. A fake container applies the conditions as Azure does
 * (409 for a lost create-only write, 412 for a lost `ifMatch`) and stamps each blob and each answer with the
 * service's time, which a test moves.
 */

const restError = (statusCode: number, code: string): Error =>
  Object.assign(new Error(code), { statusCode, code });

interface FakeBlob {
  bytes: Uint8Array;
  etag: string;
  lastModified: number;
}

class FakeContainer {
  readonly blobs = new Map<string, FakeBlob>();
  /** The service's clock: stamps every write, and is the `Date` of every answer. */
  serviceNow = 1_800_000_000_000;
  readonly deletes: Array<{ name: string; ifMatch?: string }> = [];
  lastName = '';
  /** Leave the `Date` out of properties answers. */
  omitDate = false;
  /** Leave the `Last-Modified` out of properties answers. */
  omitLastModified = false;
  /** The exact `Date` header text of properties answers, instead of the service's clock. */
  dateText: string | undefined;
  /** The exact `Last-Modified` header text of properties answers, instead of the blob's time. */
  lastModifiedText: string | undefined;
  /** Every upload, in order, with the conditions it carried. */
  readonly uploads: Array<{ name: string; ifNoneMatch?: string; ifMatch?: string }> = [];
  /**
   * Runs once, in the first create-only upload of a name: the blob is stored first, then the hook runs, then the upload
   * answers `409 BlobAlreadyExists`, as the SDK's retry does when the first copy landed and its answer was lost.
   */
  afterFirstCreate?: (name: string) => Promise<void>;
  /** Fails the next download of any blob with this error, once. */
  failNextDownload?: Error;
  private seq = 0;
  readonly containerName = 'c';

  put(name: string, bytes: Uint8Array): void {
    this.blobs.set(name, { bytes, etag: `"etag-${++this.seq}"`, lastModified: this.serviceNow });
  }

  getBlockBlobClient(name: string): unknown {
    this.lastName = name;
    return {
      url: `https://acct.blob.core.windows.net/c/${name}`,
      download: async () => {
        const fault = this.failNextDownload;
        if (fault !== undefined) {
          this.failNextDownload = undefined;
          throw fault;
        }
        const blob = this.blobs.get(name);
        if (blob === undefined) throw restError(404, 'BlobNotFound');
        return {
          etag: blob.etag,
          contentLength: blob.bytes.length,
          readableStreamBody: Readable.from([Buffer.from(blob.bytes)]),
          _response: { status: 200 },
        };
      },
      getProperties: async () => {
        const blob = this.blobs.get(name);
        if (blob === undefined) throw restError(404, 'BlobNotFound');
        return {
          etag: blob.etag,
          contentLength: blob.bytes.length,
          ...(this.omitLastModified ? {} : { lastModified: new Date(blob.lastModified) }),
          ...(this.omitDate ? {} : { date: new Date(this.serviceNow) }),
          // The raw header text, as the SDK keeps it beside the parsed dates.
          _response: {
            headers: {
              get: (header: string): string | undefined => {
                if (header === 'date') {
                  return this.omitDate
                    ? undefined
                    : (this.dateText ?? new Date(this.serviceNow).toUTCString());
                }
                if (header === 'last-modified') {
                  return this.omitLastModified
                    ? undefined
                    : (this.lastModifiedText ?? new Date(blob.lastModified).toUTCString());
                }
                return undefined;
              },
            },
          },
        };
      },
      upload: async (
        body: Uint8Array,
        length: number,
        opts?: { conditions?: { ifNoneMatch?: string; ifMatch?: string } },
      ) => {
        const cur = this.blobs.get(name);
        const c = opts?.conditions ?? {};
        this.uploads.push({
          name,
          ...(c.ifNoneMatch === undefined ? {} : { ifNoneMatch: c.ifNoneMatch }),
          ...(c.ifMatch === undefined ? {} : { ifMatch: c.ifMatch }),
        });
        const hook = this.afterFirstCreate;
        if (hook !== undefined && c.ifNoneMatch === '*' && cur === undefined) {
          this.afterFirstCreate = undefined;
          this.put(name, Uint8Array.from(body.subarray(0, length)));
          await hook(name);
          throw restError(409, 'BlobAlreadyExists');
        }
        if (c.ifNoneMatch === '*' && cur !== undefined) throw restError(409, 'BlobAlreadyExists');
        if (c.ifMatch !== undefined && (cur === undefined || cur.etag !== c.ifMatch)) {
          throw restError(412, 'ConditionNotMet');
        }
        this.put(name, Uint8Array.from(body.subarray(0, length)));
      },
      delete: async (opts?: { conditions?: { ifMatch?: string } }) => {
        const ifMatch = opts?.conditions?.ifMatch;
        this.deletes.push({ name, ifMatch });
        const cur = this.blobs.get(name);
        if (cur === undefined) throw restError(404, 'BlobNotFound');
        if (ifMatch !== undefined && cur.etag !== ifMatch) throw restError(412, 'ConditionNotMet');
        this.blobs.delete(name);
      },
      deleteIfExists: async () => ({ succeeded: this.blobs.delete(name) }),
    };
  }

  async *listBlobsFlat(opts?: { prefix?: string }): AsyncIterable<{ name: string }> {
    for (const name of [...this.blobs.keys()].sort()) {
      if (name.startsWith(opts?.prefix ?? '')) yield { name };
    }
  }

  client(): ContainerClient {
    return this as unknown as ContainerClient;
  }
}

const ref = { segment: 's:v1' };
const ROW = registryObjectKey(undefined, ref);
const rowText = (c: FakeContainer): string => new TextDecoder().decode(c.blobs.get(ROW)!.bytes);

describe('Azure Blob: the options that decide what a delete does', () => {
  it('by default the storage half deletes conditionally and the registry leaves a tombstone', () => {
    const backend = new AzureBlobStorage({ containerClient: new FakeContainer().client() });
    expect(backend.storage.capabilities().conditionalDelete).toBe(true);
    expect(backend.registry.capabilities().conditionalDelete).toBe(false);
  });

  it('`removeRows: true` makes the registry remove rows and leaves the storage half as it was', () => {
    const backend = new AzureBlobStorage({
      containerClient: new FakeContainer().client(),
      removeRows: true,
    });
    expect(backend.registry.capabilities().conditionalDelete).toBe(true);
    expect(backend.storage.capabilities().conditionalDelete).toBe(true);
  });

  it('`conditionalDelete: false` turns off both halves, whatever `removeRows` says', () => {
    for (const removeRows of [undefined, true, false]) {
      const backend = new AzureBlobStorage({
        containerClient: new FakeContainer().client(),
        conditionalDelete: false,
        ...(removeRows === undefined ? {} : { removeRows }),
      });
      expect(backend.storage.capabilities().conditionalDelete).toBe(false);
      expect(backend.registry.capabilities().conditionalDelete).toBe(false);
    }
  });

  it('`removeRows: false` with the storage half conditional: rows stay, deletes stay conditional', () => {
    const backend = new AzureBlobStorage({
      containerClient: new FakeContainer().client(),
      removeRows: false,
    });
    expect(backend.registry.capabilities().conditionalDelete).toBe(false);
    expect(backend.storage.capabilities().conditionalDelete).toBe(true);
  });

  it('refuses a `removeRows` that is not a boolean, and names the option among the keys it takes', () => {
    expect(AZURE_BLOB_STORAGE_OPTION_KEYS).toContain('removeRows');
    for (const bad of ['yes', 1, null]) {
      expect(
        () =>
          new AzureBlobStorage({
            containerClient: new FakeContainer().client(),
            removeRows: bad as never,
          }),
      ).toThrow(ValidationError);
      expect(
        () =>
          new AzureBlobRegistryDriver({
            containerClient: new FakeContainer().client(),
            removeRows: bad as never,
          }),
      ).toThrow(/^removeRows must be a boolean; got /);
    }
  });
});

describe('Azure Blob: an object delete stays conditional under the default', () => {
  const KEY: GenKey = { segment: 's', generation: 1 };

  it('a stale version is a WriteConflictError and the blob stays', async () => {
    const container = new FakeContainer();
    const { storage } = new AzureBlobStorage({ containerClient: container.client() });
    await storage.delete(KEY, { ifVersion: '"v0"' }); // learns the blob name from the request
    container.put(container.lastName, new Uint8Array([1]));
    await expect(storage.delete(KEY, { ifVersion: '"stale"' })).rejects.toBeInstanceOf(
      WriteConflictError,
    );
    expect(container.blobs.has(container.lastName)).toBe(true);
    const etag = container.blobs.get(container.lastName)!.etag;
    await storage.delete(KEY, { ifVersion: etag });
    expect(container.blobs.size).toBe(0);
    expect(container.deletes.at(-1)).toEqual({ name: container.lastName, ifMatch: etag });
  });
});

describe('Azure Blob: a purged row under the default', () => {
  it('stays as a deleted tombstone: no Delete Blob is sent, and a read finds no row', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({ containerClient: container.client() });
    const { token } = await registry.create(ref, { currentGen: 0 });
    await registry.delete(ref, token);
    expect(container.deletes).toEqual([]);
    expect(container.blobs.has(ROW)).toBe(true);
    expect(JSON.parse(rowText(container))).toMatchObject({ deleted: true });
    expect(await registry.get(ref)).toBeNull();
  });

  it('refuses the replayed create: a create-only write over it conflicts and writes nothing', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({ containerClient: container.client() });
    const first = await registry.create(ref, { currentGen: 0 });
    const original = container.blobs.get(ROW)!.bytes;
    await registry.delete(ref, first.token);
    const tombstone = container.blobs.get(ROW)!;
    // The retried request: the same bytes the first create sent, create-only, arriving after the purge.
    const replay = new AzureBlobRegistryStore(container.client(), 0, false);
    await expect(replay.write(ROW, original, 'absent')).rejects.toBeInstanceOf(WriteConflictError);
    expect(container.blobs.get(ROW)).toBe(tombstone);
    expect(await registry.get(ref)).toBeNull();
  });

  it('still lets a new create reuse the name, over the tombstone and under its version', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({ containerClient: container.client() });
    const first = await registry.create(ref, { currentGen: 0 });
    await registry.delete(ref, first.token);
    const again = await registry.create(ref, { currentGen: 0 });
    expect(again.token).not.toBe(first.token);
    expect(await registry.get(ref)).toMatchObject({ token: again.token });
  });
});

describe('Azure Blob: a purged row with `removeRows: true`', () => {
  it('is removed for good, by a Delete Blob under the ETag it read', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({
      containerClient: container.client(),
      removeRows: true,
    });
    const { token } = await registry.create(ref, { currentGen: 0 });
    const etag = container.blobs.get(ROW)!.etag;
    await registry.delete(ref, token);
    expect(container.deletes).toEqual([{ name: ROW, ifMatch: etag }]);
    expect(container.blobs.has(ROW)).toBe(false);
  });

  it('is the case the default closes: the replayed create-only write succeeds once the row is gone', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({
      containerClient: container.client(),
      removeRows: true,
    });
    const first = await registry.create(ref, { currentGen: 0 });
    const original = container.blobs.get(ROW)!.bytes;
    await registry.delete(ref, first.token);
    const replay = new AzureBlobRegistryStore(container.client(), 0, true);
    await expect(replay.write(ROW, original, 'absent')).resolves.toBeUndefined();
    expect(await registry.get(ref)).toMatchObject({ token: first.token });
  });
});

describe("Azure Blob: a row's age by the service's clock", () => {
  it('is the service Date less the blob Last-Modified, from one properties request', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({
      containerClient: container.client(),
      removeRows: true,
    });
    await registry.create(ref, { currentGen: 0 });
    container.serviceNow += 7_000;
    expect(await registry.rowAgeMs!(ref)).toBe(7_000);
  });

  it('is not the local clock: a `now` set far ahead changes nothing', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({
      containerClient: container.client(),
      removeRows: true,
      now: () => Date.now() + 10 * 3_600_000,
    });
    await registry.create(ref, { currentGen: 0 });
    container.serviceNow += 1_000;
    expect(await registry.rowAgeMs!(ref)).toBe(1_000);
  });

  it('is a method of the Azure registry, not a field a base class could leave as undefined', async () => {
    const { registry } = new AzureBlobStorage({ containerClient: new FakeContainer().client() });
    expect(typeof registry.rowAgeMs).toBe('function');
    expect(Object.hasOwn(registry, 'rowAgeMs')).toBe(false);
    expect(Object.hasOwn(Object.getPrototypeOf(registry) as object, 'rowAgeMs')).toBe(true);
    // The base class offers none: a registry built on it directly has no service clock to ask.
    expect(
      new ObjectStoreRegistry(new CountingObjectStore(0), undefined, () => 0),
    ).not.toHaveProperty('rowAgeMs');
  });

  it('refuses a ref with a key it does not take, as every other call does, and keys by the prefix', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({
      containerClient: container.client(),
      prefix: 'p',
      removeRows: true,
    });
    const typo = { segment: 'a', namspace: 'eu' } as unknown as SegmentRef;
    await expect(registry.rowAgeMs!(typo)).rejects.toBeInstanceOf(ValidationError);
    await expect(registry.rowAgeMs!(typo)).rejects.toThrow(
      'unknown key "namspace" in the segment ref',
    );
    await registry.create(ref, { currentGen: 0 });
    container.serviceNow += 3_000;
    expect([...container.blobs.keys()].every((k) => k.startsWith('p'))).toBe(true);
    expect(await registry.rowAgeMs!(ref)).toBe(3_000);
  });

  it('is null when there is no blob', async () => {
    const { registry } = new AzureBlobStorage({
      containerClient: new FakeContainer().client(),
      removeRows: true,
    });
    expect(await registry.rowAgeMs!(ref)).toBeNull();
  });

  it('is refused, not read as zero, when the answer carries no Date', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({
      containerClient: container.client(),
      removeRows: true,
    });
    await registry.create(ref, { currentGen: 0 });
    container.omitDate = true;
    await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
  });

  it('is refused, not read as an age, when the answer carries no Last-Modified', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({
      containerClient: container.client(),
      removeRows: true,
    });
    await registry.create(ref, { currentGen: 0 });
    container.omitLastModified = true;
    await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
  });

  it.each(['2099', '1', 'Thu, 03 Dec 2026 10:00:07'])(
    'is refused when the Date or the Last-Modified text is %j, not an HTTP date',
    async (text) => {
      const container = new FakeContainer();
      const { registry } = new AzureBlobStorage({
        containerClient: container.client(),
        removeRows: true,
      });
      await registry.create(ref, { currentGen: 0 });
      container.dateText = text;
      await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
      container.dateText = undefined;
      container.lastModifiedText = text;
      await expect(registry.rowAgeMs!(ref)).rejects.toBeInstanceOf(IntegrityError);
    },
  );

  it('is never negative: a service Date before the blob Last-Modified is an age of zero', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({
      containerClient: container.client(),
      removeRows: true,
    });
    await registry.create(ref, { currentGen: 0 });
    container.serviceNow -= 5_000;
    expect(await registry.rowAgeMs!(ref)).toBe(0);
  });
});

describe("Azure Blob: a first create's own retry meets the purge of its row", () => {
  const W = { keyId: 'k', wrapped: 'd3JhcHBlZA==' };

  /** A container whose first create of the row lands, is purged by another process, and answers 409 to the retry. */
  function replayed(): FakeContainer {
    const container = new FakeContainer();
    const other = new AzureBlobStorage({ containerClient: container.client() }).registry;
    container.afterFirstCreate = async () => {
      await other.delete(ref);
    };
    return container;
  }

  it('is refused as an unsettled conflict, and the tombstone stays', async () => {
    const container = replayed();
    const { registry } = new AzureBlobStorage({ containerClient: container.client() });
    const err = await registry
      .create(ref, { currentGen: 0, wrappedDeks: [W] }, { held: null })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WriteConflictError);
    expect(isUnsettledConflict(err)).toBe(true);
    const row = JSON.parse(rowText(container)) as Record<string, unknown>;
    expect(row).toMatchObject({ deleted: true });
    expect(JSON.stringify(row)).not.toContain('wrappedDeks');
    const tombstoneAt = container.uploads.findIndex((u) => u.ifMatch !== undefined);
    expect(tombstoneAt).toBeGreaterThan(0);
    expect(container.uploads.slice(tombstoneAt + 1)).toEqual([]);
  });

  it('is not the case of a name purged before the call began: that create goes over the tombstone', async () => {
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({ containerClient: container.client() });
    const first = await registry.create(ref, { currentGen: 0 });
    await registry.delete(ref, first.token);
    const again = await registry.create(ref, { currentGen: 0, wrappedDeks: [W] }, { held: null });
    expect(again.token).not.toBe(first.token);
    expect(await registry.get(ref)).toMatchObject({ token: again.token, wrappedDeks: [W] });
  });

  it('a first load over a name purged earlier, whose read of the row then faults, is refused and not retried', async () => {
    // The conflict is the create-only write's own answer, and the tombstone it met is from before the call: the read
    // that would say so is the one that faulted. A retry could not tell that tombstone from the purge of its own row,
    // so the call ends refused, with the tombstone as it was, and the caller loads again.
    const container = new FakeContainer();
    const { registry } = new AzureBlobStorage({ containerClient: container.client() });
    const first = await registry.create(ref, { currentGen: 0 });
    await registry.delete(ref, first.token);
    const uploadsBefore = container.uploads.length;
    container.failNextDownload = restError(503, 'ServerBusy');
    const out = await publishGenerationKept(
      registry,
      { ...ref, generation: 0 },
      { row: null, expectAbsent: true, wrappedDeks: [W], footerCrc: 1, writeId: 'ab'.repeat(16) },
    );
    expect(out.published).toBe(false);
    expect(container.uploads.slice(uploadsBefore)).toEqual([{ name: ROW, ifNoneMatch: '*' }]);
    expect(JSON.parse(rowText(container))).toMatchObject({ deleted: true });
    expect(await registry.get(ref)).toBeNull();
  });

  it('is refused by the publish too, which leaves the tombstone and reports not published', async () => {
    const container = replayed();
    const { registry } = new AzureBlobStorage({ containerClient: container.client() });
    const out = await publishGenerationKept(
      registry,
      { ...ref, generation: 0 },
      { row: null, expectAbsent: true, wrappedDeks: [W], footerCrc: 1, writeId: 'ab'.repeat(16) },
    );
    expect(out.published).toBe(false);
    expect(JSON.parse(rowText(container))).toMatchObject({ deleted: true });
    expect(await registry.get(ref)).toBeNull();
  });
});
