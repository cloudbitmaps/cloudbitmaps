import { describe, expect, it } from 'vitest';
import { forWrite, summarySeal } from '@/core/seal-context';
import type { CrbmCrypto } from '@/core/crypto';
import { NodeAead } from '@/drivers/crypto';

const hex = (u: Uint8Array): string => Buffer.from(u).toString('hex');
const zeros = { header12: new Uint8Array(12), writeId: new Uint8Array(16) };
const aead = new NodeAead(new Uint8Array(32));

/**
 * The bytes below were captured from the builder before it moved into one module, for a namespace with a non-ASCII
 * character, a segment with a slash, and generation 258.
 */
const REF = { namespace: 'ns-é', segment: 'seg/one' };
const crypto: CrbmCrypto = { aead, ref: REF, generation: 258 };
const ZEROS = '00'.repeat(28); // header12 and write id
const PREFIX = `0205006e732dc3a907007365672f6f6e650201000000000000${ZEROS}`;

describe('the associated data builder', () => {
  it.each([
    ['index', `${PREFIX}0100000000`],
    ['metadata', `${PREFIX}0200000000`],
    [0, `${PREFIX}0000000000`],
    [7, `${PREFIX}0007000000`],
    [65535, `${PREFIX}00ffff0000`],
    [4294967295, `${PREFIX}00ffffffff`],
  ] as const)('gives the v2 bytes for scope %s', (scope, expected) => {
    expect(hex(forWrite(crypto, zeros).aadFor(scope))).toBe(expected);
  });

  it('gives the v2 bytes for the summary scope', () => {
    expect(hex(summarySeal(aead, REF, 258).aad)).toBe(`${PREFIX}0300000000`);
  });

  it('gives the v2 bytes for a segment with no namespace', () => {
    const bare = forWrite({ aead, ref: { segment: 's' }, generation: 0 }, zeros);
    expect(hex(bare.aadFor('index'))).toBe(`0200000100730000000000000000${ZEROS}0100000000`);
  });

  it('gives the v2 bytes for a 256-byte segment at generation 2^40 + 5', () => {
    // u16 length 0x0100 and u64 generation 0x0000010000000005, both little-endian.
    const long = forWrite(
      { aead, ref: { segment: 'a'.repeat(256) }, generation: 2 ** 40 + 5 },
      zeros,
    );
    expect(hex(long.aadFor('index'))).toBe(
      `0200000001${'61'.repeat(256)}0500000000010000${ZEROS}0100000000`,
    );
  });

  it('puts the header and the write id in the associated data, and derives a key from the write id', () => {
    const other = forWrite(crypto, {
      header12: new Uint8Array(12).fill(9),
      writeId: new Uint8Array(16).fill(7),
    });
    expect(hex(other.aadFor(3))).toBe(
      `${PREFIX.slice(0, PREFIX.length - ZEROS.length)}${'09'.repeat(12)}${'07'.repeat(16)}0003000000`,
    );
    expect(other.aead).not.toBe(aead);
  });

  it('returns a fresh array each call', () => {
    const built = forWrite(crypto, zeros);
    const a = built.aadFor(1);
    a[0] = 99;
    expect(built.aadFor(1)[0]).toBe(2);
  });
});

/**
 * The key an object or a summary is sealed under depends on what it is for, apart from the associated data: each test
 * seals under one derived key and opens under the other with the same associated data, so only the key can refuse it.
 */
describe('the derived keys are bound to what they seal', () => {
  const plain = new TextEncoder().encode('chunk bytes');
  const aad = new TextEncoder().encode('one associated data for both');

  it('two writes of one generation under one data key seal under different keys', () => {
    const first = forWrite(crypto, {
      header12: zeros.header12,
      writeId: new Uint8Array(16).fill(1),
    });
    const second = forWrite(crypto, {
      header12: zeros.header12,
      writeId: new Uint8Array(16).fill(2),
    });
    const sealed = first.aead.seal(plain, aad);
    expect(Buffer.from(first.aead.open(sealed, aad)).toString()).toBe('chunk bytes');
    expect(() => second.aead.open(sealed, aad)).toThrow();
  });

  it('a summary sealed for one segment does not open as another under the same data key', () => {
    const forA = summarySeal(aead, { namespace: 'ns', segment: 'a' }, 3);
    const forB = summarySeal(aead, { namespace: 'ns', segment: 'b' }, 3);
    const sealed = forA.aead.seal(plain, aad);
    expect(Buffer.from(forA.aead.open(sealed, aad)).toString()).toBe('chunk bytes');
    expect(() => forB.aead.open(sealed, aad)).toThrow();
  });

  it('a summary sealed for one namespace does not open as the same segment name in another', () => {
    const one = summarySeal(aead, { namespace: 'x', segment: 's' }, 3);
    const other = summarySeal(aead, { namespace: 'y', segment: 's' }, 3);
    expect(() => other.aead.open(one.aead.seal(plain, aad), aad)).toThrow();
  });
});
