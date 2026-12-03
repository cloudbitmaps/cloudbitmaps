/**
 * `S3RegistryDriver` — an {@link IRegistryDriver} over S3-compatible object storage.
 *
 * Lets a **read-mostly deployment run on S3 alone** — storage `.crbm` generations + the registry in one bucket,
 * no separate database. The protocol (an ABA-safe OCC token, the delete and its tombstone, the bounded retry, the key
 * layout) lives once in {@link ObjectStoreRegistry}; this file is only the I/O calls S3 makes, so the S3, GCS
 * and Azure registries cannot drift from one another.
 *
 * **A delete removes the row for good** with a `DeleteObject` under `If-Match: <etag>`, sent once like the writes,
 * when `conditionalDelete` is on. By default it is on when the host the client resolves is an AWS S3 host, whichever way
 * the endpoint was set (a constructor `endpoint`, `AWS_ENDPOINT_URL_S3`, `AWS_ENDPOINT_URL`, the shared config file), and
 * off for any other, since an S3-compatible store may accept the header and ignore it (MinIO does). The client is asked
 * once, before the registry's first request, and the SDK is checked to send the header at all ({@link probeClient}).
 *
 * **The atomic swap is offloaded to S3's conditional writes** (GA Nov 2024): `If-None-Match: *` for
 * create-only and `If-Match: <etag>` for compare-and-swap, so a concurrent writer between our read and our
 * PUT loses with a `412` → {@link WriteConflictError}. Each conditional PUT is sent once, with the SDK's retry off
 * for it ({@link sendOnce}), so a `412` means another write got there first, never this one meeting itself after a
 * lost response. A transient failure reaches the caller as {@link TransientError}: the write may or may not have
 * landed, and the caller re-reads the row to learn where it stands. Reads are strongly consistent (S3, since 2020),
 * satisfying the registry's `strongRead` contract, and each can be timed as the storage driver's are ({@link timedRead}):
 * with `readTimeoutMs` set, a row's `GetObject` that has not finished, body included, after it throws
 * {@link TransientError}. It is off by default, and the writes and listings are never timed. The client is **injected**, exactly like {@link S3StorageDriver}.
 *
 * **Deployment requirements** (a backend/policy that violates these silently corrupts the registry):
 * - The backend **must honor `If-Match`** (AWS S3; recent MinIO). One that returns ETags but ignores the
 *   precondition degrades compare-and-swap to last-write-wins → lost `currentGen` swaps. Verified against
 *   real S3 semantics by the MinIO integration lane.
 * - The IAM principal needs **`s3:ListBucket`** on the bucket. Without it, `GetObject` on a missing key
 *   returns `403` (not `404`), so the "absent segment → `null`" contract (and `create`'s bootstrap read)
 *   breaks — and `list()` needs it regardless.
 * - **Do not apply an S3 lifecycle-expiration rule to the `registry/` prefix that expires a current version**
 *   (`NoncurrentVersionExpiration` is safe). See {@link ObjectStoreRegistry}.
 */
import {
  errorKind,
  IntegrityError,
  MAX_ROW_BYTES,
  ObjectStoreRegistry,
  ValidationError,
  WriteConflictError,
  normalizeObjectPrefix,
  requireBool,
  toTransient,
} from '@cloudbitmaps/core/driver-kit';
import type { ObjectRegistryStore, ObjectRow, SegmentRef } from '@cloudbitmaps/core/driver-kit';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { resolveReadTimeoutMs, timedRead } from './read-timeout';
import {
  asMissingBucket,
  isConditionalConflict,
  isNotFound,
  isTransient,
  transientFaultMessage,
} from './s3-errors';
import { sendOnce } from './send-once';
import { destroyBody, readBounded } from './bounded-body';
import { parseHttpDate } from './service-time';
import { scrubCredentials } from './scrub-error';
import { appliesDeleteIfMatch, probeClient } from './client-probe';
import type { ClientFacts } from './client-probe';

interface S3RegistryDriverOptions {
  /** A constructed S3 client (point its `endpoint` at MinIO for local/integration use). */
  readonly client: S3Client;
  /** Target bucket (must already exist). */
  readonly bucket: string;
  /** Optional key prefix under which all registry objects live (e.g. `cloudbitmaps/`). */
  readonly prefix?: string;
  /** Injected clock for `createdAt`/`updatedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * How long one read of a row — its `GetObject`, the body included — may take before it is abandoned and throws
   * `TransientError`, in ms. `0`, the default, sets no timeout. Must be a non-negative safe integer no larger than
   * 2,147,483,647. Writes and listings are not timed.
   *
   * The clock starts when the read is handed to the SDK, so it also counts the time the read waits for one of the
   * client's sockets (128 by default on the client the store builds, 50 on the SDK's own) and the time spent fetching
   * credentials, and under `retryMode: 'adaptive'` the SDK's rate-limiter wait. A burst of concurrent reads larger than
   * the socket pool can therefore time out with nothing slow on the wire: size the timeout above the worst queueing
   * your concurrency implies, or raise `maxSockets` (the store's option, or your own client's). On a client built with
   * `cacheMiddleware: true`, a timed read resolves its middleware each time.
   */
  readonly readTimeoutMs?: number;
  /**
   * Whether a delete removes a row for good, by a `DeleteObject` sent with `If-Match: <the ETag it read>`, rather than
   * leaving a tombstone.
   *
   * Defaults to `true` when the host the client resolves is an AWS S3 host (`*.amazonaws.com`, `*.amazonaws.com.cn`: the
   * FIPS, dual-stack, access-point and VPC interface forms included), where `If-Match` on `DeleteObject` is documented
   * for general purpose and directory buckets, and to `false` for any other host, or when the host cannot be resolved.
   * The host is the one the SDK resolves for a request, so an endpoint set through `AWS_ENDPOINT_URL_S3`,
   * `AWS_ENDPOINT_URL` or an `endpoint_url` in the shared config file counts exactly as a constructor `endpoint` does.
   * It is resolved once, lazily: until the registry's first read or listing the answer reads `false`, and a client that
   * cannot be resolved then (no region) keeps tombstoning for the life of the registry, so set the
   * option to override it.
   *
   * Set it explicitly to override the host. An S3-compatible store must apply the precondition before you set it there:
   * MinIO, for one, ignores it and deletes anyway, and on such a store two sweepers and a re-create can delete a live
   * row. A `true` never overrides the SDK: one that does not send `If-Match` on a `DeleteObject` leaves the row
   * tombstoned whatever is set.
   */
  readonly conditionalDelete?: boolean;
}

/**
 * The calls {@link ObjectStoreRegistry} needs, in S3's dialect. Exported for the tests that drive one directly.
 *
 * `conditionalDelete` is the caller's explicit setting, or `undefined` to follow the client. What the client does is
 * found out once, before the first read, listing or write ({@link probeClient}), so by the time the registry decides
 * how to delete it has been.
 */
export class S3RegistryStore implements ObjectRegistryStore {
  readonly label = 'S3';
  private probed: Promise<void> | undefined;
  private facts: ClientFacts | undefined;

  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly readTimeoutMs: number,
    private readonly explicitConditionalDelete?: boolean,
  ) {}

  /**
   * Whether a delete may rely on `If-Match`: the caller's setting, else whether the client's host is AWS S3, and in
   * neither case when the SDK is seen not to send the header. `false` until the client has been asked, unless the caller
   * vouched for the store.
   */
  get conditionalDelete(): boolean {
    return appliesDeleteIfMatch(this.explicitConditionalDelete, this.facts);
  }

  /** Ask the client once what it does with the registry's requests; every caller waits for the same answer. */
  private settle(): Promise<void> {
    this.probed ??= probeClient(this.client, this.bucket).then((facts) => {
      this.facts = facts;
    });
    return this.probed;
  }

  /** Refuse a write the SDK would send without its precondition: it would land as a plain overwrite. */
  private refuseUnfencedWrites(expect: 'absent' | { version: string }): void {
    const header = expect === 'absent' ? 'If-None-Match' : 'If-Match';
    const sent =
      expect === 'absent' ? this.facts?.sendsPutIfNoneMatch : this.facts?.sendsPutIfMatch;
    if (sent === false) {
      throw new ValidationError(
        `the S3 client does not send ${header} on a PutObject: its @aws-sdk/client-s3 predates the member, so a ` +
          `registry write would overwrite whatever is there and lose a concurrent writer's change. Use a newer ` +
          `@aws-sdk/client-s3; the registry sent nothing`,
      );
    }
  }

  /**
   * How long ago the row at `key` was last written, by the service's own clock: the object's `Last-Modified` against
   * the `Date` of the response that reports it, so neither this process's clock nor the clock of the process that wrote
   * the row enters. `null` when there is no object. A response with either header missing or unparsable is refused with
   * {@link IntegrityError}, which a caller never reads as an age. `Last-Modified` is whole seconds, so the age is
   * accurate to a second.
   */
  async ageMs(key: string): Promise<number | null> {
    await this.settle();
    return timedRead('HeadObject', this.readTimeoutMs, async (options) => {
      const command = new HeadObjectCommand({ Bucket: this.bucket, Key: key });
      // The response's `Date` is not in the typed output, and the typed `LastModified` is already a parsed date, so both
      // are taken as text off the raw response on its way back and read strictly.
      let served: string | undefined;
      let lastModified: string | undefined;
      command.middlewareStack.add(
        (next) => async (args) => {
          const result = await next(args);
          const headers = (result.response as { headers?: Record<string, unknown> }).headers;
          const date = headers?.['date'];
          served = typeof date === 'string' ? date : undefined;
          const modifiedAt = headers?.['last-modified'];
          lastModified = typeof modifiedAt === 'string' ? modifiedAt : undefined;
          return result;
        },
        { name: 'serviceDate', step: 'deserialize', priority: 'high' },
      );
      try {
        // Given options, even empty ones, so a client built with `cacheMiddleware: true` resolves its handler afresh
        // and the capture above is in it.
        await this.client.send(command, options ?? {});
      } catch (err) {
        // A HEAD carries no error code, so a missing bucket also reads as absent here; the sweep's listing fails on a
        // missing bucket before it asks for an age.
        if (isNotFound(err)) return null;
        // An answer of success whose headers the SDK could not read (a `Last-Modified` it cannot parse) is a bad time,
        // not a fault of the request.
        if ((err as { $response?: { statusCode?: number } }).$response?.statusCode === 200) {
          throw new IntegrityError(
            `registry row age: the answer carries no usable Date or Last-Modified: ${key}`,
          );
        }
        throw mapError(err, this.bucket);
      }
      const modified = parseHttpDate(lastModified);
      const answered = parseHttpDate(served);
      if (modified === undefined || answered === undefined) {
        throw new IntegrityError(
          `registry row age: the answer carries no usable Date or Last-Modified: ${key}`,
        );
      }
      return Math.max(0, answered - modified);
    });
  }

  async read(key: string): Promise<ObjectRow | null> {
    await this.settle();
    return timedRead('GetObject', this.readTimeoutMs, async (options) => {
      let res;
      try {
        res = await this.client.send(
          new GetObjectCommand({ Bucket: this.bucket, Key: key }),
          options,
        );
      } catch (err) {
        if (isNotFound(err)) return null;
        throw mapError(err, this.bucket);
      }
      try {
        // Check the advertised length BEFORE allocating, so a hostile object cannot make us buffer it first.
        if ((res.ContentLength ?? 0) > MAX_ROW_BYTES) {
          throw new IntegrityError(
            `registry object ${res.ContentLength}B exceeds cap ${MAX_ROW_BYTES}B`,
          );
        }
        if (res.Body === undefined) {
          throw new IntegrityError(`registry object has an empty body: ${key}`);
        }
        const bytes = await readBounded(
          res.Body,
          MAX_ROW_BYTES,
          () => new IntegrityError(`registry object exceeds cap ${MAX_ROW_BYTES}B`),
        );
        return { bytes, version: res.ETag ?? '' };
      } catch (err) {
        // A row refused before its body is read would otherwise hold its connection open until the server gives up
        // on it; destroying the body closes the socket. On a body that already failed it changes nothing.
        destroyBody(res.Body);
        // A body cut off part-way is a dropped connection, and transient; a refused row is not.
        throw errorKind(err) === 'IntegrityError' ? err : mapError(err, this.bucket);
      }
    });
  }

  async write(
    key: string,
    body: Uint8Array,
    expect: 'absent' | { version: string },
  ): Promise<void> {
    await this.settle();
    this.refuseUnfencedWrites(expect);
    try {
      // Sent once: a replay of a write that landed would fail its own precondition, and read as a lost race.
      await sendOnce(
        this.client,
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json',
          IfNoneMatch: expect === 'absent' ? '*' : undefined,
          IfMatch: expect === 'absent' ? undefined : expect.version,
        }),
      );
    } catch (err) {
      // A lost conditional-write race (412 precondition, or 409 concurrent-conflict) is an OCC conflict.
      if (isConditionalConflict(err)) {
        throw new WriteConflictError(`registry OCC conflict for ${key}`);
      }
      throw mapError(err, this.bucket);
    }
  }

  async delete(key: string, expect: { version: string }): Promise<void> {
    try {
      // Sent once, as the writes are: a replay that met its own landed delete would read as a lost race.
      await sendOnce(
        this.client,
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key, IfMatch: expect.version }),
      );
    } catch (err) {
      // A 412 (the object moved on), a 409 (a concurrent conditional request) or a 404 (it is gone) all mean the
      // version this delete was conditioned on is not there to delete.
      if (isConditionalConflict(err) || isNotFound(err)) {
        throw new WriteConflictError(`registry OCC conflict deleting ${key}`);
      }
      throw mapError(err, this.bucket);
    }
  }

  async *listKeys(prefix: string): AsyncIterable<string> {
    await this.settle();
    let token: string | undefined;
    do {
      let res;
      try {
        res = await this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
      } catch (err) {
        throw mapError(err, this.bucket);
      }
      for (const obj of res.Contents ?? []) {
        if (obj.Key !== undefined) yield obj.Key;
      }
      // A page that says more follow and gives no way to ask for them would end the listing short, silently.
      if (res.IsTruncated === true && res.NextContinuationToken === undefined) {
        throw new IntegrityError('S3 listing says it is truncated but gives no continuation token');
      }
      // A page that hands back the token it was asked with would be asked for again, forever.
      if (res.IsTruncated === true && res.NextContinuationToken === token) {
        throw new IntegrityError('S3 listing returned the continuation token it was given');
      }
      token = res.IsTruncated === true ? res.NextContinuationToken : undefined;
    } while (token !== undefined);
  }
}

/**
 * Reclassify a transient S3 fault as a retryable {@link TransientError} and a missing bucket as a `ValidationError`;
 * any other error is passed through.
 */
function mapError(err: unknown, bucket: string): unknown {
  return toTransient(
    asMissingBucket(scrubCredentials(err), bucket),
    isTransient,
    transientFaultMessage,
  );
}

export class S3RegistryDriver extends ObjectStoreRegistry {
  private readonly s3Store: S3RegistryStore;
  private readonly keyPrefix: string | undefined;

  constructor(options: S3RegistryDriverOptions) {
    const store = new S3RegistryStore(
      options.client,
      options.bucket,
      resolveReadTimeoutMs(options.readTimeoutMs),
      requireBool('conditionalDelete', options.conditionalDelete),
    );
    const prefix = normalizeObjectPrefix(options.prefix);
    super(store, prefix, options.now ?? ((): number => Date.now()));
    this.s3Store = store;
    this.keyPrefix = prefix;
  }

  /**
   * How long ago the row of `ref`, a destroyed row included, was last written, by the service's own clock (see
   * {@link S3RegistryStore.ageMs}), or `null` when there is no object. The retention sweep asks it before a purge so that
   * a sweeper whose clock runs ahead cannot shorten a row's grace. A `ref` the registry would not take is refused as it
   * is for every other call.
   *
   * It is the same service clock only where the host serves `Last-Modified` and `Date` from one clock, as AWS S3 does;
   * an S3-compatible host is trusted as far as its own clocks agree.
   */
  async rowAgeMs(ref: SegmentRef): Promise<number | null> {
    return this.s3Store.ageMs(await this.rowKey(ref));
  }

  /** The object key the registry keeps `ref`'s row under, derived by the one layout the base class owns. */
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
