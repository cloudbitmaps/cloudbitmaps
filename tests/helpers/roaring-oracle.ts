/**
 * The codecs the codec oracle suite (`roaring/codec-oracle.test.ts`) runs, and the native helpers that remain beside them.
 *
 * A codec under test (a {@link CodecInterface}) is held to the stored-byte rule (`format-rule.ts`, held to CRoaring's
 * recorded bytes by the golden files) and to a plain `Set` (`set-model.ts`). The seeded generators and comparison
 * helpers are in `corpus.ts`, the written rule and the naive reader in `format-rule.ts`.
 *
 * The native entry in {@link CODECS} and the `cr*` helpers below are what is left of the live comparison with CRoaring;
 * nothing in the suites calls the helpers any more, and they go with the `roaring` dependency.
 */
import { RoaringBitmap32, SerializationFormat } from 'roaring';
import type { CodecInterface } from '@cloudbitmaps/core';
import { roaringCodec } from '@/native-codec';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';

/** A codec the oracle suite holds to the rule and the model. */
export interface CodecUnderTest {
  readonly name: string;
  readonly codec: CodecInterface;
}

/**
 * Every codec the suite runs against: the native one and the TypeScript codec, each held to the rule and the model. A further codec is one more entry here.
 */
export const CODECS: readonly CodecUnderTest[] = [
  { name: 'native (CRoaring through roaring)', codec: roaringCodec },
  { name: 'TypeScript', codec: tsRoaringCodec },
];

// --- CRoaring, as the oracle --------------------------------------------------------------------------------------

/** A CRoaring bitmap of `values`, built as the native codec builds one (`new RoaringBitmap32(values)`). */
export function crOf(values: Iterable<number>): RoaringBitmap32 {
  return new RoaringBitmap32(values);
}

/** The portable bytes CRoaring stores for `values` after its canonical re-encoding: what `optimize()` then `serialize()` give. */
export function crStoredBytes(values: Iterable<number>): Uint8Array {
  const bitmap = crOf(values);
  bitmap.removeRunCompression();
  bitmap.runOptimize();
  return new Uint8Array(bitmap.serialize(SerializationFormat.portable));
}

/**
 * CRoaring's portable bytes for a bitmap it has not re-encoded, as another writer may leave a payload: `plain` from
 * ids; `runs` after a `runOptimize()` (an array stays an array at a tie); `ranges` built by `addRange` per maximal run,
 * so every container is a run even where an array is smaller or equal.
 */
export function crPlainBytes(
  values: readonly number[],
  how: 'plain' | 'runs' | 'ranges',
): Uint8Array {
  const bitmap = how === 'ranges' ? new RoaringBitmap32() : crOf(values);
  if (how === 'ranges') {
    for (let i = 0; i < values.length;) {
      let j = i;
      while (j + 1 < values.length && values[j + 1] === values[j]! + 1) j++;
      bitmap.addRange(values[i]!, values[j]! + 1);
      i = j + 1;
    }
  }
  if (how === 'runs') bitmap.runOptimize();
  return new Uint8Array(bitmap.serialize(SerializationFormat.portable));
}
