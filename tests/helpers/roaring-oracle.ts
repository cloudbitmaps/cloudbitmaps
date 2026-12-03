/**
 * What the codec oracle suite (`roaring/codec-oracle.test.ts`) compares a codec against.
 *
 * THREE ANSWERS PER CASE. A codec under test (a {@link CodecInterface}) is held to
 *
 *   1. CRoaring, through the pinned `roaring` package: its decoded contents, its operation results, and the bytes it
 *      stores after `removeRunCompression()` and `runOptimize()` (what `optimize()` does today);
 *   2. {@link ruleBytes}: the stored bytes of one chunk written from the public rule alone (`docs/format.md`
 *      section 3), never from CRoaring's source;
 *   3. a plain `Set`, for what CRoaring itself should answer, so the oracle is checked as well as used.
 *
 * A codec that differs from CRoaring while CRoaring equals the rule is a codec bug. A CRoaring that differs from the
 * rule is an oracle that moved (a `roaring` upgrade): keep it pinned and do not follow it (`oracle-pin.test.ts`).
 *
 * Also here: the list of codecs under test, the biased set generators (a uniform random set almost never lands on a
 * container boundary or a run tie, so each generator picks a shape and a boundary first and then fills it), and the
 * comparison helpers that name the first difference instead of printing megabytes.
 */
import { RoaringBitmap32, SerializationFormat } from 'roaring';
import type { CodecInterface } from '@cloudbitmaps/core';
import { roaringCodec } from '@/native-codec';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';

/** A codec the oracle suite holds to CRoaring's answers. */
export interface CodecUnderTest {
  readonly name: string;
  readonly codec: CodecInterface;
}

/**
 * Every codec the suite runs against: the native one, which proves the oracle against itself and the rule, and the
 * TypeScript codec, which is held to both. A further codec is one more entry here.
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

// --- Moved ----------------------------------------------------------------------------------------------------------

// The written rule (`format-rule.ts`) and the seeded corpus and comparison helpers (`corpus.ts`) do not need CRoaring,
// so they live in their own modules; they are re-exported here so the oracle suites keep one import.
export { chunksOf, plainRuleBytes, ruleBytes } from './format-rule';
export {
  buildChunk,
  buildSet,
  chunkKey,
  chunkShape,
  describeDifference,
  firstDifference,
  oneChunk,
  prng,
  relatedTo,
  scrambled,
  setSpec,
  type ChunkShape,
  type ChunkSpec,
  type SetSpec,
} from './corpus';
