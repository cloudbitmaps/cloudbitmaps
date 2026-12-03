/**
 * Concrete AES-256-GCM crypto (lives outside `core/`, which lint-bans `node:crypto`). Implements the injected
 * {@link Aead}/{@link IKeystore} seams from `core/crypto`: a `NodeAead` over `aes-256-gcm`, and an in-process
 * **BYOK** keystore that envelope-wraps a per-segment DEK under one or more operator-held KEKs.
 *
 * Default, dependency-free key management: you bring 32-byte KEK(s); we never call a cloud service. A KMS or Vault
 * adapter would implement the same {@link IKeystore} interface; none ships. **The KEK is the
 * one secret to back up** — lose it and that segment's at-rest bytes are unrecoverable by design (re-seed the
 * segment from your source of truth); see the encryption guide.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { Aead, AeadSealed, IKeystore, KeyContext, WrappedDek } from '../core/crypto';
import { isWellFormedString } from '../core/validate';
import { refuseUnknownOptions } from './_shared/options';
import {
  IntegrityError,
  KeyUnavailableError,
  UnsupportedError,
  ValidationError,
} from '../core/errors';

const UTF8 = new TextEncoder();
const KEY_BYTES = 32; // AES-256
const NONCE_BYTES = 12; // GCM standard nonce
const TAG_BYTES = 16; // GCM tag
const WRITE_ID_BYTES = 16;

/** A `Uint8Array`, a `Buffer` among them, from this realm or another. */
const isBytes = (v: unknown): v is Uint8Array =>
  Object.prototype.toString.call(v) === '[object Uint8Array]';

/**
 * A copy of key bytes in a buffer of their own. `Buffer.from` takes small buffers from a slab of Node's shared pool (8 KiB on Node 22,
 * 64 KiB on recent Node 24), so a held key would pin the whole slab it came from for as long as it lives, and keep key bytes beside unrelated data.
 */
function ownKey(key: Uint8Array): Buffer {
  const own = Buffer.alloc(key.length);
  own.set(key);
  return own;
}

/** The `NodeAead`s that {@link NodeAead.derive} made, which derive no further. */
const DERIVED = new WeakSet<NodeAead>();

/** AES-256-GCM AEAD bound to one 32-byte key. A fresh CSPRNG 96-bit nonce per `seal`; `aad` is authenticated,
 * never stored. Nonce-reuse safety: the random-96-bit birthday bound is ~q²/2⁹⁷, negligible below ~2³² seals under one
 * key. A segment's data key seals nothing itself: every object is sealed under a key derived from it for that one write
 * (and the row summary under another), so a key seals at most the chunks, the index and the metadata of one object, 65,538
 * seals at most, and the summary key one summary per publish. The 2³² guidance applies to a key you give a
 * `NodeAead` directly, such as a custom keystore's, which seals as many messages as you send it. */
export class NodeAead implements Aead {
  private readonly key: Buffer;

  constructor(key: Uint8Array) {
    if (!isBytes(key))
      throw new ValidationError('AEAD key must be a Uint8Array of key bytes, not text');
    if (key.length !== KEY_BYTES)
      throw new ValidationError(`AEAD key must be ${KEY_BYTES} bytes, got ${key.length}`);
    this.key = ownKey(key);
  }

  /**
   * An `Aead` under `HMAC-SHA-256(key, info ‖ 0x01)`: HKDF-Expand with SHA-256 for one 32-byte block, with no extract
   * step and no salt. Throws {@link UnsupportedError} on an `Aead` that is itself derived, so no chain forms.
   */
  derive(info: Uint8Array): Aead {
    if (DERIVED.has(this)) throw new UnsupportedError('a derived AEAD does not derive another key');
    if (!isBytes(info)) throw new ValidationError('derive info must be a Uint8Array');
    const block = createHmac('sha256', this.key).update(info).update(Uint8Array.of(1)).digest();
    const child = new NodeAead(block);
    DERIVED.add(child);
    return child;
  }

  /** 16 bytes from `node:crypto`'s CSPRNG, never from the injectable entropy seam. */
  newWriteId(): Uint8Array {
    return randomBytes(WRITE_ID_BYTES);
  }

  seal(plaintext: Uint8Array, aad: Uint8Array): AeadSealed {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { nonce, ciphertext, tag: cipher.getAuthTag() };
  }

  open(sealed: AeadSealed, aad: Uint8Array): Uint8Array {
    if (sealed.nonce.length !== NONCE_BYTES || sealed.tag.length !== TAG_BYTES)
      throw new IntegrityError('AEAD nonce/tag have the wrong length');
    const decipher = createDecipheriv('aes-256-gcm', this.key, sealed.nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(sealed.tag));
    try {
      return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
    } catch {
      // Wrong key, tampered ciphertext/tag, or mismatched AAD — never leak which, never return plaintext.
      throw new IntegrityError(
        'AEAD authentication failed (wrong key, tampered data, or wrong context)',
      );
    }
  }
}

/** The label that opens every wrap's associated data; its last byte is the layout's version. */
const WRAP_LABEL = UTF8.encode('cb-wrap\x02');

/** `text` as UTF-8 behind a little-endian u16 length. */
function lengthPrefixed(text: string): Uint8Array {
  const bytes = UTF8.encode(text);
  if (bytes.length > 0xffff)
    throw new ValidationError(
      'a key id, store id, namespace or segment name is longer than 65,535 bytes of UTF-8',
    );
  const out = new Uint8Array(2 + bytes.length);
  new DataView(out.buffer).setUint16(0, bytes.length, true);
  out.set(bytes, 2);
  return out;
}

/**
 * The associated data a wrapped key is sealed and opened under:
 * `"cb-wrap\x02" | u16 len keyId | keyId | u16 len storeId | storeId | u16 len namespace | namespace | u16 len segment | segment`
 * (little-endian, UTF-8; an absent namespace is the empty string). A wrapping opens only for the key it was wrapped
 * under, in the store, namespace and segment it was made for.
 */
function wrapAad(keyId: string, storeId: string, ctx: KeyContext): Uint8Array {
  const parts = [
    WRAP_LABEL,
    lengthPrefixed(keyId),
    lengthPrefixed(storeId),
    lengthPrefixed(ctx.namespace ?? ''),
    lengthPrefixed(ctx.segment),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Wrap/unwrap a DEK under a KEK with AES-256-GCM, binding the wrapping to its `keyId`, store, namespace and segment
 * through the associated data, so a wrapping can't be relabelled to another KEK or moved to another segment or store.
 * Stored blob = nonce ‖ ciphertext ‖ tag, base64. */
function wrapKey(dek: Uint8Array, kek: Uint8Array, aad: Uint8Array): string {
  const sealed = new NodeAead(kek).seal(dek, aad);
  return Buffer.concat([sealed.nonce, sealed.ciphertext, sealed.tag]).toString('base64');
}

function unwrapKey(wrapped: string, kek: Uint8Array, aad: Uint8Array): Uint8Array {
  const blob = Buffer.from(wrapped, 'base64');
  if (blob.length < NONCE_BYTES + TAG_BYTES)
    throw new IntegrityError('wrapped DEK is too short to be valid');
  const nonce = blob.subarray(0, NONCE_BYTES);
  const tag = blob.subarray(blob.length - TAG_BYTES);
  const ciphertext = blob.subarray(NONCE_BYTES, blob.length - TAG_BYTES);
  try {
    return new NodeAead(kek).open({ nonce, ciphertext, tag }, aad);
  } catch {
    // One failure for every cause, so the message names none: a wrong store id, namespace or segment, a different key
    // under this id, or a tampered wrapping all end here.
    throw new IntegrityError(
      'a wrapped data key did not open: the store id, namespace or segment is not the one it was wrapped for, ' +
        'the key-encryption key is not the one it was wrapped under, or the wrapping was changed',
    );
  }
}

/**
 * Options for {@link InProcessKeystore}. `keys` maps a `keyId` → its 32-byte KEK; `activeKeyId` names the KEK
 * new DEKs are wrapped under; an optional `recoveryKeyId` additionally wraps each new DEK under a second
 * (e.g. offline) KEK, so losing the active KEK isn't fatal. Rotating the active KEK needs no data
 * re-encryption: add the new KEK, point `activeKeyId` at it, keep the old one to unwrap existing segments. An option
 * it does not take, such as a misspelt `recoveryKeyId`, throws `ValidationError`.
 */
export interface InProcessKeystoreOptions {
  /** Each key-encryption key (KEK) by its id: 32 bytes each, at least one. */
  readonly keys: Readonly<Record<string, Uint8Array>>;
  /** The id of the KEK new data keys are wrapped under. It must be in `keys`. */
  readonly activeKeyId: string;
  /**
   * The id of a second KEK each new data key is also wrapped under, such as an offline one. Absent for none, and the
   * same id as `activeKeyId` means none too; it must be in `keys` when given.
   */
  readonly recoveryKeyId?: string;
  /**
   * A logical name for the store, bound into every wrapped data key (and nothing else: not a key derivation, not an
   * object's associated data). Default `''`. A wrapping then opens only under the same store id, so one store's
   * segment copied into another that shares its key-encryption keys does not open there. Never a bucket name, which
   * would stop a backup being restored into a new bucket; keep it with the key-encryption keys, since losing it
   * leaves every segment unreadable. The default gives no separation between stores.
   */
  readonly storeId?: string;
}

/**
 * Dependency-free BYOK keystore: envelope-wraps a fresh random per-segment DEK under the active (and optional
 * recovery) KEK using `node:crypto`. No external service. The raw DEK never leaves the `Aead` it returns.
 */
export class InProcessKeystore implements IKeystore {
  private readonly keys: Map<string, Uint8Array>;
  private readonly activeKeyId: string;
  private readonly recoveryKeyId: string | undefined;
  private readonly storeId: string;

  /**
   * Builds a keystore from `options`; throws `ValidationError` for no options object, an option it does not take
   * (a misspelt `recoveryKeyId` would otherwise leave no recovery wrapping), a `keys` that is not an object, an
   * `activeKeyId`, `recoveryKeyId` or `storeId` that is not a string, a `storeId` that is not well-formed text of at
   * most 65,535 bytes of UTF-8, no keys, a key given as text rather than a
   * `Uint8Array`, a key that is not 32 bytes, or an `activeKeyId` or `recoveryKeyId` that is not in `keys`. A
   * `recoveryKeyId` equal to `activeKeyId` means no recovery key.
   */
  constructor(options: InProcessKeystoreOptions) {
    refuseUnknownOptions('InProcessKeystore', options, [
      'keys',
      'activeKeyId',
      'recoveryKeyId',
      'storeId',
    ]);
    const keys: unknown = options.keys;
    const proto: unknown =
      keys === null || typeof keys !== 'object' ? null : Object.getPrototypeOf(keys);
    if (
      keys === null ||
      typeof keys !== 'object' ||
      (proto !== Object.prototype && proto !== null)
    ) {
      throw new ValidationError(
        'InProcessKeystore: `keys` must be a plain object of key id to 32-byte Uint8Array KEK, not a Map or an array',
      );
    }
    if (typeof options.activeKeyId !== 'string') {
      throw new ValidationError(
        'InProcessKeystore: `activeKeyId` must be a string naming one of `keys`',
      );
    }
    if (options.recoveryKeyId !== undefined && typeof options.recoveryKeyId !== 'string') {
      throw new ValidationError(
        'InProcessKeystore: `recoveryKeyId` must be a string naming one of `keys`, or absent for none',
      );
    }
    if (options.storeId !== undefined && typeof options.storeId !== 'string') {
      throw new ValidationError(
        'InProcessKeystore: `storeId` must be a string naming the store, or absent for none',
      );
    }
    if (
      options.storeId !== undefined &&
      (!isWellFormedString(options.storeId) || UTF8.encode(options.storeId).length > 0xffff)
    ) {
      throw new ValidationError(
        'InProcessKeystore: `storeId` must be well-formed text of at most 65,535 bytes of UTF-8',
      );
    }
    const entries = Object.entries(keys);
    if (entries.length === 0) throw new ValidationError('keystore needs at least one KEK');
    for (const [id, k] of entries) {
      // Text of the right length would pass the length check and become a key of printable characters, with no key
      // derivation: an environment variable passed as it is.
      if (!isBytes(k))
        throw new ValidationError(`KEK "${id}" must be a Uint8Array of key bytes, not text`);
      if (k.length !== KEY_BYTES)
        throw new ValidationError(`KEK "${id}" must be ${KEY_BYTES} bytes, got ${k.length}`);
    }
    this.keys = new Map(entries.map(([id, k]) => [id, ownKey(k)]));
    // Membership is against the keys given, not the names an object inherits (`constructor`, `toString`).
    if (!this.keys.has(options.activeKeyId))
      throw new ValidationError(`activeKeyId "${String(options.activeKeyId)}" is not in keys`);
    if (options.recoveryKeyId !== undefined && !this.keys.has(options.recoveryKeyId))
      throw new ValidationError(`recoveryKeyId "${String(options.recoveryKeyId)}" is not in keys`);
    this.activeKeyId = options.activeKeyId;
    this.storeId = options.storeId ?? '';
    this.recoveryKeyId =
      options.recoveryKeyId === options.activeKeyId ? undefined : options.recoveryKeyId;
  }

  // async to satisfy the IKeystore seam (a KMS adapter awaits a network call here); the in-process path is
  // synchronous, but staying async keeps unwrap failures as rejections, matching a remote keystore.
  async createDek(ctx: KeyContext): Promise<{ wrapped: WrappedDek[]; aead: Aead }> {
    const dek = randomBytes(KEY_BYTES);
    const ids = this.recoveryKeyId ? [this.activeKeyId, this.recoveryKeyId] : [this.activeKeyId];
    const wrapped = ids.map((keyId) => ({
      keyId,
      wrapped: wrapKey(dek, this.keys.get(keyId)!, wrapAad(keyId, this.storeId, ctx)),
    }));
    return { wrapped, aead: new NodeAead(dek) };
  }

  // async for the same reason as createDek — a synchronous unwrap failure surfaces as a promise rejection.
  async openDek(wrapped: readonly WrappedDek[], ctx: KeyContext): Promise<Aead> {
    // Try EVERY held wrapping, not just the first: a DEK is wrapped under both the active KEK and (if
    // configured) the offline recovery KEK precisely so a damaged/tampered active-KEK wrapping can be
    // recovered from the other. Returning on the first held keyId and letting a corrupt unwrap throw would
    // defeat that insurance — the recovery wrapping would never be attempted. So catch a failed unwrap and
    // fall through to the next held wrapping; only give up once none succeeds.
    let anyKekHeld = false;
    let lastUnwrapError: unknown;
    for (const w of wrapped) {
      const kek = this.keys.get(w.keyId);
      if (kek === undefined) continue;
      anyKekHeld = true;
      try {
        return new NodeAead(unwrapKey(w.wrapped, kek, wrapAad(w.keyId, this.storeId, ctx)));
      } catch (err) {
        lastUnwrapError = err; // held KEK but this wrapping is corrupt/tampered — try the next one
      }
    }
    // A KEK WAS held but every held wrapping failed to unwrap → the wrapping(s) are corrupt/tampered, not
    // missing. Surface that integrity failure in its original type rather than masking it as "no held KEK".
    if (anyKekHeld) throw lastUnwrapError;
    // The ids the wrappings name, not the ids this keystore holds: the message reaches ledgers and logs, and the held
    // keys are not the reader's to see.
    const need = wrapped.map((w) => w.keyId).join(', ') || '(none)';
    throw new KeyUnavailableError(
      `no held KEK can unwrap this DEK — the wrappings reference [${need}]. ` +
        `Restore the missing KEK (or its recovery KEK), or rebuild the segment from source.`,
    );
  }
}
