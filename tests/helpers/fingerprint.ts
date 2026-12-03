/**
 * The fingerprint of the object under a generation's key, read from its footer as `CrbmReader.fingerprint` spells it
 * (`<size>:<footer checksum>`), with no key: what a row's summary of that generation names.
 */
import { FOOTER, FOOTER_BYTES } from '@/core/crbm/format';
import { footerIdentityUnder } from '@/core/crbm-open';
import { fingerprintFor } from '@/core/crbm/fingerprint';
import type { GenKey, IStorageDriver } from '@/core/ports';

export async function objectFingerprint(storage: IStorageDriver, key: GenKey): Promise<string> {
  const { bytes, size } = await storage.getTail(key, FOOTER_BYTES);
  const footer = new DataView(
    bytes.buffer,
    bytes.byteOffset + bytes.length - FOOTER_BYTES,
    FOOTER_BYTES,
  );
  return fingerprintFor(size, footer.getUint32(FOOTER.footerCrc32c, true));
}

/** A fingerprint's form, for an assertion that cannot name the object. */
export const FINGERPRINT = /^\d+:\d+$/;

/** The footer CRC of the object under `key`, with no key: {@link footerIdentityUnder} without the write id. */
export async function footerCrcUnder(
  storage: Parameters<typeof footerIdentityUnder>[0],
  key: Parameters<typeof footerIdentityUnder>[1],
): Promise<number> {
  return (await footerIdentityUnder(storage, key)).footerCrc;
}
