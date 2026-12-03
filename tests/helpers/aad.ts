import { forWrite, summarySeal } from '@/core/seal-context';
import { NodeAead } from '@/drivers/crypto';
import type { Aead, KeyContext } from '@/core/crypto';

/**
 * The associated data of one object of a segment, as the builder gives it: for a test that checks what an object is
 * sealed under, or seals a value as the library would. `'summary'` is a registry row's sealed summary.
 */
export function aadFor(
  ref: KeyContext,
  generation: number,
  scope: number | 'index' | 'metadata' | 'summary',
  inputs: { readonly header12?: Uint8Array; readonly writeId?: Uint8Array } = {},
): Uint8Array {
  // Any key will do: the associated data does not depend on it.
  const aead = new NodeAead(new Uint8Array(32));
  if (scope === 'summary') return summarySeal(aead, ref, generation).aad;
  return forWrite(
    { aead, ref, generation },
    {
      header12: inputs.header12 ?? new Uint8Array(12),
      writeId: inputs.writeId ?? new Uint8Array(16),
    },
  ).aadFor(scope);
}

/** The scope byte and chunk key a built associated data ends with: `scope` 0 chunk, 1 index, 2 metadata, 3 summary. */
export function scopeOf(aad: Uint8Array): { scope: number; chunkKey: number } {
  const view = new DataView(aad.buffer, aad.byteOffset, aad.byteLength);
  return { scope: aad[aad.length - 5]!, chunkKey: view.getUint32(aad.length - 4, true) };
}

/**
 * An AEAD that seals and opens as `inner` does, except that it looks at each associated data first: `see` is given the
 * scope and chunk key it ends with, and the whole of it, and returns the associated data to use (the same one for no
 * change). For a test that seals or opens an object under another context than the one its reader builds.
 */
export function aeadSeeing(
  inner: Aead,
  see: (aad: Uint8Array, at: { scope: number; chunkKey: number }) => Uint8Array,
): Aead {
  return {
    seal: (plaintext, aad) => inner.seal(plaintext, see(aad, scopeOf(aad))),
    open: (sealed, aad) => inner.open(sealed, see(aad, scopeOf(aad))),
    derive: (info) => inner.derive(info),
    newWriteId: () => inner.newWriteId(),
  };
}
