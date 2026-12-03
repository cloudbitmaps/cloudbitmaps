/**
 * An object's fingerprint, which names one `.crbm` object: its size and its footer's CRC, `<size>:<crc>` in decimal, and,
 * for an encrypted object, its write id too, `<size>:<crc>:<write id as 32 lower-case hex digits>`. The footer CRC alone
 * does not name an encrypted object: two writes of the same ids at the same number can differ only in the write id, which
 * is what the replay of an old object under a reused number turns on. The spelling and its parse are here, apart from the
 * reader, so the registry can check a summary's fingerprint without the reader. Pure: no I/O.
 */
import { IntegrityError } from '../errors';
import { FOOTER_BYTES, PREAMBLE_BYTES } from './frame';

/** What names an object: its size, then its footer's CRC. One spelling, for an open reader and a footer read alone. */
export const sizePart = (size: number): string => `${size}:`;

/** The write id's width and its spelling in a fingerprint: 16 bytes, 32 lower-case hex digits. */
const WRITE_ID_BYTES = 16;
const HEX = '0123456789abcdef';

/** A write id as 32 lower-case hex digits. Throws {@link IntegrityError} for anything but 16 bytes. */
export function writeIdHex(writeId: Uint8Array): string {
  if (writeId.length !== WRITE_ID_BYTES) throw new IntegrityError('a write id is 16 bytes');
  let out = '';
  for (const b of writeId) out += HEX[b >> 4]! + HEX[b & 15]!;
  return out;
}

/** The bytes of a write id spelled as {@link writeIdHex} does. */
export function writeIdBytes(hex: string): Uint8Array {
  const out = new Uint8Array(WRITE_ID_BYTES);
  for (let i = 0; i < WRITE_ID_BYTES; i++) {
    out[i] = (HEX.indexOf(hex[2 * i]!) << 4) | HEX.indexOf(hex[2 * i + 1]!);
  }
  return out;
}

/**
 * An object's fingerprint, from its size, its footer's CRC and, for an encrypted object, its write id (see
 * `CrbmReader.fingerprint`). A cleartext object's has two parts; an encrypted object's has three.
 */
export const fingerprintFor = (size: number, footerCrc: number, writeId?: Uint8Array): string =>
  writeId === undefined
    ? `${sizePart(size)}${footerCrc}`
    : `${sizePart(size)}${footerCrc}:${writeIdHex(writeId)}`;

/** A fingerprint as {@link fingerprintFor} spells one: two canonical decimals, then optionally 32 hex digits. */
const FINGERPRINT = /^(0|[1-9]\d*):(0|[1-9]\d*)(?::([0-9a-f]{32}))?$/;

/** What a fingerprint says: the object's size, its footer's CRC and, when it is encrypted's, its write id in hex. */
interface FingerprintParts {
  readonly size: number;
  readonly footerCrc: number;
  /** The write id as 32 lower-case hex digits; present exactly on an encrypted object's fingerprint. */
  readonly writeId?: string;
}

/**
 * A fingerprint taken apart, or `undefined` for text that is not one an object can have: a size that is a safe integer
 * no smaller than a `.crbm` preamble and footer, a footer CRC that fits in 32 bits and, when there is a write id, one
 * that is not all zero (an encrypted object never has a zero one). For a row's summary, which names its object by it and
 * reports the size from it.
 */
export function fingerprintParts(fingerprint: unknown): FingerprintParts | undefined {
  const match = typeof fingerprint === 'string' ? FINGERPRINT.exec(fingerprint) : null;
  if (match === null) return undefined;
  const size = Number(match[1]);
  const footerCrc = Number(match[2]);
  if (!Number.isSafeInteger(size) || size < PREAMBLE_BYTES + FOOTER_BYTES) return undefined;
  if (footerCrc > 0xffff_ffff) return undefined;
  const writeId = match[3];
  if (writeId === undefined) return { size, footerCrc };
  if (/^0+$/.test(writeId)) return undefined;
  return { size, footerCrc, writeId };
}

/**
 * What a fingerprint a writer or a reader produced says about the object's identity beyond its size, which a row's
 * ledger records beside the generation: the footer CRC and, for an encrypted object, the write id (absent on a cleartext
 * one). Throws {@link IntegrityError} for text that is not a fingerprint, which neither produces.
 */
export function identityOf(fingerprint: string): {
  readonly footerCrc: number;
  readonly writeId?: string;
} {
  const parts = fingerprintParts(fingerprint);
  if (parts === undefined) {
    throw new IntegrityError(`not an object's fingerprint: ${String(fingerprint).slice(0, 64)}`);
  }
  return parts.writeId === undefined
    ? { footerCrc: parts.footerCrc }
    : { footerCrc: parts.footerCrc, writeId: parts.writeId };
}

/**
 * A fingerprint spelled short, for a key a read builds on every chunk: its size and its footer's CRC in base 36 and, for
 * an encrypted object, its write id in hex, `<size>.<crc>` or `<size>.<crc>.<write id>`. Two compact spellings are equal
 * exactly when the fingerprints are. Throws {@link IntegrityError} for text that is not a fingerprint.
 */
export function compactFingerprint(fingerprint: string): string {
  const parts = fingerprintParts(fingerprint);
  if (parts === undefined) {
    throw new IntegrityError(`not an object's fingerprint: ${String(fingerprint).slice(0, 64)}`);
  }
  const base = `${parts.size.toString(36)}.${parts.footerCrc.toString(36)}`;
  return parts.writeId === undefined ? base : `${base}.${parts.writeId}`;
}

/**
 * Whether two objects' identities beyond their size are the same: the same footer CRC and the same write id (both absent,
 * for cleartext objects). The one comparison of an object's identity that is not a whole fingerprint, so a ledger entry,
 * a pin, a footer read and an erasure's receipt all hold an encrypted object to its write id, and never to its CRC alone.
 */
export function sameIdentity(
  a: { readonly footerCrc: number; readonly writeId?: string | undefined },
  b: { readonly footerCrc: number; readonly writeId?: string | undefined },
): boolean {
  return a.footerCrc === b.footerCrc && a.writeId === b.writeId;
}
