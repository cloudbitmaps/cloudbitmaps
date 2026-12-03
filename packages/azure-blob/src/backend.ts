import {
  STORAGE_BACKEND,
  ValidationError,
  brandAsBackend,
  normalizeObjectPrefix,
  prefixPart,
  refuseUnknownOptions,
  requireNonEmptyString,
} from '@cloudbitmaps/core/driver-kit';
import type {
  IRegistryDriver,
  IStorageDriver,
  LifecycleVerdict,
  StorageBackend,
} from '@cloudbitmaps/core/driver-kit';
import { BlobServiceClient, type ContainerClient } from '@azure/storage-blob';
import { defined } from './defined';
import { AzureBlobStorageDriver } from './storage';
import { AzureBlobRegistryDriver } from './registry';

/**
 * What {@link AzureBlobStorage} takes: a `containerClient`, or a `connectionString` and a `container` to build one,
 * never both.
 */
export interface AzureBlobStorageOptions {
  /** A container-scoped client. Supply this, or `connectionString` + `container`. */
  readonly containerClient?: ContainerClient;
  /**
   * Account connection string, used with `container` when `containerClient` is absent: a non-empty string the Azure SDK
   * can parse, else `ValidationError`, whose message never holds the string.
   */
  readonly connectionString?: string;
  /** Container name, used with `connectionString` when `containerClient` is absent: a non-empty string, else `ValidationError`. */
  readonly container?: string;
  /** Optional blob-name prefix under which everything lives — generations and the registry alike. A string, else `ValidationError`. */
  readonly prefix?: string;
  /**
   * Largest blob the backend will write and advertise. Default = `blockBytes × 50,000` (≈ 390 GiB at the default
   * 8 MiB block) — the honest ceiling reachable within Azure's 50,000-block limit. Set it higher and
   * `blockBytes` auto-grows so 50,000 blocks still cover it (raising peak write memory to ~one block).
   * Must be a positive safe integer.
   */
  readonly maxObjectBytes?: number;
  /** Staged block size in bytes (default 8 MiB). Tunes peak write memory. Must be a positive safe integer. */
  readonly blockBytes?: number;
  /**
   * How long each read request either half sends may take, in ms, its response body included, before it is aborted
   * and throws `TransientError` for the store's read retry: a range read, a tail read's properties and its ranged
   * download, each on its own, and a registry row's read. The clock starts at the call into the SDK, so time waiting
   * for a socket or a credential's token counts. Writes, deletes and listings are not timed. `0`, the default, sets no
   * timeout; an integer from 0 to 2,147,483,647.
   */
  readonly readTimeoutMs?: number;
  /** Injected clock for the registry's `createdAt`/`updatedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Whether the service applies `ifMatch` on a Delete Blob. The storage half relies on it for the deletes decided from a
   * read of that object: an erasure's holder, a refused load's reclaim of an object it proved its own, and a refused
   * rewrite's discard above the winner's pointer, each removed only while it is still the blob that was read, by its
   * ETag; with it off every Azure delete is unconditional. Defaults to `true`: Azure Blob applies it, and Azurite does
   * too. It is the storage half's option alone: whether the registry removes a row is {@link removeRows}.
   */
  readonly conditionalDelete?: boolean;
  /**
   * Whether the registry removes a purged row for good rather than leaving a `deleted: true` tombstone. Defaults to
   * `false`: the client's retry of a first create that reaches the service after the purge then meets the tombstone and
   * loses, at any time, so it can never write a purged row, or a crypto-shredded wrapped key, back; the publish's own
   * resends are held off by the sweep's grace, judged by the service's clock. The price is one read per tombstone in
   * every later full listing. `true` (with `conditionalDelete` on) removes the row, and a retried create more than the
   * sweep's grace late can restore it under its old token and undo a crypto-shred for ciphertext copies held elsewhere
   * (a backup, soft delete, blob versioning). A boolean, else `ValidationError`.
   */
  readonly removeRows?: boolean;
}

/**
 * The keys `new AzureBlobStorage(options)` takes. Any other is refused by name rather than ignored: an ignored
 * client key leaves the backend without the container the caller meant.
 */
export const AZURE_BLOB_STORAGE_OPTION_KEYS = [
  'containerClient',
  'connectionString',
  'container',
  'prefix',
  'maxObjectBytes',
  'blockBytes',
  'readTimeoutMs',
  'now',
  'conditionalDelete',
  'removeRows',
] as const;

/**
 * The service client a connection string names, or a `ValidationError` for a string that is empty, not text, or not one
 * the Azure SDK can parse. The string holds the account key, so neither it, the SDK's own message nor an error `cause`,
 * any of which could carry part of it, is put in the message.
 */
function serviceClientFor(connectionString: unknown): BlobServiceClient {
  if (typeof connectionString !== 'string' || connectionString.trim().length === 0) {
    throw new ValidationError(
      `AzureBlobStorage: \`connectionString\` must be a non-empty string; got ${
        typeof connectionString === 'string'
          ? 'an empty string'
          : connectionString === null
            ? 'null'
            : typeof connectionString
      }`,
    );
  }
  try {
    return BlobServiceClient.fromConnectionString(connectionString);
  } catch {
    // The SDK's reason is left out: it can quote part of the string, and the message reaches the caller's logs.
    throw new ValidationError(
      'AzureBlobStorage: `connectionString` is not a valid Azure Storage connection string',
    );
  }
}

/**
 * `AzureBlobStorage` — the Azure Blob backend as one object: generations and pointer, one container, stated once.
 *
 * See {@link StorageBackend} for why the two halves are configured together rather than separately.
 *
 * Azure's shape differs from S3's and GCS's in one way worth knowing: the unit both halves share is a
 * **container client**, not an account client plus a container name, because a `ContainerClient` is already
 * scoped. Supply `containerClient` directly, or give a `connectionString` + `container` and one is built.
 */
export class AzureBlobStorage implements StorageBackend {
  /** Cross-bundle brand, stamped non-enumerably in the constructor so a spread cannot carry it. */
  declare readonly [STORAGE_BACKEND]: true;
  readonly storage: IStorageDriver;
  readonly registry: IRegistryDriver;
  /** The container client both halves share — built here unless one was supplied. */
  readonly containerClient: ContainerClient;
  /** The blob-name prefix every object sits under: `''`, or `trimmed/`. */
  private readonly keyPrefix: string;

  /**
   * Builds the Azure Blob backend over one container: pass `containerClient`, or `connectionString` with `container`,
   * not both. `prefix` puts every object under a blob-name prefix. Throws `ValidationError` for an unknown option, a
   * `now` that is not a function, `containerClient` beside `connectionString` or `container`, neither `containerClient`
   * nor both `connectionString` and `container`, a `blockBytes` or `maxObjectBytes` that is not a positive integer, a
   * `conditionalDelete` or `removeRows` that is not a boolean, a `connectionString` that is empty, not a string or not a valid
   * Azure Storage connection string, a `container` that is not a non-empty string, or an invalid `prefix` or `readTimeoutMs`.
   */
  constructor(options: AzureBlobStorageOptions) {
    refuseUnknownOptions(
      'AzureBlobStorage',
      options,
      AZURE_BLOB_STORAGE_OPTION_KEYS,
      'a container client goes in `containerClient`',
    );
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new ValidationError(
        "AzureBlobStorage's `now` must be a function that returns epoch milliseconds",
      );
    }
    if (options.containerClient !== undefined && options.containerClient !== null) {
      // `containerClient` already names the account AND the container, so anything that also names them is
      // either redundant or a contradiction — and the contradiction loses silently, leaving a store pointed
      // at a container the caller did not ask for. Refuse instead of picking one.
      if (options.connectionString !== undefined || options.container !== undefined) {
        throw new ValidationError(
          'AzureBlobStorage takes `containerClient` OR `connectionString` + `container`, not both — ' +
            'the `containerClient` already determines the account and container',
        );
      }
      // A BlobServiceClient has no `getBlockBlobClient`: it is the one a connection string makes first, a call before this one.
      if (
        typeof (options.containerClient as { getBlockBlobClient?: unknown }).getBlockBlobClient !==
        'function'
      ) {
        throw new ValidationError(
          'AzureBlobStorage: `containerClient` must be a ContainerClient; a BlobServiceClient goes through `.getContainerClient(name)`',
        );
      }
      this.containerClient = options.containerClient;
    } else if (options.connectionString !== undefined && options.container !== undefined) {
      requireNonEmptyString('AzureBlobStorage: `container`', options.container);
      this.containerClient = serviceClientFor(options.connectionString).getContainerClient(
        options.container,
      );
    } else {
      // Fail here rather than at the first read: a half-specified backend is a wiring mistake, and the
      // alternative is a store that constructs fine and then cannot say why it has nothing in it.
      throw new ValidationError(
        'AzureBlobStorage needs either `containerClient`, or both `connectionString` and `container`',
      );
    }
    this.keyPrefix = prefixPart(normalizeObjectPrefix(options.prefix));
    const shared = {
      containerClient: this.containerClient,
      ...defined({ prefix: options.prefix, readTimeoutMs: options.readTimeoutMs }),
    };
    this.storage = new AzureBlobStorageDriver({
      ...shared,
      ...defined({
        maxObjectBytes: options.maxObjectBytes,
        blockBytes: options.blockBytes,
        conditionalDelete: options.conditionalDelete,
      }),
    });
    this.registry = new AzureBlobRegistryDriver({
      ...shared,
      ...defined({
        now: options.now,
        conditionalDelete: options.conditionalDelete,
        removeRows: options.removeRows,
      }),
    });
    brandAsBackend(this);
  }

  /**
   * Always `unchecked`, and makes no request: an Azure storage account's lifecycle management policy belongs to the
   * management plane (Azure Resource Manager), which a blob client's credentials do not reach, and the package takes
   * no management SDK for it. The `detail` says how to read the policy by hand. Never rejects.
   */
  checkLifecycle(): Promise<LifecycleVerdict> {
    const scope = `${this.containerClient.containerName}/${this.keyPrefix}`;
    return Promise.resolve({
      status: 'unchecked',
      detail:
        'Azure lifecycle management policies are set on the storage account, outside what a blob client can read. ' +
        'Check by hand: `az storage account management-policy show --account-name <account> --resource-group <group>`, ' +
        'and confirm that every enabled rule with a baseBlob delete or tierToArchive action either has a blobIndexMatch ' +
        `filter or has a prefixMatch that overlaps nothing in ${JSON.stringify(scope)} (a prefixMatch overlaps it when ` +
        'one is a prefix of the other; a rule with no prefixMatch applies to every blob in the account, so it overlaps).',
    });
  }
}
