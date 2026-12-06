/**
 * `CrbmWriter` — streaming, constant-memory writer for one immutable `.crbm` generation.
 *
 * Chunks are appended in **ascending chunkKey order**; the writer holds only the small index in memory
 * (offsets aren't known until payloads are written — which is exactly why the index is a footer).
 *
 * **Encryption (opt-in via `crypto`).** When a {@link CrbmCrypto} is supplied, each chunk payload is
 * AES-256-GCM-sealed (`nonce ‖ ciphertext ‖ tag`, AAD = its chunkKey) and the whole index is sealed too (its
 * nonce/tag go in the footer). The footer then sets `FLAG_ENCRYPTED` and **zeroes `chunkCount` +
 * `totalCardinality`**, so neither number is stored in the clear — the reader derives both from the decrypted
 * index. Nothing is padded: the index's length bounds the number of chunks (an entry is 8 to 24 bytes) and the
 * payload region's length bounds the set's size. The per-chunk CRC covers the *encrypted* on-disk bytes.
 *
 * **Metadata (opt-in via `metadata`).** A generation given metadata carries an extension block between the last payload
 * and the index, flagged in the footer (`FLAG_EXTENSION`), holding the metadata's canonical JSON, sealed like the index
 * when the generation is encrypted. Without metadata the bytes are exactly those of an object written before the
 * block existed, apart from the footer's write identity.
 *
 * **Write identity.** A cleartext generation's footer `indexNonce` is 12 bytes drawn from the injected `entropy`. An
 * encrypted generation has a write id instead, 16 bytes in the footer's `writeId` slot: the `Aead`'s own CSPRNG draw
 * (`newWriteId`) exclusive-or'd with 16 bytes of the injected `entropy`, so either source being good keeps the id unique
 * (a seeded `entropy` in a test cannot repeat ids under a real `Aead`, and a custom `Aead` that returns a constant cannot
 * void the replay check under a real `entropy`). The write id derives the object's own key and is in every associated
 * data, and the footer CRC covers it, so an object's fingerprint names one write, never just a set of ids.
 */
import { IntegrityError, ValidationError } from '../errors';
import type { Entropy } from '../determinism';
import type { Aead, AeadSealed, CrbmCrypto } from '../crypto';
import { forWrite } from '../seal-context';
import type { SealContext } from '../seal-context';
import { metadataBytes } from '../metadata';
import type { GenerationMetadata } from '../ports';
import { requireInteger } from '../check';
import { crc32c } from './crc32c';
import { varintLength, writeVarintAt } from './varint';
import type { BlobSink } from '../blob';
import {
  AEAD_NONCE_BYTES,
  DEFAULT_MAX_BITMAP_BYTES,
  CONTAINER_CODEC_NONE,
  ELEMENT_WIDTH_32,
  EXT_MAGIC,
  EXT_SECTION_HEADER_BYTES,
  WRITE_ID_BYTES,
  EXT_SECTION_METADATA,
  EXT_TRAILER_BYTES,
  FLAG_ENCRYPTED,
  FLAG_EXTENSION,
  FLAG_SEALED_METADATA,
  FLAG_LITTLE_ENDIAN,
  FOOTER,
  FOOTER_BYTES,
  FOOTER_CRC_COVERAGE,
  MAGIC,
  MAX_CHUNK_CARDINALITY,
  PAYLOAD_START,
  PREAMBLE_BYTES,
  PAYLOAD_CODEC_ROARING_PORTABLE,
  VERSION_MAJOR,
} from './format';
import { HEADER_BYTES, HEADER_START, READS_MINOR, minimumMinor } from './version';

export interface CrbmWriterOptions {
  /** Self-describing generation number (also encoded in the object key). */
  readonly generation: number;
  /**
   * Which codec produced the chunk payloads. Defaults to {@link PAYLOAD_CODEC_ROARING_PORTABLE}.
   *
   * A codec id rather than a roaring-specific one, because `.crbm` is a shared container and a second codec is
   * expected before the format freezes.
   */
  readonly payloadCodecId?: number;
  readonly elementWidth?: number;
  /** When set, payloads + index are AES-256-GCM-encrypted, bound to `(segment, generation, scope)` via AAD. */
  readonly crypto?: CrbmCrypto;
  /**
   * Where the write's identity comes from: a cleartext generation draws 12 bytes from it, once, when the writer is
   * constructed (so a source that is missing or returns the wrong shape fails before the first byte is written),
   * and stores them in the footer's `indexNonce` slot, so two writes of the same ids at the same number are not the
   * same object. An encrypted generation draws 16 bytes from it instead, exclusive-or'd with the AEAD's own
   * `newWriteId`, into the write id its footer carries; its `indexNonce` slot holds the index's AEAD nonce, which
   * `crypto` drew for that seal. Required, so a writer cannot be built that leaves its identity zero: a zero slot names
   * no write, and the reader still accepts a cleartext one.
   */
  readonly entropy: Entropy;
  /**
   * The generation's metadata, checked against the metadata rules and copied as its canonical JSON when the writer
   * is constructed, so a later change to the caller's object never reaches the object. A value that breaks a rule
   * throws {@link ValidationError} from the constructor, before a byte is written. None, or the empty object, writes
   * format 1.0.
   */
  readonly metadata?: GenerationMetadata;
}

interface IndexEntry {
  readonly chunkKey: number;
  readonly offset: number;
  readonly length: number;
  readonly cardinality: number;
  readonly crc32c: number;
}

export class CrbmWriter {
  private readonly entries: IndexEntry[] = [];
  private offset = PAYLOAD_START;
  private lastKey = -1;
  private totalCardinality = 0;
  private preambleWritten = false;
  private finished = false;
  /** The metadata's canonical JSON, copied at construction; `undefined` leaves the footer's extension flag clear. */
  private readonly metadata: Uint8Array | undefined;
  /** The `versionMinor` this object is stamped with: {@link minimumMinor} of what it holds. */
  private readonly minor: number;
  /** Bytes written so far, the footer included once {@link finish} has run. */
  private written = 0;
  /** Where the chunk payloads end: the extension block's start when there is metadata, else the index's. */
  private payloadEnd = 0;
  private footerCrc32c: number | undefined;
  /** A cleartext generation's write identity, drawn at construction; `undefined` for an encrypted one. */
  private readonly writeIdentity: Uint8Array | undefined;
  /** An encrypted generation's write id, drawn at construction; `undefined` for a cleartext one. */
  private readonly writeId: Uint8Array | undefined;
  /** An encrypted generation's associated data, made once its header is final; `undefined` for a cleartext one. */
  private readonly seal: SealContext | undefined;

  constructor(
    private readonly sink: BlobSink,
    private readonly options: CrbmWriterOptions,
  ) {
    requireInteger(options.generation, { min: 0, what: 'generation' });
    if (options.crypto !== undefined && options.crypto.generation !== options.generation) {
      throw new ValidationError(
        `the key is bound to generation ${options.crypto.generation}, and the object is generation ${options.generation}: they must be the same`,
      );
    }
    this.metadata = metadataBytes(options.metadata, (message) => {
      throw new ValidationError(message);
    });
    this.writeIdentity =
      options.crypto === undefined ? drawWriteIdentity(options.entropy) : undefined;
    this.writeId =
      options.crypto === undefined ? undefined : drawWriteId(options.crypto.aead, options.entropy);
    // Stamped in the preamble now and the footer later. Everything it depends on is known here.
    this.minor = minimumMinor(
      this.interpretationHeader(),
      this.metadata === undefined ? [] : [EXT_SECTION_METADATA],
    );
    if (this.minor > READS_MINOR) {
      throw new ValidationError(
        `this object needs format ${VERSION_MAJOR}.${this.minor}, which this build does not read back`,
      );
    }
    // The header is final here, stamped as the footer will hold it, and the write id is drawn.
    const header12 = this.interpretationHeader();
    header12[FOOTER.versionMajor - HEADER_START] = VERSION_MAJOR;
    header12[FOOTER.versionMinor - HEADER_START] = this.minor;
    this.seal =
      options.crypto === undefined
        ? undefined
        : forWrite(options.crypto, { header12, writeId: this.writeId! });
  }

  /** The footer's interpretation header, bytes [20, 32), as the options make it (its stamp left zero). */
  private interpretationHeader(): Uint8Array {
    const header = new Uint8Array(HEADER_BYTES);
    const view = new DataView(header.buffer);
    view.setUint32(
      FOOTER.flags - HEADER_START,
      FLAG_LITTLE_ENDIAN |
        (this.options.crypto !== undefined ? FLAG_ENCRYPTED : 0) |
        (this.metadata === undefined ? 0 : FLAG_EXTENSION) |
        (this.metadata !== undefined && this.options.crypto !== undefined
          ? FLAG_SEALED_METADATA
          : 0),
      true,
    );
    view.setUint16(
      FOOTER.payloadCodecId - HEADER_START,
      this.options.payloadCodecId ?? PAYLOAD_CODEC_ROARING_PORTABLE,
      true,
    );
    header[FOOTER.elementWidth - HEADER_START] = this.options.elementWidth ?? ELEMENT_WIDTH_32;
    header[FOOTER.containerCodec - HEADER_START] = CONTAINER_CODEC_NONE;
    return header;
  }

  /**
   * Append one chunk's payload (the roaring-serialized bytes) with its cardinality. `chunkKey` must be
   * strictly greater than the previous one (ascending, no duplicates); `cardinality` is `[1, 65536]`.
   */
  async addChunk(chunkKey: number, payload: Uint8Array, cardinality: number): Promise<void> {
    if (this.finished) throw new ValidationError('CrbmWriter already finished');
    if (!Number.isInteger(chunkKey) || chunkKey < 0 || chunkKey > 0xffff) {
      throw new ValidationError('chunkKey must be a u16');
    }
    if (chunkKey <= this.lastKey) {
      throw new ValidationError('chunkKey is not strictly ascending');
    }
    if (!Number.isInteger(cardinality) || cardinality < 1 || cardinality > MAX_CHUNK_CARDINALITY) {
      throw new ValidationError(
        `cardinality must be in [1, ${MAX_CHUNK_CARDINALITY}]; got ${cardinality}`,
      );
    }
    if (payload.length === 0) throw new ValidationError('chunk payload must be non-empty');
    // Past the decode cap every reader refuses the object at open: refused here, before anything is written.
    if (payload.length > DEFAULT_MAX_BITMAP_BYTES) {
      throw new ValidationError(
        `chunk payload of ${payload.length} bytes is over the ${DEFAULT_MAX_BITMAP_BYTES}-byte cap a reader opens`,
      );
    }

    await this.ensurePreamble();
    // Encrypt (if configured) to the on-disk bytes; the CRC + index length cover what actually lands on disk.
    const seal = this.seal;
    const stored = seal ? framed(seal.aead.seal(payload, seal.aadFor(chunkKey))) : payload;
    await this.sink.write(stored);
    this.entries.push({
      chunkKey,
      offset: this.offset,
      length: stored.length,
      cardinality,
      crc32c: crc32c(stored),
    });
    this.offset += stored.length;
    this.totalCardinality += cardinality;
    this.lastKey = chunkKey;
  }

  /**
   * Write the extension block (when there is metadata), the index region and the fixed footer. After this the object
   * is complete and immutable.
   */
  async finish(): Promise<void> {
    if (this.finished) throw new ValidationError('CrbmWriter already finished');
    await this.ensurePreamble();
    this.payloadEnd = this.offset;

    if (this.metadata !== undefined) {
      const block = this.extensionBlock(this.metadata);
      await this.sink.write(block);
      this.offset += block.length;
    }

    const indexPlain = this.encodeIndex();
    // Encrypt the index too (its nonce/tag go in the footer); a leaked object then hides the index's contents (its length still bounds the chunk count).
    let indexRegion = indexPlain;
    let indexNonce: Uint8Array | undefined;
    let indexTag: Uint8Array | undefined;
    if (this.seal !== undefined) {
      const sealed = this.seal.aead.seal(indexPlain, this.seal.aadFor('index'));
      indexRegion = sealed.ciphertext;
      indexNonce = sealed.nonce;
      indexTag = sealed.tag;
    } else {
      // A cleartext generation's slot is its write identity: footer CRC covers it, so the object's fingerprint, and
      // every proof that compares one, names this write and not just these ids.
      indexNonce = this.writeIdentity;
    }
    const indexOffset = this.offset;
    await this.sink.write(indexRegion);
    this.offset += indexRegion.length;

    const footer = this.buildFooter(indexOffset, indexRegion, indexNonce, indexTag);
    await this.sink.write(footer);
    this.written = this.offset + footer.length;
    this.footerCrc32c = new DataView(footer.buffer, footer.byteOffset).getUint32(
      FOOTER.footerCrc32c,
      true,
    );
    this.finished = true;
  }

  /**
   * The finished object's size and its footer's CRC: what names it, as a reader's fingerprint does. A writer that
   * has to tell its own object from another stored later under the same key compares these with the object's
   * footer. `tailBytes` is the bytes after the chunk payloads (any extension block, the index and the footer), which
   * is what {@link CrbmReader.tailBytes} reports for the object. Throws before {@link finish}.
   */
  get identity(): {
    readonly size: number;
    readonly footerCrc: number;
    /** An encrypted object's write id; absent for a cleartext one. */
    readonly writeId?: Uint8Array;
    readonly tailBytes: number;
  } {
    if (this.footerCrc32c === undefined) throw new ValidationError('CrbmWriter not finished');
    return {
      size: this.written,
      footerCrc: this.footerCrc32c,
      ...(this.writeId === undefined ? {} : { writeId: this.writeId.slice() }),
      tailBytes: this.written - this.payloadEnd,
    };
  }

  private async ensurePreamble(): Promise<void> {
    if (this.preambleWritten) return;
    const preamble = new Uint8Array(PREAMBLE_BYTES);
    preamble.set(MAGIC, 0);
    preamble[4] = VERSION_MAJOR;
    preamble[5] = this.minor;
    // bytes 6-7 reserved = 0
    await this.sink.write(preamble);
    this.preambleWritten = true;
  }

  /**
   * The extension block: one metadata section (`u8 type ‖ u32 length ‖ bytes`), then the trailer
   * (`u32 sectionsLength ‖ u32 crc32c(sections ‖ sectionsLength) ‖ "CRBX"`). Encrypted, the section holds
   * `nonce ‖ ciphertext ‖ tag`, sealed with the metadata scope of the associated data.
   */
  private extensionBlock(metadata: Uint8Array): Uint8Array {
    const seal = this.seal;
    const body = seal ? framed(seal.aead.seal(metadata, seal.aadFor('metadata'))) : metadata;
    const sectionsLength = EXT_SECTION_HEADER_BYTES + body.length;
    const block = new Uint8Array(sectionsLength + EXT_TRAILER_BYTES);
    const view = new DataView(block.buffer);
    block[0] = EXT_SECTION_METADATA;
    view.setUint32(1, body.length, true);
    block.set(body, EXT_SECTION_HEADER_BYTES);
    view.setUint32(sectionsLength, sectionsLength, true);
    view.setUint32(sectionsLength + 4, crc32c(block.subarray(0, sectionsLength + 4)), true);
    block.set(EXT_MAGIC, sectionsLength + 8);
    return block;
  }

  /**
   * The index region: per entry, four varints (key delta, offset gap, length, cardinality) and a fixed 4-byte
   * little-endian crc32c. A first pass sizes the region exactly, so the bytes are written once into one buffer and no
   * intermediate array is built.
   */
  private encodeIndex(): Uint8Array {
    let size = 0;
    let prevKey = 0;
    let prevEnd = PAYLOAD_START;
    for (const e of this.entries) {
      size +=
        varintLength(e.chunkKey - prevKey) +
        varintLength(e.offset - prevEnd) +
        varintLength(e.length) +
        varintLength(e.cardinality) +
        4;
      prevKey = e.chunkKey;
      prevEnd = e.offset + e.length;
    }
    const out = new Uint8Array(size);
    let pos = 0;
    prevKey = 0;
    prevEnd = PAYLOAD_START;
    for (const e of this.entries) {
      pos = writeVarintAt(out, pos, e.chunkKey - prevKey);
      pos = writeVarintAt(out, pos, e.offset - prevEnd);
      pos = writeVarintAt(out, pos, e.length);
      pos = writeVarintAt(out, pos, e.cardinality);
      // crc32c is high-entropy → fixed 4-byte LE, not varint.
      out[pos++] = e.crc32c & 0xff;
      out[pos++] = (e.crc32c >>> 8) & 0xff;
      out[pos++] = (e.crc32c >>> 16) & 0xff;
      out[pos++] = (e.crc32c >>> 24) & 0xff;
      prevKey = e.chunkKey;
      prevEnd = e.offset + e.length;
    }
    if (pos !== out.length) {
      throw new IntegrityError(
        `the chunk index was sized at ${out.length} bytes and encoded as ${pos}; the index was not written`,
      );
    }
    return out;
  }

  private buildFooter(
    indexOffset: number,
    indexRegion: Uint8Array,
    indexNonce: Uint8Array | undefined,
    indexTag: Uint8Array | undefined,
  ): Uint8Array {
    const encrypted = this.options.crypto !== undefined;
    const footer = new Uint8Array(FOOTER_BYTES);
    const view = new DataView(footer.buffer);
    view.setBigUint64(FOOTER.indexOffset, BigInt(indexOffset), true);
    view.setBigUint64(FOOTER.indexLength, BigInt(indexRegion.length), true);
    view.setUint32(FOOTER.indexCrc32c, crc32c(indexRegion), true);
    // The flags, codec, width and container codec come from the one place that builds them, the header the stamp
    // was computed from.
    footer.set(this.interpretationHeader(), HEADER_START);
    footer[FOOTER.versionMajor] = VERSION_MAJOR;
    footer[FOOTER.versionMinor] = this.minor;
    // `indexNonce` is always set: encrypted, it is the index's AEAD nonce (its tag goes beside it); cleartext, it is
    // the write's random identity and `indexTag` stays zero. An encrypted object's write id goes in its own slot; a
    // cleartext object's slot stays zero (the wrapped DEKs live in the registry, not the object).
    if (indexNonce !== undefined) footer.set(indexNonce, FOOTER.indexNonce);
    if (this.writeId !== undefined) footer.set(this.writeId, FOOTER.writeId);
    if (indexTag !== undefined) footer.set(indexTag, FOOTER.indexTag);
    view.setBigUint64(FOOTER.generation, BigInt(this.options.generation), true);
    // Zero the chunk count and cardinality on an encrypted object, so neither is stored (the index's clear length
    // still bounds the chunk count); the reader derives both from the decrypted index. Cleartext objects keep them
    // for the O(1) count()/validation path.
    view.setUint32(FOOTER.chunkCount, encrypted ? 0 : this.entries.length, true);
    view.setBigUint64(FOOTER.totalCardinality, BigInt(encrypted ? 0 : this.totalCardinality), true);
    view.setUint32(FOOTER.footerCrc32c, crc32c(footer.subarray(0, FOOTER_CRC_COVERAGE)), true);
    footer.set(MAGIC, FOOTER.endMagic);
    return footer;
  }
}

/** The on-disk frame of one sealed blob, `nonce ‖ ciphertext ‖ tag`. */
function framed(sealed: AeadSealed): Uint8Array {
  const out = new Uint8Array(sealed.nonce.length + sealed.ciphertext.length + sealed.tag.length);
  out.set(sealed.nonce, 0);
  out.set(sealed.ciphertext, sealed.nonce.length);
  out.set(sealed.tag, sealed.nonce.length + sealed.ciphertext.length);
  return out;
}

/**
 * A write's identity: 12 fresh bytes from the injected source, copied so a source that reuses its buffer cannot alias
 * two writers. A missing source, or one that returns anything but a `Uint8Array` of exactly 12 bytes, is a
 * {@link ValidationError} that says what came back.
 */
function drawWriteIdentity(entropy: Entropy | undefined): Uint8Array {
  if (typeof entropy !== 'function') {
    throw new ValidationError(
      "a cleartext CrbmWriter needs an entropy source (`entropy`) for its write's identity",
    );
  }
  const drawn: unknown = entropy(AEAD_NONCE_BYTES);
  if (!(drawn instanceof Uint8Array)) {
    throw new ValidationError(
      `the entropy source must return a Uint8Array of ${AEAD_NONCE_BYTES} bytes for a write's identity; got ${
        Array.isArray(drawn) ? 'an array' : typeof drawn
      }`,
    );
  }
  if (drawn.length !== AEAD_NONCE_BYTES) {
    throw new ValidationError(
      `the entropy source must return ${AEAD_NONCE_BYTES} bytes for a write's identity; got ${drawn.length}`,
    );
  }
  return Uint8Array.from(drawn);
}

/** Whether `value` is a `Uint8Array`, in this realm or another (an `instanceof` check refuses a value built elsewhere). */
function isBytes(value: unknown): value is Uint8Array {
  return Object.prototype.toString.call(value) === '[object Uint8Array]';
}

/**
 * An encrypted write's id: 16 bytes from the `Aead`'s own source (`newWriteId`) exclusive-or'd with 16 fresh bytes from
 * the injected `entropy`, so the id is unpredictable when either source is. Each must return a `Uint8Array` of 16 bytes,
 * and the result may not be all zero (a zero slot names no write, and the reader refuses it).
 */
function drawWriteId(aead: Aead, entropy: Entropy | undefined): Uint8Array {
  if (typeof entropy !== 'function') {
    throw new ValidationError(
      "an encrypted CrbmWriter needs an entropy source (`entropy`) for its write's identity",
    );
  }
  if (typeof aead.newWriteId !== 'function') {
    throw new ValidationError(
      'an encrypted CrbmWriter needs an Aead with `newWriteId` and `derive`: the one it was given has no `newWriteId`',
    );
  }
  const own: unknown = aead.newWriteId();
  const injected: unknown = entropy(WRITE_ID_BYTES);
  for (const [what, drawn] of [
    ['the AEAD', own],
    ['the entropy source', injected],
  ] as const) {
    if (!isBytes(drawn) || drawn.length !== WRITE_ID_BYTES) {
      throw new ValidationError(
        `${what} must return a Uint8Array of ${WRITE_ID_BYTES} bytes for a write id`,
      );
    }
  }
  const a = own as Uint8Array;
  const b = injected as Uint8Array;
  const id = new Uint8Array(WRITE_ID_BYTES);
  for (let i = 0; i < WRITE_ID_BYTES; i++) id[i] = a[i]! ^ b[i]!;
  if (id.every((byte) => byte === 0)) {
    throw new ValidationError(
      'the write id drawn is all zero: the AEAD and the entropy source returned the same bytes',
    );
  }
  return id;
}
