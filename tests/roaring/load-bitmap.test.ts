import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CloudRoaring, MemoryStorage, RoaringBitmap } from '@/index';
import type { CloudRoaringOptions, LoadInput, LoadResult, PortableBitmap } from '@/index';
import { bulkLoadCrbmGeneration } from '@/core/bulk-load';
import { openGenerationReader } from '@/core/crbm-open';
import { prepareLoadInput } from '@/core/load-input';
import type { DecodedLoadInput } from '@/core/load-input';
import { MemoryStorageDriver } from '@/drivers/memory';
import { InProcessKeystore } from '@/drivers/crypto';
import { TsBitmap, tsRoaringCodec } from '@/ts-roaring/bitmap';
import { storeCodec } from '../helpers/store-codec';
import { checkPortableLayout, containerPayloads, parsePortableLayout } from '@/portable/layout';
import { IntegrityError, ValidationError } from '@/core/errors';
import { CrbmReader } from '@/core/crbm/reader';
import { BufferReader } from '@/core/blob';
import { bitsetOf, craftPortable } from '../helpers/portable-bytes';
import { ForeignBitmap, ForeignBytesBitmap, portableOf } from '../helpers/portable-fixtures';
import type { CodecBitmap, CodecInterface } from '@/core/codec';
import { loadSegment } from '@/core/load';
import { MemoryRegistryDriver } from '@/drivers/memory';
import {
  GOLDEN_NONCE,
  counterEntropy,
  fixedEntropy,
  testEntropy,
  zeroEntropy,
} from '../helpers/entropy';

/**
 * A load from a bitmap writes the generation the same ids write, byte for byte.
 *
 * `tests/golden/v1.0-load.crbm` is the object `store.load()` wrote from the ids below on `main` before bitmap
 * inputs existed. Every input must reproduce it, which proves two things at once: the bitmap path writes what the
 * id path writes, and making `optimize()` canonical moved no id load's bytes. The golden's footer write identity is all
 * zero, which a store drawing zero entropy reproduces; `v1.0-load-write-identity.crbm` is the same object under a fixed
 * identity.
 */
const GOLDEN = new Uint8Array(
  readFileSync(fileURLToPath(new URL('../golden/v1.0-load.crbm', import.meta.url))),
);
const at = (chunk: number, low: number): number => chunk * 65_536 + low;
/** An array, a 4,097-value bitset, a run, two run/array ties, a full chunk, and the top of the id space. */
const IDS = [
  ...[1, 10, 100, 65_535].map((v) => at(0, v)),
  ...Array.from({ length: 4_097 }, (_, i) => at(1, 2 * i)),
  ...Array.from({ length: 1_000 }, (_, i) => at(2, i)),
  ...[5, 6, 7].map((v) => at(3, v)),
  ...[10, 11, 12, 20, 21].map((v) => at(4, v)),
  ...Array.from({ length: 65_536 }, (_, i) => at(7, i)),
  ...[65_534, 65_535].map((v) => at(65_535, v)),
];

/**
 * The same set as a caller's bitmap that was built from ranges, so its containers are runs, ties included: an array for
 * chunk 0, a bitset for chunk 1, and runs for the rest, as the bytes of a bitmap whose ranges were added to it.
 */
function fromRanges(): ForeignBytesBitmap {
  return new ForeignBytesBitmap(
    craftPortable([
      { key: 0, kind: 'array', values: [1, 10, 100, 65_535] },
      { key: 1, kind: 'bitset', bits: bitsetOf(Array.from({ length: 4_097 }, (_, i) => 2 * i)) },
      { key: 2, kind: 'run', runs: [[0, 999]] },
      { key: 3, kind: 'run', runs: [[5, 2]] },
      {
        key: 4,
        kind: 'run',
        runs: [
          [10, 2],
          [20, 1],
        ],
      },
      { key: 7, kind: 'run', runs: [[0, 65_535]] },
      { key: 65_535, kind: 'run', runs: [[65_534, 1]] },
    ]),
  );
}

/** How many containers of `bytes` are run containers. */
const runContainers = (bytes: Uint8Array): number =>
  parsePortableLayout(bytes).filter((c) => c.kind !== 0 && c.kind !== 1).length;

const SEG = { segment: 'golden' };

async function loadAndRead(
  input: LoadInput,
  options: Omit<CloudRoaringOptions, 'storage'> = {},
): Promise<{ result: LoadResult; bytes: Uint8Array; backend: MemoryStorage }> {
  const backend = new MemoryStorage();
  const store = new CloudRoaring({
    ...options,
    storage: backend,
    seams: { entropy: zeroEntropy, ...options.seams },
  });
  const result = await store.load(SEG, input);
  const tail = await backend.storage.getTail({ ...SEG, generation: result.generation }, 1 << 30);
  return { result, bytes: tail.bytes, backend };
}

const INPUTS: Array<[string, () => LoadInput]> = [
  ['ids', () => IDS],
  ['ids as a Uint32Array', () => Uint32Array.from(IDS)],
  ['{ bitmap } built from ids', () => ({ bitmap: new ForeignBitmap(IDS) })],
  ['{ bitmap } built from ranges', () => ({ bitmap: fromRanges() })],
  [
    '{ serialized } of a bitmap built from ranges',
    () => ({ serialized: fromRanges().serialize('portable') }),
  ],
  [
    '{ serialized } in the optimized form, the ties as arrays',
    () => ({ serialized: portableOf(IDS, 'optimized') }),
  ],
  ['a bare bitmap class passed as ids', () => fromRanges()],
];

describe('a load under a fixed write identity writes the identity golden', () => {
  it('v1.0-load-write-identity.crbm', async () => {
    const { bytes } = await loadAndRead(IDS, { seams: { entropy: fixedEntropy(GOLDEN_NONCE) } });
    const golden = readFileSync(
      fileURLToPath(new URL('../golden/v1.0-load-write-identity.crbm', import.meta.url)),
    );
    expect(Buffer.from(bytes).equals(golden)).toBe(true);
  });
});

describe('the golden load object, read back', () => {
  it('decodes with the library reader to exactly the ids docs/format.md lists, chunk by chunk', async () => {
    const reader = await CrbmReader.open(new BufferReader(GOLDEN));
    expect(reader.generation).toBe(0);
    expect(reader.chunkKeys()).toEqual([0, 1, 2, 3, 4, 7, 65_535]);
    expect(reader.count()).toBe(70_647);
    const decoded: number[] = [];
    for (const key of reader.chunkKeys()) {
      const bytes = (await reader.getChunk(key))!;
      for (const low of TsBitmap.safeDeserialize(bytes, 1 << 20).toArray()) {
        decoded.push(key * 65_536 + low);
      }
    }
    expect(decoded).toEqual(IDS);
    // The doc's own spot checks: payload sizes of the array, bitset and run chunks, and the two ties as arrays.
    const sizes = new Map<number, number>();
    for (const key of reader.chunkKeys()) sizes.set(key, (await reader.getChunk(key))!.length);
    expect([...sizes]).toEqual([
      [0, 24],
      [1, 8_208],
      [2, 15],
      [3, 22],
      [4, 26],
      [7, 15],
      [65_535, 20],
    ]);
  });
});

describe('every input reproduces the id load written on main, byte for byte', () => {
  it.each(INPUTS)('%s', async (_, input) => {
    const { result, bytes } = await loadAndRead(input());
    expect(Buffer.from(bytes).toString('hex')).toBe(Buffer.from(GOLDEN).toString('hex'));
    expect(result).toMatchObject({
      generation: 0,
      published: true,
      size: GOLDEN.length,
      chunkCount: 7,
      cardinality: IDS.length,
    });
  });

  it('the inputs carry run containers at the ties, which is what the golden is checking', () => {
    // Without this, the golden could pass for a bitmap path that never met a tie.
    expect(runContainers(fromRanges().serialize('portable'))).toBeGreaterThanOrEqual(4);
    // The run and the full chunk; the ties stay arrays.
    expect(runContainers(portableOf(IDS, 'optimized'))).toBe(2);
  });
});

describe('optimize() is canonical, and moves no chunk built from ids', () => {
  it.each([
    ['one value', [7]],
    ['the 3-in-1 tie', [5, 6, 7]],
    ['the 5-in-2 tie', [10, 11, 12, 20, 21]],
    ['4,096 values', Array.from({ length: 4_096 }, (_, i) => 3 * i)],
    ['4,097 values', Array.from({ length: 4_097 }, (_, i) => 3 * i)],
    ['a long run', Array.from({ length: 5_000 }, (_, i) => i + 100)],
    ['a full chunk', Array.from({ length: 65_536 }, (_, i) => i)],
  ])(
    "%s: a chunk built from ids, in two batches, writes the rule's canonical bytes after optimize()",
    (_, values) => {
      const half = values.length >> 1;
      const after = TsBitmap.fromValues(values.slice(0, half));
      after.addMany(values.slice(half));
      after.optimize();
      expect(Buffer.from(after.serialize()).equals(portableOf(values, 'optimized'))).toBe(true);
    },
  );

  it('at a tie, a run container is re-encoded as the array a load from ids writes, 7 bytes larger', () => {
    // The one place the bytes move: a chunk that reached the writer as a run at a tie, which only a rewrite of a
    // stored chunk (erasure) could hand it before bitmap inputs. Same set, other bytes. The two containers are
    // the same 6 bytes; the payload around them is not, because a one-container bitmap under the run cookie has
    // a 9-byte header and one under the plain cookie a 16-byte header.
    const old = craftPortable([{ key: 0, kind: 'run', runs: [[5, 2]] }]);
    const canonical = TsBitmap.safeDeserialize(old, 1 << 20);
    canonical.optimize();
    const now = canonical.serialize();
    expect(Buffer.from(now).equals(old)).toBe(false);
    expect(now.length).toBe(old.length + 7);
    expect(canonical.toArray()).toEqual([5, 6, 7]);
    expect(Buffer.from(now).equals(TsBitmap.fromValues([5, 6, 7]).serialize())).toBe(true);
  });
});

describe('encodeChunks(): each chunk exactly as fromValues → optimize → serialize gives it', () => {
  it('on the golden set built from ranges', () => {
    const bitmap = TsBitmap.safeDeserialize(fromRanges().serialize('portable'), 1 << 30);
    const chunks = [...bitmap.encodeChunks()];
    const byChunk = new Map<number, number[]>();
    for (const id of IDS) {
      const key = Math.floor(id / 65_536);
      const list = byChunk.get(key) ?? [];
      list.push(id % 65_536);
      byChunk.set(key, list);
    }
    expect(chunks.map((c) => c.chunkKey)).toEqual([...byChunk.keys()].sort((a, b) => a - b));
    for (const c of chunks) {
      const lows = byChunk.get(c.chunkKey)!;
      expect(c.cardinality).toBe(lows.length);
      expect(Buffer.from(c.payload).equals(portableOf(lows, 'optimized'))).toBe(true);
    }
  });

  it('the empty bitmap has no chunks', () => {
    expect([...TsBitmap.empty().encodeChunks()]).toEqual([]);
  });

  it('cuts lazily, one container per step, so a writer can yield between them', () => {
    const bitmap = TsBitmap.safeDeserialize(fromRanges().serialize('portable'), 1 << 30);
    const serialize = vi.spyOn(bitmap, 'serialize');
    const chunks = bitmap.encodeChunks();
    const iterator = chunks[Symbol.iterator]();
    // Asking for the iterator cuts nothing: it is a generator, and the bitmap is not serialized, whole or in part.
    expect(Object.prototype.toString.call(iterator)).toBe('[object Generator]');
    expect(serialize).not.toHaveBeenCalled();
    const first = iterator.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ chunkKey: 0, cardinality: 4 });
    // One container per step: the first step left the other containers to later ones.
    expect(iterator.next().value).toMatchObject({ chunkKey: 1 });
    expect(serialize).not.toHaveBeenCalled();
  });

  it('cuts lazily: bytes that end after the first of three containers yield it, then refuse the second', () => {
    // A cut that built every payload on its first step would refuse on that step instead.
    const whole = craftPortable([
      { key: 0, kind: 'array', values: [7] },
      { key: 1, kind: 'array', values: [8] },
      { key: 2, kind: 'array', values: [9] },
    ]);
    const firstBodyEnds = 8 + 3 * 4 + 3 * 4 + 2; // cookie and count, the two headers, one u16 value
    const iterator = containerPayloads(whole.subarray(0, firstBodyEnds));
    expect(iterator.next().value).toMatchObject({ chunkKey: 0, cardinality: 1 });
    expect(() => iterator.next()).toThrow(IntegrityError);
  });
});

describe('the cut re-checks every container it copies', () => {
  // The bytes it cuts are a bitmap's own serialization, of a bitmap decoded from bytes that passed the structural
  // check. A buffer another thread was still writing during the call can decode into a bitmap the check never saw,
  // whose own serialization is then inconsistent: each container must hold what its header says, or nothing is written.
  const good = { key: 0, kind: 'array', values: [1, 2] } as const;
  it.each([
    ['an array out of order', { key: 1, kind: 'array', values: [5, 4] } as const],
    ['an array with a duplicate', { key: 1, kind: 'array', values: [4, 4] } as const],
    [
      'a bitset whose header overstates its bits',
      {
        key: 1,
        kind: 'bitset',
        bits: bitsetOf(Array.from({ length: 5_000 }, (_, i) => 2 * i)),
        cardinality: 5_001,
      },
    ] as const,
    [
      'overlapping runs',
      {
        key: 1,
        kind: 'run',
        runs: [
          [0, 9],
          [5, 9],
        ],
      } as const,
    ],
    [
      'a run past the end of its container',
      { key: 1, kind: 'run', runs: [[65_530, 9]], cardinality: 6 } as const,
    ],
    [
      'runs that cover other than the header says',
      { key: 1, kind: 'run', runs: [[0, 9]], cardinality: 4 } as const,
    ],
    ['a key out of order', { key: 0, kind: 'array', values: [3] } as const],
  ])('%s → IntegrityError at that container, after the ones before it', (_, bad) => {
    const iterator = containerPayloads(craftPortable([good, bad as never]));
    expect(iterator.next().value).toMatchObject({ chunkKey: 0, cardinality: 2 });
    expect(() => iterator.next()).toThrow(IntegrityError);
  });

  it('a load whose decode saw bytes the check did not throws IntegrityError and publishes nothing', async () => {
    // The race, made deterministic: this codec checks the bytes it is given, then decodes a copy whose bitset has
    // had bits cleared, as a threadpool write landing between the check and the decode would leave it.
    const ids = Array.from({ length: 32_768 }, (_, i) => at(5, 2 * i));
    const serialized = portableOf(ids);
    const racing: CodecInterface = {
      ...tsRoaringCodec,
      safeDeserialize: (bytes, max, options) => {
        const decoded = tsRoaringCodec.safeDeserialize(bytes, max, options); // passes: the bytes as they were
        const changed = new Uint8Array(bytes);
        changed.fill(0, changed.length - 64); // 256 bits of the bitset's body gone, its header unchanged
        expect(() => checkPortableLayout(changed)).toThrow(IntegrityError);
        // The bitmap the load goes on with cuts its chunks from the changed bytes. Methods are bound to the target:
        // the class keeps its state in private fields a proxy cannot reach.
        return new Proxy(decoded, {
          get: (t, prop) => {
            if (prop === 'encodeChunks') return () => containerPayloads(changed);
            const v: unknown = Reflect.get(t, prop, t);
            return typeof v === 'function' ? (v as () => unknown).bind(t) : v;
          },
        }) as CodecBitmap;
      },
    };
    const storage = new MemoryStorageDriver();
    const registry = new MemoryRegistryDriver();
    const err = await loadSegment(
      SEG,
      { serialized },
      {
        storage,
        registry,
        codec: racing,
        entropy: testEntropy,
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrityError);
    expect(await registry.get(SEG)).toBeNull();
    const objects: number[] = [];
    for await (const k of storage.list(SEG)) objects.push(k.generation);
    expect(objects).toEqual([]);
  });
});

describe('an encrypted load from a bitmap stores what the id load stores, under fresh nonces', () => {
  it('same index and decrypted payloads; the ciphertexts differ', async () => {
    const keys = { k1: randomBytes(32) };
    const options = (): Omit<CloudRoaringOptions, 'storage'> => ({
      encryption: { keystore: new InProcessKeystore({ keys, activeKeyId: 'k1' }) },
    });
    const byIds = await loadAndRead(IDS, options());
    const byBitmap = await loadAndRead({ bitmap: fromRanges() }, options());
    const { sha256: a, ...restIds } = byIds.result;
    const { sha256: b, ...restBitmap } = byBitmap.result;
    expect(restBitmap).toEqual(restIds);
    expect(a).not.toBe(b);

    const payloads = async (w: typeof byIds): Promise<Map<number, string>> => {
      const row = await w.backend.registry.get(SEG);
      const aead = await new InProcessKeystore({ keys, activeKeyId: 'k1' }).openDek(
        row!.wrappedDeks!,
        SEG,
      );
      const crypto = { aead, ref: SEG, generation: 0 };
      const reader = await openGenerationReader(
        w.backend.storage,
        { ...SEG, generation: 0 },
        crypto,
      );
      const out = new Map<number, string>();
      for (const key of reader.chunkKeys()) {
        out.set(
          key,
          `${reader.cardinalities().get(key)}:${Buffer.from((await reader.getChunk(key))!).toString('hex')}`,
        );
      }
      return out;
    };
    expect(await payloads(byBitmap)).toEqual(await payloads(byIds));
  });
});

describe('the facade: { bitmap } is typed by shape, and a bare bitmap class takes the bitmap path', () => {
  it('a bitmap class from another library satisfies PortableBitmap (a type-level check)', () => {
    const bitmap: PortableBitmap = new ForeignBitmap([1]);
    const input: LoadInput = { bitmap };
    expect(input).toBeDefined();
  });

  it('a { bitmap } load asks the bitmap for exactly the portable format, in its size and in its bytes', async () => {
    const bitmap = fromRanges();
    const serialize = vi.spyOn(bitmap, 'serialize');
    const size = vi.spyOn(bitmap, 'getSerializationSizeInBytes');
    await loadAndRead({ bitmap });
    expect(serialize.mock.calls).toEqual([['portable']]);
    expect(size.mock.calls).toEqual([['portable']]);
    // the stand-in refuses any other format, so a load that asked for one would have failed above
    expect(() => bitmap.serialize('unsafe_frozen_portable')).toThrow(/not 'portable'/);
    expect(() => bitmap.getSerializationSizeInBytes()).toThrow(/not 'portable'/);
  });

  it('a bare bitmap class is serialized once and never iterated', async () => {
    const bitmap = fromRanges();
    const serialize = vi.spyOn(bitmap, 'serialize');
    const iterate = vi.spyOn(bitmap, Symbol.iterator);
    const { bytes } = await loadAndRead(bitmap);
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(iterate).not.toHaveBeenCalled();
    expect(Buffer.from(bytes).equals(Buffer.from(GOLDEN))).toBe(true);
  });

  it('a RoaringBitmap loads as a bitmap, never iterated', async () => {
    const view = RoaringBitmap.deserialize(portableOf(IDS));
    const iterate = vi.spyOn(view, Symbol.iterator);
    const { bytes } = await loadAndRead(view);
    expect(iterate).not.toHaveBeenCalled();
    expect(Buffer.from(bytes).equals(Buffer.from(GOLDEN))).toBe(true);
  });

  /** A look-alike class from "another copy" of a roaring library: iterable, and with `serialize('portable')`. */
  class Elsewhere {
    readonly serialized: number[] = [];
    readonly iterated: number[] = [];
    constructor(private readonly ids: number[]) {}
    serialize(format: string): Uint8Array {
      this.serialized.push(this.serialized.length);
      expect(format).toBe('portable');
      return portableOf(this.ids);
    }
    [Symbol.iterator](): Iterator<number> {
      this.iterated.push(0);
      return this.ids[Symbol.iterator]();
    }
  }

  it('a bitmap from another copy of roaring loads by its shape: serialized once, never iterated', async () => {
    const other = new Elsewhere(IDS);
    const { bytes } = await loadAndRead(other as unknown as LoadInput);
    expect(other.serialized).toHaveLength(1);
    expect(other.iterated).toHaveLength(0);
    expect(Buffer.from(bytes).equals(Buffer.from(GOLDEN))).toBe(true);
  });

  it('an iterable with its own serialize is serialized, not iterated', async () => {
    // Its serialize decides what loads, even where it disagrees with what it iterates.
    const other = new Elsewhere([7]);
    const { bytes } = await loadAndRead(other as unknown as LoadInput);
    const chunk = await loadAndRead([7]);
    expect(Buffer.from(bytes).equals(Buffer.from(chunk.bytes))).toBe(true);
    expect(other.iterated).toHaveLength(0);
  });

  it('sorted: true with a bitmap of another copy throws ValidationError, as it does for any bitmap', async () => {
    const store = new CloudRoaring({ storage: new MemoryStorage() });
    await expect(
      store.load(SEG, new Elsewhere(IDS) as unknown as LoadInput, { sorted: true }),
    ).rejects.toThrow(ValidationError);
    await expect(
      store.load(SEG, new ForeignBitmap(IDS) as unknown as LoadInput, { sorted: true }),
    ).rejects.toThrow(ValidationError);
  });

  describe('an iterable with a serialize method loads through serialize; nothing else changes', () => {
    const portable = (ids: number[]): Uint8Array => portableOf(ids);
    const chunk7 = async (): Promise<Buffer> => Buffer.from((await loadAndRead([7])).bytes);
    const refused = async (input: unknown): Promise<void> => {
      const store = new CloudRoaring({ storage: new MemoryStorage() });
      await expect(store.load(SEG, input as LoadInput)).rejects.toThrow(ValidationError);
    };

    it('a Uint8Array with its own serialize is still refused as a byte array', async () => {
      await refused(Object.assign(new Uint8Array([1, 2, 3]), { serialize: () => portable([7]) }));
    });

    it('a Buffer with its own serialize is still refused as a byte array', async () => {
      await refused(Object.assign(Buffer.from([1, 2, 3]), { serialize: () => portable([7]) }));
    });

    it('a Uint8ClampedArray with its own serialize is still refused as a byte array', async () => {
      await refused(
        Object.assign(new Uint8ClampedArray([1, 2, 3]), { serialize: () => portable([7]) }),
      );
    });

    it('another typed array with a serialize is a bitmap, as any iterable with serialize is', async () => {
      const ids = Object.assign(new Uint32Array([1, 2, 3]), { serialize: () => portable([7]) });
      const { bytes: out } = await loadAndRead(ids as unknown as LoadInput);
      expect(Buffer.from(out).equals(await chunk7())).toBe(true);
    });

    it('{ serialized, serialize } is still refused for its two keys', async () => {
      await refused({ serialized: portable([1, 2, 3]), serialize: () => portable([7]) });
    });

    it('{ bitmap, serialize } is still refused for its two keys', async () => {
      await refused({ bitmap: new ForeignBitmap([1]), serialize: () => portable([7]) });
    });

    it('an object that is not iterable and has only a serialize method is still refused', async () => {
      await refused({ serialize: () => portable([7]) });
    });

    it('sorted: true throws for an iterable with a serialize method and for an array with one', async () => {
      const store = new CloudRoaring({ storage: new MemoryStorage() });
      const array = Object.assign([1, 2, 3], { serialize: () => portable([7]) });
      await expect(
        store.load(SEG, array as unknown as LoadInput, { sorted: true }),
      ).rejects.toThrow(ValidationError);
    });

    it('an array with its own serialize is serialized, not iterated', async () => {
      const ids = Object.assign([1, 2, 3], { serialize: () => portable([7]) });
      const { bytes: out } = await loadAndRead(ids as unknown as LoadInput);
      expect(Buffer.from(out).equals(await chunk7())).toBe(true);
    });

    it('a look-alike whose serialize returns malformed bytes is a ValidationError, before any request', async () => {
      const lookAlike = {
        *[Symbol.iterator]() {
          yield 1;
        },
        serialize: () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      };
      await refused(lookAlike);
    });

    it('a serialize that throws fails the load with its own error', async () => {
      const boom = new Error('caller serialize failed');
      const store = new CloudRoaring({ storage: new MemoryStorage() });
      const input = {
        *[Symbol.iterator]() {
          yield 1;
        },
        serialize: () => {
          throw boom;
        },
      };
      await expect(store.load(SEG, input as unknown as LoadInput)).rejects.toBe(boom);
    });

    it.each([
      ['a string', () => 'abc'],
      ['an array', () => [1, 2, 3]],
      ['undefined', () => undefined],
    ])(
      'a serialize that returns %s is a ValidationError, before any request',
      async (_name, serialize) => {
        const store = new CloudRoaring({ storage: new MemoryStorage() });
        const input = {
          *[Symbol.iterator]() {
            yield 1;
          },
          serialize,
        };
        await expect(store.load(SEG, input as unknown as LoadInput)).rejects.toThrow(
          ValidationError,
        );
      },
    );
  });

  it('ids that are not objects with serialize still load as ids: arrays, typed arrays, sets, generators', async () => {
    const golden = Buffer.from(GOLDEN);
    for (const input of [
      IDS,
      Uint32Array.from(IDS),
      new Set(IDS),
      (function* () {
        yield* IDS;
      })(),
    ]) {
      const { bytes } = await loadAndRead(input as LoadInput);
      expect(Buffer.from(bytes).equals(golden)).toBe(true);
    }
  });
});

describe('run containers of every size, and the run cookie at 40,000 and 65,536 containers', () => {
  /** `runs` runs of three values in one chunk, one value apart: a run container up to 2,047 runs, a bitset past. */
  function chunkOfRuns(chunk: number, runs: number): number[] {
    return Array.from({ length: runs * 3 }, (_, i) => at(chunk, 4 * Math.floor(i / 3) + (i % 3)));
  }
  /** One id in each of `containers` chunks, and a run in chunk 0, so the bitmap carries the run cookie. */
  function manyContainers(containers: number): number[] {
    return [
      ...Array.from({ length: 490 }, (_, i) => at(0, 10 + i)),
      ...Array.from({ length: containers - 1 }, (_, i) => at(i + 1, i % 65_536)),
    ];
  }

  it.each<[string, () => number[], string]>([
    ['2 runs', () => chunkOfRuns(3, 2), 'run'],
    ['3 runs', () => chunkOfRuns(3, 3), 'run'],
    ['300 runs, a run count past one byte', () => chunkOfRuns(3, 300), 'run'],
    ['2,047 runs, the largest run container', () => chunkOfRuns(3, 2_047), 'run'],
    ['2,048 runs, where the bitset is smaller', () => chunkOfRuns(3, 2_048), 'bitset'],
    ['40,000 containers under the run cookie', () => manyContainers(40_000), 'run'],
    ['65,536 containers under the run cookie', () => manyContainers(65_536), 'run'],
  ])('%s: every input writes the id load', async (_, build, kind) => {
    const ids = build();
    const optimized = portableOf(ids, 'optimized');
    const kinds = parsePortableLayout(optimized).map((c) => c.kind);
    expect(kinds.includes(kind === 'run' ? 2 : 1)).toBe(true);
    const byIds = await loadAndRead(ids);
    for (const input of [
      { bitmap: new ForeignBytesBitmap(portableOf(ids, 'ranges')) },
      { serialized: portableOf(ids, 'ranges') },
      { serialized: optimized },
    ] as LoadInput[]) {
      const other = await loadAndRead(input);
      expect(other.result).toEqual(byIds.result);
      expect(Buffer.from(other.bytes).equals(Buffer.from(byIds.bytes))).toBe(true);
    }
  });
});

describe('store.load serializes a { bitmap } at the call, before anything is awaited', () => {
  it.each<[string, (b: ForeignBitmap) => LoadInput]>([
    ['{ bitmap }', (b) => ({ bitmap: b })],
    ['a bare bitmap class', (b) => b as unknown as LoadInput],
  ])('%s changed right after the call is loaded as it was', async (_, as) => {
    const backend = new MemoryStorage();
    const store = new CloudRoaring({ storage: backend, cache: { genTtlMs: 0 } });
    const bitmap = new ForeignBitmap([1, 2, 3]);
    const pending = store.load(SEG, as(bitmap)); // not awaited
    bitmap.add(4);
    bitmap.remove(1);
    expect(await pending).toMatchObject({ published: true, cardinality: 3 });
    const ids: number[] = [];
    for await (const id of store.segment(SEG.segment).iterate()) ids.push(id);
    expect(ids).toEqual([1, 2, 3]);
  });

  it.each<[string, (b: RoaringBitmap) => LoadInput]>([
    ['a bare RoaringBitmap', (b) => b],
    ['{ bitmap } of a RoaringBitmap', (b) => ({ bitmap: b })],
  ])('%s changed right after the call is loaded as it was', async (_, as) => {
    const store = new CloudRoaring({ storage: new MemoryStorage(), cache: { genTtlMs: 0 } });
    const bitmap = new RoaringBitmap([1, 2, 3]);
    const pending = store.load(SEG, as(bitmap)); // not awaited
    bitmap.add(4).remove(1);
    bitmap.clear();
    bitmap.add(9);
    expect(await pending).toMatchObject({ published: true, cardinality: 3 });
    const ids: number[] = [];
    for await (const id of store.segment(SEG.segment).iterate()) ids.push(id);
    expect(ids).toEqual([1, 2, 3]);
  });

  it('a load never changes the RoaringBitmap it reads', async () => {
    const store = new CloudRoaring({ storage: new MemoryStorage() });
    const bitmap = new RoaringBitmap([1, 2, 3, 70_000]);
    await store.load(SEG, bitmap);
    await store.load({ segment: 'other' }, { bitmap });
    expect(bitmap.toArray()).toEqual([1, 2, 3, 70_000]);
  });
});

describe('a bitmap load reports the fingerprint of the object it wrote', () => {
  it.each<[string, LoadInput]>([
    ['{ serialized }', { serialized: fromRanges().serialize('portable') }],
    ['{ bitmap }', { bitmap: fromRanges() }],
  ])('%s', async (_, input) => {
    // A refused load deletes its object only once the footer proves it its own, by this fingerprint.
    const storage = new MemoryStorageDriver();
    const key = { ...SEG, generation: 0 };
    const decoded = prepareLoadInput(input, storeCodec) as DecodedLoadInput;
    const written = await bulkLoadCrbmGeneration(storage, key, decoded, {
      codec: storeCodec,
      entropy: testEntropy,
    });
    const reader = await openGenerationReader(storage, key, undefined);
    expect(written.fingerprint).toBe(reader.fingerprint);
  });

  it('and a refused { serialized } load deletes that object', async () => {
    const backend = new MemoryStorage();
    const store = new CloudRoaring({ storage: backend });
    await store.load(SEG, [1, 2, 3, 4]);
    const refused = await store.load(
      SEG,
      { serialized: portableOf([1]) },
      { guard: { minCardinality: 2 } },
    );
    expect(refused).toMatchObject({ published: false, reason: 'min-cardinality', generation: 1 });
    const left: number[] = [];
    for await (const k of backend.storage.list(SEG)) left.push(k.generation);
    expect(left).toEqual([0]);
  });
});

describe('an erasure that leaves a tie writes what a load of the erased set writes', () => {
  it('the rewrite of a run chunk down to a tie stores the array, byte for byte as a fresh load', async () => {
    // {0,1,2,3,10,11} is two runs, stored as a run container; erasing 3 leaves {0,1,2,10,11}, five values in two
    // runs: a tie, which the canonical encoding stores as the array a load from ids writes.
    const erased = [0, 1, 2, 10, 11, at(7, 5), at(7, 6), at(7, 7)];
    const a = new MemoryStorage();
    const storeA = new CloudRoaring({ storage: a, seams: { entropy: counterEntropy() } });
    await storeA.load(SEG, [...erased, 3]);
    const res = await storeA.eraseSubject(3, { allNamespaces: true });
    expect(res.erasedFrom).toHaveLength(1);
    const b = new MemoryStorage();
    const storeB = new CloudRoaring({ storage: b, seams: { entropy: counterEntropy() } });
    await storeB.load(SEG, [99]);
    await storeB.load(SEG, erased);
    const rowA = await a.registry.get(SEG);
    const rowB = await b.registry.get(SEG);
    expect(rowA?.currentGen).toBe(rowB?.currentGen);
    const g = rowA!.currentGen!;
    const bytesA = (await a.storage.getTail({ ...SEG, generation: g }, 1 << 30)).bytes;
    const bytesB = (await b.storage.getTail({ ...SEG, generation: g }, 1 << 30)).bytes;
    expect(Buffer.from(bytesA).equals(Buffer.from(bytesB))).toBe(true);
  });
});
