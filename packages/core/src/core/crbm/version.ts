/**
 * The `.crbm` version rules, in one place: what this build reads, what an object's `versionMinor` must be, and the
 * gate that runs first.
 *
 * ```
 *  footer bytes [20, 32) = header12:  flags(4) payloadCodecId(2) elementWidth(1) containerCodec(1)
 *                                     versionMajor(1) versionMinor(1) reserved2(2)
 *
 *  reader:  magic -> footer CRC -> checkVersionGate (major, minor, flags) -> reserved bytes + geometry -> decryption
 *                                  newer object: UnsupportedError ("upgrade"), never IntegrityError
 *  writer:  minimumMinor(header12, sectionTypes) -> stamped in the preamble and the footer
 *  reader:  after the sections are known, the stamp must equal minimumMinor (IntegrityError otherwise)
 * ```
 *
 * `versionMinor` is the lowest minor a reader needs to read the object. A minor adds and never redefines: an addition an
 * old reader may ignore is an extension section type that does not raise the stamp; one it must understand is a flag
 * bit, codec id or container codec that does.
 */
import { IntegrityError, UnsupportedError } from '../errors';
import {
  CONTAINER_CODEC_NONE,
  ENCRYPTED_VERSION_MINOR,
  ELEMENT_WIDTH_32,
  EXT_SECTION_METADATA,
  FLAG_ENCRYPTED,
  FLAG_EXTENSION,
  FLAG_LITTLE_ENDIAN,
  FLAG_SEALED_METADATA,
  FOOTER,
  KNOWN_FLAGS,
  PAYLOAD_CODEC_ROARING_PORTABLE,
  VERSION_MAJOR,
} from './format';

/** Where the footer's interpretation header starts and how long it is: bytes [20, 32), the associated data's `header12`. */
export const HEADER_START = FOOTER.flags;
export const HEADER_BYTES = 12;

/** One feature an object can use and the lowest minor that reads it. */
interface MinorFeature {
  /** `<kind>:<value>`, the spelling the spec's feature table uses. */
  readonly id: string;
  readonly minor: number;
  readonly present: (header: DataView, sectionTypes: readonly number[]) => boolean;
}

/**
 * The feature-to-minor table. A feature is a flag bit, a codec id, an element width, a container codec or an extension
 * section type; the stamp is the greatest `minor` among those an object uses. A `section:` row is always minor 0: an
 * optional section never raises the stamp. The spec's table (format 1.0 section 11) is held equal to this one by a test.
 */
export const MINOR_FEATURES: readonly MinorFeature[] = [
  {
    id: 'flag:encrypted',
    minor: ENCRYPTED_VERSION_MINOR,
    present: (h) => (h.getUint32(0, true) & FLAG_ENCRYPTED) !== 0,
  },
  {
    id: 'flag:little-endian',
    minor: 0,
    present: (h) => (h.getUint32(0, true) & FLAG_LITTLE_ENDIAN) !== 0,
  },
  {
    id: 'flag:sealed-metadata',
    minor: ENCRYPTED_VERSION_MINOR,
    present: (h) => (h.getUint32(0, true) & FLAG_SEALED_METADATA) !== 0,
  },
  { id: 'flag:extension', minor: 0, present: (h) => (h.getUint32(0, true) & FLAG_EXTENSION) !== 0 },
  {
    id: `payload-codec:${PAYLOAD_CODEC_ROARING_PORTABLE}`,
    minor: 0,
    present: (h) => h.getUint16(4, true) === PAYLOAD_CODEC_ROARING_PORTABLE,
  },
  {
    id: `element-width:${ELEMENT_WIDTH_32}`,
    minor: 0,
    present: (h) => h.getUint8(6) === ELEMENT_WIDTH_32,
  },
  {
    id: `container-codec:${CONTAINER_CODEC_NONE}`,
    minor: 0,
    present: (h) => h.getUint8(7) === CONTAINER_CODEC_NONE,
  },
  {
    id: `section:${EXT_SECTION_METADATA}`,
    minor: 0,
    present: (_h, types) => types.includes(EXT_SECTION_METADATA),
  },
];

/**
 * The lowest minor a reader needs for an object with this interpretation header (footer bytes [20, 32), verbatim) and
 * these extension section types. Shared by the writer, which stamps it, and the reader, which refuses any other stamp.
 * The stamp bytes inside `header` are not read. `features` is the table; only tests pass another.
 */
export function minimumMinor(
  header: Uint8Array,
  sectionTypes: readonly number[],
  features: readonly MinorFeature[] = MINOR_FEATURES,
): number {
  if (header.length !== HEADER_BYTES) throw new RangeError(`header is ${HEADER_BYTES} bytes`);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  let minor = 0;
  for (const feature of features) {
    if (feature.minor > minor && feature.present(view, sectionTypes)) minor = feature.minor;
  }
  return minor;
}

/**
 * The refusal of an encrypted object of the earlier format, marked so a store's open can tell it from every other
 * {@link UnsupportedError}. A direct open reports it as is, with the export steps; a store's open, under a row that only
 * ever holds the current format, turns it into a `SealMismatchError`, because no release wrote such an object there.
 */
const oldFormatRefusals = new WeakSet<object>();

/** Whether `err` is the {@link UnsupportedError} the gate raised for an encrypted object of the earlier format. */
export function isOldEncryptedFormat(err: unknown): err is UnsupportedError {
  return typeof err === 'object' && err !== null && oldFormatRefusals.has(err);
}

/** The highest minor this build reads. */
export const READS_MINOR = Math.max(...MINOR_FEATURES.map((f) => f.minor));

/**
 * The version and flag gate: a major, a minor or a flag bit this build does not read is {@link UnsupportedError} with the
 * next step, and nothing else about the footer is judged first, so a newer object says "upgrade" and never "damaged". It
 * runs before the reserved-byte and geometry checks and before any decryption. `readsMinor` is this build's maximum;
 * only tests pass another.
 */
export function checkVersionGate(
  footer: Uint8Array,
  fview: DataView,
  readsMinor: number = READS_MINOR,
): void {
  const major = footer[FOOTER.versionMajor]!;
  if (major !== VERSION_MAJOR) {
    const next =
      major > VERSION_MAJOR
        ? 'upgrade @cloudbitmaps/core'
        : 'no release writes that version, so this library did not write the object';
    throw new UnsupportedError(
      `.crbm major version ${major} not supported; this build reads major version ${VERSION_MAJOR}: ${next}`,
    );
  }
  const minor = footer[FOOTER.versionMinor]!;
  if (minor > readsMinor) {
    throw new UnsupportedError(
      `.crbm format ${major}.${minor} needs a newer reader; this build reads ${VERSION_MAJOR}.${readsMinor}: ` +
        'upgrade @cloudbitmaps/core',
    );
  }
  const flags = fview.getUint32(FOOTER.flags, true);
  if ((flags & FLAG_ENCRYPTED) !== 0 && minor < ENCRYPTED_VERSION_MINOR) {
    const refusal = new UnsupportedError(
      `.crbm encrypted format ${major}.${minor}; this build reads encrypted ${VERSION_MAJOR}.${ENCRYPTED_VERSION_MINOR}: ` +
        'export with the release that wrote it and load into a new prefix',
    );
    oldFormatRefusals.add(refusal);
    throw refusal;
  }
  if ((flags & FLAG_LITTLE_ENDIAN) === 0) {
    throw new UnsupportedError('.crbm big-endian layout not supported (v1 is little-endian)');
  }
  if ((flags & ~KNOWN_FLAGS) !== 0) {
    throw new UnsupportedError(
      `.crbm has unknown flag bits set: 0x${flags.toString(16)}; upgrade @cloudbitmaps/core`,
    );
  }
}

/**
 * The stamp is the minimum reader version of what the object holds, so a `versionMinor` that is not
 * {@link minimumMinor} is a byte no writer wrote.
 */
export function checkStamp(footer: Uint8Array, sectionTypes: readonly number[]): void {
  const stamped = footer[FOOTER.versionMinor]!;
  const implied = minimumMinor(
    footer.subarray(HEADER_START, HEADER_START + HEADER_BYTES),
    sectionTypes,
  );
  if (stamped !== implied) {
    throw new IntegrityError(
      `.crbm versionMinor is ${stamped} but the object's content needs ${implied}; re-load from source or roll back`,
    );
  }
}
