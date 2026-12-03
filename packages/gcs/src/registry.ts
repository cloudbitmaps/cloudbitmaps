/**
 * `GcsRegistryDriver` — an {@link IRegistryDriver} over Google Cloud Storage.
 *
 * Lets a **GCS deployment run on one bucket alone** — storage `.crbm` generations and the registry in the same
 * place, with no second cloud involved.
 *
 * The protocol (an ABA-safe OCC token, the delete and its tombstone, the bounded retry, the key layout) lives once
 * in {@link ObjectStoreRegistry}; this file is only the I/O calls GCS makes. A delete removes a row for good, under
 * `ifGenerationMatch: <generation>`, when `conditionalDelete` is `true`. It is off by default, on the public endpoint too:
 * no run against real GCS has verified that the service applies the precondition to a delete, and fake-gcs-server
 * accepts it and ignores it, so CI cannot show it.
 *
 * **The atomic swap is offloaded to GCS's object preconditions.** `ifGenerationMatch: 0` is create-only
 * ("only if it does not exist") and `ifGenerationMatch: <generation>` is compare-and-swap — the same pair S3
 * spells `If-None-Match: *` / `If-Match: <etag>`. A lost race returns `412` → {@link WriteConflictError}. Each write
 * is one request sent once ({@link saveOnce}), so a `412` means another write got there first, never this one meeting
 * itself after a lost response. A transient failure reaches the caller as {@link TransientError}: the write may or may
 * not have landed, and the caller re-reads the row to learn where it stands.
 *
 * **The version fence is the object's `generation`, not its ETag**: GCS mutates the generation on every
 * overwrite and it is the value `ifGenerationMatch` compares, so it is the only correct fence here. (Note
 * the unrelated collision of vocabulary — a GCS *object generation* has nothing to do with a CloudBitmaps
 * `.crbm` *generation*.) Reads are strongly consistent, satisfying the registry's `strongRead` contract.
 *
 * **Deployment requirements** (a policy that violates these silently corrupts the registry):
 * - The principal needs `storage.objects.get`, `create`, `update`, `list` and, to remove rows, `delete` on the
 *   bucket. Without `list`
 *   the registry cannot enumerate, and a missing-object read may surface as `403` rather than `404`.
 * - **Do not apply an Object Lifecycle rule to the `registry/` prefix that deletes a live object** (one on
 *   noncurrent versions only is safe), and do not enable a retention
 *   policy that blocks overwrite or deletion; see {@link ObjectStoreRegistry}.
 * - Object versioning is neither required nor used; the driver always reads the live generation. A read is one
 *   GET whose `x-goog-generation` header and body describe the same object, so a concurrent overwrite is simply
 *   observed as the older or the newer row, never as a torn pair or a missing one.
 */
import {
  IntegrityError,
  MAX_ROW_BYTES,
  ObjectStoreRegistry,
  TransientError,
  WriteConflictError,
  normalizeObjectPrefix,
  requireBool,
  toTransient,
} from '@cloudbitmaps/core/driver-kit';
import type { ObjectRegistryStore, ObjectRow, SegmentRef } from '@cloudbitmaps/core/driver-kit';
import type { Storage } from '@google-cloud/storage';
import {
  asMissingBucket,
  missingBucketError,
  isNotFound,
  isPreconditionFailed,
  isTransient,
  transientFaultMessage,
} from './gcs-errors';
import { BucketPresence } from './bucket-presence';
import { crc32cBase64 } from './crc32c';
import { retryDownload } from './download-retry';
import { scrubCredentials } from './scrub-error';
import { downloadFile, readOnce, singleHeader } from './read-once';
import { ReadTimedOut, resolveReadTimeoutMs, startDeadline, withDeadline } from './read-timeout';
import { saveOnce } from './send-once';

interface GcsRegistryDriverOptions {
  /** A constructed `@google-cloud/storage` `Storage` client (point `apiEndpoint` at fake-gcs-server locally). */
  readonly storage: Storage;
  /** The client the downloads go through; `storage` when absent (see `GcsStorageDriverOptions.readStorage`). */
  readonly readStorage?: Storage;
  /** Target bucket (must already exist). */
  readonly bucket: string;
  /** Optional object-name prefix under which all registry objects live (e.g. `cloudbitmaps/`). */
  readonly prefix?: string;
  /** Injected clock for `createdAt`/`updatedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Cut off a read of a registry row once it has run this long, in milliseconds, every attempt included; `0` (the
   * default) sets no timeout. Timed as the storage driver's reads are (see `GcsStorageDriverOptions.readTimeoutMs`);
   * the writes and listings are not timed.
   */
  readonly readTimeoutMs?: number;
  /**
   * Whether a delete removes a row for good, by an object delete sent with `ifGenerationMatch: <the generation it
   * read>`, rather than leaving a tombstone. Defaults to `false`, on the public endpoint too: whether real GCS applies
   * `ifGenerationMatch` to a delete has not been verified by a run against the service, and fake-gcs-server accepts the
   * precondition and ignores it, so CI cannot show it. Set `true` to remove rows for good.
   */
  readonly conditionalDelete?: boolean;
}

/** The calls {@link ObjectStoreRegistry} needs, in GCS's dialect. Exported for the tests that drive one directly. */
export class GcsRegistryStore implements ObjectRegistryStore {
  readonly label = 'GCS';
  private readonly presence: BucketPresence;

  constructor(
    private readonly storage: Storage,
    private readonly readStorage: Storage,
    private readonly bucket: string,
    private readonly readTimeoutMs: number,
    readonly conditionalDelete: boolean,
  ) {
    this.presence = new BucketPresence(storage, bucket);
  }

  /** A handle on one registry object. */
  private file(name: string) {
    return this.storage.bucket(this.bucket).file(name);
  }

  /** The same file handle on the download client, off the SDK's shared agent ({@link downloadFile}). */
  private downloadable(name: string) {
    return downloadFile(this.readStorage, this.bucket, name);
  }

  /**
   * How long ago the row at `key` was last written, by the service's own clock: the object's metadata `updated` against
   * the `Date` of the response that reports it, so neither this process's clock nor the clock of the process that wrote
   * the row enters. `null` when there is no object. A response with either value missing or unparsable is refused with
   * {@link IntegrityError}, which a caller never reads as an age.
   */
  async ageMs(key: string): Promise<number | null> {
    let meta: { updated?: unknown };
    let response: unknown;
    try {
      const deadline = startDeadline(this.readTimeoutMs, `registry row age of ${key}`);
      [meta, response] = await retryDownload(
        () => withDeadline(() => this.downloadable(key).getMetadata(), deadline),
        deadline,
      );
    } catch (err) {
      if (isNotFound(err)) {
        await this.presence.confirm(); // a missing bucket is an error, not an absent row
        return null;
      }
      throw mapReadError(err, this.bucket);
    }
    const modified = typeof meta.updated === 'string' ? Date.parse(meta.updated) : Number.NaN;
    const date = headerOf(response, 'date');
    const answered = date === undefined ? Number.NaN : Date.parse(date);
    if (Number.isNaN(modified) || Number.isNaN(answered)) {
      throw new IntegrityError(
        `registry row age: the answer carries no usable Date or updated time: ${key}`,
      );
    }
    return Math.max(0, answered - modified);
  }

  async read(key: string): Promise<ObjectRow | null> {
    // One GET: the response headers carry the `generation` fence and the length, and the body is the same
    // observation of the object, so the pair cannot straddle a concurrent overwrite.
    let res;
    try {
      // One deadline for the read, every attempt included.
      const deadline = startDeadline(this.readTimeoutMs, `registry read of ${key}`);
      res = await retryDownload(
        () =>
          readOnce(
            this.downloadable(key),
            {},
            MAX_ROW_BYTES,
            (size) =>
              new IntegrityError(
                size === undefined
                  ? `registry object exceeds cap ${MAX_ROW_BYTES}B`
                  : `registry object ${size}B exceeds cap ${MAX_ROW_BYTES}B`,
              ),
            deadline,
          ),
        deadline,
      );
    } catch (err) {
      if (isNotFound(err)) {
        await this.presence.confirm(); // a missing bucket is an error, not an absent row
        return null;
      }
      throw mapReadError(err, this.bucket);
    }
    if (res.status !== 200) {
      throw new IntegrityError(`registry read answered HTTP ${res.status}, not 200: ${key}`);
    }
    // The fence is compared by `ifGenerationMatch` on the next write, so it is parsed here, where a header that
    // is missing or malformed can be refused before it is mistaken for a version.
    const generation = singleHeader(res.headers, 'x-goog-generation');
    if (
      generation === undefined ||
      !/^[1-9]\d*$/.test(generation) ||
      !Number.isSafeInteger(Number(generation))
    ) {
      throw new IntegrityError(`registry read carries no usable x-goog-generation: ${key}`);
    }
    return { bytes: res.bytes, version: generation };
  }

  async write(
    key: string,
    body: Uint8Array,
    expect: 'absent' | { version: string },
  ): Promise<void> {
    try {
      // One request, sent once: a replay of a write that landed would fail its own precondition, and read as a lost
      // race. A registry row is a few hundred bytes, so a resumable session would also carry one round trip's worth
      // of data over two.
      await saveOnce(this.file(key), body, {
        contentType: 'application/json',
        // The checksum goes with the upload, for GCS to check before it stores anything. The SDK's own check runs
        // after the upload instead, and on a mismatch, or an answer that names no checksum, deletes the object by
        // name with no precondition: for a row, that is the live row, another writer's newer one included.
        validation: false,
        metadata: { crc32c: crc32cBase64(body) },
        preconditionOpts: {
          ifGenerationMatch: expect === 'absent' ? 0 : generationFence(expect.version, key),
        },
      });
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw new WriteConflictError(`registry OCC conflict for ${key}`);
      }
      // A row write's 404 can be the bucket's: settle it before it is passed on.
      if (isNotFound(err)) await this.presence.confirm();
      throw mapError(err, this.bucket);
    }
  }

  async delete(key: string, expect: { version: string }): Promise<void> {
    try {
      // The SDK may send this again after a lost response, as it does any request with a precondition. The
      // precondition names one generation, so a second copy removes nothing the first could not; one that meets the
      // first's landed delete is a 404, a conflict. The registry re-reads and finds the row gone: an unfenced delete then
      // returns, and one fenced on a token reports the conflict, which its caller settles by reading the row (the
      // retention sweep does).
      await this.file(key).delete({ ifGenerationMatch: generationFence(expect.version, key) });
    } catch (err) {
      // A 412 (the generation moved on) or a 404 (the object is gone): the version to delete is not there.
      if (isPreconditionFailed(err) || isNotFound(err)) {
        if (isNotFound(err)) await this.presence.confirm();
        throw new WriteConflictError(`registry OCC conflict deleting ${key}`);
      }
      throw mapError(err, this.bucket);
    }
  }

  async *listKeys(prefix: string): AsyncIterable<string> {
    let pageToken: string | undefined;
    do {
      let files;
      let next: { pageToken?: string } | null | undefined;
      try {
        // Explicit paging rather than autoPaginate: a registry can hold far more rows than a segment holds
        // generations, and draining every page into memory first is what `list()` exists to avoid.
        [files, next] = await this.storage
          .bucket(this.bucket)
          .getFiles({ prefix, autoPaginate: false, maxResults: 1000, pageToken });
      } catch (err) {
        // A listing names no object, so its 404 can only be the bucket's.
        if (isNotFound(err)) throw missingBucketError(this.bucket, scrubCredentials(err));
        throw mapError(err, this.bucket);
      }
      for (const f of files ?? []) yield f.name;
      // A page that hands back the token it was asked with would be asked for again, forever.
      if (next?.pageToken !== undefined && next.pageToken === pageToken) {
        throw new IntegrityError('GCS listing returned the page token it was given');
      }
      pageToken = next?.pageToken;
    } while (pageToken !== undefined);
  }
}

/**
 * A header of the response the SDK hands back beside an object's metadata, as a string, or `undefined` when it is not
 * there: the SDK's response carries a plain record or a `Headers` object, by version.
 */
function headerOf(response: unknown, name: string): string | undefined {
  const headers = (response as { headers?: unknown } | null | undefined)?.headers;
  if (headers === undefined || headers === null) return undefined;
  const value =
    typeof (headers as { get?: unknown }).get === 'function'
      ? (headers as { get: (n: string) => unknown }).get(name)
      : (headers as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Narrow a version fence back to the number `ifGenerationMatch` takes. The fence always originates as
 * the `x-goog-generation` header in {@link GcsRegistryStore.read}, so this cannot fire in practice — but `Number()` answers `NaN`
 * for anything non-numeric, and `ifGenerationMatch: NaN` serializes to a precondition GCS ignores. That
 * failure is invisible (writes simply stop being fenced), so it is checked rather than assumed.
 */
function generationFence(version: string, key: string): number {
  const generation = Number(version);
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new IntegrityError(`registry version fence is not a GCS generation: ${key}`);
  }
  return generation;
}

/**
 * A read's error: a connection that failed or was cut off is transient too, after the driver's retries, whichever code
 * Node gave it, as `isTransient` takes every transport fault.
 */
function mapReadError(err: unknown, bucket: string): unknown {
  err = scrubCredentials(err);
  // Timed out on every attempt: transient, in words that name the read and the timeout.
  if (err instanceof ReadTimedOut) return new TransientError(err.message, { cause: err });
  return mapError(err, bucket);
}

/**
 * Reclassify a transient GCS fault as a retryable {@link TransientError} and a missing bucket as a `ValidationError`;
 * any other error is passed through.
 */
function mapError(err: unknown, bucket: string): unknown {
  return toTransient(
    asMissingBucket(scrubCredentials(err), bucket),
    isTransient,
    transientFaultMessage,
  );
}

export class GcsRegistryDriver extends ObjectStoreRegistry {
  private readonly gcsStore: GcsRegistryStore;
  private readonly keyPrefix: string | undefined;

  constructor(options: GcsRegistryDriverOptions) {
    const store = new GcsRegistryStore(
      options.storage,
      options.readStorage ?? options.storage,
      options.bucket,
      resolveReadTimeoutMs(options.readTimeoutMs),
      requireBool('conditionalDelete', options.conditionalDelete) ?? false,
    );
    const prefix = normalizeObjectPrefix(options.prefix);
    super(store, prefix, options.now ?? ((): number => Date.now()));
    this.gcsStore = store;
    this.keyPrefix = prefix;
  }

  /**
   * How long ago the row of `ref`, a tombstone included, was last written, by the service's own clock (see
   * {@link GcsRegistryStore.ageMs}), or `null` when there is no object. The retention sweep asks it before a purge so
   * that a sweeper whose clock runs ahead cannot shorten a row's grace. A `ref` the registry would not take is refused
   * as it is for every other call.
   */
  async rowAgeMs(ref: SegmentRef): Promise<number | null> {
    return this.gcsStore.ageMs(await this.rowKey(ref));
  }

  /** The object name the registry keeps `ref`'s row under, derived by the one layout the base class owns. */
  private async rowKey(ref: SegmentRef): Promise<string> {
    let key: string | undefined;
    // A registry over a store that records the key it is asked to read and holds nothing: `get` validates the ref and
    // derives the key, then asks the store for it.
    const probe = new ObjectStoreRegistry(
      {
        label: 'key probe',
        read: (k): Promise<ObjectRow | null> => {
          key = k;
          return Promise.resolve(null);
        },
        write: (): Promise<void> => Promise.resolve(),
        listKeys: async function* (): AsyncIterable<string> {},
      },
      this.keyPrefix,
      () => 0,
    );
    await probe.get(ref);
    return key!;
  }
}
