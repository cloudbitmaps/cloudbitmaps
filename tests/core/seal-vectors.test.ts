import { createCipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { forWrite, summarySeal } from '@/core/seal-context';
import { NodeAead } from '@/drivers/crypto';

/**
 * The known answers in the format reference (section 8), read from the page: the per-write key, the summary key and the
 * associated data of each scope for one segment. A port is told to check its own derivation against them, so they are
 * held to what the library derives, not recomputed beside the code: a message sealed under the page's key and
 * associated data with node:crypto alone must open under the library's own.
 */
const page = readFileSync(join(__dirname, '..', '..', 'docs/format.md'), 'utf8');
const answer = (label: string): Uint8Array => {
  const m = new RegExp(`^${label}\\s+([0-9a-f]+)$`, 'm').exec(page);
  if (m === null) throw new Error(`the format reference has no known answer "${label}"`);
  return Uint8Array.from(Buffer.from(m[1]!, 'hex'));
};

const dek = Uint8Array.from({ length: 32 }, (_v, i) => i);
const REF = { namespace: 'golden', segment: 'metadata' };
const header12 = Uint8Array.from(Buffer.from('1d000000010020000101' + '0000', 'hex'));
const writeId = Uint8Array.from({ length: 16 }, (_v, i) => 0xe0 + i);
const aead = new NodeAead(dek);
const object = forWrite({ aead, ref: REF, generation: 7 }, { header12, writeId });

/** A message sealed with node:crypto under `key` and `aad`, as the library frames one. */
function sealWith(key: Uint8Array, aad: Uint8Array) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(Uint8Array.of(1, 2, 3)), cipher.final()]);
  return {
    nonce,
    ciphertext: new Uint8Array(ciphertext),
    tag: new Uint8Array(cipher.getAuthTag()),
  };
}

describe('the known answers in the format reference', () => {
  it.each([
    ['aad chunk 256', () => object.aadFor(256)],
    ['aad index', () => object.aadFor('index')],
    ['aad metadata', () => object.aadFor('metadata')],
    ['aad summary', () => summarySeal(aead, REF, 7).aad],
  ] as const)('%s is the associated data the builder gives', (label, built) => {
    expect(Buffer.from(built()).toString('hex')).toBe(Buffer.from(answer(label)).toString('hex'));
  });

  it('K_w is the key an object is sealed and opened under', () => {
    const sealed = sealWith(answer('K_w'), answer('aad index'));
    expect([...object.aead.open(sealed, object.aadFor('index'))]).toEqual([1, 2, 3]);
  });

  it('K_sum is the key a row summary is sealed and opened under', () => {
    const summary = summarySeal(aead, REF, 7);
    const sealed = sealWith(answer('K_sum'), answer('aad summary'));
    expect([...summary.aead.open(sealed, summary.aad)]).toEqual([1, 2, 3]);
  });
});
