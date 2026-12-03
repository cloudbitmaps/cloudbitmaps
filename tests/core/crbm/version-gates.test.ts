import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BufferReader } from '@/core/blob';
import {
  EXT_SECTION_METADATA,
  FLAG_ENCRYPTED,
  FLAG_EXTENSION,
  FOOTER,
  FOOTER_BYTES,
  VERSION_MAJOR,
} from '@/core/crbm/format';
import { CrbmReader } from '@/core/crbm/reader';
import {
  HEADER_BYTES,
  HEADER_START,
  MINOR_FEATURES,
  READS_MINOR,
  checkStamp,
  checkVersionGate,
  minimumMinor,
} from '@/core/crbm/version';
import type { Aead, AeadSealed, CrbmCrypto } from '@/core/crypto';
import { IntegrityError, UnsupportedError } from '@/core/errors';
import { NodeAead } from '@/drivers/crypto';
import { plant, writeCrbm } from '../../helpers/crbm-extension';
import type { Plant } from '../../helpers/crbm-extension';

const CHUNKS = [
  { chunkKey: 0, payload: Uint8Array.of(1, 2, 3), cardinality: 3 },
  { chunkKey: 9, payload: Uint8Array.of(4), cardinality: 1 },
];
const dek = randomBytes(32);

/** A key for one object; `opens` counts the decryptions asked of it. */
function spyCrypto(): { crypto: CrbmCrypto; opens: () => number } {
  const real = new NodeAead(dek);
  let opens = 0;
  /** `inner`, counting every decryption asked of it and of any key it derives (the keys an object is opened with). */
  const counting = (inner: Aead): Aead => ({
    seal: (p, a): AeadSealed => inner.seal(p, a),
    open: (s, a) => {
      opens++;
      return inner.open(s, a);
    },
    derive: (info) => counting(inner.derive(info)),
    newWriteId: () => inner.newWriteId(),
  });
  const aead = counting(real);
  return {
    crypto: { aead, ref: { segment: 'seg' }, generation: 4 },
    opens: () => opens,
  };
}

const cleartext = (metadata?: Record<string, string>): Promise<Uint8Array> =>
  writeCrbm(CHUNKS, { generation: 4, metadata });
const encrypted = (metadata?: Record<string, string>): Promise<Uint8Array> =>
  writeCrbm(CHUNKS, { generation: 4, metadata, crypto: spyCrypto().crypto });

const open = (bytes: Uint8Array, crypto?: CrbmCrypto): Promise<CrbmReader> =>
  CrbmReader.open(new BufferReader(bytes), { crypto });

const UPGRADE = /needs a newer reader; this build reads 1\.1: upgrade @cloudbitmaps\/core/;

describe('the version gate: a newer object asks for an upgrade', () => {
  it('this build reads 1.1', () => {
    expect([VERSION_MAJOR, READS_MINOR]).toEqual([1, 1]);
  });

  it.each([
    ['cleartext', cleartext],
    ['encrypted', encrypted],
  ])(
    'a minor above the maximum, header and checksums repaired, on a %s object',
    async (kind, make) => {
      const spy = spyCrypto();
      const bytes = plant(await make(), { minor: 2 });
      const crypto = kind === 'encrypted' ? spy.crypto : undefined;
      const err = await open(bytes, crypto).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnsupportedError);
      expect((err as Error).message).toBe(
        '.crbm format 1.2 needs a newer reader; this build reads 1.1: upgrade @cloudbitmaps/core',
      );
      expect((err as Error).message).toMatch(UPGRADE);
      expect(spy.opens(), 'no decryption was asked for').toBe(0);
    },
  );

  it('a high minor is the same refusal', async () => {
    await expect(open(plant(await cleartext(), { minor: 255 }))).rejects.toThrow(
      /format 1\.255 needs/,
    );
  });

  it('major 2, header and checksums repaired, gives the upgrade text', async () => {
    const err = await open(plant(await cleartext(), { major: 2 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsupportedError);
    expect((err as Error).message).toBe(
      '.crbm major version 2 not supported; this build reads major version 1: upgrade @cloudbitmaps/core',
    );
  });

  it('an unknown flag bit is UnsupportedError, and so is the reserved bit 1', async () => {
    for (const bit of [1, 5, 31]) {
      const err = await open(plant(await cleartext(), { flags: 1 << bit })).catch(
        (e: unknown) => e,
      );
      expect(err, `bit ${bit}`).toBeInstanceOf(UnsupportedError);
      expect((err as Error).message).toMatch(/unknown flag bits/);
    }
  });

  it.each([
    ['an unknown flag bit', { flags: 1 << 5 }, /unknown flag bits/],
    ['a minor above the maximum', { minor: 2 }, UPGRADE],
    ['major 2', { major: 2 }, /major version 2/],
  ] as Array<[string, Plant, RegExp]>)(
    '%s together with reserved2 and key_id bytes still says "upgrade", not "tampering"',
    async (_what, p, text) => {
      for (const make of [cleartext, encrypted]) {
        const bytes = plant(await make(), { ...p, reserved2: 7, keyIdByte: 1 });
        const spy = spyCrypto();
        const err = await open(bytes, spy.crypto).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(UnsupportedError);
        expect((err as Error).message).toMatch(text);
        expect(spy.opens()).toBe(0);
      }
    },
  );

  it('control: the same reserved bytes alone are tampering (IntegrityError)', async () => {
    const err = await open(plant(await cleartext(), { reserved2: 7 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrityError);
  });

  it('an encrypted object stamped 1.0 is refused as one an earlier release wrote, before any decryption', async () => {
    const spy = spyCrypto();
    const err = await open(plant(await encrypted(), { minor: 0 }), spy.crypto).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UnsupportedError);
    expect((err as Error).message).toBe(
      '.crbm encrypted format 1.0; this build reads encrypted 1.1: export with the release that wrote it and load into a new prefix',
    );
    expect(spy.opens(), 'no decryption was asked for').toBe(0);
  });

  it('control: an object this build wrote opens, and decrypts', async () => {
    const spy = spyCrypto();
    const reader = await open(await encrypted(), spy.crypto);
    expect(reader.chunkKeys()).toEqual([0, 9]);
    expect(spy.opens()).toBeGreaterThan(0);
  });

  it('sameObject holds the same gate: an object planted at minor 2 is an UnsupportedError', async () => {
    const bytes = await cleartext();
    const fingerprint = (await open(bytes)).fingerprint;
    expect(await CrbmReader.sameObject(new BufferReader(bytes), fingerprint)).toBe(true);
    const err = await CrbmReader.sameObject(
      new BufferReader(plant(bytes, { minor: 2 })),
      fingerprint,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsupportedError);
    expect((err as Error).message).toMatch(UPGRADE);
  });

  it('the footer-only reads hold the same gate', async () => {
    const { readFooter } = await import('@/core/crbm/reader');
    const bytes = plant(await cleartext(), { minor: 2, reserved2: 1 });
    await expect(readFooter(new BufferReader(bytes), 0)).rejects.toBeInstanceOf(UnsupportedError);
  });
});

describe('the stamp is the minimum reader version of the content', () => {
  it('a wrong stamp, minor 1 on a cleartext object, is IntegrityError for a build that reads 1.1', async () => {
    const bytes = plant(await cleartext(), { minor: 1 });
    const footer = bytes.subarray(bytes.length - FOOTER_BYTES);
    const fview = new DataView(footer.buffer, footer.byteOffset, FOOTER_BYTES);
    expect(() => checkVersionGate(footer, fview, 1)).not.toThrow();
    expect(() => checkStamp(footer, [])).toThrow(IntegrityError);
    expect(() => checkStamp(footer, [])).toThrow(
      /versionMinor is 1 but the object's content needs 0/,
    );
  });

  it('what this build writes carries exactly the stamp its content implies', async () => {
    for (const make of [cleartext, encrypted]) {
      for (const metadata of [undefined, { owner: 'x' }]) {
        const bytes = await make(metadata);
        const footer = bytes.subarray(bytes.length - FOOTER_BYTES);
        expect(() =>
          checkStamp(footer, metadata === undefined ? [] : [EXT_SECTION_METADATA]),
        ).not.toThrow();
      }
    }
  });

  it('a section type the reader does not know is skippable and does not raise the stamp', async () => {
    const bytes = new Uint8Array(
      readFileSync(
        fileURLToPath(new URL('../../golden/v1.0-unknown-section.crbm', import.meta.url)),
      ),
    );
    const reader = await open(bytes);
    expect(reader.chunkKeys()).toEqual([0, 256, 4096]);
    expect(reader.metadata).toBeUndefined();
    expect(bytes[5]).toBe(0);
  });
});

describe('minimumMinor', () => {
  const header = (flags: number, codec = 1, width = 32, container = 0): Uint8Array => {
    const h = new Uint8Array(HEADER_BYTES);
    const v = new DataView(h.buffer);
    v.setUint32(0, flags, true);
    v.setUint16(4, codec, true);
    h[6] = width;
    h[7] = container;
    return h;
  };
  const baseline = 0b100;
  const features = [
    ...MINOR_FEATURES,
    {
      id: 'flag:test',
      minor: 2,
      present: (h: DataView) => (h.getUint32(0, true) & (1 << 9)) !== 0,
    },
    {
      id: 'section:test',
      minor: 3,
      present: (_h: DataView, t: readonly number[]) => t.includes(77),
    },
  ];

  it('is 0 for a cleartext object and 1 for an encrypted one, whatever sections it has', () => {
    for (const flags of [
      baseline,
      baseline | FLAG_ENCRYPTED,
      baseline | FLAG_EXTENSION,
      baseline | FLAG_ENCRYPTED | FLAG_EXTENSION,
    ]) {
      const want = (flags & FLAG_ENCRYPTED) !== 0 ? 1 : 0;
      expect(minimumMinor(header(flags), [])).toBe(want);
      expect(minimumMinor(header(flags), [EXT_SECTION_METADATA])).toBe(want);
    }
  });

  it('is the greatest minor among the features present', () => {
    expect(minimumMinor(header(baseline), [], features)).toBe(0);
    expect(minimumMinor(header(baseline | (1 << 9)), [], features)).toBe(2);
    expect(minimumMinor(header(baseline), [1, 77], features)).toBe(3);
    expect(minimumMinor(header(baseline | (1 << 9)), [77], features)).toBe(3);
  });

  it('every section row of the table is minor 0: an optional section never raises the stamp', () => {
    const sections = MINOR_FEATURES.filter((f) => f.id.startsWith('section:'));
    expect(sections.length).toBeGreaterThan(0);
    for (const f of sections) expect(f.minor, f.id).toBe(0);
  });

  it('ignores the stamp bytes it is given, and wants exactly the 12 header bytes', () => {
    const h = header(baseline);
    h[HEADER_BYTES - 4] = 1;
    h[HEADER_BYTES - 3] = 9;
    expect(minimumMinor(h, [])).toBe(0);
    expect(() => minimumMinor(new Uint8Array(11), [])).toThrow(RangeError);
    expect(HEADER_START).toBe(FOOTER.flags);
  });

  it('the writer stamps it, in the preamble and the footer, for every feature combination, and reads back', async () => {
    for (const encryptedObject of [false, true]) {
      for (const metadata of [undefined, {}, { a: 'b' }] as Array<
        Record<string, string> | undefined
      >) {
        const spy = spyCrypto();
        const bytes = await writeCrbm(CHUNKS, {
          generation: 4,
          metadata,
          crypto: encryptedObject ? spy.crypto : undefined,
          entropy: (n: number) => new Uint8Array(n).fill(3),
        });
        const footer = bytes.subarray(bytes.length - FOOTER_BYTES);
        const hasSection = metadata !== undefined && Object.keys(metadata).length > 0;
        const want = minimumMinor(
          footer.subarray(HEADER_START, HEADER_START + HEADER_BYTES),
          hasSection ? [EXT_SECTION_METADATA] : [],
        );
        expect(footer[FOOTER.versionMinor]).toBe(want);
        expect(bytes[5]).toBe(want);
        expect(footer[FOOTER.versionMajor]).toBe(bytes[4]);
        const reader = await open(bytes, encryptedObject ? spy.crypto : undefined);
        expect(reader.chunkKeys()).toEqual([0, 9]);
      }
    }
  });
});

describe('the golden read matrix', () => {
  const dir = fileURLToPath(new URL('../../golden/', import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith('.crbm'));
  const goldenKey = Uint8Array.from({ length: 32 }, (_v, i) => i);
  const goldenCrypto: CrbmCrypto = {
    aead: new NodeAead(goldenKey),
    ref: { namespace: 'golden', segment: 'metadata' },
    generation: 7,
  };

  it('has files to read', () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
    expect(files).toContain('v1.0-unknown-section.crbm');
  });

  it.each(files)('the current reader reads %s', async (file) => {
    const bytes = new Uint8Array(readFileSync(`${dir}${file}`));
    const reader = await open(bytes, file.includes('encrypted') ? goldenCrypto : undefined);
    expect(reader.chunkKeys().length).toBeGreaterThan(0);
    expect(bytes[5], 'stamped by its content').toBe(file.includes('encrypted') ? 1 : 0);
  });
});
