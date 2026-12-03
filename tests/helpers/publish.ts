/**
 * `publishGeneration` for a test that publishes a number with no object behind it: the publish needs the footer checksum
 * of the object it records in the ledger, which here is the checksum of a clear summary's fingerprint when one is given,
 * and 0 otherwise.
 */
import { footerIdentityUnder } from '@/core/crbm-open';
import { fingerprintParts } from '@/core/crbm/fingerprint';
import type { IStorageDriver } from '@/core/ports';
import { publishGeneration as publish } from '@/core/publish';

type Options = Omit<Parameters<typeof publish>[2], 'footerCrc'> & {
  footerCrc?: number;
  /**
   * The storage the object is in: the ledger entry then records the object's own footer checksum (and write id), so a read
   * that holds a row with no summary to its ledger finds the object it published. Without it the entry records the
   * checksum of a given summary, or 0, which names no object.
   */
  storage?: IStorageDriver;
};

export async function publishGeneration(
  registry: Parameters<typeof publish>[0],
  key: Parameters<typeof publish>[1],
  options: Options = {},
): Promise<boolean> {
  if (options.storage !== undefined) {
    const { storage, ...rest } = options;
    const found = await footerIdentityUnder(storage, key);
    return publish(registry, key, {
      ...rest,
      footerCrc: rest.footerCrc ?? found.footerCrc,
      ...(found.writeId === undefined ? {} : { writeId: found.writeId }),
    });
  }
  const summary = options.summary;
  const footerCrc =
    options.footerCrc ??
    (summary !== undefined && 'fingerprint' in summary
      ? (fingerprintParts(summary.fingerprint)?.footerCrc ?? 0)
      : 0);
  return publish(registry, key, { ...options, footerCrc });
}
