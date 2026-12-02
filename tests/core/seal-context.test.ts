import { describe, expect, it } from 'vitest';
import { forWrite, summaryAad } from '@/core/seal-context';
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
const PREFIX = '0105006e732dc3a907007365672f6f6e650201000000000000';

describe('the associated data builder', () => {
  it.each([
    ['index', `${PREFIX}0100000000`],
    ['metadata', `${PREFIX}0200000000`],
    [0, `${PREFIX}0000000000`],
    [7, `${PREFIX}0007000000`],
    [65535, `${PREFIX}00ffff0000`],
    [4294967295, `${PREFIX}00ffffffff`],
  ] as const)('gives the v1 bytes for scope %s', (scope, expected) => {
    expect(hex(forWrite(crypto, zeros).aadFor(scope))).toBe(expected);
  });

  it('gives the v1 bytes for the summary scope', () => {
    expect(hex(summaryAad(REF, 258))).toBe(`${PREFIX}0300000000`);
  });

  it('gives the v1 bytes for a segment with no namespace', () => {
    const bare = forWrite({ aead, ref: { segment: 's' }, generation: 0 }, zeros);
    expect(hex(bare.aadFor('index'))).toBe('01000001007300000000000000000100000000');
  });

  it('gives the v1 bytes for a 256-byte segment at generation 2^40 + 5', () => {
    // u16 length 0x0100 and u64 generation 0x0000010000000005, both little-endian.
    const long = forWrite(
      { aead, ref: { segment: 'a'.repeat(256) }, generation: 2 ** 40 + 5 },
      zeros,
    );
    expect(hex(long.aadFor('index'))).toBe(
      `0100000001${'61'.repeat(256)}05000000000100000100000000`,
    );
  });

  it('ignores the write id and header it is given, and hands back the same AEAD', () => {
    const other = forWrite(crypto, {
      header12: new Uint8Array(12).fill(9),
      writeId: new Uint8Array(16).fill(7),
    });
    expect(hex(other.aadFor(3))).toBe(hex(forWrite(crypto, zeros).aadFor(3)));
    expect(other.aead).toBe(aead);
  });

  it('returns a fresh array each call', () => {
    const built = forWrite(crypto, zeros);
    const a = built.aadFor(1);
    a[0] = 99;
    expect(built.aadFor(1)[0]).toBe(1);
  });
});
