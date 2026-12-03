/**
 * The fingerprint of the object under a generation's key, read from its footer as `CrbmReader.fingerprint` spells it
 * (`<size>:<footer checksum>`, and `:<write id>` on an encrypted object), with no key: what a row's summary of that generation names.
 */
import { FLAG_ENCRYPTED, FOOTER, FOOTER_BYTES } from '@/core/crbm/format';
import { footerIdentityUnder } from '@/core/crbm-open';
import { fingerprintFor, fingerprintParts } from '@/core/crbm/fingerprint';
import type { GenKey, IStorageDriver } from '@/core/ports';

export async function objectFingerprint(storage: IStorageDriver, key: GenKey): Promise<string> {
  const { bytes, size } = await storage.getTail(key, FOOTER_BYTES);
  const footer = new DataView(
    bytes.buffer,
    bytes.byteOffset + bytes.length - FOOTER_BYTES,
    FOOTER_BYTES,
  );
  const encrypted = (footer.getUint32(FOOTER.flags, true) & FLAG_ENCRYPTED) !== 0;
  const writeId = encrypted
    ? new Uint8Array(footer.buffer, footer.byteOffset + FOOTER.writeId, 16)
    : undefined;
  return fingerprintFor(size, footer.getUint32(FOOTER.footerCrc32c, true), writeId);
}

/** A fingerprint's form, for an assertion that cannot name the object. */
export const FINGERPRINT = /^\d+:\d+(:[0-9a-f]{32})?$/;

/** The footer CRC of the object under `key`, with no key: {@link footerIdentityUnder} without the write id. */
export async function footerCrcUnder(
  storage: Parameters<typeof footerIdentityUnder>[0],
  key: Parameters<typeof footerIdentityUnder>[1],
): Promise<number> {
  return (await footerIdentityUnder(storage, key)).footerCrc;
}

/** The footer CRC a fingerprint names, whether it has two parts or three. */
export function crcOfFingerprint(fingerprint: string): number {
  const parts = fingerprintParts(fingerprint);
  if (parts === undefined) throw new Error(`not a fingerprint: ${fingerprint}`);
  return parts.footerCrc;
}
