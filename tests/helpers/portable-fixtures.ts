/**
 * Valid portable-roaring input for tests that need some bitmap but do not test the codec: bytes written from the
 * format rule (`format-rule.ts`), and a stand-in for a bitmap class this repository does not own.
 *
 * A test of what a load accepts needs ids, bytes, or an object that serializes to them. It does not need a second
 * bitmap library to make them, so every such test builds its input here, from the written rule.
 */
import { modelOf } from './set-model';
import { portableBytes } from './format-rule';

/** The portable bytes of the set `values` names (any order, repeats allowed), as a `Buffer` the way a serializer returns one. */
export function portableOf(
  values: Iterable<number>,
  form: 'plain' | 'optimized' | 'ranges' = 'plain',
): Buffer {
  const bytes = portableBytes(modelOf(values), form);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * A bitmap class that is not this package's: an iterable of ids with a `serialize` method that writes the portable
 * bytes of what it holds, as a caller's bitmap from another library does. A load takes it as `{ bitmap }`, and a
 * counting method refuses it as a non-bitmap.
 */
export class ForeignBitmap implements Iterable<number> {
  private readonly ids: number[];
  private readonly form: 'plain' | 'optimized' | 'ranges';

  /** `form` is the container form `serialize` writes: the rule's `plain`, `optimized` or `ranges` (`format-rule.ts`). */
  constructor(values: Iterable<number> = [], form: 'plain' | 'optimized' | 'ranges' = 'plain') {
    this.ids = modelOf(values);
    this.form = form;
  }

  get size(): number {
    return this.ids.length;
  }

  add(id: number): this {
    this.ids.push(id);
    this.ids.splice(0, this.ids.length, ...modelOf(this.ids));
    return this;
  }

  /** The bytes `serialize` would write, counted without writing them, as a bitmap that can say its size does. */
  getSerializationSizeInBytes(): number {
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

  serialize(): Buffer {
    return portableOf(this.ids, this.form);
  }
}
