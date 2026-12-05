import { describe, expect, it, vi } from 'vitest';
import { CrbmWriter } from '@/core/crbm/writer';
import { BufferSink } from '@/core/blob';
import { testEntropy, zeroEntropy } from '../helpers/entropy';
import { MAX_ROW_BYTES, ObjectStoreRegistry } from '@/drivers/_shared/object-registry';
import type { ObjectRegistryStore, ObjectRow } from '@/drivers/_shared/object-registry';
import { MAX_KNOWN_GENERATIONS } from '@/core/known-generations';
import { DEFAULT_MAX_BITMAP_BYTES } from '@/core/crbm/format';
import { MAX_METADATA_BYTES } from '@/core/metadata';
import { ValidationError, WriteConflictError } from '@/core/errors';
import { loadSegment } from '@/core/load';
import { MAX_WRAPPED_DEKS, MAX_WRAPPED_DEK_BYTES } from '@/core/crypto';
import type { IKeystore } from '@/core/crypto';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';
import { InProcessKeystore } from '@/drivers/crypto';
import { storeCodec } from '../helpers/store-codec';
import { range } from '../helpers/batch-world';

/**
 * A writer stays within every limit a reader enforces. The extension block, the index, a chunk payload, the registry
 * row, the ledger, the leases, governance objects and metadata each have a guard of their own; each is held here by a
 * refusal one past the limit and, for the registry row, by the largest row every limit allows. (The leases' refusal
 * is held in `leases.test.ts` and the metadata's in `metadata.test.ts`; the extension block and the index are
 * bounded by construction, a block holding only the metadata and an index key being 16 bits.)
 */
const SEG = { segment: 'caps' };

const world = () => ({
  storage: new MemoryStorageDriver(),
  registry: new MemoryRegistryDriver(),
  entropy: testEntropy,
  codec: storeCodec,
});

const inner = () =>
  new InProcessKeystore({ keys: { k1: new Uint8Array(32).fill(7) }, activeKeyId: 'k1' });

/** A keystore whose wrappings are those of a real one, changed by `shape`. */
const keystoreWith = (
  shape: (wrapped: { keyId: string; wrapped: string }[]) => { keyId: string; wrapped: string }[],
): IKeystore => {
  const real = inner();
  return {
    createDek: async (ctx) => {
      const minted = await real.createDek(ctx);
      return { aead: minted.aead, wrapped: shape(minted.wrapped) };
    },
    openDek: (wrapped, ctx) => real.openDek(wrapped, ctx),
  };
};

const objectsIn = async (storage: MemoryStorageDriver): Promise<number> => {
  const found = [];
  for await (const entry of storage.list(SEG)) found.push(entry);
  return found.length;
};

describe('a load refuses wrapped keys no registry row can hold, before it writes an object', () => {
  it('accepts exactly the most wrapped keys', async () => {
    const d = world();
    const keystore = keystoreWith((w) =>
      Array.from({ length: MAX_WRAPPED_DEKS }, (_, i) => ({ ...w[0]!, keyId: `k${i}` })),
    );
    await loadSegment(SEG, range(0, 4), { ...d, keystore });
    expect(await objectsIn(d.storage)).toBe(1);
  });

  it('refuses one wrapped key more than the limit with a ValidationError naming it', async () => {
    const d = world();
    const keystore = keystoreWith((w) =>
      Array.from({ length: MAX_WRAPPED_DEKS + 1 }, (_, i) => ({ ...w[0]!, keyId: `k${i}` })),
    );
    const refused = loadSegment(SEG, range(0, 4), { ...d, keystore });
    await expect(refused).rejects.toBeInstanceOf(ValidationError);
    await expect(refused).rejects.toThrow(new RegExp(`at most ${MAX_WRAPPED_DEKS}`));
    expect(await objectsIn(d.storage)).toBe(0);
  });

  it('refuses a wrapped key longer than the limit with a ValidationError naming it', async () => {
    const d = world();
    const keystore = keystoreWith((w) => [
      { ...w[0]!, wrapped: 'A'.repeat(MAX_WRAPPED_DEK_BYTES + 1) },
    ]);
    const refused = loadSegment(SEG, range(0, 4), { ...d, keystore });
    await expect(refused).rejects.toBeInstanceOf(ValidationError);
    await expect(refused).rejects.toThrow(new RegExp(`at most ${MAX_WRAPPED_DEK_BYTES}`));
    expect(await objectsIn(d.storage)).toBe(0);
  });

  it.each([
    ['an empty list', (): { keyId: string; wrapped: string }[] => []],
    [
      'an empty keyId',
      (): { keyId: string; wrapped: string }[] => [{ keyId: '', wrapped: 'AAAA' }],
    ],
    [
      'an empty wrapped blob',
      (): { keyId: string; wrapped: string }[] => [{ keyId: 'k1', wrapped: '' }],
    ],
    [
      'a wrapped blob that is not a string',
      (): { keyId: string; wrapped: string }[] => [
        { keyId: 'k1', wrapped: 7 as unknown as string },
      ],
    ],
  ])('refuses %s with a ValidationError and writes no object', async (_what, shape) => {
    const d = world();
    const puts = vi.spyOn(d.storage, 'putImmutable');
    const keystore = keystoreWith(shape);
    await expect(loadSegment(SEG, range(0, 4), { ...d, keystore })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(puts).not.toHaveBeenCalled();
    expect(await objectsIn(d.storage)).toBe(0);
  });
});

/** A store of the registry port that keeps its objects in a map, with the version fence a real store has. */
const mapStore = (): ObjectRegistryStore => {
  const objects = new Map<string, { bytes: Uint8Array; version: number }>();
  let next = 1;
  return {
    label: 'map',
    read: (key): Promise<ObjectRow | null> => {
      const found = objects.get(key);
      return Promise.resolve(
        found === undefined ? null : { bytes: found.bytes, version: String(found.version) },
      );
    },
    write: (key, body, expect) => {
      const found = objects.get(key);
      const ok =
        expect === 'absent' ? found === undefined : String(found?.version) === expect.version;
      if (!ok) return Promise.reject(new WriteConflictError(`fence: ${key}`));
      objects.set(key, { bytes: body, version: next++ });
      return Promise.resolve();
    },
    async *listKeys(prefix) {
      for (const key of objects.keys()) if (key.startsWith(prefix)) yield key;
    },
  };
};
const registry = () => new ObjectStoreRegistry(mapStore(), 'caps', () => 1_000);
const ref = { segment: 'caps' };

/** A governance object whose canonical JSON is exactly `bytes` long. */
const governanceOf = (bytes: number): { pad: string } => ({
  pad: 'x'.repeat(bytes - '{"pad":""}'.length),
});

/** A ledger of `n` entries in generation order. */
const ledgerOf = (n: number, encrypted = false) =>
  Array.from({ length: n }, (_, i) => ({
    generation: i + 1,
    footerCrc: i + 1,
    ...(encrypted ? { writeId: 'cd'.repeat(16) } : {}),
  }));

describe('a registry write refuses what a row cannot hold', () => {
  it('accepts a governance object of exactly 64 KiB and refuses one byte more', async () => {
    const reg = registry();
    await reg.create(ref, { currentGen: null, retention: governanceOf(64 * 1024) });
    await expect(
      registry().create(ref, { currentGen: null, retention: governanceOf(64 * 1024 + 1) }),
    ).rejects.toThrow(/exceeds cap 65536B/);
    await expect(
      registry().create(ref, { currentGen: null, retention: governanceOf(64 * 1024 + 1) }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      registry().create(ref, { currentGen: null, residency: governanceOf(64 * 1024 + 1) }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('accepts a ledger of the most entries a writer writes and refuses one more', async () => {
    await registry().create(ref, {
      currentGen: MAX_KNOWN_GENERATIONS,
      knownGens: ledgerOf(MAX_KNOWN_GENERATIONS),
    });
    const over = registry().create(ref, {
      currentGen: MAX_KNOWN_GENERATIONS + 1,
      knownGens: ledgerOf(MAX_KNOWN_GENERATIONS + 1),
    });
    await expect(over).rejects.toBeInstanceOf(ValidationError);
    await expect(over).rejects.toThrow(/knownGens/);
  });

  it('holds the largest row every limit allows under the row cap', async () => {
    const store = mapStore();
    const reg = new ObjectStoreRegistry(store, 'caps', () => 1_000);
    await reg.create(ref, {
      currentGen: MAX_KNOWN_GENERATIONS,
      knownGens: ledgerOf(MAX_KNOWN_GENERATIONS, true),
      retention: governanceOf(64 * 1024),
      residency: governanceOf(64 * 1024),
      keyId: 'k',
      wrappedDeks: Array.from({ length: MAX_WRAPPED_DEKS }, (_, i) => ({
        keyId: `k${i}`,
        wrapped: 'A'.repeat(MAX_WRAPPED_DEK_BYTES),
      })),
    });
    let size = 0;
    for await (const k of store.listKeys('')) size = (await store.read(k))!.bytes.length;
    expect(size).toBeGreaterThan(64 * 1024 * 2);
    expect(size).toBeLessThan(MAX_ROW_BYTES);
  });
});

describe('a write refuses a payload or metadata over what a reader opens', () => {
  it('refuses a chunk payload one byte over the decode cap, and takes one at the cap', async () => {
    const writer = () => new CrbmWriter(new BufferSink(), { entropy: zeroEntropy, generation: 1 });
    await expect(
      writer().addChunk(0, new Uint8Array(DEFAULT_MAX_BITMAP_BYTES + 1), 1),
    ).rejects.toBeInstanceOf(ValidationError);
    await writer().addChunk(0, new Uint8Array(DEFAULT_MAX_BITMAP_BYTES), 1);
  });

  it('refuses metadata over its cap in a load', async () => {
    const d = world();
    const metadata = { m: 'x'.repeat(MAX_METADATA_BYTES) };
    await expect(loadSegment(SEG, range(0, 4), d, { metadata })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await objectsIn(d.storage)).toBe(0);
  });
});
