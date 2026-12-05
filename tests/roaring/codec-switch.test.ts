import { describe, expect, it } from 'vitest';
import type { CodecInterface } from '@cloudbitmaps/core';
import { CloudRoaring, MemoryStorage, RoaringBitmap } from '@/index';
import { flagshipCodec, setFlagshipCodec } from '@/roaring-codec';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';
import { portableOf } from '../helpers/portable-fixtures';

/** The bitmaps {@link otherCodec} made, so its `owns` claims exactly those and no other codec's. */
const madeByOther = new WeakSet<object>();

/**
 * A second codec for the switch tests: the TypeScript codec's building under another identity, so a bitmap it makes is
 * its own (`owns`) and not the TypeScript codec's, and the intersect order is the one a codec gets by default. It
 * refuses to decode, so a path that decodes through the switch fails where the public class must not use it.
 */
const otherCodec: CodecInterface = {
  empty: () => tsRoaringCodec.empty(),
  fromValues: (values) => {
    const made = tsRoaringCodec.fromValues(values);
    madeByOther.add(made as object);
    return made;
  },
  safeDeserialize: () => {
    throw new Error('the public class decoded through the switch');
  },
  owns: (bitmap) => madeByOther.has(bitmap as object),
};

/**
 * The store package's internal codec switch. Every suite runs on the TypeScript codec, the store's default; the first
 * test here fails when it is not the one in force, so no project passes on another by accident. A harness flips the
 * switch to another codec for the tests that compare two.
 */
describe('the store package codec switch', () => {
  it('has the TypeScript codec in force by default', () => {
    expect(flagshipCodec()).toBe(tsRoaringCodec);
  });

  it('builds the codec of a store and a load from the switch, and decodes bytes with the TypeScript codec whatever it holds', async () => {
    const store = new CloudRoaring({ storage: new MemoryStorage() });
    await store.load({ segment: 's' }, [1, 2, 70_000]);
    expect(await store.segment('s').count()).toBe(3);
    const decoded = RoaringBitmap.deserialize(portableOf([5, 9]));
    expect([...decoded]).toEqual([5, 9]);
    // a bitmap the codec made reads back through the codec that is in force
    expect(flagshipCodec().owns!(flagshipCodec().fromValues([1]))).toBe(true);
    expect(otherCodec.owns!(flagshipCodec().fromValues([1]))).toBe(false);
    expect(otherCodec.owns!(otherCodec.fromValues([1]))).toBe(true);
  });

  it('names which codec asks for the smallest-first intersect order: the TypeScript codec, not another by default', () => {
    expect(tsRoaringCodec.intersectSmallestFirst).toBe(true);
    expect(otherCodec.intersectSmallestFirst).not.toBe(true);
  });

  it('does not move the public class: RoaringBitmap.deserialize decodes in TypeScript when the switch holds another codec', () => {
    const was = setFlagshipCodec(otherCodec);
    try {
      expect(() => otherCodec.safeDeserialize(portableOf([5, 9]), 1 << 20)).toThrow(
        /through the switch/,
      );
      const decoded = RoaringBitmap.deserialize(portableOf([5, 9]));
      expect(flagshipCodec()).toBe(otherCodec);
      expect([...decoded]).toEqual([5, 9]);
      decoded.add(11);
      expect(decoded.toArray()).toEqual([5, 9, 11]);
    } finally {
      setFlagshipCodec(was);
    }
  });

  it('flips and restores', () => {
    const was = setFlagshipCodec(otherCodec === flagshipCodec() ? tsRoaringCodec : otherCodec);
    try {
      expect(flagshipCodec()).not.toBe(was);
    } finally {
      expect(setFlagshipCodec(was)).not.toBe(was);
    }
    expect(flagshipCodec()).toBe(was);
  });
});
