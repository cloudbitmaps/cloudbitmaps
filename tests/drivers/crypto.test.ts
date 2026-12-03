import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { InProcessKeystore, NodeAead } from '@/drivers/crypto';
import { aadFor } from '../helpers/aad';
import {
  IntegrityError,
  KeyUnavailableError,
  UnsupportedError,
  ValidationError,
} from '@/core/errors';
import { errorKind, type SegmentRef } from '@/index';

const key = (): Uint8Array => randomBytes(32);
const SEG: SegmentRef = { segment: 's' };

describe('NodeAead (AES-256-GCM)', () => {
  it('round-trips plaintext under the right key + AAD', () => {
    const aead = new NodeAead(key());
    const aad = aadFor(SEG, 0, 5);
    const pt = randomBytes(1000);
    const sealed = aead.seal(pt, aad);
    expect(Buffer.from(aead.open(sealed, aad))).toEqual(Buffer.from(pt));
  });

  it('uses a fresh random nonce each time (no nonce reuse for identical plaintext)', () => {
    const aead = new NodeAead(key());
    const aad = aadFor(SEG, 0, 1);
    const a = aead.seal(Uint8Array.of(1, 2, 3), aad);
    const b = aead.seal(Uint8Array.of(1, 2, 3), aad);
    expect(Buffer.from(a.nonce)).not.toEqual(Buffer.from(b.nonce));
    expect(Buffer.from(a.ciphertext)).not.toEqual(Buffer.from(b.ciphertext));
  });

  it('rejects a tampered ciphertext (IntegrityError, never wrong plaintext)', () => {
    const aead = new NodeAead(key());
    const aad = aadFor(SEG, 0, 1);
    const sealed = aead.seal(randomBytes(64), aad);
    const ciphertext = Uint8Array.from(sealed.ciphertext);
    ciphertext[0] = ciphertext[0]! ^ 0xff;
    expect(() => aead.open({ ...sealed, ciphertext }, aad)).toThrow(IntegrityError);
  });

  it('rejects a tampered tag', () => {
    const aead = new NodeAead(key());
    const aad = aadFor(SEG, 0, 1);
    const sealed = aead.seal(randomBytes(64), aad);
    const tag = Uint8Array.from(sealed.tag);
    tag[0] = tag[0]! ^ 0xff;
    expect(() => aead.open({ ...sealed, tag }, aad)).toThrow(IntegrityError);
  });

  it('rejects mismatched AAD — a chunk cannot be relocated to another (segment, gen, chunkKey)', () => {
    const aead = new NodeAead(key());
    const sealed = aead.seal(randomBytes(64), aadFor(SEG, 0, 5));
    // Same key + bytes, but presented as a different chunk / generation / segment → must fail.
    expect(() => aead.open(sealed, aadFor(SEG, 0, 6))).toThrow(IntegrityError);
    expect(() => aead.open(sealed, aadFor(SEG, 1, 5))).toThrow(IntegrityError);
    expect(() => aead.open(sealed, aadFor({ segment: 'other' }, 0, 5))).toThrow(IntegrityError);
    expect(() => aead.open(sealed, aadFor(SEG, 0, 'index'))).toThrow(IntegrityError);
    expect(() => aead.open(sealed, aadFor({ ...SEG, namespace: 'other' }, 0, 5))).toThrow(
      IntegrityError,
    );
  });

  it('rejects decryption under the wrong key', () => {
    const aad = aadFor(SEG, 0, 1);
    const sealed = new NodeAead(key()).seal(randomBytes(64), aad);
    expect(() => new NodeAead(key()).open(sealed, aad)).toThrow(IntegrityError);
  });

  it('rejects a non-256-bit key', () => {
    expect(() => new NodeAead(randomBytes(16))).toThrow(ValidationError);
  });
});

describe('InProcessKeystore (envelope BYOK)', () => {
  it('createDek → openDek round-trips the same AEAD (encrypt with one, decrypt with the other)', async () => {
    const ks = new InProcessKeystore({ keys: { k1: key() }, activeKeyId: 'k1' });
    const { wrapped, aead } = await ks.createDek(SEG);
    expect(wrapped).toHaveLength(1);
    expect(wrapped[0]?.keyId).toBe('k1');

    const aad = aadFor(SEG, 0, 9);
    const sealed = aead.seal(randomBytes(128), aad);
    const reopened = await ks.openDek(wrapped, SEG);
    expect(Buffer.from(reopened.open(sealed, aad))).toEqual(Buffer.from(aead.open(sealed, aad)));
  });

  it('multi-wrap: a DEK wrapped under active + recovery KEK opens with EITHER key alone', async () => {
    const activeKek = key();
    const recoveryKek = key();
    const writer = new InProcessKeystore({
      keys: { active: activeKek, recovery: recoveryKek },
      activeKeyId: 'active',
      recoveryKeyId: 'recovery',
    });
    const { wrapped, aead } = await writer.createDek(SEG);
    expect(wrapped.map((w) => w.keyId)).toEqual(['active', 'recovery']);
    const aad = aadFor(SEG, 0, 1);
    const sealed = aead.seal(Uint8Array.of(42), aad);

    // Operator who lost the active KEK but kept the offline recovery KEK can still read.
    const recoveryOnly = new InProcessKeystore({
      keys: { recovery: recoveryKek },
      activeKeyId: 'recovery',
    });
    const aeadR = await recoveryOnly.openDek(wrapped, SEG);
    expect(Array.from(aeadR.open(sealed, aad))).toEqual([42]);

    // And the active-only operator can read too.
    const activeOnly = new InProcessKeystore({
      keys: { active: activeKek },
      activeKeyId: 'active',
    });
    expect(Array.from((await activeOnly.openDek(wrapped, SEG)).open(sealed, aad))).toEqual([42]);
  });

  it('multi-wrap: a CORRUPT active-KEK wrapping falls through to the valid recovery wrapping', async () => {
    // openDek must try EVERY held wrapping. If the active-KEK wrapping is corrupt/tampered but the
    // operator holds a valid recovery wrapping, the DEK must still open — the recovery KEK is insurance
    // against exactly this, and returning on (or throwing at) the first held keyId would defeat it.
    const activeKek = key();
    const recoveryKek = key();
    const writer = new InProcessKeystore({
      keys: { active: activeKek, recovery: recoveryKek },
      activeKeyId: 'active',
      recoveryKeyId: 'recovery',
    });
    const { wrapped, aead } = await writer.createDek(SEG);
    expect(wrapped.map((w) => w.keyId)).toEqual(['active', 'recovery']); // active is tried FIRST
    const aad = aadFor(SEG, 0, 1);
    const sealed = aead.seal(Uint8Array.of(7), aad);

    // Corrupt ONLY the active wrapping (first entry); keep the recovery wrapping intact.
    const damaged = [
      { keyId: 'active', wrapped: Buffer.from('garbage').toString('base64') },
      wrapped[1]!,
    ];
    // Operator holds BOTH KEKs, so an openDek that let the corrupt active unwrap throw would never try recovery.
    const holdsBoth = new InProcessKeystore({
      keys: { active: activeKek, recovery: recoveryKek },
      activeKeyId: 'active',
      recoveryKeyId: 'recovery',
    });
    const reopened = await holdsBoth.openDek(damaged, SEG);
    expect(Array.from(reopened.open(sealed, aad))).toEqual([7]);
  });

  it('throws KeyUnavailableError when it holds none of the wrapping KEKs (key lost / shredded)', async () => {
    const { wrapped } = await new InProcessKeystore({
      keys: { k1: key() },
      activeKeyId: 'k1',
    }).createDek(SEG);
    const other = new InProcessKeystore({ keys: { k2: key() }, activeKeyId: 'k2' });
    await expect(other.openDek(wrapped, SEG)).rejects.toBeInstanceOf(KeyUnavailableError);
    // The message names the ids the wrappings reference, never the ids of the keys this process holds: it reaches the
    // erasure ledger and logs.
    const message = String(await other.openDek(wrapped, SEG).catch((e: unknown) => e));
    expect(message).toContain('k1');
    expect(message).not.toContain('k2');
    // An empty wrapping list (a shredded segment) is likewise unrecoverable.
    await expect(other.openDek([], SEG)).rejects.toBeInstanceOf(KeyUnavailableError);
  });

  it('KEK rotation: a DEK wrapped under the old active KEK still opens after rotating, no re-encryption', async () => {
    const k1 = key();
    const { wrapped } = await new InProcessKeystore({
      keys: { v1: k1 },
      activeKeyId: 'v1',
    }).createDek(SEG);
    // Operator rotates: adds v2 as active, KEEPS v1 to read existing segments.
    const rotated = new InProcessKeystore({ keys: { v1: k1, v2: key() }, activeKeyId: 'v2' });
    await expect(rotated.openDek(wrapped, SEG)).resolves.toBeDefined();
  });

  it('validates KEK sizes + activeKeyId/recoveryKeyId membership at construction', () => {
    expect(() => new InProcessKeystore({ keys: {}, activeKeyId: 'x' })).toThrow(ValidationError);
    expect(() => new InProcessKeystore({ keys: { k: randomBytes(16) }, activeKeyId: 'k' })).toThrow(
      ValidationError,
    );
    expect(() => new InProcessKeystore({ keys: { k: key() }, activeKeyId: 'nope' })).toThrow(
      ValidationError,
    );
    expect(
      () => new InProcessKeystore({ keys: { k: key() }, activeKeyId: 'k', recoveryKeyId: 'nope' }),
    ).toThrow(ValidationError);
  });

  it('counts only the keys it was given as key ids, never a name every object inherits', () => {
    for (const inherited of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(
        () => new InProcessKeystore({ keys: { k: key() }, activeKeyId: inherited }),
        inherited,
      ).toThrow(ValidationError);
      expect(
        () =>
          new InProcessKeystore({ keys: { k: key() }, activeKeyId: 'k', recoveryKeyId: inherited }),
        inherited,
      ).toThrow(ValidationError);
    }
    // An id that is not a string is no key either, however the object's own keys read.
    for (const id of [1, null, {}, Symbol('k')]) {
      expect(
        () => new InProcessKeystore({ keys: { '1': key() }, activeKeyId: id as unknown as string }),
      ).toThrow(ValidationError);
    }
    // A real key that happens to share such a name is still a key.
    expect(
      () => new InProcessKeystore({ keys: { constructor: key() }, activeKeyId: 'constructor' }),
    ).not.toThrow();
  });

  it('a wrapping is bound to its key id: the same KEK under another id will not open it', async () => {
    const shared = key();
    const ks = new InProcessKeystore({ keys: { k1: shared, k2: shared }, activeKeyId: 'k1' });
    const { wrapped } = await ks.createDek(SEG);
    expect(wrapped[0]?.keyId).toBe('k1');
    await expect(ks.openDek(wrapped, SEG)).resolves.toBeDefined();
    // The same bytes presented as the wrapping under the other id, which holds the very same KEK.
    const relabelled = [{ keyId: 'k2', wrapped: wrapped[0]!.wrapped }];
    await expect(ks.openDek(relabelled, SEG)).rejects.toBeInstanceOf(IntegrityError);
  });

  it('rejects a corrupt/foreign wrapped blob under a held keyId (IntegrityError)', async () => {
    const ks = new InProcessKeystore({ keys: { k1: key() }, activeKeyId: 'k1' });
    await expect(
      ks.openDek([{ keyId: 'k1', wrapped: Buffer.from('garbage').toString('base64') }], SEG),
    ).rejects.toBeInstanceOf(IntegrityError);
  });
});

describe('key material is held in buffers of its own', () => {
  // `Buffer.from` of a small key is a view on a slab of Node's shared pool (8 KiB on Node 22, 64 KiB on recent Node 24): held for as long as an open reader holds its
  // key, it pins the whole slab, which no cache weight counts, and keeps key bytes in a pool shared with other data.
  const own = (held: unknown): number => (held as Uint8Array).buffer.byteLength;

  it('a NodeAead key is exactly 32 bytes of memory', () => {
    expect(own((new NodeAead(randomBytes(32)) as unknown as { key: Uint8Array }).key)).toBe(32);
    // A key given as a pooled view still ends up in its own memory.
    expect(
      own((new NodeAead(Buffer.from(randomBytes(32))) as unknown as { key: Uint8Array }).key),
    ).toBe(32);
  });

  it('the keystore holds each KEK, and each DEK it opens, in memory of its own', async () => {
    const store = new InProcessKeystore({ keys: { k1: randomBytes(32) }, activeKeyId: 'k1' });
    for (const kek of (store as unknown as { keys: Map<string, Uint8Array> }).keys.values())
      expect(own(kek)).toBe(32);
    const { wrapped } = await store.createDek(SEG);
    const aead = await store.openDek(wrapped, SEG);
    expect(own((aead as unknown as { key: Uint8Array }).key)).toBe(32);
  });
});

describe('InProcessKeystore refuses what it does not take', () => {
  const keys = { a: randomBytes(32), rec: randomBytes(32) };
  const build = (options: unknown): InProcessKeystore =>
    new InProcessKeystore(options as ConstructorParameters<typeof InProcessKeystore>[0]);

  it('refuses a misspelt option by name, with the options it takes', () => {
    const make = (): InProcessKeystore => build({ keys, activeKeyId: 'a', recoveryKeyID: 'rec' });
    expect(make).toThrow(ValidationError);
    expect(make).toThrow(
      'InProcessKeystore does not take `recoveryKeyID`. It takes `keys`, `activeKeyId`, `recoveryKeyId`, `storeId`.',
    );
  });

  it.each([
    ['no options', undefined, /needs an options object/],
    ['null', null, /needs an options object/],
    ['an empty bag', {}, /`keys` must be a plain object/],
    ['null keys', { keys: null, activeKeyId: 'a' }, /`keys` must be a plain object/],
    ['array keys', { keys: [], activeKeyId: 'a' }, /`keys` must be a plain object/],
    [
      'a Map of keys',
      { keys: new Map([['a', randomBytes(32)]]), activeKeyId: 'a' },
      /not a Map or an array/,
    ],
    ['no activeKeyId', { keys }, /`activeKeyId` must be a string/],
    ['a numeric activeKeyId', { keys, activeKeyId: 1 }, /`activeKeyId` must be a string/],
    [
      'a numeric recoveryKeyId',
      { keys, activeKeyId: 'a', recoveryKeyId: 1 },
      /`recoveryKeyId` must be a string/,
    ],
    ['a numeric storeId', { keys, activeKeyId: 'a', storeId: 1 }, /`storeId` must be a string/],
    ['a null storeId', { keys, activeKeyId: 'a', storeId: null }, /`storeId` must be a string/],
    [
      'a storeId with an unpaired surrogate',
      { keys, activeKeyId: 'a', storeId: 'store' + String.fromCharCode(0xd800) },
      /`storeId` must be well-formed/,
    ],
    [
      'a storeId over 65,535 bytes',
      { keys, activeKeyId: 'a', storeId: 'x'.repeat(65_536) },
      /`storeId` must be well-formed/,
    ],
    [
      'a null recoveryKeyId',
      { keys, activeKeyId: 'a', recoveryKeyId: null },
      /`recoveryKeyId` must be a string/,
    ],
  ])('refuses %s with a ValidationError', (_name, options, message) => {
    let thrown: unknown;
    try {
      build(options);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ValidationError);
    expect(errorKind(thrown)).toBeDefined();
    expect((thrown as Error).message).toMatch(message);
  });

  it('still takes the four documented options, and wraps under both KEKs', async () => {
    const ks = build({ keys, activeKeyId: 'a', recoveryKeyId: 'rec', storeId: 'shop' });
    expect((await ks.createDek(SEG)).wrapped.map((w) => w.keyId)).toEqual(['a', 'rec']);
    expect(() => build({ keys, activeKeyId: 'a', recoveryKeyId: undefined })).not.toThrow();
  });
});

describe('NodeAead.derive and newWriteId', () => {
  const hexBytes = (h: string): Uint8Array => Uint8Array.from(Buffer.from(h, 'hex'));
  const AAD = new TextEncoder().encode('aad');
  const PLAIN = new TextEncoder().encode('plain');

  it('matches RFC 5869 test case 1: the first 32 bytes of its output keying material are T(1)', () => {
    const prk = hexBytes('077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5');
    const info = hexBytes('f0f1f2f3f4f5f6f7f8f9');
    const t1 = hexBytes('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf');
    const derived = new NodeAead(prk).derive(info);
    // The derived key is T(1) exactly: what it seals, an AEAD built straight from T(1) opens.
    expect(new NodeAead(t1).open(derived.seal(PLAIN, AAD), AAD)).toEqual(Buffer.from(PLAIN));
  });

  it("agrees with node:crypto's hkdfSync from a known key and salt", () => {
    const ikm = Uint8Array.from({ length: 32 }, (_v, i) => i + 1);
    const salt = Uint8Array.from({ length: 16 }, (_v, i) => 200 + i);
    const info = new TextEncoder().encode('cb-test-info');
    const okm = new Uint8Array(hkdfSync('sha256', ikm, salt, info, 32));
    const prk = createHmac('sha256', salt).update(ikm).digest(); // HKDF-Extract
    const derived = new NodeAead(prk).derive(info);
    expect(new NodeAead(okm).open(derived.seal(PLAIN, AAD), AAD)).toEqual(Buffer.from(PLAIN));
  });

  it('seals and opens under a key that differs from its parent, and differs by info', () => {
    const parent = new NodeAead(randomBytes(32));
    const a = parent.derive(new TextEncoder().encode('a'));
    const b = parent.derive(new TextEncoder().encode('b'));
    expect(Buffer.from(a.open(a.seal(PLAIN, AAD), AAD))).toEqual(Buffer.from(PLAIN));
    expect(() => parent.open(a.seal(PLAIN, AAD), AAD)).toThrow(IntegrityError);
    expect(() => b.open(a.seal(PLAIN, AAD), AAD)).toThrow(IntegrityError);
    const again = parent.derive(new TextEncoder().encode('a'));
    expect(Buffer.from(again.open(a.seal(PLAIN, AAD), AAD))).toEqual(Buffer.from(PLAIN));
  });

  it('refuses to derive from a derived AEAD, so no chain forms', () => {
    const child = new NodeAead(randomBytes(32)).derive(new Uint8Array([1]));
    expect(() => child.derive(new Uint8Array([2]))).toThrow(UnsupportedError);
  });

  it('draws 16 different bytes on each newWriteId call', () => {
    const aead = new NodeAead(randomBytes(32));
    const a = aead.newWriteId();
    const b = aead.newWriteId();
    expect(a).toHaveLength(16);
    expect(b).toHaveLength(16);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });
});
