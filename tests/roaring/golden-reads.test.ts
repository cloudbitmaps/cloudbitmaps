import { describe, expect, it } from 'vitest';
import { IntegrityError } from '@cloudbitmaps/core';
import { RoaringBitmap, ValidationError } from '@/index';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';
import { describeDifference, firstDifference } from '../helpers/corpus';
import { naiveDecode, NaiveDecodeError, portableBytes } from '../helpers/format-rule';
import { idsOf, idsSha256, manifest, readGolden } from '../helpers/roaring-goldens';

/**
 * The golden reads (`tests/golden/roaring/reads/`): bytes judged by what the Roaring format specification and
 * `docs/format.md` section 3 require of a reader handed one whole bitmap, with what CRoaring 4.5.0 did with the same bytes recorded beside the verdict.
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
/** Rejected shapes CRoaring 4.5.0 accepts, as recorded; it changes only when the cases or the pinned CRoaring do. */
const LAX_SHAPES = 31;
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

/**
 * What the naive reader says when it refuses a case for the rule the case names. A rejected case must be refused with
 * a message matching its rule's pattern, so a case that is refused for some other reason (a truncated body, a wrong
 * count) does not pass for the rule it claims to hold; a rule missing here fails.
 */
const REFUSED_BY: Record<string, RegExp> = {
  'the cookie must be 12346 or 12347': /^cookie \d+ is neither 12346 nor 12347$/,
  'a bitmap holds at most 65,536 containers': /^a bitmap holds at most 65,536 containers/,
  'the header must fit the bytes': /^the (header|run flags|container count) runs past the end/,
  'a run cookie over four or more containers has an offset header, so without one the header does not fit the bytes':
    /^the header runs past the end/,
  'container keys must ascend': /^container keys must strictly ascend$/,
  'an offset must be where its container starts':
    /^the offset of container \d+ is not where it starts/,
  'array values must ascend': /^array \d+ does not strictly ascend$/,
  'a bitset must hold as many values as it states': /^bitset \d+ states \d+ values and holds \d+$/,
  'a run container holds at least one run': /^run container \d+ holds no runs$/,
  'runs must ascend': /^runs of container \d+ overlap or are out of order$/,
  'runs must not overlap': /^runs of container \d+ overlap or are out of order$/,
  'runs must not touch': /^runs of container \d+ touch$/,
  'a run must stay inside its container': /^a run of container \d+ leaves its container$/,
  'a run container must state what its runs cover':
    /^run container \d+ states \d+ values and its runs cover \d+$/,
  'no bytes may follow the bitmap': /^\d+ bytes follow the bitmap$/,
  'an empty bitmap is its 8-byte header (cookie 12346, count 0), not zero bytes':
    /^the cookie runs past the end of the 0 bytes$/,
};

function naiveMessage(bytes: Uint8Array): string {
  try {
    naiveDecode(bytes);
  } catch (err) {
    return (err as Error).message;
  }
  return '';
}

describe('the golden reads', () => {
  it.each(manifest.reads.filter((c) => c.format === 'rejected').map((c) => [c.name, c] as const))(
    '%s: is refused for the rule it names',
    (_name, c) => {
      const pattern = REFUSED_BY[c.rule ?? ''];
      expect(
        pattern,
        `${c.name}: no message pattern is listed for the rule "${c.rule}"`,
      ).toBeDefined();
      expect(
        naiveMessage(readGolden(c.file)),
        `${c.name}: the naive reader must refuse it for "${c.rule}"`,
      ).toMatch(pattern!);
    },
  );

  it('holds accepted and rejected shapes, and records where CRoaring is lax', () => {
    expect(manifest.reads.filter((c) => c.format === 'accepted').length).toBeGreaterThanOrEqual(25);
    expect(manifest.reads.filter((c) => c.format === 'rejected').length).toBeGreaterThanOrEqual(25);
    const lax = manifest.reads.filter(
      (c) => c.format === 'rejected' && c.croaring.verdict === 'accepted',
    );
    expect(lax.length, 'shapes the format forbids that CRoaring accepts').toBe(LAX_SHAPES);
    for (const c of manifest.reads) {
      if (c.format === 'accepted') {
        expect(c.croaring.verdict, `${c.name}: CRoaring must accept what the format accepts`).toBe(
          'accepted',
        );
      }
    }
  });

  it('refuses zero bytes at the public door, where the codec reads them as the empty bitmap', () => {
    const zero = manifest.reads.find((c) => c.length === 0);
    expect(zero, 'the reads hold a zero-byte case').toBeDefined();
    expect(readGolden(zero!.file).length, 'zero bytes').toBe(0);
    expect(() => RoaringBitmap.deserialize(new Uint8Array(0))).toThrow(ValidationError);
    expect(() => RoaringBitmap.deserialize(new Uint8Array(0))).toThrow(
      /empty buffer is not a bitmap/,
    );
  });

  describe.each([
    ['the TypeScript reader', tsRead, true],
    ['the naive reader', naiveRead, false],
  ])('%s', (_who, read, readsZeroBytesAsEmpty) => {
    it.each(reads)('%s', (_name, c) => {
      const bytes = readGolden(c.file);
      const got = read(bytes);
      if (c.format === 'rejected' && bytes.length === 0 && readsZeroBytesAsEmpty) {
        // The codec's layout-level read, which a store load makes, takes zero bytes for "nothing stored"
        // (docs/format.md section 3); the naive reader and the public door refuse them.
        expect(got, `${c.name}: the codec reads zero bytes as the empty bitmap`).toEqual([]);
        return;
      }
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

describe('the rule form with every container a run', () => {
  const golden = (id: string): { bytes: Uint8Array; ids: number[] } => {
    const c = manifest.reads.find((read) => read.id === id);
    expect(c, `the reads hold ${id}`).toBeDefined();
    return { bytes: readGolden(c!.file), ids: idsOf(c!.expect!) };
  };

  it('writes, byte for byte, the payload a writer that adds each run as one range leaves', () => {
    const { bytes, ids } = golden('written-by-addrange-every-container-a-run');
    const rule = portableBytes(ids, 'ranges');
    expect(
      firstDifference(rule, bytes),
      describeDifference('the ranges form against the recorded payload', rule, bytes),
    ).toBe(-1);
    // Both containers are runs, so the cookie is the run cookie, with a flag bit for each.
    expect(new DataView(rule.buffer, rule.byteOffset).getUint16(0, true)).toBe(12_347);
    expect(naiveDecode(rule)).toEqual(ids);
    expect(tsRead(rule)).toEqual(ids);
  });

  it('differs from the canonical form where an array is no larger, and reads to the same set', () => {
    const { ids } = golden('written-by-addrange-every-container-a-run');
    const ranges = portableBytes(ids, 'ranges');
    const optimized = portableBytes(ids, 'optimized');
    expect(Buffer.from(ranges).equals(Buffer.from(optimized))).toBe(false);
    expect(naiveDecode(optimized)).toEqual(ids);
  });

  it('is not what a writer leaves for one lone value, which stays an array: the form writes a run of one, the same set', () => {
    const { bytes, ids } = golden('written-by-addrange-a-single-value-stays-an-array');
    const plain = portableBytes(ids, 'plain');
    expect(firstDifference(plain, bytes), 'a lone value is the plain form, an array').toBe(-1);
    const ranges = portableBytes(ids, 'ranges');
    expect(Buffer.from(ranges).equals(Buffer.from(bytes))).toBe(false);
    expect(naiveDecode(ranges)).toEqual(ids);
    expect(tsRead(ranges)).toEqual(ids);
  });
});

describe('the ranges form against the payloads a writer that adds each run as one range leaves', () => {
  const ADDRANGE = manifest.reads.filter((c) => c.id.startsWith('written-by-addrange-'));

  it('holds the shapes that decide the form: a lone value among runs, a full run, a long run, thousands of runs', () => {
    expect(ADDRANGE.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        'written-by-addrange-a-lone-value-then-runs-in-one-chunk',
        'written-by-addrange-one-run-of-all-65-536-values',
        'written-by-addrange-a-run-long-enough-to-be-bitset-sized',
        'written-by-addrange-more-than-2-048-runs-in-one-container',
      ]),
    );
  });

  it.each(
    ADDRANGE.filter(
      (c) =>
        c.id !== 'written-by-addrange-a-single-value-stays-an-array' &&
        !c.id.includes('lone-value') &&
        !c.id.includes('2-048-runs'),
    ).map((c) => [c.name, c] as const),
  )('%s: the rule writes the same bytes', (_name, c) => {
    const ids = idsOf(c.expect!);
    const rule = portableBytes(ids, 'ranges');
    const bytes = readGolden(c.file);
    expect(firstDifference(rule, bytes), describeDifference(c.name, rule, bytes)).toBe(-1);
    expect(naiveDecode(bytes)).toEqual(ids);
    expect(tsRead(bytes)).toEqual(ids);
  });

  it('a chunk that starts with a lone value stays an array in what a writer leaves, where the form writes runs: not the same bytes, the same set', () => {
    const c = manifest.reads.find((r) => r.id.includes('lone-value-then-runs'))!;
    const ids = idsOf(c.expect!);
    const bytes = readGolden(c.file);
    const rule = portableBytes(ids, 'ranges');
    expect(Buffer.from(rule).equals(Buffer.from(bytes))).toBe(false);
    expect(naiveDecode(rule)).toEqual(ids);
    expect(naiveDecode(bytes)).toEqual(ids);
    expect(tsRead(bytes)).toEqual(ids);
    expect(tsRead(rule)).toEqual(ids);
  });

  it('thousands of runs in one container are a bitset in what a writer leaves, where the form keeps the runs: both read to the same set', () => {
    const c = manifest.reads.find((r) => r.id.includes('2-048-runs'))!;
    const ids = idsOf(c.expect!);
    const bytes = readGolden(c.file);
    const rule = portableBytes(ids, 'ranges');
    expect(Buffer.from(rule).equals(Buffer.from(bytes))).toBe(false);
    expect(naiveDecode(rule)).toEqual(ids);
    expect(naiveDecode(bytes)).toEqual(ids);
    expect(tsRead(bytes)).toEqual(ids);
    expect(tsRead(rule)).toEqual(ids);
  });
});
