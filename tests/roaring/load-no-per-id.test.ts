import { CloudRoaring, MemoryStorage } from '@/index';
import type { LoadInput } from '@/index';
import { loadSegment } from '@/core/load';
import type { CodecBitmap, CodecInterface } from '@/core/codec';
import { YIELD_EVERY } from '@/core/cooperative';
import { CrbmWriter } from '@/core/crbm/writer';
import { MemoryRegistryDriver, MemoryStorageDriver } from '@/drivers/memory';
import { SystemClock } from '@/system-clock';
import { TsBitmap, tsRoaringCodec } from '@/ts-roaring/bitmap';
import { testEntropy } from '../helpers/entropy';
import { ForeignBitmap, portableOf, requirePortable } from '../helpers/portable-fixtures';

/**
 * A load of a 12M-member bitmap runs no JavaScript per id: counted, not timed, so it holds on any machine.
 *
 * Every route by which an id could reach JavaScript is counted: each iterating and array-producing method of the
 * caller's own bitmap, the codec building a bitmap from values, and core's `splitId`, which the id path calls once per
 * id. The caller's bitmap is a stand-in that implements the duck-typed surface the loader reads (`serialize('portable')`
 * and, when it can say, `getSerializationSizeInBytes('portable')`), with every per-id method present and failing the
 * test if it is called. The routes of the TypeScript codec's bitmap (the class the store decodes into) are counted
 * too, so a per-id loop in the codec's decode or encode shows up. What a bitmap load does instead (serialize, the structural check, the decode, the header walk, the CRC32C of
 * the written bytes) is per container or per byte, and is not counted here.
 *
 * Limit: the control for the codec's bitmap moves its counters through direct calls, and the planted iterator walk
 * is what proves a per-id loop in a load would be seen. A per-id loop written in the module-level container helpers
 * of `ts-roaring/containers.ts` or `ts-roaring/iterator.ts`, which no method of the bitmap class calls, is not
 * counted.
 *
 * The fixture is the worst case for that per-byte work: 65,536 array containers, every chunk of the id space in
 * use, 184 ids in each.
 */
const splitIdCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('@/core/bit-route', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/core/bit-route')>();
  return {
    ...real,
    splitId: (id: number) => {
      splitIdCalls.n++;
      return real.splitId(id);
    },
  };
});

const PER_CHUNK = 184;
const SLOT = 356; // 184 slots of 356 values fit a chunk: 183 × 356 + 355 < 65,536
const MEMBERS = 65_536 * PER_CHUNK;

/**
 * The portable bytes of the sparse 12M-member bitmap: 65,536 array containers of 184 ids, written field by field (the
 * plain cookie, the keys and cardinalities, the offsets, the bodies), so no id is held beside them.
 */
function sparse12MBytes(): Uint8Array {
  const containers = 65_536;
  const header = 8 + 4 * containers + 4 * containers;
  const out = new Uint8Array(header + containers * PER_CHUNK * 2);
  const view = new DataView(out.buffer);
  view.setUint32(0, 12_346, true);
  view.setUint32(4, containers, true);
  let seed = 7;
  for (let chunk = 0; chunk < containers; chunk++) {
    view.setUint16(8 + 4 * chunk, chunk, true);
    view.setUint16(8 + 4 * chunk + 2, PER_CHUNK - 1, true);
    const at = header + chunk * PER_CHUNK * 2;
    view.setUint32(8 + 4 * containers + 4 * chunk, at, true);
    for (let slot = 0; slot < PER_CHUNK; slot++) {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      view.setUint16(at + 2 * slot, slot * SLOT + (seed % SLOT), true);
    }
  }
  return out;
}

/** The surface a caller's bitmap needs for a load to take it as `{ bitmap }`, and the per-id routes it must never be asked for. */
class StandIn {
  readonly size = MEMBERS;
  private readonly bytes = sparse12MBytes();
  serialize(format?: unknown): Uint8Array {
    requirePortable(format);
    return this.bytes;
  }
  getSerializationSizeInBytes(format?: unknown): number {
    requirePortable(format);
    return this.bytes.byteLength;
  }
  [Symbol.iterator](): Iterator<number> {
    throw new Error('a load iterated the bitmap');
  }
  iterator(): never {
    throw new Error('a load iterated the bitmap');
  }
  keys(): never {
    throw new Error('a load iterated the bitmap');
  }
  values(): never {
    throw new Error('a load iterated the bitmap');
  }
  entries(): never {
    throw new Error('a load iterated the bitmap');
  }
  forEach(): never {
    throw new Error('a load iterated the bitmap');
  }
  toArray(): never {
    throw new Error('a load listed the bitmap');
  }
  toUint32Array(): never {
    throw new Error('a load listed the bitmap');
  }
  toSet(): never {
    throw new Error('a load listed the bitmap');
  }
  rangeUint32Array(): never {
    throw new Error('a load listed the bitmap');
  }
  toJSON(): never {
    throw new Error('a load listed the bitmap');
  }
  add(): never {
    throw new Error('a load changed the bitmap');
  }
  addMany(): never {
    throw new Error('a load changed the bitmap');
  }
}

const PER_ID = [
  Symbol.iterator,
  'iterator',
  'keys',
  'values',
  'entries',
  'forEach',
  'toArray',
  'toUint32Array',
  'toSet',
  'rangeUint32Array',
  'toJSON',
  'add',
  'addMany',
] as const;

/** The routes by which a TypeScript-codec bitmap hands out or takes in ids one at a time or as an array. */
const TS_PER_ID = [Symbol.iterator, 'toArray', 'add', 'addMany', 'remove', 'removeMany'] as const;

/** Spy every per-id route; returns a function that reads the total calls made through them. */
function countPerIdCalls(): () => Record<string, number> {
  const proto = StandIn.prototype as unknown as Record<PropertyKey, () => unknown>;
  const spies = PER_ID.filter((m) => typeof proto[m] === 'function').map(
    (m) => [String(m), vi.spyOn(proto, m as never)] as const,
  );
  const tsSpies = TS_PER_ID.map(
    (m) =>
      [
        `ts.${String(m)}`,
        vi.spyOn(TsBitmap.prototype as unknown as Record<PropertyKey, () => unknown>, m as never),
      ] as const,
  );
  const tsFromValues = vi.spyOn(TsBitmap, 'fromValues');
  splitIdCalls.n = 0;
  return () => {
    const out: Record<string, number> = { splitId: splitIdCalls.n };
    out['ts.fromValues'] = tsFromValues.mock.calls.length;
    for (const [name, spy] of [...spies, ...tsSpies]) out[name] = spy.mock.calls.length;
    return out;
  };
}

const nonzero = (counts: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a 12M-member bitmap load runs no per-id JavaScript', () => {
  const bitmap = new StandIn();

  it.each<[string, () => LoadInput]>([
    ['{ bitmap }', () => ({ bitmap })],
    ['{ serialized }', () => ({ serialized: bitmap.serialize('portable') })],
    ['a bare bitmap class', () => bitmap as unknown as LoadInput],
  ])('%s', async (_, input) => {
    expect(bitmap.size).toBe(MEMBERS);
    const made = input(); // the caller's own serialize is outside the count, as it is outside the load
    const counts = countPerIdCalls();
    const store = new CloudRoaring({ storage: new MemoryStorage() });
    const result = await store.load({ segment: 'big' }, made);
    expect(result).toMatchObject({ published: true, cardinality: MEMBERS, chunkCount: 65_536 });
    expect(nonzero(counts())).toEqual({});
  });

  it('control: the counters see the TypeScript codec: a load from ids, a bitmap it must load through its ids', async () => {
    const counts = countPerIdCalls();
    const store = new CloudRoaring({ storage: new MemoryStorage() });
    await store.load({ segment: 'small' }, [1, 2, 3, 70_000]);
    expect(counts().splitId).toBe(4);

    // The counters see the codec's own routes when they are used directly.
    const own = tsRoaringCodec.fromValues([1, 2, 3]) as unknown as Iterable<number> & {
      toArray(): number[];
      addMany(v: number[]): void;
    };
    own.toArray();
    expect([...own]).toHaveLength(3);
    own.addMany([4]);
    expect(counts()['ts.toArray']).toBeGreaterThanOrEqual(1);
    expect(counts()['ts.addMany']).toBeGreaterThanOrEqual(1);
    expect(counts()['ts.fromValues']).toBeGreaterThanOrEqual(1);
    expect(counts()['ts.Symbol(Symbol.iterator)']).toBeGreaterThanOrEqual(1);

    // A codec without `encodeChunks` loads a bitmap through its ids: the path a missing seam would fall back to.
    const without: CodecInterface = {
      ...tsRoaringCodec,
      safeDeserialize: (bytes, max, options) => {
        const decoded = tsRoaringCodec.safeDeserialize(bytes, max, options);
        // Methods are bound to the target: the class keeps its state in private fields a proxy cannot reach.
        return new Proxy(decoded, {
          get: (t, prop) => {
            if (prop === 'encodeChunks') return undefined;
            const v: unknown = Reflect.get(t, prop, t);
            return typeof v === 'function' ? (v as () => unknown).bind(t) : v;
          },
        }) as CodecBitmap;
      },
    };
    const before = splitIdCalls.n;
    const deps = {
      storage: new MemoryStorageDriver(),
      registry: new MemoryRegistryDriver(),
      codec: without,
      entropy: testEntropy,
    };
    await loadSegment({ segment: 'fallback' }, { bitmap: new ForeignBitmap([1, 2, 3]) }, deps);
    expect(splitIdCalls.n - before).toBe(3);
  });
});

describe('a bitmap load still hands the event loop back', () => {
  it('the writer yields every 1,024 chunks, as it does for ids', async () => {
    class SpyClock extends SystemClock {
      yields = 0;
      override yieldNow(): Promise<void> {
        this.yields += 1;
        return super.yieldNow();
      }
    }
    const chunks = 40_000;
    const serialized = portableOf(
      Array.from({ length: chunks }, (_, i) => i * 65_536 + (i % 65_536)),
    );
    const clock = new SpyClock();
    const store = new CloudRoaring({ storage: new MemoryStorage(), seams: { clock } });
    await store.load({ segment: 'coop' }, { serialized });
    expect(clock.yields).toBeGreaterThanOrEqual(Math.floor(chunks / YIELD_EVERY));
  });

  it('between two yields there is one whole-bitmap step, or at most 1,024 containers cut and written', async () => {
    // Bounded in work rather than in milliseconds, so it holds on a busy machine: every event between two yields is
    // logged, and no slice may hold the decode and the re-encode together, either of them with the cut, or more
    // than YIELD_EVERY containers. The decode (the structural check and the decode) is one step that does not
    // yield, before the load's first request, by design.
    const log: string[] = [];
    class RecordingClock extends SystemClock {
      override yieldNow(): Promise<void> {
        log.push('yield');
        return super.yieldNow();
      }
    }
    const wrap = <T extends object>(target: T, name: keyof T & string, event: string): void => {
      const original = target[name] as unknown as (...a: unknown[]) => unknown;
      vi.spyOn(target, name as never).mockImplementation(function (this: unknown, ...a: unknown[]) {
        log.push(event);
        return original.apply(this, a);
      } as never);
    };
    wrap(TsBitmap, 'safeDeserialize', 'decode');
    wrap(TsBitmap.prototype, 'optimize', 'optimize');
    wrap(TsBitmap.prototype, 'serialize', 'serialize');
    wrap(CrbmWriter.prototype, 'addChunk', 'chunk');

    const chunks = 40_000;
    const serialized = portableOf(
      Array.from({ length: chunks }, (_, i) => i * 65_536 + (i % 65_536)),
    );
    const store = new CloudRoaring({
      storage: new MemoryStorage(),
      seams: { clock: new RecordingClock() },
    });
    log.length = 0;
    await store.load({ segment: 'slices' }, { serialized });

    const slices: string[][] = [[]];
    for (const event of log) {
      if (event === 'yield') slices.push([]);
      else slices[slices.length - 1]!.push(event);
    }
    expect(log.filter((e) => e === 'chunk')).toHaveLength(chunks);
    for (const slice of slices) {
      const has = (e: string): boolean => slice.includes(e);
      expect(has('decode') && (has('optimize') || has('serialize') || has('chunk'))).toBe(false);
      expect((has('optimize') || has('serialize')) && has('chunk')).toBe(false);
      expect(slice.filter((e) => e === 'chunk').length).toBeLessThanOrEqual(YIELD_EVERY);
    }
  });
});
