/**
 * Encryption seams — the **pure** interfaces `core/` depends on so the codec can encrypt/decrypt without
 * importing `node:crypto` (lint-banned here, like `Clock`/`Rng`/drivers). Concrete AES-256-GCM lives outside
 * `core/` (`src/drivers/crypto.ts`) and is injected. The envelope scheme: a per-segment DEK wrapped under an
 * operator-held KEK, so discarding the DEK crypto-shreds the segment. Per-chunk AEAD over the `.crbm` payloads + index; a per-segment **DEK** wrapped (envelope
 * encryption) under one or more **KEK**s by an {@link IKeystore}; the wrapped DEK(s) live in the registry, so
 * crypto-shred = delete them.
 */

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
   * key is for.
   */
  createDek(ctx: KeyContext): Promise<{ wrapped: WrappedDek[]; aead: Aead }>;
  /**
   * Reconstruct the {@link Aead} from a segment's stored wrappings by unwrapping with any KEK currently held. `ctx`
   * names the segment the wrappings belong to; a keystore that caches unwrapped keys by wrapped blob keys its cache on
   * `ctx` as well.
   * Throws {@link KeyUnavailableError} if it holds none of the referenced KEKs (lost key, or a shredded
   * segment whose wrappings were deleted). Throw {@link TransientError} for a fault worth riding out (a throttle, a 5xx,
   * a dropped connection, a request timeout): a rollback below a segment's pointer goes ahead without the key on that
   * error, as on `KeyUnavailableError`, an `IntegrityError` or an `Error` named `TimeoutError`, and is stopped by any
   * other error the keystore throws.
   */
  openDek(wrapped: readonly WrappedDek[], ctx: KeyContext): Promise<Aead>;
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

/** Whether two rows carry the same wrapped keys. */
export const sameKeys = (a: readonly WrappedDek[] | undefined, b: readonly WrappedDek[]): boolean =>
  a !== undefined && JSON.stringify(a) === JSON.stringify(b);
