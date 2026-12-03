import { describe, expect, it } from 'vitest';
import { IntegrityError } from '@cloudbitmaps/core';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';
import { describeDifference, firstDifference } from '../helpers/corpus';
import { naiveDecode, NaiveDecodeError } from '../helpers/format-rule';
import { idsOf, idsSha256, manifest, readGolden } from '../helpers/roaring-goldens';

/**
 * The golden reads (`tests/golden/roaring/reads/`): bytes judged by what the format requires of a reader handed exactly
 * one bitmap, with what CRoaring 4.5.0 did with the same bytes recorded beside the verdict.
 *
 * Both readers, the TypeScript codec's (`safeDeserialize` with `whole: true`) and the naive one (`helpers/format-rule.ts`),
 * must read each accepted case to its set, given as a recipe or, where none fits, a count and a SHA-256 of the ids, and
 * must refuse each rejected one: the TypeScript reader with `IntegrityError`, the naive one with `NaiveDecodeError`.
 * The expectation is `format`, never CRoaring's verdict, because CRoaring accepts shapes the format forbids (runs that
 * touch, an offset that points elsewhere, bytes after the bitmap); the golden keeps that verdict so the difference stays
 * visible. Every proper prefix of each listed bitmap must be refused too.
 *
 * Regenerate them with `node scripts/oracle/generate-goldens.cjs` (see `tests/golden/roaring/README.md`).
 */
const CAP = 1 << 24;
const reads = manifest.reads.map((c) => [c.name, c] as const);

function tsRead(bytes: Uint8Array): number[] | 'refused' {
  try {
    return tsRoaringCodec.safeDeserialize(bytes, CAP, { whole: true }).toArray();
  } catch (err) {
    expect(
      err,
      'the TypeScript reader refuses with IntegrityError and nothing else',
    ).toBeInstanceOf(IntegrityError);
    return 'refused';
  }
}

function naiveRead(bytes: Uint8Array): number[] | 'refused' {
  try {
    return naiveDecode(bytes);
  } catch (err) {
    expect(err, 'the naive reader refuses with NaiveDecodeError and nothing else').toBeInstanceOf(
      NaiveDecodeError,
    );
    return 'refused';
  }
}

describe('the golden reads', () => {
  it('holds accepted and rejected shapes, and records where CRoaring is lax', () => {
    expect(manifest.reads.filter((c) => c.format === 'accepted').length).toBeGreaterThanOrEqual(25);
    expect(manifest.reads.filter((c) => c.format === 'rejected').length).toBeGreaterThanOrEqual(25);
    const lax = manifest.reads.filter(
      (c) => c.format === 'rejected' && c.croaring.verdict === 'accepted',
    );
    expect(lax.length, 'shapes the format forbids that CRoaring accepts').toBeGreaterThan(0);
    for (const c of manifest.reads) {
      if (c.format === 'accepted') {
        expect(c.croaring.verdict, `${c.name}: CRoaring must accept what the format accepts`).toBe(
          'accepted',
        );
      }
    }
  });

  describe.each([
    ['the TypeScript reader', tsRead],
    ['the naive reader', naiveRead],
  ])('%s', (_who, read) => {
    it.each(reads)('%s', (_name, c) => {
      const bytes = readGolden(c.file);
      const got = read(bytes);
      if (c.format === 'rejected') {
        expect(got, `${c.name}: must be refused (${c.rule})`).toBe('refused');
        return;
      }
      expect(got, `${c.name}: must be read, not refused`).not.toBe('refused');
      const ids = got as number[];
      expect(ids.length, `${c.name}: count`).toBe(c.count);
      expect(idsSha256(ids), `${c.name}: SHA-256 of the ids`).toBe(c.idsSha256);
      if (c.expect !== undefined) {
        const want = idsOf(c.expect);
        expect(
          firstDifference(ids, want),
          describeDifference(`${c.name}: against its recipe`, ids, want),
        ).toBe(-1);
      }
    });

    it.each(manifest.prefixes.map((p) => [p.name, p] as const))('%s', (_name, p) => {
      const source = readGolden(manifest.reads.find((c) => c.id === p.source)!.file);
      const [first, last] = p.prefixLengths;
      expect(last, `${p.name}: the prefixes stop one byte short of the whole`).toBe(
        source.length - 1,
      );
      for (let length = first; length <= last; length++) {
        expect(
          read(source.slice(0, length)),
          `${p.name}: ${length} of ${source.length} bytes`,
        ).toBe('refused');
      }
    });
  });
});
