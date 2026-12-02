/**
 * The one place an encrypted object's associated data (AAD) is built.
 *
 * ```
 *   CrbmCrypto { aead, ref, generation }          plain data every caller can build
 *        │
 *        │  forWrite(crypto, { writeId, header12 })     once per object, after its footer is read (a reader)
 *        ▼                                              or when its header is final (a writer)
 *   SealContext { aead, aadFor(scope) }
 *        │
 *        └─ aadFor('index' | 'metadata' | chunkKey)  =  prefix ‖ scope ‖ chunkKey
 *           prefix = v1 ‖ u16 len ns ‖ ns ‖ u16 len seg ‖ seg ‖ u64 generation      (built once per forWrite)
 * ```
 *
 * The layout, little-endian: `0x01 ‖ u16 len(namespace) ‖ namespace ‖ u16 len(segment) ‖ segment ‖ u64 generation ‖
 * u8 scope ‖ u32 chunkKey`, with scope `0` for a chunk, `1` for the index, `2` for the metadata and `3` for a registry
 * row's sealed summary, and chunkKey `0` for the last three. Length-prefixed so distinct `(namespace, segment)` pairs
 * never collide.
 *
 * `writeId` and `header12` (the footer's bytes [68, 84) and [20, 32), verbatim) are taken and not yet used: nothing
 * stored depends on them. They are passed as the footer holds them and never re-serialised from parsed fields, and
 * the reader's version and flag gate runs before any AEAD call, so an object of a newer format is refused as such and
 * never reported as a failed decryption.
 *
 * `tests/arch` fails a file under `packages/*\/src` that builds associated data anywhere else.
 */
import type { CrbmCrypto, KeyContext } from './crypto';
import type { Aead } from './crypto';

const UTF8 = new TextEncoder();
const VERSION = 1;
const SCOPE_CHUNK = 0;
const SCOPE_INDEX = 1;
const SCOPE_METADATA = 2;
const SCOPE_SUMMARY = 3;
/** The scope byte and the u32 chunk key that follow the prefix. */
const TAIL_BYTES = 1 + 4;

/** An object's AEAD and the associated data it is sealed and opened under. */
export interface SealContext {
  /** The AEAD that seals and opens this object's chunks, index and metadata. */
  readonly aead: Aead;
  /** The associated data for a chunk (its key), the index or the metadata. */
  aadFor(scope: number | 'index' | 'metadata'): Uint8Array;
}

/** The prefix every scope of one (segment, generation) shares. */
function prefixOf(ref: KeyContext, generation: number): Uint8Array {
  const ns = UTF8.encode(ref.namespace ?? '');
  const seg = UTF8.encode(ref.segment);
  const out = new Uint8Array(1 + 2 + ns.length + 2 + seg.length + 8);
  const view = new DataView(out.buffer);
  let o = 0;
  out[o] = VERSION;
  o += 1;
  view.setUint16(o, ns.length, true);
  o += 2;
  out.set(ns, o);
  o += ns.length;
  view.setUint16(o, seg.length, true);
  o += 2;
  out.set(seg, o);
  o += seg.length;
  view.setBigUint64(o, BigInt(generation), true);
  return out;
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
 * The context an object is sealed and opened under. The prefix is built once here, and each `aadFor` copies it and
 * appends the scope and chunk key.
 */
export function forWrite(
  crypto: CrbmCrypto,
  inputs: {
    /** The footer's bytes [68, 84): the write's identity slot; sixteen zero bytes today. */
    readonly writeId: Uint8Array;
    /** The footer's bytes [20, 32): the interpretation header. */
    readonly header12: Uint8Array;
  },
): SealContext {
  void inputs;
  const prefix = prefixOf(crypto.ref, crypto.generation);
  return {
    aead: crypto.aead,
    aadFor: (scope) =>
      scope === 'index'
        ? withScope(prefix, SCOPE_INDEX, 0)
        : scope === 'metadata'
          ? withScope(prefix, SCOPE_METADATA, 0)
          : withScope(prefix, SCOPE_CHUNK, scope),
  };
}

/** The associated data of a registry row's sealed summary for one generation of a segment. */
export function summaryAad(ref: KeyContext, generation: number): Uint8Array {
  return withScope(prefixOf(ref, generation), SCOPE_SUMMARY, 0);
}
