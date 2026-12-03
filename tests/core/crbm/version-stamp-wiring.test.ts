import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BufferReader } from '@/core/blob';
import { CrbmReader } from '@/core/crbm/reader';
import type { CrbmCrypto } from '@/core/crypto';
import { IntegrityError } from '@/core/errors';
import { NodeAead } from '@/drivers/crypto';
import { plant, writeCrbm } from '../../helpers/crbm-extension';

const CHUNKS = [
  { chunkKey: 0, payload: Uint8Array.of(1, 2, 3), cardinality: 3 },
  { chunkKey: 9, payload: Uint8Array.of(4), cardinality: 1 },
];
const crypto: CrbmCrypto = {
  aead: new NodeAead(randomBytes(32)),
  ref: { segment: 'seg' },
  generation: 4,
};

const open = (bytes: Uint8Array, key?: CrbmCrypto): Promise<CrbmReader> =>
  CrbmReader.open(new BufferReader(bytes), { crypto: key });

describe('open holds the stamp against the content (the wiring of checkStamp)', () => {
  // A build reads minors up to 1, so the gate lets a minor-1 cleartext object through and only `open`'s own call of
  // `checkStamp` refuses it. An encrypted object has no such case: a stamp below 1 is an earlier format and one above is
  // a newer one, both refused by the gate.
  it('a minor-1 stamp on a cleartext object whose content needs 0 is an IntegrityError', async () => {
    const bytes = await writeCrbm(CHUNKS, { generation: 4 });
    const err = await open(plant(bytes, { minor: 1 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrityError);
    expect((err as Error).message).toMatch(/versionMinor is 1 but the object's content needs 0/);
  });

  it.each([
    ['cleartext', undefined],
    ['encrypted', crypto],
  ])('control: an unplanted %s object still opens', async (_k, key) => {
    const bytes = await writeCrbm(CHUNKS, { generation: 4, crypto: key });
    expect((await open(bytes, key)).chunkKeys()).toEqual([0, 9]);
  });
});
