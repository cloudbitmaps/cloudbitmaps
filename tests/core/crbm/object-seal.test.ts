import { createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { BufferReader, BufferSink } from '@/core/blob';
import type { Aead, CrbmCrypto } from '@/core/crypto';
import { crc32c } from '@/core/crbm/crc32c';
import {
  compactFingerprint,
  fingerprintFor,
  fingerprintParts,
  identityOf,
  writeIdHex,
} from '@/core/crbm/fingerprint';
import { FOOTER, FOOTER_BYTES, KNOWN_PAYLOAD_CODEC_IDS } from '@/core/crbm/format';
import { CrbmReader, readFooter } from '@/core/crbm/reader';
import { CrbmWriter } from '@/core/crbm/writer';
import { IntegrityError, SealMismatchError, UnsupportedError } from '@/core/errors';
import { openSummary, sealSummary } from '@/core/summary';
import { NodeAead } from '@/drivers/crypto';
import { counterEntropy, zeroEntropy } from '../../helpers/entropy';
import { extensionBlock, layoutOf, replaceBlock, section } from '../../helpers/crbm-extension';

/**
 * An encrypted object's per-write identity and key: the write id in the footer, the fingerprint's third part, the
 * per-write key and summary key, and the whole header in the associated data. Every key and associated-data string is
 * rebuilt here from the layout alone (node:crypto, no library code) and the object is opened with it.
 */
const UTF8 = new TextEncoder();
const DEK = randomBytes(32);
const REF = { namespace: 'ns', segment: 'seg' };

const cryptoFor = (generation: number, aead: Aead = new NodeAead(DEK)): CrbmCrypto => ({
  aead,
  ref: REF,
  generation,
});

/** A real AEAD whose write ids are the ones given, in order. */
function aeadWithIds(ids: Uint8Array[]): Aead {
  const real = new NodeAead(DEK);
  return {
    seal: (p, a) => real.seal(p, a),
    open: (s, a) => real.open(s, a),
    derive: (info) => real.derive(info),
    newWriteId: () => ids.shift()!,
  };
}

async function write(
  generation: number,
  options: { crypto?: CrbmCrypto; metadata?: Record<string, string> } = {},
): Promise<Uint8Array> {
  const sink = new BufferSink();
  const writer = new CrbmWriter(sink, { entropy: counterEntropy(), generation, ...options });
  await writer.addChunk(3, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), 5);
  await writer.finish();
  return sink.bytes();
}

const footerOf = (bytes: Uint8Array): Uint8Array => bytes.subarray(bytes.length - FOOTER_BYTES);
const writeIdOf = (bytes: Uint8Array): Uint8Array =>
  footerOf(bytes).slice(FOOTER.writeId, FOOTER.writeId + 16);

/** A copy of `bytes` whose footer was changed by `edit` and whose footer CRC was repaired. */
function refooted(bytes: Uint8Array, edit: (footer: Uint8Array) => void): Uint8Array {
  const out = Uint8Array.from(bytes);
  const footer = footerOf(out);
  edit(footer);
  new DataView(footer.buffer, footer.byteOffset).setUint32(
    FOOTER.footerCrc32c,
    crc32c(footer.subarray(0, FOOTER.footerCrc32c)),
    true,
  );
  return out;
}

const framed = (ns: string, seg: string): Uint8Array => {
  const a = UTF8.encode(ns);
  const b = UTF8.encode(seg);
  const out = Buffer.alloc(2 + a.length + 2 + b.length);
  out.writeUInt16LE(a.length, 0);
  out.set(a, 2);
  out.writeUInt16LE(b.length, 2 + a.length);
  out.set(b, 4 + a.length);
  return out;
};
const u64 = (n: number): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const hmacExpand = (key: Uint8Array, info: Uint8Array): Buffer =>
  createHmac('sha256', key)
    .update(info)
    .update(Buffer.from([1]))
    .digest();

describe('an encrypted object is stamped, identified and keyed per write', () => {
  it('stamps minor 1 on an encrypted object and 0 on a cleartext one, with a write id only on the first', async () => {
    const enc = await write(2, { crypto: cryptoFor(2) });
    const clear = await write(2);
    expect([enc[4], enc[5], footerOf(enc)[FOOTER.versionMinor]]).toEqual([1, 1, 1]);
    expect([clear[4], clear[5], footerOf(clear)[FOOTER.versionMinor]]).toEqual([1, 0, 0]);
    expect(Buffer.from(writeIdOf(enc))).not.toEqual(Buffer.alloc(16));
    expect(Buffer.from(writeIdOf(clear))).toEqual(Buffer.alloc(16));
  });

  it('gives two writers built on one seeded entropy source different write ids', async () => {
    const a = await write(2, { crypto: cryptoFor(2) });
    const b = await write(2, { crypto: cryptoFor(2) });
    expect(Buffer.from(writeIdOf(a))).not.toEqual(Buffer.from(writeIdOf(b)));
  });

  it('refuses a write id that comes out all zero, since the reader refuses a zero slot', async () => {
    const same = new Uint8Array(16).fill(7);
    const sink = new BufferSink();
    expect(
      () =>
        new CrbmWriter(sink, {
          entropy: () => Uint8Array.from(same),
          generation: 1,
          crypto: cryptoFor(1, aeadWithIds([Uint8Array.from(same)])),
        }),
    ).toThrow(/all zero/);
  });

  it('mixes the Aead id with the injected entropy, so either good source keeps ids apart', async () => {
    const constant = new Uint8Array(16).fill(7);
    const sink = new BufferSink();
    const w = new CrbmWriter(sink, {
      entropy: counterEntropy(),
      generation: 1,
      crypto: cryptoFor(1, aeadWithIds([constant, constant])),
    });
    await w.addChunk(0, Uint8Array.of(1, 2), 2);
    await w.finish();
    const sink2 = new BufferSink();
    const w2 = new CrbmWriter(sink2, {
      entropy: counterEntropy(),
      generation: 1,
      crypto: cryptoFor(1, aeadWithIds([constant])),
    });
    await w2.addChunk(0, Uint8Array.of(1, 2), 2);
    await w2.finish();
    // The same constant id and the same seeded draw give the same id (the seeded source repeats), and a fresh draw
    // from either source changes it: the id is the exclusive or of the two.
    const expected = Buffer.from(counterEntropy()(16)).map((byte) => byte ^ 7);
    expect(Buffer.from(writeIdOf(sink.bytes()))).toEqual(expected);
    expect(Buffer.from(writeIdOf(sink2.bytes()))).toEqual(expected);
  });

  it('opens with the key and the associated data rebuilt from the layout alone', async () => {
    const bytes = await write(4, { crypto: cryptoFor(4), metadata: { k: 'v' } });
    const footer = footerOf(bytes);
    const writeId = writeIdOf(bytes);
    const header12 = footer.slice(20, 32);
    const kw = hmacExpand(
      DEK,
      Buffer.concat([UTF8.encode('cb-object-key\x02'), framed('ns', 'seg'), u64(4), writeId]),
    );
    const aad = Buffer.concat([
      Buffer.from([2]),
      framed('ns', 'seg'),
      u64(4),
      header12,
      writeId,
      Buffer.from([1]), // scope: index
      u32(0),
    ]);
    const indexOffset = Number(Buffer.from(footer).readBigUInt64LE(FOOTER.indexOffset));
    const indexLength = Number(Buffer.from(footer).readBigUInt64LE(FOOTER.indexLength));
    const open = (key: Uint8Array): Buffer => {
      const d = createDecipheriv(
        'aes-256-gcm',
        key,
        footer.slice(FOOTER.indexNonce, FOOTER.indexNonce + 12),
      );
      d.setAAD(aad);
      d.setAuthTag(Buffer.from(footer.slice(FOOTER.indexTag, FOOTER.indexTag + 16)));
      return Buffer.concat([
        d.update(bytes.subarray(indexOffset, indexOffset + indexLength)),
        d.final(),
      ]);
    };
    expect(open(kw).length).toBeGreaterThan(0);
    // The data key alone opens nothing: it seals no object.
    expect(() => open(DEK)).toThrow();
  });

  it('seals nothing under the data key: a spy counts its seals', async () => {
    let seals = 0;
    const real = new NodeAead(DEK);
    const counting: Aead = {
      seal: (p, a) => {
        seals += 1;
        return real.seal(p, a);
      },
      open: (s, a) => real.open(s, a),
      derive: (info) => real.derive(info),
      newWriteId: () => real.newWriteId(),
    };
    const bytes = await write(0, { crypto: cryptoFor(0, counting), metadata: { k: 'v' } });
    expect(seals).toBe(0);
    await CrbmReader.open(new BufferReader(bytes), { crypto: cryptoFor(0) });
  });

  it('derives the summary key and associated data as the layout says', () => {
    const fingerprint = fingerprintFor(
      500,
      12345,
      Uint8Array.from({ length: 16 }, (_, i) => i + 1),
    );
    const sealedSummary = sealSummary(new NodeAead(DEK), REF, 6, 9, fingerprint, 140);
    const framedBytes = Buffer.from(sealedSummary.sealed, 'base64');
    const ks = hmacExpand(DEK, Buffer.concat([UTF8.encode('cb-summary\x02'), framed('ns', 'seg')]));
    const aad = Buffer.concat([
      Buffer.from([2]),
      framed('ns', 'seg'),
      u64(6),
      Buffer.alloc(12),
      Buffer.alloc(16),
      Buffer.from([3]),
      u32(0),
    ]);
    const d = createDecipheriv('aes-256-gcm', ks, framedBytes.subarray(0, 12));
    d.setAAD(aad);
    d.setAuthTag(framedBytes.subarray(framedBytes.length - 16));
    const plain = Buffer.concat([
      d.update(framedBytes.subarray(12, framedBytes.length - 16)),
      d.final(),
    ]);
    expect(plain.length).toBe(40);
    expect(plain.readBigUInt64LE(0)).toBe(9n);
    expect(plain.readBigUInt64LE(8)).toBe(500n);
    expect(plain.readUInt32LE(16)).toBe(12345);
    expect(plain.readUInt32LE(20)).toBe(140);
    expect(Buffer.from(plain.subarray(24, 40))).toEqual(
      Buffer.from(Array.from({ length: 16 }, (_, i) => i + 1)),
    );
    expect(
      openSummary(new NodeAead(DEK), REF, { generation: 6, sealed: sealedSummary.sealed })
        .fingerprint,
    ).toBe(fingerprint);
  });

  it('refuses a summary of an encrypted object whose fingerprint has no write id', () => {
    expect(() => sealSummary(new NodeAead(DEK), REF, 1, 1, fingerprintFor(500, 1), 140)).toThrow(
      IntegrityError,
    );
  });
});

describe('the fingerprint of an encrypted object names its write', () => {
  const idA = Uint8Array.from({ length: 16 }, () => 0xaa);
  const idB = Uint8Array.from({ length: 16 }, () => 0xbb);

  it('has a third part, and parses back', () => {
    const fp = fingerprintFor(500, 7, idA);
    expect(fp).toBe(`500:7:${'aa'.repeat(16)}`);
    expect(fingerprintParts(fp)).toEqual({ size: 500, footerCrc: 7, writeId: 'aa'.repeat(16) });
    expect(identityOf(fp)).toEqual({ footerCrc: 7, writeId: 'aa'.repeat(16) });
    expect(fingerprintParts('500:7')).toEqual({ size: 500, footerCrc: 7 });
    expect(fingerprintParts(`500:7:${'00'.repeat(16)}`)).toBeUndefined();
    expect(fingerprintParts(`500:7:${'AA'.repeat(16)}`)).toBeUndefined();
    expect(writeIdHex(idB)).toBe('bb'.repeat(16));
  });

  it('spells two encrypted objects of one size and checksum apart, in full and compact', () => {
    const a = fingerprintFor(500, 7, idA);
    const b = fingerprintFor(500, 7, idB);
    expect(a).not.toBe(b);
    expect(compactFingerprint(a)).not.toBe(compactFingerprint(b));
    expect(compactFingerprint(a)).not.toContain('NaN');
    expect(compactFingerprint(fingerprintFor(500, 7))).toBe('dw.7');
  });

  it('refuses to compact text that is not a fingerprint', () => {
    expect(() => compactFingerprint('not-a-fingerprint')).toThrow(IntegrityError);
  });

  it('holds a live object to the write id: an old object put back is another object', async () => {
    const first = await write(1, { crypto: cryptoFor(1, aeadWithIds([idA])) });
    const second = await write(1, { crypto: cryptoFor(1, aeadWithIds([idB])) });
    const reader = await CrbmReader.open(new BufferReader(second), { crypto: cryptoFor(1) });
    expect(await CrbmReader.sameObject(new BufferReader(second), reader.fingerprint)).toBe(true);
    expect(await CrbmReader.sameObject(new BufferReader(first), reader.fingerprint)).toBe(false);
    const named = identityOf(reader.fingerprint);
    expect(await CrbmReader.sameIdentityAs(new BufferReader(second), named)).toBe(true);
    expect(await CrbmReader.sameIdentityAs(new BufferReader(first), named)).toBe(false);
    // An entry that records no write id does not name an encrypted object.
    expect(
      await CrbmReader.sameIdentityAs(new BufferReader(second), { footerCrc: named.footerCrc }),
    ).toBe(false);
  });
});

describe('the footer is read for a generation and every header byte is authenticated', () => {
  it('readFooter refuses a footer that says another generation, cleartext and encrypted', async () => {
    for (const bytes of [await write(3), await write(3, { crypto: cryptoFor(3) })]) {
      const footer = await readFooter(new BufferReader(bytes), 3);
      expect(footer.generation).toBe(3);
      await expect(readFooter(new BufferReader(bytes), 4)).rejects.toThrow(IntegrityError);
    }
  });

  it('readFooter carries the write id of an encrypted object and none for a cleartext one', async () => {
    const enc = await write(3, { crypto: cryptoFor(3) });
    expect((await readFooter(new BufferReader(enc), 3)).writeId).toBe(writeIdHex(writeIdOf(enc)));
    expect((await readFooter(new BufferReader(await write(3)), 3)).writeId).toBeUndefined();
  });

  it('flipping a write-id bit and repairing the footer checksum fails the index open as a seal mismatch', async () => {
    const bytes = await write(2, { crypto: cryptoFor(2) });
    const flipped = refooted(bytes, (f) => {
      f[FOOTER.writeId] = f[FOOTER.writeId]! ^ 1;
    });
    await expect(
      CrbmReader.open(new BufferReader(flipped), { crypto: cryptoFor(2) }),
    ).rejects.toBeInstanceOf(SealMismatchError);
  });

  it('clearing the extension flag and repairing the footer checksum fails as a seal mismatch', async () => {
    const bytes = await write(2, { crypto: cryptoFor(2), metadata: { k: 'v' } });
    const cleared = refooted(bytes, (f) => {
      new DataView(f.buffer, f.byteOffset).setUint32(
        FOOTER.flags,
        new DataView(f.buffer, f.byteOffset).getUint32(FOOTER.flags, true) & ~(1 << 3),
        true,
      );
    });
    await expect(
      CrbmReader.open(new BufferReader(cleared), { crypto: cryptoFor(2) }),
    ).rejects.toBeInstanceOf(SealMismatchError);
  });

  it('changing the payload codec id to another known id and repairing the checksum fails as a seal mismatch', async () => {
    const bytes = await write(2, { crypto: cryptoFor(2) });
    const known = KNOWN_PAYLOAD_CODEC_IDS as Set<number>;
    known.add(2);
    try {
      const flipped = refooted(bytes, (f) =>
        new DataView(f.buffer, f.byteOffset).setUint16(FOOTER.payloadCodecId, 2, true),
      );
      await expect(
        CrbmReader.open(new BufferReader(flipped), { crypto: cryptoFor(2) }),
      ).rejects.toBeInstanceOf(SealMismatchError);
    } finally {
      known.delete(2);
    }
  });
});

describe('the write id slot is held to what each kind of object writes', () => {
  it('refuses an encrypted footer with a zero write id and a cleartext one with a write id', async () => {
    const enc = await write(2, { crypto: cryptoFor(2) });
    const zeroed = refooted(enc, (f) => f.fill(0, FOOTER.writeId, FOOTER.writeId + 16));
    await expect(
      CrbmReader.open(new BufferReader(zeroed), { crypto: cryptoFor(2) }),
    ).rejects.toThrow(/write_id is zero/);
    const clear = await write(2);
    const planted = refooted(clear, (f) => (f[FOOTER.writeId] = 1));
    await expect(CrbmReader.open(new BufferReader(planted), {})).rejects.toThrow(
      /write_id is not zero/,
    );
  });

  it('refuses an encrypted object stamped minor 0 as an old format, naming the way out', async () => {
    const enc = await write(2, { crypto: cryptoFor(2) });
    const old = refooted(enc, (f) => (f[FOOTER.versionMinor] = 0));
    await expect(CrbmReader.open(new BufferReader(old), { crypto: cryptoFor(2) })).rejects.toThrow(
      UnsupportedError,
    );
    await expect(CrbmReader.open(new BufferReader(old), { crypto: cryptoFor(2) })).rejects.toThrow(
      /export with the release that wrote it/,
    );
  });

  it('refuses a cleartext object stamped minor 1', async () => {
    const clear = await write(2);
    const stamped = refooted(clear, (f) => (f[FOOTER.versionMinor] = 1));
    stamped[5] = 1;
    await expect(CrbmReader.open(new BufferReader(stamped), {})).rejects.toThrow(IntegrityError);
  });
});

describe('an encrypted object has its metadata section if and only if its header says so', () => {
  const META = { owner: 'campaigns' };
  const sectionsOf = (bytes: Uint8Array): Uint8Array => {
    const { indexOffset } = layoutOf(bytes);
    const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(indexOffset - 12, true);
    return bytes.subarray(indexOffset - 12 - length, indexOffset - 12);
  };

  it('control: the object as written opens, and says it has sealed metadata in bit 4', async () => {
    const enc = await write(2, { crypto: cryptoFor(2), metadata: META });
    const flags = new DataView(enc.buffer, enc.byteOffset + enc.length - FOOTER_BYTES).getUint32(
      FOOTER.flags,
      true,
    );
    expect(flags & 0x10).toBe(0x10);
    expect(
      (await CrbmReader.open(new BufferReader(enc), { crypto: cryptoFor(2) })).metadata,
    ).toEqual(META);
    const plain = await write(2, { crypto: cryptoFor(2) });
    const plainFlags = new DataView(
      plain.buffer,
      plain.byteOffset + plain.length - FOOTER_BYTES,
    ).getUint32(FOOTER.flags, true);
    expect(plainFlags & 0x10).toBe(0);
  });

  it('an emptied block, the extension flag kept, is refused', async () => {
    const enc = await write(2, { crypto: cryptoFor(2), metadata: META });
    const emptied = replaceBlock(enc, extensionBlock(new Uint8Array(0)));
    await expect(
      CrbmReader.open(new BufferReader(emptied), { crypto: cryptoFor(2) }),
    ).rejects.toThrow(/no metadata section/);
  });

  it('a section retyped from 1 to 2 with the block checksum repaired, which leaves the fingerprint unchanged, is refused', async () => {
    const enc = await write(2, { crypto: cryptoFor(2), metadata: META });
    const sections = sectionsOf(enc);
    const retyped = replaceBlock(enc, extensionBlock(section(2, sections.subarray(5))));
    // Same length, same footer: the object's identity is exactly what it was.
    expect(retyped.length).toBe(enc.length);
    expect(await readFooter(new BufferReader(retyped), 2)).toEqual(
      await readFooter(new BufferReader(enc), 2),
    );
    await expect(
      CrbmReader.open(new BufferReader(retyped), { crypto: cryptoFor(2) }),
    ).rejects.toThrow(/no metadata section/);
  });

  it('a metadata section the header does not declare, and the bit on a cleartext object, are refused', async () => {
    const enc = await write(2, { crypto: cryptoFor(2), metadata: META });
    const undeclared = refooted(enc, (f) => {
      new DataView(f.buffer, f.byteOffset).setUint32(
        FOOTER.flags,
        new DataView(f.buffer, f.byteOffset).getUint32(FOOTER.flags, true) & ~0x10,
        true,
      );
    });
    // The header is in the associated data, so the index no longer opens: a seal mismatch before any section is read.
    await expect(
      CrbmReader.open(new BufferReader(undeclared), { crypto: cryptoFor(2) }),
    ).rejects.toBeInstanceOf(SealMismatchError);
    const clear = await write(2, { metadata: META });
    const flagged = refooted(clear, (f) => {
      new DataView(f.buffer, f.byteOffset).setUint32(
        FOOTER.flags,
        new DataView(f.buffer, f.byteOffset).getUint32(FOOTER.flags, true) | 0x10,
        true,
      );
    });
    await expect(CrbmReader.open(new BufferReader(flagged), {})).rejects.toThrow(
      /sealed-metadata flag/,
    );
  });
});

void zeroEntropy;
