import { createCipheriv, createHmac } from 'node:crypto';
import { BufferReader, BufferSink } from '@/core/blob';
import type { BlobReader } from '@/core/blob';
import { crc32c } from '@/core/crbm/crc32c';
import { CrbmWriter } from '@/core/crbm/writer';
import type { CrbmWriterOptions } from '@/core/crbm/writer';
import {
  EXT_MAGIC,
  EXT_TRAILER_BYTES,
  FLAG_EXTENSION,
  FOOTER,
  FOOTER_BYTES,
  FOOTER_CRC_COVERAGE,
} from '@/core/crbm/format';
import type { Aead, AeadSealed } from '@/core/crypto';
import { NodeAead } from '@/drivers/crypto';
import { zeroEntropy } from './entropy';

/** One chunk as a test writes it: raw payload bytes and the cardinality the index records. */
export interface RawChunk {
  readonly chunkKey: number;
  readonly payload: Uint8Array;
  readonly cardinality: number;
}

/**
 * The bytes `CrbmWriter` produces for `chunks` under `options`. With no `entropy` the write identity is all zero, the
 * footer of an object written before the identity existed, so a test that builds an object to forge or splice it, or
 * to compare it with another, is not made to carry a nonce it does not test.
 */
export async function writeCrbm(
  chunks: readonly RawChunk[],
  options: Omit<CrbmWriterOptions, 'entropy'> & { readonly entropy?: CrbmWriterOptions['entropy'] },
): Promise<Uint8Array> {
  const sink = new BufferSink();
  const writer = new CrbmWriter(sink, { ...options, entropy: options.entropy ?? zeroEntropy });
  for (const c of chunks) await writer.addChunk(c.chunkKey, c.payload, c.cardinality);
  await writer.finish();
  return sink.bytes();
}

/**
 * AES-256-GCM with a counter for its nonce, so a writer's output is the same on every run: what a golden file of an
 * encrypted object needs. It decrypts exactly as `NodeAead` does (any nonce), so the reader opens its output with a
 * `NodeAead` of the same key. Never use a counter nonce outside a test.
 */
export class CounterNonceAead implements Aead {
  private counter = 0;
  private readonly open_: NodeAead;

  /**
   * `writeId` is what `newWriteId` answers every time, so an object written through this `Aead` is the same on every run
   * (a real write id is random). `derived` marks an `Aead` that `derive` returned: it derives no further.
   */
  constructor(
    private readonly key: Uint8Array,
    private readonly writeId: Uint8Array = GOLDEN_WRITE_ID,
    private readonly derived = false,
  ) {
    this.open_ = new NodeAead(key);
  }

  seal(plaintext: Uint8Array, aad: Uint8Array): AeadSealed {
    const nonce = new Uint8Array(12);
    new DataView(nonce.buffer).setUint32(8, ++this.counter, false);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      nonce,
      ciphertext: new Uint8Array(ciphertext),
      tag: new Uint8Array(cipher.getAuthTag()),
    };
  }

  open(sealed: AeadSealed, aad: Uint8Array): Uint8Array {
    return this.open_.open(sealed, aad);
  }

  /** The key `HMAC-SHA-256(key, info ‖ 0x01)`, sealing with a counter nonce of its own. */
  derive(info: Uint8Array): Aead {
    if (this.derived) throw new Error('an Aead that was derived does not derive again');
    const key = createHmac('sha256', this.key)
      .update(info)
      .update(Buffer.from([1]))
      .digest();
    return new CounterNonceAead(new Uint8Array(key), this.writeId, true);
  }

  newWriteId(): Uint8Array {
    return Uint8Array.from(this.writeId);
  }
}

/** The write id of the encrypted golden objects: sixteen distinct bytes, `e0` to `ef`. */
export const GOLDEN_WRITE_ID: Uint8Array = Uint8Array.from({ length: 16 }, (_v, i) => 0xe0 + i);

/** Where a written object's parts sit: its footer view, its index offset, its minor and whether it flags a block. */
export function layoutOf(bytes: Uint8Array): {
  footer: DataView;
  indexOffset: number;
  indexLength: number;
  versionMinor: number;
  flagged: boolean;
} {
  const footer = new DataView(
    bytes.buffer,
    bytes.byteOffset + bytes.length - FOOTER_BYTES,
    FOOTER_BYTES,
  );
  return {
    footer,
    indexOffset: Number(footer.getBigUint64(FOOTER.indexOffset, true)),
    indexLength: Number(footer.getBigUint64(FOOTER.indexLength, true)),
    versionMinor: footer.getUint8(FOOTER.versionMinor),
    flagged: (footer.getUint32(FOOTER.flags, true) & FLAG_EXTENSION) !== 0,
  };
}

/** What a hand-built block's trailer says, each field overridable to forge a malformed one. */
export interface TrailerFields {
  readonly sectionsLength?: number;
  readonly crc?: number;
  readonly magic?: Uint8Array;
}

/** `sections ‖ u32 sectionsLength ‖ u32 crc32c(sections ‖ sectionsLength) ‖ "CRBX"`, each trailer field forgeable. */
export function extensionBlock(sections: Uint8Array, fields: TrailerFields = {}): Uint8Array {
  const block = new Uint8Array(sections.length + EXT_TRAILER_BYTES);
  block.set(sections, 0);
  const view = new DataView(block.buffer);
  view.setUint32(sections.length, fields.sectionsLength ?? sections.length, true);
  view.setUint32(
    sections.length + 4,
    fields.crc ?? crc32c(block.subarray(0, sections.length + 4)),
    true,
  );
  block.set(fields.magic ?? EXT_MAGIC, sections.length + 8);
  return block;
}

/** One section, `u8 type ‖ u32 length ‖ body`, its length forgeable. */
export function section(type: number, body: Uint8Array, length = body.length): Uint8Array {
  const out = new Uint8Array(5 + body.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, length, true);
  out.set(body, 5);
  return out;
}

/** UTF-8 bytes of a string. */
export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * Splice `block` into an object without one, between its last payload and its index, as the writer places it: the
 * index moves up by the block's length, the footer sets `FLAG_EXTENSION`, and the footer's CRC is re-stamped. Payload
 * offsets are unaffected, since they are gaps from the start. Bypasses the writer's checks, so a test can present the
 * hostile bytes a storage tier could.
 */
export function spliceBlock(base: Uint8Array, block: Uint8Array): Uint8Array {
  const { indexOffset } = layoutOf(base);
  const out = new Uint8Array(base.length + block.length);
  out.set(base.subarray(0, indexOffset), 0);
  out.set(block, indexOffset);
  out.set(base.subarray(indexOffset), indexOffset + block.length);
  const footer = out.subarray(out.length - FOOTER_BYTES);
  const view = new DataView(footer.buffer, footer.byteOffset, FOOTER_BYTES);
  view.setBigUint64(FOOTER.indexOffset, BigInt(indexOffset + block.length), true);
  view.setUint32(FOOTER.flags, view.getUint32(FOOTER.flags, true) | FLAG_EXTENSION, true);
  view.setUint32(FOOTER.footerCrc32c, crc32c(footer.subarray(0, FOOTER_CRC_COVERAGE)), true);
  return out;
}

/**
 * `object`, which already holds an extension block, with that block replaced by `block`: the index moves by the
 * difference in length and the footer's CRC is re-stamped. The footer's flags, and so an encrypted object's associated
 * data, are unchanged: for a test that swaps what a sealed block holds in an object whose index is still authentic.
 */
export function replaceBlock(object: Uint8Array, block: Uint8Array): Uint8Array {
  const { indexOffset } = layoutOf(object);
  const sectionsLength = new DataView(object.buffer, object.byteOffset).getUint32(
    indexOffset - EXT_TRAILER_BYTES,
    true,
  );
  const blockStart = indexOffset - EXT_TRAILER_BYTES - sectionsLength;
  const out = new Uint8Array(blockStart + block.length + (object.length - indexOffset));
  out.set(object.subarray(0, blockStart), 0);
  out.set(block, blockStart);
  out.set(object.subarray(indexOffset), blockStart + block.length);
  const footer = out.subarray(out.length - FOOTER_BYTES);
  const view = new DataView(footer.buffer, footer.byteOffset, FOOTER_BYTES);
  view.setBigUint64(FOOTER.indexOffset, BigInt(blockStart + block.length), true);
  view.setUint32(FOOTER.footerCrc32c, crc32c(footer.subarray(0, FOOTER_CRC_COVERAGE)), true);
  return out;
}

/** A `BufferReader` that counts the reads made of it. */
export class CountingReader implements BlobReader {
  tails = 0;
  ranges = 0;
  /** Each range read, as `[offset, length]`, in order. */
  readonly rangeReads: Array<[number, number]> = [];
  private readonly inner: BufferReader;

  constructor(bytes: Uint8Array) {
    this.inner = new BufferReader(bytes);
  }

  getRange(offset: number, length: number): Promise<Uint8Array> {
    this.ranges++;
    this.rangeReads.push([offset, length]);
    return this.inner.getRange(offset, length);
  }

  getTail(maxBytes: number): Promise<{ bytes: Uint8Array; size: number }> {
    this.tails++;
    return this.inner.getTail(maxBytes);
  }
}

export interface Plant {
  major?: number;
  minor?: number;
  flags?: number;
  reserved2?: number;
  keyIdByte?: number;
}

/** `bytes` with the named header fields set in the footer and the preamble, and the footer CRC computed again. */
export function plant(bytes: Uint8Array, p: Plant): Uint8Array {
  const out = Uint8Array.from(bytes);
  const footer = out.subarray(out.length - FOOTER_BYTES);
  const view = new DataView(footer.buffer, footer.byteOffset, FOOTER_BYTES);
  if (p.major !== undefined) footer[FOOTER.versionMajor] = out[4] = p.major;
  if (p.minor !== undefined) footer[FOOTER.versionMinor] = out[5] = p.minor;
  if (p.flags !== undefined)
    view.setUint32(FOOTER.flags, view.getUint32(FOOTER.flags, true) | p.flags, true);
  if (p.reserved2 !== undefined) view.setUint16(FOOTER.reserved2, p.reserved2, true);
  if (p.keyIdByte !== undefined) footer[FOOTER.writeId] = p.keyIdByte;
  view.setUint32(FOOTER.footerCrc32c, crc32c(footer.subarray(0, FOOTER_CRC_COVERAGE)), true);
  return out;
}
