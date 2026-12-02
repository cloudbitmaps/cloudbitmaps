import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { BufferReader } from '@/core/blob';
import { CrbmReader } from '@/core/crbm/reader';
import { aadFor } from '@/core/crypto';
import type { CrbmCrypto } from '@/core/crypto';
import { IntegrityError } from '@/core/errors';
import { NodeAead } from '@/drivers/crypto';
import { plant, writeCrbm } from '../../helpers/crbm-extension';

/**
 * A build that reads 1.1, to reach the stamp check: the gate is let through for minor 1, so the only thing left to
 * refuse a minor-1 object whose content needs 0 is `open`'s own call of `checkStamp`.
 */
vi.mock('@/core/crbm/version', async (original) => {
  const real = await original<typeof import('@/core/crbm/version')>();
  return {
    ...real,
    checkVersionGate: (footer: Uint8Array, fview: DataView) =>
      real.checkVersionGate(footer, fview, 1),
  };
});

const CHUNKS = [
  { chunkKey: 0, payload: Uint8Array.of(1, 2, 3), cardinality: 3 },
  { chunkKey: 9, payload: Uint8Array.of(4), cardinality: 1 },
];
const crypto: CrbmCrypto = {
  aead: new NodeAead(randomBytes(32)),
  aadFor: (scope) => aadFor({ segment: 'seg' }, 4, scope),
};

const open = (bytes: Uint8Array, key?: CrbmCrypto): Promise<CrbmReader> =>
  CrbmReader.open(new BufferReader(bytes), { crypto: key });

describe('open holds the stamp against the content (the wiring of checkStamp)', () => {
  it.each([
    ['cleartext', undefined],
    ['encrypted', crypto],
  ])(
    'a minor-1 stamp on a %s object whose content needs 0 is an IntegrityError',
    async (_k, key) => {
      const bytes = await writeCrbm(CHUNKS, { generation: 4, crypto: key });
      const err = await open(plant(bytes, { minor: 1 }), key).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(IntegrityError);
      expect((err as Error).message).toMatch(/versionMinor is 1 but the object's content needs 0/);
    },
  );

  it.each([
    ['cleartext', undefined],
    ['encrypted', crypto],
  ])('control: an unplanted %s object still opens', async (_k, key) => {
    const bytes = await writeCrbm(CHUNKS, { generation: 4, crypto: key });
    expect((await open(bytes, key)).chunkKeys()).toEqual([0, 9]);
  });
});
