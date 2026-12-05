import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BufferReader } from '@/core/blob';
import type { BlobReader } from '@/core/blob';
import { crc32c } from '@/core/crbm/crc32c';
import { fingerprintFor } from '@/core/crbm/fingerprint';
import {
  FLAG_LITTLE_ENDIAN,
  FOOTER,
  FOOTER_BYTES,
  FOOTER_CRC_COVERAGE,
  MAGIC,
  PAYLOAD_START,
  VERSION_MAJOR,
  CLEARTEXT_VERSION_MINOR,
  PAYLOAD_CODEC_ROARING_PORTABLE,
  ELEMENT_WIDTH_32,
  CONTAINER_CODEC_NONE,
} from '@/core/crbm/format';
import { CrbmReader, footerSaysEncrypted, readFooter } from '@/core/crbm/reader';
import type { CrbmCrypto } from '@/core/crypto';
import { IntegrityError, SealMismatchError } from '@/core/errors';
import { NodeAead } from '@/drivers/crypto';
import { forgeCrc } from '../../helpers/crc-forge';
import {
  extensionBlock,
  layoutOf,
  section,
  spliceBlock,
  writeCrbm,
} from '../../helpers/crbm-extension';
import type { RawChunk } from '../../helpers/crbm-extension';
import { fixedEntropy } from '../../helpers/entropy';
import { writeVarint } from '../../helpers/varint';

/**
 * The reader refuses every byte no writer writes: a non-zero reserved field, slack between the index and the footer,
 * a gap between payloads, bytes after the last one. Each of these was free input to the footer CRC, and so to an
 * object's fingerprint. Every object below has its CRCs recomputed, so only the check under test can refuse it.
 */
const open = (bytes: Uint8Array, crypto?: CrbmCrypto): Promise<CrbmReader> =>
  CrbmReader.open(new BufferReader(bytes), crypto === undefined ? {} : { crypto });

const CHUNKS: RawChunk[] = [
  { chunkKey: 0, payload: Uint8Array.of(1, 2, 3, 4), cardinality: 3 },
  { chunkKey: 9, payload: Uint8Array.of(5, 6), cardinality: 1 },
];

const cryptoFor = (dek: Uint8Array, segment = 'seg', generation = 4): CrbmCrypto => ({
  aead: new NodeAead(dek),
  ref: { segment },
  generation: generation,
});

/** `bytes` with its footer changed by `edit`, and the footer CRC computed again. */
function refooted(
  bytes: Uint8Array,
  edit: (footer: Uint8Array, view: DataView) => void,
): Uint8Array {
  const out = Uint8Array.from(bytes);
  const footer = out.subarray(out.length - FOOTER_BYTES);
  const view = new DataView(footer.buffer, footer.byteOffset, FOOTER_BYTES);
  edit(footer, view);
  view.setUint32(FOOTER.footerCrc32c, crc32c(footer.subarray(0, FOOTER_CRC_COVERAGE)), true);
  return out;
}

/** `value` as a varint with one padding byte: the continuation bit on its last byte and a zero byte after it. */
function writeOverlongVarint(out: number[], value: number): void {
  const minimal: number[] = [];
  writeVarint(minimal, value);
  minimal[minimal.length - 1]! |= 0x80;
  out.push(...minimal, 0);
}

/** A cleartext object laid out by hand: `gaps[i]` zero bytes before payload i, `tailGap` after the last, `slack` before the footer. */
function laidOut(opts: {
  readonly gaps?: readonly number[];
  readonly tailGap?: number;
  readonly slack?: number;
  readonly noChunks?: boolean;
  readonly indexNonce?: Uint8Array;
  /** Which varint of the first index entry (0 key delta, 1 gap, 2 length, 3 cardinality) is written with a padding byte. */
  readonly overlong?: number;
}): Uint8Array {
  const chunks = opts.noChunks === true ? [] : CHUNKS;
  const region: number[] = [];
  const index: number[] = [];
  let prevKey = 0;
  let total = 0;
  chunks.forEach((c, i) => {
    const gap = opts.gaps?.[i] ?? 0;
    for (let g = 0; g < gap; g++) region.push(0);
    const fields = [c.chunkKey - prevKey, gap, c.payload.length, c.cardinality];
    fields.forEach((value, field) => {
      if (i === 0 && opts.overlong === field) writeOverlongVarint(index, value);
      else writeVarint(index, value);
    });
    const crc = crc32c(c.payload);
    index.push(crc & 0xff, (crc >>> 8) & 0xff, (crc >>> 16) & 0xff, (crc >>> 24) & 0xff);
    region.push(...c.payload);
    prevKey = c.chunkKey;
    total += c.cardinality;
  });
  for (let g = 0; g < (opts.tailGap ?? 0); g++) region.push(0);
  const slack = opts.slack ?? 0;
  const indexOffset = PAYLOAD_START + region.length;
  const out = new Uint8Array(indexOffset + index.length + slack + FOOTER_BYTES);
  out.set(MAGIC, 0);
  out[4] = VERSION_MAJOR;
  out[5] = CLEARTEXT_VERSION_MINOR;
  out.set(region, PAYLOAD_START);
  out.set(index, indexOffset);
  const footer = out.subarray(out.length - FOOTER_BYTES);
  const view = new DataView(footer.buffer, footer.byteOffset, FOOTER_BYTES);
  view.setBigUint64(FOOTER.indexOffset, BigInt(indexOffset), true);
  view.setBigUint64(FOOTER.indexLength, BigInt(index.length), true);
  view.setUint32(FOOTER.indexCrc32c, crc32c(Uint8Array.from(index)), true);
  view.setUint32(FOOTER.flags, FLAG_LITTLE_ENDIAN, true);
  view.setUint16(FOOTER.payloadCodecId, PAYLOAD_CODEC_ROARING_PORTABLE, true);
  footer[FOOTER.elementWidth] = ELEMENT_WIDTH_32;
  footer[FOOTER.containerCodec] = CONTAINER_CODEC_NONE;
  footer[FOOTER.versionMajor] = VERSION_MAJOR;
  footer[FOOTER.versionMinor] = CLEARTEXT_VERSION_MINOR;
  view.setBigUint64(FOOTER.generation, 4n, true);
  if (opts.indexNonce !== undefined) footer.set(opts.indexNonce, FOOTER.indexNonce);
  view.setUint32(FOOTER.chunkCount, chunks.length, true);
  view.setBigUint64(FOOTER.totalCardinality, BigInt(total), true);
  view.setUint32(FOOTER.footerCrc32c, crc32c(footer.subarray(0, FOOTER_CRC_COVERAGE)), true);
  footer.set(MAGIC, FOOTER.endMagic);
  return out;
}

const dek = randomBytes(32);
const encrypted = (): Promise<Uint8Array> =>
  writeCrbm(CHUNKS, { generation: 4, crypto: cryptoFor(dek) });
const cleartext = (): Promise<Uint8Array> => writeCrbm(CHUNKS, { generation: 4 });

describe('the reader refuses bytes no writer writes', () => {
  describe('an index varint written with more bytes than its minimal form', () => {
    it.each([
      ['the key delta', 0],
      ['the gap', 1],
      ['the length', 2],
      ['the cardinality', 3],
    ])('refuses it in %s', async (_what, field) => {
      const bytes = laidOut({ overlong: field });
      await expect(open(bytes)).rejects.toThrow(/varint is not minimal/);
      await expect(open(bytes)).rejects.toBeInstanceOf(IntegrityError);
    });

    it('opens the same object written with minimal varints', async () => {
      expect((await open(laidOut({}))).chunkKeys()).toEqual([0, 9]);
    });
  });

  describe('a footer field that carries no meaning', () => {
    it.each([['a non-zero reserved2', (f: Uint8Array) => (f[FOOTER.reserved2] = 1), /reserved2/]])(
      'refuses %s, cleartext and encrypted',
      async (_what, edit, message) => {
        const clear = refooted(await cleartext(), (f) => edit(f));
        await expect(open(clear)).rejects.toThrow(message);
        await expect(open(clear)).rejects.toBeInstanceOf(IntegrityError);
        const sealed = refooted(await encrypted(), (f) => edit(f));
        await expect(open(sealed, cryptoFor(dek))).rejects.toThrow(message);
        await expect(open(sealed, cryptoFor(dek))).rejects.toBeInstanceOf(IntegrityError);
      },
    );

    it.each([
      ['first byte', (f: Uint8Array) => (f[FOOTER.writeId] = 1)],
      ['last byte', (f: Uint8Array) => (f[FOOTER.writeId + 15] = 0x80)],
    ])('refuses a non-zero write_id (%s) on a cleartext object', async (_what, edit) => {
      const clear = refooted(await cleartext(), (f) => edit(f));
      await expect(open(clear)).rejects.toThrow(/write_id is not zero/);
      await expect(open(clear)).rejects.toBeInstanceOf(IntegrityError);
    });

    it('refuses a zero write_id on an encrypted object', async () => {
      const sealed = refooted(await encrypted(), (f) =>
        f.fill(0, FOOTER.writeId, FOOTER.writeId + 16),
      );
      await expect(open(sealed, cryptoFor(dek))).rejects.toThrow(/write_id is zero/);
      await expect(open(sealed, cryptoFor(dek))).rejects.toBeInstanceOf(IntegrityError);
    });

    it('refuses a non-zero index_tag on a cleartext object', async () => {
      const forged = refooted(await cleartext(), (f) => (f[FOOTER.indexTag + 5] = 7));
      await expect(open(forged)).rejects.toThrow(/index_tag/);
      await expect(open(forged)).rejects.toBeInstanceOf(IntegrityError);
    });

    it('still reads an encrypted object, whose index_tag is the index tag', async () => {
      const reader = await open(await encrypted(), cryptoFor(dek));
      expect(reader.chunkKeys()).toEqual([0, 9]);
    });

    it.each([
      ['all zero', new Uint8Array(12)],
      ['a fixed non-zero pattern', Uint8Array.from({ length: 12 }, (_, i) => 0xa5 ^ (i * 17))],
    ])('still reads a cleartext object whose index_nonce is %s', async (_what, nonce) => {
      const bytes = await writeCrbm(CHUNKS, { generation: 4, entropy: fixedEntropy(nonce) });
      expect((await open(bytes)).chunkKeys()).toEqual([0, 9]);
    });
  });

  describe('the preamble', () => {
    it.each([6, 7])('refuses a non-zero byte %i when the tail covers the front', async (at) => {
      const bytes = Uint8Array.from(await cleartext());
      bytes[at] = 1;
      await expect(open(bytes)).rejects.toThrow(/preamble reserved/);
      await expect(open(bytes)).rejects.toBeInstanceOf(IntegrityError);
    });

    it('does not read the front of a large object to check it', async () => {
      const big = Uint8Array.of(...Array.from({ length: 300 }, (_, i) => i & 0xff));
      const bytes = await writeCrbm([{ chunkKey: 0, payload: big, cardinality: 3 }], {
        generation: 4,
      });
      bytes[6] = 1;
      const reads: Array<[number, number]> = [];
      const blob: BlobReader = {
        getTail: async (n: number) => ({
          bytes: bytes.subarray(bytes.length - n),
          size: bytes.length,
        }),
        getRange: async (offset: number, length: number) => {
          reads.push([offset, length]);
          return bytes.subarray(offset, offset + length);
        },
      };
      const reader = await CrbmReader.open(blob, { tailBytes: FOOTER_BYTES });
      expect(reader.chunkKeys()).toEqual([0]);
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every(([offset]) => offset > 0)).toBe(true);
    });
  });

  describe('slack between the index and the footer', () => {
    it('refuses it, cleartext and encrypted', async () => {
      const clear = await cleartext();
      const { indexOffset, indexLength } = layoutOf(clear);
      const pad = (bytes: Uint8Array, from: number): Uint8Array => {
        const out = new Uint8Array(bytes.length + 3);
        out.set(bytes.subarray(0, from), 0);
        out.set(bytes.subarray(from), from + 3);
        return out;
      };
      await expect(open(pad(clear, indexOffset + indexLength))).rejects.toThrow(
        /does not end where the footer begins/,
      );
      const enc = await encrypted();
      const l = layoutOf(enc);
      const padded = pad(enc, l.indexOffset + l.indexLength);
      await expect(open(padded, cryptoFor(dek))).rejects.toBeInstanceOf(IntegrityError);
      await expect(open(laidOut({ slack: 1 }))).rejects.toBeInstanceOf(IntegrityError);
    });
  });

  describe('gaps between payloads', () => {
    it('refuses a gap before the first payload, between two, and after the last', async () => {
      await expect(open(laidOut({ gaps: [1] }))).rejects.toThrow(/gap before its payload/);
      await expect(open(laidOut({ gaps: [0, 2] }))).rejects.toThrow(/gap before its payload/);
      await expect(open(laidOut({ tailGap: 1 }))).rejects.toThrow(
        /not at the end of the payload region/,
      );
      for (const bytes of [
        laidOut({ gaps: [1] }),
        laidOut({ gaps: [0, 2] }),
        laidOut({ tailGap: 1 }),
      ]) {
        await expect(open(bytes)).rejects.toBeInstanceOf(IntegrityError);
      }
    });

    it('reads the same object laid out with none', async () => {
      const reader = await open(laidOut({}));
      expect(reader.chunkKeys()).toEqual([0, 9]);
      expect([...(await reader.getChunk(9))!]).toEqual([5, 6]);
    });

    it('reads an object with no chunks', async () => {
      const reader = await open(laidOut({ noChunks: true }));
      expect(reader.chunkKeys()).toEqual([]);
      expect((await open(await writeCrbm([], { generation: 4 }))).chunkKeys()).toEqual([]);
    });

    it('reads an object with an extension block', async () => {
      const withMeta = await writeCrbm(CHUNKS, { generation: 4, metadata: { a: 'b' } });
      expect((await open(withMeta)).metadata).toEqual({ a: 'b' });
    });
  });

  describe('a gap between the last payload and an extension block', () => {
    it('is refused, and the same object with the block adjacent is read', async () => {
      const block = extensionBlock(section(2, new Uint8Array(4)));
      const gapped = spliceBlock(laidOut({ tailGap: 1 }), block);
      await expect(open(gapped)).rejects.toThrow(/not at the end of the payload region/);
      await expect(open(gapped)).rejects.toBeInstanceOf(IntegrityError);
      expect((await open(spliceBlock(laidOut({}), block))).chunkKeys()).toEqual([0, 9]);
    });
  });

  describe('a footer-only read', () => {
    it('refuses a key_id-forged footer and a padded object, and reads a genuine one', async () => {
      const clear = await cleartext();
      const forged = refooted(clear, (f) => (f[FOOTER.writeId] = 1));
      await expect(readFooter(new BufferReader(forged), 4)).rejects.toBeInstanceOf(IntegrityError);
      await expect(footerSaysEncrypted(new BufferReader(forged), 4)).rejects.toBeInstanceOf(
        IntegrityError,
      );
      const padded = laidOut({ slack: 3 });
      await expect(readFooter(new BufferReader(padded), 4)).rejects.toThrow(
        /does not end where the footer begins/,
      );
      await expect(footerSaysEncrypted(new BufferReader(padded), 4)).rejects.toBeInstanceOf(
        IntegrityError,
      );
      const sealed = await encrypted();
      expect(await footerSaysEncrypted(new BufferReader(sealed), 4)).toBe(true);
      expect(await footerSaysEncrypted(new BufferReader(clear), 4)).toBe(false);
      expect((await readFooter(new BufferReader(clear), 4)).footerCrc).toBe(
        layoutOf(clear).footer.getUint32(FOOTER.footerCrc32c, true),
      );
    });
  });

  describe('a pinned fingerprint', () => {
    it('is refused, not matched, for an object with a free field', async () => {
      const clear = await cleartext();
      const reader = await open(clear);
      const forged = refooted(clear, (f) => (f[FOOTER.writeId] = 1));
      await expect(
        CrbmReader.sameObject(new BufferReader(forged), reader.fingerprint),
      ).rejects.toBeInstanceOf(IntegrityError);
      expect(await CrbmReader.sameObject(new BufferReader(clear), reader.fingerprint)).toBe(true);
    });
  });
});

describe('the attack: an old encrypted object at a retaken generation number', () => {
  const crypto = cryptoFor(dek, 'orders', 5);
  const oldChunks: RawChunk[] = [
    { chunkKey: 0, payload: Uint8Array.of(1, 2, 3, 4), cardinality: 3 },
  ];
  const newChunks: RawChunk[] = [
    { chunkKey: 0, payload: Uint8Array.of(7, 7, 7, 7, 7, 7, 7), cardinality: 2 },
    { chunkKey: 1, payload: Uint8Array.of(8, 8, 8, 8, 8), cardinality: 2 },
    { chunkKey: 2, payload: Uint8Array.of(6, 6, 6), cardinality: 1 },
  ];
  const footerCrcOf = (bytes: Uint8Array): number =>
    crc32c(
      bytes.subarray(
        bytes.length - FOOTER_BYTES,
        bytes.length - FOOTER_BYTES + FOOTER_CRC_COVERAGE,
      ),
    );

  const writeIdOf = (bytes: Uint8Array): Uint8Array =>
    bytes.slice(
      bytes.length - FOOTER_BYTES + FOOTER.writeId,
      bytes.length - FOOTER_BYTES + FOOTER.writeId + 16,
    );
  const fingerprintOf = (bytes: Uint8Array): string =>
    fingerprintFor(bytes.length, footerCrcOf(bytes), writeIdOf(bytes));

  it('is refused for each rule it breaks on its own, and as a whole', async () => {
    // The old object, which held an id an erasure then removed, and the object now stored at the number.
    const old = await writeCrbm(oldChunks, { generation: 5, crypto });
    const current = await writeCrbm(newChunks, { generation: 5, crypto });
    expect(current.length).toBeGreaterThan(old.length);
    const target = current.length;
    const wantCrc = layoutOf(current).footer.getUint32(FOOTER.footerCrc32c, true);

    // Slack alone: the old object padded to the new size with its footer CRC honest. It is refused for the padding,
    // and its fingerprint is not the new object's (a different CRC and a different write id).
    const { indexOffset, indexLength } = layoutOf(old);
    const slackOnly = new Uint8Array(target);
    slackOnly.set(old.subarray(0, indexOffset + indexLength), 0);
    slackOnly.set(old.subarray(old.length - FOOTER_BYTES), target - FOOTER_BYTES);
    await expect(
      CrbmReader.sameObject(new BufferReader(slackOnly), fingerprintOf(slackOnly)),
    ).rejects.toThrow(/does not end where the footer begins/);

    // A zeroed write id alone: the old object at its own size with the write id cleared and the CRC re-stamped.
    const zeroed = refooted(old, (f) => f.fill(0, FOOTER.writeId, FOOTER.writeId + 16));
    await expect(
      CrbmReader.sameObject(
        new BufferReader(zeroed),
        fingerprintFor(old.length, footerCrcOf(zeroed)),
      ),
    ).rejects.toThrow(/write_id is zero/);
    await expect(open(zeroed, crypto)).rejects.toThrow(/write_id is zero/);

    // Both together, with four write-id bytes solved so the footer's CRC32C is the new object's.
    const padded = Uint8Array.from(slackOnly);
    const footerStart = target - FOOTER_BYTES;
    padded.set(
      forgeCrc(
        padded.subarray(footerStart, footerStart + FOOTER_CRC_COVERAGE),
        FOOTER.writeId,
        wantCrc,
      ),
      footerStart,
    );
    new DataView(padded.buffer).setUint32(footerStart + FOOTER.footerCrc32c, wantCrc, true);
    // The forge landed: the forged object has the genuine new object's size and footer checksum, which is all the
    // fingerprint of a cleartext object holds…
    expect(footerCrcOf(padded)).toBe(wantCrc);
    expect(padded.length).toBe(current.length);
    // …but an encrypted object's fingerprint has its write id too, which the forge had to change, so the two differ.
    expect(fingerprintOf(padded)).not.toBe(fingerprintOf(current));
    await expect(
      CrbmReader.sameObject(new BufferReader(padded), fingerprintOf(current)),
    ).rejects.toThrow(/does not end where the footer begins/);
    await expect(open(padded, crypto)).rejects.toBeInstanceOf(IntegrityError);
    // The genuine object is still the same object as itself.
    expect(await CrbmReader.sameObject(new BufferReader(current), fingerprintOf(current))).toBe(
      true,
    );
  });
});

describe('what an encrypted footer leaves free', () => {
  it('is nothing at an open: every footer byte the CRC covers is checked or authenticated, the generation and the extension flag included', async () => {
    const bytes = await encrypted();
    const crypto = cryptoFor(dek);
    // Each bit of each footer byte the CRC covers, flipped with the CRC computed again. The tail
    // read is a footer's worth, so the preamble is not read, as for a large object.
    const accepted = new Set<number>();
    for (let at = 0; at < FOOTER_CRC_COVERAGE; at++) {
      for (let bit = 0; bit < 8; bit++) {
        const forged = refooted(bytes, (f) => (f[at]! ^= 1 << bit));
        const opened = await CrbmReader.open(new BufferReader(forged), {
          crypto,
          tailBytes: FOOTER_BYTES,
        }).then(
          () => true,
          () => false,
        );
        if (opened) accepted.add(at);
      }
    }
    // No footer byte is free: the generation is refused when it is not the key's, since it is not in the associated data.
    expect([...accepted]).toEqual([]);

    // The extension flag is in the associated data, so a block spliced in (which sets it) fails the index's authentication.
    const padded = spliceBlock(bytes, extensionBlock(section(2, new Uint8Array(40))));
    await expect(open(padded, crypto)).rejects.toBeInstanceOf(SealMismatchError);
  });
});
