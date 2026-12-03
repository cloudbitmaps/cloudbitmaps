import { describe, expect, it } from 'vitest';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';
import { describeDifference, firstDifference } from '../helpers/corpus';
import { naiveDecode, portableBytes } from '../helpers/format-rule';
import { idsOf, manifest, readGolden, sha256 } from '../helpers/roaring-goldens';

/**
 * The Roaring format specification's two sample files (`tests/golden/roaring/spec/`), written by the Java
 * implementation, which shares no code with CRoaring or with this repository. The specification's own words give the
 * set: the Java example adds every multiple of 1000 below 100,000, `3 * k` for each k from 100,000 to 199,999, and every
 * value from 700,000 to 799,999. Both files must decode, through the TypeScript reader and the naive one, to exactly
 * that set; each is also exactly what the written rule and the TypeScript codec write for that set (the plain form for the
 * file without runs, the optimized form for the one with).
 */
describe('the format specification sample files', () => {
  const want = idsOf(manifest.spec.recipe);

  it('holds both files, as recorded', () => {
    expect(manifest.spec.files.map((f) => f.file).sort()).toEqual([
      'spec/bitmapwithoutruns.bin',
      'spec/bitmapwithruns.bin',
    ]);
    for (const f of manifest.spec.files) expect(sha256(readGolden(f.file)), f.file).toBe(f.sha256);
  });

  it.each(manifest.spec.files.map((f) => [f.file, f] as const))(
    '%s decodes to the recipe',
    (_name, f) => {
      const bytes = readGolden(f.file);
      expect(f.count, `${f.file}: recorded count`).toBe(want.length);
      const viaCodec = tsRoaringCodec.safeDeserialize(bytes, 1 << 20, { whole: true }).toArray();
      expect(
        firstDifference(viaCodec, want),
        describeDifference(`${f.file}: TypeScript reader`, viaCodec, want),
      ).toBe(-1);
      const viaNaive = naiveDecode(bytes);
      expect(
        firstDifference(viaNaive, want),
        describeDifference(`${f.file}: naive reader`, viaNaive, want),
      ).toBe(-1);
    },
  );

  it('the file with runs is the optimized form the rule and the codec write', () => {
    const bytes = readGolden('spec/bitmapwithruns.bin');
    const ruled = portableBytes(want, 'optimized');
    expect(
      firstDifference(ruled, bytes),
      describeDifference('the rule against the Java file', ruled, bytes),
    ).toBe(-1);
    const bitmap = tsRoaringCodec.fromValues(want);
    bitmap.optimize?.();
    const written = bitmap.serialize();
    expect(
      firstDifference(written, bytes),
      describeDifference('the codec against the Java file', written, bytes),
    ).toBe(-1);
  });

  it('the file without runs is the plain form the rule and the codec write', () => {
    const bytes = readGolden('spec/bitmapwithoutruns.bin');
    const ruled = portableBytes(want, 'plain');
    expect(
      firstDifference(ruled, bytes),
      describeDifference('the rule against the Java file', ruled, bytes),
    ).toBe(-1);
    const written = tsRoaringCodec.fromValues(want).serialize();
    expect(
      firstDifference(written, bytes),
      describeDifference('the codec against the Java file', written, bytes),
    ).toBe(-1);
  });
});
