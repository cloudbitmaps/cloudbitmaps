import { createCipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Aead, IKeystore, KeyContext, WrappedDek } from '@/core/crypto';
import { IntegrityError } from '@/core/errors';
import { loadSegment } from '@/core/load';
import { InProcessKeystore } from '@/drivers/crypto';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';
import { CrbmStorageChunkSource } from '@/core/crbm-storage-source';
import { collect } from '../helpers/chunk-stream';
import { testEntropy } from '../helpers/entropy';
import { storeCodec } from '../helpers/store-codec';

const KEK = randomBytes(32);
const mk = (storeId?: string, keys: Record<string, Uint8Array> = { k: KEK }): InProcessKeystore =>
  new InProcessKeystore({ keys, activeKeyId: 'k', ...(storeId === undefined ? {} : { storeId }) });
const A: KeyContext = { namespace: 'ns', segment: 'a' };

/** A data key wrapped under `KEK` as the documented layout says, by hand, for the key id `k`. */
function wrapByHand(dek: Uint8Array, storeId: string, ctx: KeyContext): string {
  const text = (s: string): Buffer => {
    const b = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(2);
    len.writeUInt16LE(b.length);
    return Buffer.concat([len, b]);
  };
  const aad = Buffer.concat([
    Buffer.from('cb-wrap\x02', 'latin1'),
    text('k'),
    text(storeId),
    text(ctx.namespace ?? ''),
    text(ctx.segment),
  ]);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEK, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64');
}

describe('a wrapped key opens only for the segment it was wrapped for', () => {
  it('opens under the context it was made for', async () => {
    const ks = mk();
    const { wrapped } = await ks.createDek(A);
    await expect(ks.openDek(wrapped, A)).resolves.toBeDefined();
  });

  it.each([
    ['another segment', { namespace: 'ns', segment: 'b' }],
    ['another namespace', { namespace: 'other', segment: 'a' }],
    ['no namespace, where the wrapping has one', { segment: 'a' }],
  ] as const)('refuses %s with an IntegrityError that names no single cause', async (_n, other) => {
    const ks = mk();
    const { wrapped } = await ks.createDek(A);
    await expect(ks.openDek(wrapped, other)).rejects.toBeInstanceOf(IntegrityError);
    await expect(ks.openDek(wrapped, other)).rejects.toThrow(
      /store id, namespace or segment.*key-encryption key.*changed/s,
    );
  });

  it('refuses a namespace-less wrapping presented with a namespace', async () => {
    const ks = mk();
    const { wrapped } = await ks.createDek({ segment: 'a' });
    await expect(ks.openDek(wrapped, A)).rejects.toBeInstanceOf(IntegrityError);
  });

  it('refuses a tampered wrapping', async () => {
    const ks = mk();
    const { wrapped } = await ks.createDek(A);
    const blob = Buffer.from(wrapped[0]!.wrapped, 'base64');
    blob[20] = blob[20]! ^ 1;
    await expect(
      ks.openDek([{ keyId: 'k', wrapped: blob.toString('base64') }], A),
    ).rejects.toBeInstanceOf(IntegrityError);
  });

  it('does not run two different (namespace, segment) pairs together: "a|bc" and "ab|c" differ', async () => {
    const ks = mk();
    const { wrapped } = await ks.createDek({ namespace: 'a', segment: 'bc' });
    await expect(ks.openDek(wrapped, { namespace: 'ab', segment: 'c' })).rejects.toBeInstanceOf(
      IntegrityError,
    );
  });

  it('wraps under the documented bytes', async () => {
    const dek = randomBytes(32);
    const blob = wrapByHand(dek, 'store-1', A);
    const aead = await mk('store-1').openDek([{ keyId: 'k', wrapped: blob }], A);
    const sealed = aead.seal(Uint8Array.of(1), Uint8Array.of(2));
    expect(sealed.ciphertext.length).toBe(1);
  });
});

describe('the store id', () => {
  it('defaults to the empty string: no separation between stores', async () => {
    const { wrapped } = await mk().createDek(A);
    await expect(mk('').openDek(wrapped, A)).resolves.toBeDefined();
  });

  it('two keystores with one key-encryption key and different store ids do not open each other', async () => {
    const { wrapped } = await mk('store-a').createDek(A);
    await expect(mk('store-a').openDek(wrapped, A)).resolves.toBeDefined();
    await expect(mk('store-b').openDek(wrapped, A)).rejects.toBeInstanceOf(IntegrityError);
    await expect(mk().openDek(wrapped, A)).rejects.toBeInstanceOf(IntegrityError);
  });

  it('is in the wrapping only: one data key wrapped under two store ids seals and opens the same bytes', async () => {
    const dek = randomBytes(32);
    const first = await mk('one').openDek([{ keyId: 'k', wrapped: wrapByHand(dek, 'one', A) }], A);
    const second = await mk('two').openDek([{ keyId: 'k', wrapped: wrapByHand(dek, 'two', A) }], A);
    const sealed = first.seal(Uint8Array.of(7, 8), Uint8Array.of(1));
    expect(Array.from(second.open(sealed, Uint8Array.of(1)))).toEqual([7, 8]);
  });

  it('binds the recovery wrapping too: with the active key gone, it opens only for its own segment and store id', async () => {
    const REC = randomBytes(32);
    const { wrapped } = await new InProcessKeystore({
      keys: { k: KEK, r: REC },
      activeKeyId: 'k',
      recoveryKeyId: 'r',
      storeId: 's1',
    }).createDek(A);
    const only = (storeId: string): InProcessKeystore =>
      new InProcessKeystore({ keys: { r: REC }, activeKeyId: 'r', storeId });
    await expect(only('s1').openDek(wrapped, A)).resolves.toBeDefined();
    await expect(
      only('s1').openDek(wrapped, { namespace: 'ns', segment: 'b' }),
    ).rejects.toBeInstanceOf(IntegrityError);
    await expect(only('s2').openDek(wrapped, A)).rejects.toBeInstanceOf(IntegrityError);
  });
});

describe('a custom keystore may ignore the context', () => {
  /** Wraps nothing to the context: the context is advice to a keystore, and this one takes none. */
  class IgnoringKeystore implements IKeystore {
    private readonly inner = mk();
    async createDek(): Promise<{ wrapped: WrappedDek[]; aead: Aead }> {
      return this.inner.createDek(A);
    }
    async openDek(wrapped: readonly WrappedDek[]): Promise<Aead> {
      return this.inner.openDek(wrapped, A);
    }
  }

  it('loads and reads a segment under any name, and gives up the binding to it', async () => {
    const storage = new MemoryStorageDriver();
    const registry = new MemoryRegistryDriver();
    const keystore = new IgnoringKeystore();
    const ref = { namespace: 'elsewhere', segment: 'whatever' };
    await loadSegment(ref, [1, 2, 3], {
      storage,
      registry,
      entropy: testEntropy,
      codec: storeCodec,
      keystore,
    });
    const chunks = await collect(
      new CrbmStorageChunkSource(storage, { registry, keystore }).getChunks!(ref, [0], {
        concurrency: 1,
      }),
    );
    expect(chunks.length).toBe(1);
    // With nothing bound to the segment, the same wrapping opens for any other name too.
    const row = (await registry.get(ref))!;
    await expect(keystore.openDek(row.wrappedDeks!)).resolves.toBeDefined();
  });
});
