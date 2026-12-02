import { randomBytes } from 'node:crypto';
import { beforeEach, vi } from 'vitest';
import { BufferReader, BufferSink } from '@/core/blob';
import type { CrbmCrypto } from '@/core/crypto';
import { CrbmReader } from '@/core/crbm/reader';
import { CrbmWriter } from '@/core/crbm/writer';
import { FOOTER } from '@/core/crbm/format';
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

async function written(): Promise<Uint8Array> {
  const sink = new BufferSink();
  const writer = new CrbmWriter(sink, { entropy: zeroEntropy, generation: 2, crypto });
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

  it('on write: the header that lands at footer [20, 32), and a zero write id', async () => {
    const bytes = await written();
    expect(spy).toHaveBeenCalledTimes(1);
    const { header12, writeId } = spy.mock.calls[0]![1];
    expect(Buffer.from(header12)).toEqual(Buffer.from(footerOf(bytes).subarray(20, 32)));
    expect(Buffer.from(writeId)).toEqual(Buffer.alloc(16));
  });

  it('on open: exactly the stored footer bytes [20, 32) and [68, 84)', async () => {
    const bytes = await written();
    spy.mockClear();
    await CrbmReader.open(new BufferReader(bytes), { crypto });
    expect(spy).toHaveBeenCalledTimes(1);
    const { header12, writeId } = spy.mock.calls[0]![1];
    const footer = footerOf(bytes);
    expect(Buffer.from(header12)).toEqual(Buffer.from(footer.subarray(20, 32)));
    expect(Buffer.from(writeId)).toEqual(
      Buffer.from(footer.subarray(FOOTER.keyId, FOOTER.keyId + 16)),
    );
    // Verbatim: views of the fetched footer, not copies built from parsed fields.
    expect(header12.byteLength).toBe(12);
    expect(writeId.byteLength).toBe(16);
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
