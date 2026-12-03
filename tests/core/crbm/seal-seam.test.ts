import { randomBytes } from 'node:crypto';
import { beforeEach, vi } from 'vitest';
import { BufferReader, BufferSink } from '@/core/blob';
import type { CrbmCrypto } from '@/core/crypto';
import { CrbmReader } from '@/core/crbm/reader';
import { CrbmWriter } from '@/core/crbm/writer';
import { FOOTER } from '@/core/crbm/format';
import { ValidationError } from '@/core/errors';
import { forWrite } from '@/core/seal-context';
import { NodeAead } from '@/drivers/crypto';
import { zeroEntropy } from '../../helpers/entropy';

// The real builder, with every call to it recorded.
vi.mock('@/core/seal-context', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/core/seal-context')>();
  return { ...real, forWrite: vi.fn(real.forWrite) };
});

/**
 * The seam stays honest while the stored bytes ignore it: a reader gives the builder the footer's own bytes
 * [20, 32) and [68, 84), and a writer gives it the header that lands at [20, 32) of the object it writes.
 */
const crypto: CrbmCrypto = {
  aead: new NodeAead(randomBytes(32)),
  ref: { segment: 'seam' },
  generation: 2,
};

async function written(options: { metadata?: Record<string, string> } = {}): Promise<Uint8Array> {
  const sink = new BufferSink();
  const writer = new CrbmWriter(sink, { entropy: zeroEntropy, generation: 2, crypto, ...options });
  await writer.addChunk(0, randomBytes(40), 5);
  await writer.finish();
  return sink.bytes();
}

const footerOf = (bytes: Uint8Array): Uint8Array => bytes.subarray(bytes.length - 104);
const spy = vi.mocked(forWrite);

describe('the builder sees the footer as stored', () => {
  beforeEach(() => {
    spy.mockClear();
  });

  it.each([
    ['no metadata', {}],
    ['metadata', { metadata: { k: 'v' } }],
  ] as const)(
    'on write, with %s: the header that lands at footer [20, 32), and the write id that lands at [68, 84)',
    async (_what, options) => {
      const bytes = await written(options);
      expect(spy).toHaveBeenCalledTimes(1);
      const { header12, writeId } = spy.mock.calls[0]![1];
      expect(Buffer.from(header12)).toEqual(Buffer.from(footerOf(bytes).subarray(20, 32)));
      expect(Buffer.from(writeId)).toEqual(
        Buffer.from(footerOf(bytes).subarray(FOOTER.writeId, FOOTER.writeId + 16)),
      );
      expect(Buffer.from(writeId)).not.toEqual(Buffer.alloc(16));
    },
  );

  it('on open: exactly the stored footer bytes [20, 32) and [68, 84)', async () => {
    const bytes = await written();
    spy.mockClear();
    await CrbmReader.open(new BufferReader(bytes), { crypto });
    expect(spy).toHaveBeenCalledTimes(1);
    const { header12, writeId } = spy.mock.calls[0]![1];
    const footer = footerOf(bytes);
    expect(Buffer.from(header12)).toEqual(Buffer.from(footer.subarray(20, 32)));
    expect(Buffer.from(writeId)).toEqual(
      Buffer.from(footer.subarray(FOOTER.writeId, FOOTER.writeId + 16)),
    );
    // Verbatim: views of the fetched footer, not copies built from parsed fields.
    expect(header12.byteLength).toBe(12);
    expect(writeId.byteLength).toBe(16);
    expect(writeId.buffer).toBe(header12.buffer);
    expect(writeId.byteOffset - header12.byteOffset).toBe(FOOTER.writeId - 20);
  });

  it('a writer refuses a key bound to another generation than the one it writes', () => {
    expect(
      () => new CrbmWriter(new BufferSink(), { entropy: zeroEntropy, generation: 3, crypto }),
    ).toThrow(ValidationError);
  });

  it('a cleartext object never reaches the builder', async () => {
    const sink = new BufferSink();
    const writer = new CrbmWriter(sink, { entropy: zeroEntropy, generation: 0 });
    await writer.addChunk(0, randomBytes(40), 5);
    await writer.finish();
    await CrbmReader.open(new BufferReader(sink.bytes()), {});
    expect(spy).not.toHaveBeenCalled();
  });
});
