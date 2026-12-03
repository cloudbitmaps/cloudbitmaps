/**
 * The one place an encrypted object's associated data (AAD) and keys are built.
 *
 * ```
 *   CrbmCrypto { aead (the data key), ref, generation }       plain data every caller can build
 *        |
 *        |  forWrite(crypto, { writeId, header12 })           once per object, after its footer is read (a reader)
 *        v                                                    or when its header and write id are final (a writer)
 *   SealContext { aead: K_w, aadFor(scope) }
 *        |
 *        +- K_w   = HKDF-Expand(dataKey, "cb-object-key\x02" ‖ framed(ns, seg) ‖ u64 generation ‖ writeId, 32)
 *        +- aadFor('index' | 'metadata' | chunkKey)  =  prefix ‖ scope ‖ chunkKey
 *           prefix = 0x02 ‖ framed(ns, seg) ‖ u64 generation ‖ header12 ‖ writeId        (built once per forWrite)
 *
 *   summarySeal(dataKey, ref, generation)  ->  { aead: K_sum, aad }
 *        +- K_sum = HKDF-Expand(dataKey, "cb-summary\x02" ‖ framed(ns, seg), 32)
 *        +- aad   = the prefix with header12 and writeId all zero ‖ scope 3 ‖ u32 0
 * ```
 *
 * `framed(ns, seg)` is `u16 len(namespace) ‖ namespace ‖ u16 len(segment) ‖ segment`, UTF-8, little-endian, so distinct
 * `(namespace, segment)` pairs never collide. The associated-data layout, little-endian: `0x02 ‖ framed(ns, seg) ‖ u64
 * generation ‖ header12 ‖ writeId(16) ‖ u8 scope ‖ u32 chunkKey`, with scope `0` for a chunk, `1` for the index, `2` for
 * the metadata and `3` for a registry row's sealed summary, and chunkKey `0` for the last three. A summary is opened
 * before any footer is read, so its `header12` and `writeId` are zero bytes.
 *
 * The derivation is one HMAC-SHA-256 call (the `derive` of the data key's {@link Aead}), with no extract step and no
 * salt: the data key is uniformly random and the footer is written by whoever can write the bucket, so nothing an
 * attacker controls becomes an HMAC key. The data key seals nothing itself.
 *
 * `header12` and `writeId` (the footer's bytes [20, 32) and [68, 84), verbatim) are passed as the footer holds them and
 * never re-serialised from parsed fields, so every byte of the interpretation header is authenticated. The reader's
 * version and flag gate runs before any AEAD call, so an object of a newer format is refused as such and never
 * reported as a failed decryption.
 *
 * `tests/arch` fails a file under `packages/*\/src` that builds associated data anywhere else.
 */
import type { CrbmCrypto, KeyContext } from './crypto';
import { ValidationError } from './errors';
import type { Aead } from './crypto';

const UTF8 = new TextEncoder();
const VERSION = 2;
const SCOPE_CHUNK = 0;
const SCOPE_INDEX = 1;
const SCOPE_METADATA = 2;
const SCOPE_SUMMARY = 3;
/** The scope byte and the u32 chunk key that follow the prefix. */
const TAIL_BYTES = 1 + 4;
/** The longest a name can be in the framing's u16 length. */
const MAX_NAME_BYTES = 0xffff;
/** The footer's interpretation header, and the write id, as the associated data holds them. */
const HEADER12_BYTES = 12;
const WRITE_ID_BYTES = 16;
const OBJECT_KEY_LABEL = UTF8.encode('cb-object-key\x02');
const SUMMARY_KEY_LABEL = UTF8.encode('cb-summary\x02');

/** An object's AEAD (its per-write key) and the associated data it is sealed and opened under. */
export interface SealContext {
  /** The AEAD, under the object's per-write key, that seals and opens its chunks, index and metadata. */
  readonly aead: Aead;
  /** The associated data for a chunk (its key), the index or the metadata. */
  aadFor(scope: number | 'index' | 'metadata'): Uint8Array;
}

/** `u16 len(namespace) ‖ namespace ‖ u16 len(segment) ‖ segment`. */
function framedName(ref: KeyContext): Uint8Array {
  const ns = UTF8.encode(ref.namespace ?? '');
  const seg = UTF8.encode(ref.segment);
  // A length that does not fit its u16 would wrap, and two different names could then frame to the same bytes.
  if (ns.length > MAX_NAME_BYTES || seg.length > MAX_NAME_BYTES) {
    throw new ValidationError(
      `a namespace or segment name is at most ${MAX_NAME_BYTES} bytes of UTF-8 to be sealed under`,
    );
  }
  const out = new Uint8Array(2 + ns.length + 2 + seg.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, ns.length, true);
  out.set(ns, 2);
  view.setUint16(2 + ns.length, seg.length, true);
  out.set(seg, 2 + ns.length + 2);
  return out;
}

/** The parts joined in order, as a fresh array. */
function join(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** A generation number as a little-endian u64. */
function u64(generation: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(generation), true);
  return out;
}

/** The prefix every scope of one object shares. */
function prefixOf(
  ref: KeyContext,
  generation: number,
  header12: Uint8Array,
  writeId: Uint8Array,
): Uint8Array {
  return join(Uint8Array.of(VERSION), framedName(ref), u64(generation), header12, writeId);
}

/** The prefix with one scope and chunk key appended, as a fresh array. */
function withScope(prefix: Uint8Array, scope: number, chunkKey: number): Uint8Array {
  const out = new Uint8Array(prefix.length + TAIL_BYTES);
  out.set(prefix, 0);
  out[prefix.length] = scope;
  new DataView(out.buffer).setUint32(prefix.length + 1, chunkKey, true);
  return out;
}

/**
 * The context an object is sealed and opened under: the per-write key and the associated data. The key is derived once
 * here (one HMAC), the prefix is built once, and each `aadFor` copies the prefix and appends the scope and chunk key.
 * `header12` and `writeId` are the footer's bytes as stored: 12 and 16 bytes.
 */
export function forWrite(
  crypto: CrbmCrypto,
  inputs: {
    /** The footer's bytes [68, 84): the write's identity, sixteen bytes. */
    readonly writeId: Uint8Array;
    /** The footer's bytes [20, 32): the interpretation header. */
    readonly header12: Uint8Array;
  },
): SealContext {
  const { writeId, header12 } = inputs;
  if (writeId.length !== WRITE_ID_BYTES || header12.length !== HEADER12_BYTES) {
    throw new RangeError(`a write id is ${WRITE_ID_BYTES} bytes and a header ${HEADER12_BYTES}`);
  }
  const aead = crypto.aead.derive(
    join(OBJECT_KEY_LABEL, framedName(crypto.ref), u64(crypto.generation), writeId),
  );
  const prefix = prefixOf(crypto.ref, crypto.generation, header12, writeId);
  return {
    aead,
    aadFor: (scope) =>
      scope === 'index'
        ? withScope(prefix, SCOPE_INDEX, 0)
        : scope === 'metadata'
          ? withScope(prefix, SCOPE_METADATA, 0)
          : withScope(prefix, SCOPE_CHUNK, scope),
  };
}

/**
 * The key and associated data of a registry row's sealed summary for one generation of a segment: the summary key
 * derived from the segment's data key, and the summary scope of the associated data, which binds the summary to its
 * namespace, segment and generation.
 */
export function summarySeal(
  dataKey: Aead,
  ref: KeyContext,
  generation: number,
): { readonly aead: Aead; readonly aad: Uint8Array } {
  const zeros = new Uint8Array(HEADER12_BYTES + WRITE_ID_BYTES);
  return {
    aead: dataKey.derive(join(SUMMARY_KEY_LABEL, framedName(ref))),
    aad: withScope(
      prefixOf(ref, generation, zeros.subarray(0, HEADER12_BYTES), zeros.subarray(HEADER12_BYTES)),
      SCOPE_SUMMARY,
      0,
    ),
  };
}
