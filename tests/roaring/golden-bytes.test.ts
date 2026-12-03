import { describe, expect, it } from 'vitest';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';
import { portableBytes } from '../helpers/format-rule';
import { expectStored, idsOf, manifest } from '../helpers/roaring-goldens';

/**
 * The golden bytes: what CRoaring 4.5.0 wrote for each case (`tests/golden/roaring/bytes/`), held against the two
 * writers this repository has, with CRoaring itself not installed in the run.
 *
 * Each case is a recipe (how to build the set) and two answers: `optimized`, the bytes after `removeRunCompression()` and
 * `runOptimize()`, which is what the store keeps, and `plain`, the bytes of a bitmap built from ids and never
 * re-encoded, which is what the export path writes. A case above 16 KiB keeps its length and SHA-256 only.
 *
 *   - the written rule (`helpers/format-rule.ts`, from `docs/format.md` section 3 and the Roaring format specification)
 *     writes exactly those bytes, so the rule and CRoaring cannot drift apart unseen;
 *   - the TypeScript codec writes exactly those bytes: `serialize()` before `optimize()` is the plain form, and after it
 *     the optimized form.
 *
 * A failure names the case and the first differing byte. If CRoaring is the one that changed, the golden files are
 * stale and are regenerated with `node scripts/oracle/generate-goldens.cjs` (see `tests/golden/roaring/README.md`).
 */
const cases = manifest.bytes.map((c) => [c.name, c] as const);

describe('the golden bytes', () => {
  it('holds a spread of cases, each container kind and boundary among them', () => {
    expect(manifest.bytes.length).toBeGreaterThanOrEqual(140);
  });

  describe.each([
    ['optimized', 'optimized' as const],
    ['plain', 'plain' as const],
  ])('the written rule, %s form', (_label, form) => {
    it.each(cases)('%s', (_name, c) => {
      const ids = idsOf(c.recipe);
      expect(ids.length, `${c.name}: the recipe's count`).toBe(c.count);
      expectStored(`${c.name}: the rule's ${form} bytes`, portableBytes(ids, form), c[form]);
    });
  });

  describe('the TypeScript codec', () => {
    it.each(cases)('%s', (_name, c) => {
      const ids = idsOf(c.recipe);
      const bitmap = tsRoaringCodec.fromValues(ids);
      expectStored(`${c.name}: serialize before optimize`, bitmap.serialize(), c.plain);
      bitmap.optimize?.();
      expectStored(`${c.name}: serialize after optimize`, bitmap.serialize(), c.optimized);
      expect(bitmap.size, `${c.name}: size`).toBe(c.count);
    });
  });
});
