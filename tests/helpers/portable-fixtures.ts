/**
 * Valid portable-roaring input for tests that need some bitmap but do not test the codec: bytes written from the
 * format rule (`format-rule.ts`), and a stand-in for a bitmap class this repository does not own.
 *
 * A test of what a load accepts needs ids, bytes, or an object that serializes to them. It does not need a second
 * bitmap library to make them, so every such test builds its input here, from the written rule.
 */
import { modelOf } from './set-model';
import { chunksOf, naiveDecode, portableBytes } from './format-rule';
import { bitsetOf, craftPortable } from './portable-bytes';
import type { CraftedContainer } from './portable-bytes';

/** The container forms a fixture can be written in: the rule's three, and `mixed`. */
export type PortableForm = 'plain' | 'optimized' | 'ranges' | 'mixed';

/**
 * The portable bytes of ascending `ids` with every second chunk (the first, the third, ...) a run container and the
 * others an array or bitset: the shape a bitmap leaves after some of its containers were run-compressed and others
 * were not, which none of the rule's single forms writes.
 */
function mixedBytes(ids: readonly number[]): Uint8Array {
  const containers: CraftedContainer[] = chunksOf(ids).map(({ key, lows }, at) => {
    if (at % 2 === 0) {
      const runs: Array<[number, number]> = [];
      for (let i = 0; i < lows.length;) {
        let j = i;
        while (j + 1 < lows.length && lows[j + 1] === lows[j]! + 1) j++;
        runs.push([lows[i]!, j - i]);
        i = j + 1;
      }
      return { key, kind: 'run', runs };
    }
    return lows.length <= 4_096
      ? { key, kind: 'array', values: lows }
      : { key, kind: 'bitset', bits: bitsetOf(lows) };
  });
  return craftPortable(containers);
}

/** The portable bytes of the set `values` names (any order, repeats allowed), as a `Buffer` the way a serializer returns one. */
export function portableOf(values: Iterable<number>, form: PortableForm = 'plain'): Buffer {
  const ids = modelOf(values);
  const bytes = form === 'mixed' ? mixedBytes(ids) : portableBytes(ids, form);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A stand-in's refusal of any format but the one a load asks for: the portable one, spelled `'portable'`. */
export function requirePortable(format: unknown): void {
  if (format !== 'portable') {
    throw new Error(`a load asked a bitmap for the format ${String(format)}, not 'portable'`);
  }
}

/**
 * A bitmap class that is not this package's: an iterable of ids with a `serialize` method that writes the portable
 * bytes of what it holds, as a caller's bitmap from another library does. A load takes it as `{ bitmap }`, and a
 * counting method refuses it as a non-bitmap.
 */
export class ForeignBitmap implements Iterable<number> {
  private readonly ids: number[];
  private readonly form: PortableForm;

  /** `form` is the container form `serialize` writes: the rule's `plain`, `optimized` or `ranges` (`format-rule.ts`), or `mixed`. */
  constructor(values: Iterable<number> = [], form: PortableForm = 'plain') {
    this.ids = modelOf(values);
    this.form = form;
  }

  get size(): number {
    return this.ids.length;
  }

  add(id: number): this {
    const at = this.ids.findIndex((have) => have >= id);
    if (at === -1) this.ids.push(id);
    else if (this.ids[at] !== id) this.ids.splice(at, 0, id);
    return this;
  }

  remove(id: number): boolean {
    const at = this.ids.indexOf(id);
    if (at === -1) return false;
    this.ids.splice(at, 1);
    return true;
  }

  /**
   * The bytes `serialize` would write, counted without writing them, as a bitmap that can say its size does. Like the
   * library bitmap it stands for, it answers a format, and only `'portable'` is one a load may ask for.
   */
  getSerializationSizeInBytes(format?: unknown): number {
    requirePortable(format);
    return portableOf(this.ids, this.form).byteLength;
  }

  [Symbol.iterator](): Iterator<number> {
    return this.ids[Symbol.iterator]();
  }

  toArray(): number[] {
    return [...this.ids];
  }

  toUint32Array(): Uint32Array {
    return Uint32Array.from(this.ids);
  }

  serialize(format?: unknown): Buffer {
    requirePortable(format);
    return portableOf(this.ids, this.form);
  }
}

/**
 * A {@link ForeignBitmap} that serializes to exactly the bytes it is given, whatever container forms they hold: for a
 * test that needs a caller's bitmap whose containers are a particular mix (runs at the array ties, a bitset, an array)
 * and not one of the rule's forms. The ids it iterates are what the naive reader reads from those bytes.
 */
export class ForeignBytesBitmap extends ForeignBitmap {
  private readonly fixed: Uint8Array;

  constructor(bytes: Uint8Array) {
    super(naiveDecode(bytes));
    this.fixed = bytes;
  }

  override getSerializationSizeInBytes(format?: unknown): number {
    requirePortable(format);
    return this.fixed.byteLength;
  }

  override serialize(format?: unknown): Buffer {
    requirePortable(format);
    return Buffer.from(this.fixed);
  }
}
