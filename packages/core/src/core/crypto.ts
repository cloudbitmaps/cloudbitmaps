/**
 * Encryption seams — the **pure** interfaces `core/` depends on so the codec can encrypt/decrypt without
 * importing `node:crypto` (lint-banned here, like `Clock`/`Rng`/drivers). Concrete AES-256-GCM lives outside
 * `core/` (`src/drivers/crypto.ts`) and is injected. The envelope scheme: a per-segment DEK wrapped under an
 * operator-held KEK, so discarding the DEK crypto-shreds the segment. Per-chunk AEAD over the `.crbm` payloads + index; a per-segment **DEK** wrapped (envelope
 * encryption) under one or more **KEK**s by an {@link IKeystore}; the wrapped DEK(s) live in the registry, so
 * crypto-shred = delete them.
 */

import { UnsupportedError, ValidationError } from './errors';

/** One AEAD result: a fresh per-message nonce, the ciphertext, and the authentication tag. */
export interface AeadSealed {
  /** The fresh per-message nonce. */
  readonly nonce: Uint8Array;
  /** The encrypted bytes. */
  readonly ciphertext: Uint8Array;
  /** The authentication tag. */
  readonly tag: Uint8Array;
}

/**
 * Authenticated encryption bound to a single key (a segment's DEK). `aad` (associated data) is authenticated
 * but not encrypted — the codec passes each chunk's `(namespace, segment, generation, chunkKey)` identity
 * (the library derives it; an `Aead` implementation receives it), so a chunk's ciphertext can't be silently
 * relocated to another segment/generation/chunk or
 * the index, even by someone who can rewrite Storage objects. The seam is symmetric and self-framing-agnostic:
 * the caller decides where the nonce/tag go (inline with a chunk, or in the footer for the index).
 */
export interface Aead {
  /** Encrypt `plaintext`, authenticating `aad`. Returns a fresh nonce + ciphertext + tag. */
  seal(plaintext: Uint8Array, aad: Uint8Array): AeadSealed;
  /**
   * Decrypt + verify. Throws {@link IntegrityError} on **any** mismatch (wrong key, tampered ciphertext/tag,
   * or `aad` that doesn't match what was sealed) — never returns wrong-but-plausible plaintext.
   */
  open(sealed: AeadSealed, aad: Uint8Array): Uint8Array;
  /**
   * A new {@link Aead} under a key derived from this one's: HKDF-Expand with SHA-256 for one 32-byte block, so the
   * key is `HMAC-SHA-256(key, info ‖ 0x01)`, with no extract step and no salt. `info` is the context the key is for.
   * The same `info` always gives the same key and a different `info` a different one. An `Aead` that is itself
   * derived throws here, so no chain of derived keys forms. An implementation must use `info`: one that ignores it
   * gives every caller the same key.
   */
  derive(info: Uint8Array): Aead;
  /**
   * A fresh 16-byte write identity from a cryptographically secure random source. It must differ on every call: an
   * implementation that returns a constant gives every write the same identity.
   */
  newWriteId(): Uint8Array;
}

/**
 * A DEK wrapped under one KEK. A segment stores a **list** of these (one per KEK it was wrapped under — e.g.
 * an active KEK plus an offline recovery KEK), so losing one KEK isn't fatal and KEK rotation needs no
 * data re-encryption. `keyId` names which KEK; `wrapped` is the opaque wrapped-key blob (base64). Carries no
 * plaintext key material — safe to store in the registry next to the (encrypted) data.
 */
export interface WrappedDek {
  /** The id of the key-encryption key (KEK) this wrapping is under. */
  readonly keyId: string;
  /** The wrapped data key, an opaque base64 string. */
  readonly wrapped: string;
}

/**
 * Envelope key management — the injected seam between the codec and however the operator holds key material
 * (in-process BYOK by default; KMS/Vault as optional adapters later). Async so a remote keystore (KMS) fits
 * the same interface. Never exposes raw key bytes to `core/`: it returns an {@link Aead} bound to the DEK.
 */
export interface IKeystore {
  /**
   * Mint a fresh per-segment DEK, wrapped under the active KEK (and any recovery KEK). Returns the wrapping(s)
   * to persist in the registry plus an {@link Aead} to encrypt this segment's chunks with. `ctx` names the segment the
   * key is for; the in-process keystore binds it, with its store id, into each wrapping, so a wrapping opens only for
   * that segment. The context is advice to a keystore: one that ignores it still works, and gives up that binding.
   */
  createDek(ctx: KeyContext): Promise<{ wrapped: WrappedDek[]; aead: Aead }>;
  /**
   * Reconstruct the {@link Aead} from a segment's stored wrappings by unwrapping with any KEK currently held. `ctx`
   * names the segment the wrappings belong to; a keystore that caches unwrapped keys by wrapped blob keys its cache on
   * `ctx` as well. A wrapping that does not open for `ctx` (another segment, namespace or store id, or a changed
   * wrapping) is an {@link IntegrityError}, one failure for every cause.
   * Throws {@link KeyUnavailableError} if it holds none of the referenced KEKs (lost key, or a shredded
   * segment whose wrappings were deleted). Throw {@link TransientError} for a fault worth riding out (a throttle, a 5xx,
   * a dropped connection, a request timeout): a rollback below a segment's pointer goes ahead without the key on that
   * error, as on `KeyUnavailableError`, an `IntegrityError` or an `Error` named `TimeoutError`, and is stopped by any
   * other error the keystore throws.
   */
  openDek(wrapped: readonly WrappedDek[], ctx: KeyContext): Promise<Aead>;
}

/** The most wrappings of one data key a registry row holds (one under each key-encryption key, with a recovery key). */
export const MAX_WRAPPED_DEKS = 8;
/** The longest `wrapped` string of one wrapping a registry row holds. */
export const MAX_WRAPPED_DEK_BYTES = 4 * 1024;

/**
 * The one shape rule for a list of wrapped data keys: a non-empty array of at most {@link MAX_WRAPPED_DEKS} objects,
 * each with a non-empty string `keyId` and a non-empty string `wrapped` of at most {@link MAX_WRAPPED_DEK_BYTES}
 * characters. It calls `fail` with the reason (and must not return from it) for the first rule broken. The registry
 * checks a row's list with it, and a load checks a keystore's list with it before any object is written, so the two
 * cannot disagree.
 */
export function checkWrappedDekShape(value: unknown, fail: (reason: string) => never): void {
  if (!Array.isArray(value)) fail('wrappedDeks must be an array');
  const list = value as unknown[];
  if (list.length === 0) fail('wrappedDeks must be non-empty when present');
  if (list.length > MAX_WRAPPED_DEKS)
    fail(`wrappedDeks has ${list.length} entries; a segment holds at most ${MAX_WRAPPED_DEKS}`);
  for (const w of list) {
    if (w === null || typeof w !== 'object') fail('wrappedDeks entry must be an object');
    const { keyId, wrapped } = w as { keyId?: unknown; wrapped?: unknown };
    if (typeof keyId !== 'string' || keyId.length === 0)
      fail('wrappedDeks entry needs a non-empty keyId');
    if (typeof wrapped !== 'string' || wrapped.length === 0)
      fail('wrappedDeks entry needs a non-empty wrapped blob');
    if ((wrapped as string).length > MAX_WRAPPED_DEK_BYTES)
      fail(
        `wrappedDeks entry is ${(wrapped as string).length} characters; a segment holds at most ${MAX_WRAPPED_DEK_BYTES} for each`,
      );
  }
}

/**
 * Refuses, with {@link ValidationError} naming the rule, wrappings a keystore minted that no registry row can hold
 * (see {@link checkWrappedDekShape}). A load asks before it writes an object, so a keystore that returns such a list
 * leaves nothing behind.
 */
export function checkWrappedDeks(wrapped: readonly WrappedDek[]): void {
  checkWrappedDekShape(wrapped, (reason) => {
    throw new ValidationError(`the keystore returned wrapped keys no segment can hold: ${reason}`);
  });
}

/** Which segment a key belongs to: its namespace (when it has one) and its name. */
export interface KeyContext {
  /** The segment's namespace, when it has one. */
  readonly namespace?: string;
  /** The segment's name. */
  readonly segment: string;
}

/**
 * The {@link KeyContext} of `ref`, as a new object: its segment and, when it has one, its namespace. A ref can carry
 * more (a chunk key, a generation, a listed row's fields); a keystore is told only which segment the key is for.
 */
export function keyContextOf(ref: {
  readonly namespace?: string;
  readonly segment: string;
}): KeyContext {
  return ref.namespace === undefined
    ? { segment: ref.segment }
    : { namespace: ref.namespace, segment: ref.segment };
}

/**
 * What the encrypting codec needs: the {@link Aead} for this segment's DEK and the (segment, generation) the object
 * belongs to. Plain data: the library derives each object's associated data from it, so a caller that reads an
 * encrypted archive builds this from what it knows and needs no knowledge of the byte layout.
 */
export interface CrbmCrypto {
  /** The AEAD bound to the segment's data key. */
  readonly aead: Aead;
  /** The segment the object belongs to. */
  readonly ref: KeyContext;
  /** The generation number of the object. */
  readonly generation: number;
}

/**
 * The value of a row's `sealVersion`: the marker of an encrypted row whose wrapped keys are bound to their store,
 * namespace and segment.
 */
export const SEAL_VERSION = 1;

const STEPS =
  'Steps: https://github.com/cloudbitmaps/cloudbitmaps/blob/main/CHANGELOG.md, the Breaking entry on the format freeze, its "How to move an encrypted segment" part.';

/**
 * Refuses, with {@link UnsupportedError}, a row that carries wrapped keys and no `sealVersion`: its keys were wrapped by
 * an earlier release, which bound them to nothing, and this build does not unwrap them. Called before any unwrap, and
 * before any open of an encrypted object, so what the operator sees is the steps to move the segment and never an
 * authentication failure. A cleartext row has nothing to refuse. `erasing` words the refusal of an erasure of one id,
 * which unwraps the key and so cannot be done here.
 */
export function refuseUnsealedRow(
  ref: { readonly segment: string },
  row: { readonly wrappedDeks?: readonly WrappedDek[]; readonly sealVersion?: number },
  erasing = false,
): void {
  if (row.wrappedDeks === undefined || row.wrappedDeks.length === 0) return;
  if (row.sealVersion !== undefined) return;
  const move =
    'Export it with the release that wrote it and the same keystore (the export writes the segment in the clear: keep ' +
    'the files on an encrypted volume, briefly, and delete them afterwards), load it into a new prefix with this ' +
    'release, restore its retention and residency, then retire the old prefix by crypto-shred (destroySegment, which ' +
    `this build still performs on it), not only by deleting objects. ${STEPS}`;
  throw new UnsupportedError(
    erasing
      ? `segment "${ref.segment}" holds encrypted data written by an earlier release, and erasing one id needs its data ` +
          `key, which this build does not unwrap. Erase the id with the release that wrote the segment, or shred the ` +
          `whole segment (destroySegment, which this build still performs on it). To keep the rest of it, move it: ${move}`
      : `segment "${ref.segment}" holds encrypted data written by an earlier release, which this build does not open: ` +
          `its wrapped data key is not bound to a store, namespace and segment. ${move}`,
  );
}

/** Whether two rows carry the same wrapped keys. */
export const sameKeys = (a: readonly WrappedDek[] | undefined, b: readonly WrappedDek[]): boolean =>
  a !== undefined && JSON.stringify(a) === JSON.stringify(b);
