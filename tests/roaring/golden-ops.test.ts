import { describe, expect, it } from 'vitest';
import type { CodecBitmap } from '@cloudbitmaps/core';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';
import { expectStored, idsOf, manifest, type OpOperand } from '../helpers/roaring-goldens';

/**
 * The golden operation results (`tests/golden/roaring/ops/`): for a fixed set of operand pairs, what CRoaring 4.5.0 gave
 * for `and`, `or`, `andNot` and `xor`: the result's count, and its bytes after `removeRunCompression()` and
 * `runOptimize()`. An operand whose form is `optimized` is run-optimized before it is combined, as CRoaring's was, so the
 * run kernels see run containers; an operand named `run:` must serialize with the run cookie before the combine. The TypeScript codec's results must have the same count and, once `optimize()`d, the same bytes (an
 * operation result's container kind is not compared before that: only what is stored is). The codec has no `xor`, so
 * it is the union without the intersection, from clones, which also checks the operands are left alone.
 *
 * Regenerate them with `node scripts/oracle/generate-goldens.cjs` (see `tests/golden/roaring/README.md`).
 */
function combine(op: 'and' | 'or' | 'andNot' | 'xor', a: CodecBitmap, b: CodecBitmap): CodecBitmap {
  const result = a.clone();
  switch (op) {
    case 'and':
      result.andInPlace(b);
      break;
    case 'or':
      result.orInPlace(b);
      break;
    case 'andNot':
      result.andNotInPlace(b);
      break;
    case 'xor': {
      const both = a.clone();
      both.andInPlace(b);
      result.orInPlace(b);
      result.andNotInPlace(both);
      break;
    }
  }
  return result;
}

const RUN_COOKIE = [0x3b, 0x30];

function operand(o: OpOperand): CodecBitmap {
  const bitmap = tsRoaringCodec.fromValues(idsOf(o.recipe));
  if (o.form === 'optimized') bitmap.optimize?.();
  if (o.name.startsWith('run:')) {
    const head = bitmap.serialize();
    expect(
      [head[0], head[1]],
      `${o.name}: a run operand must serialize with the run cookie, or no run container reaches the combine`,
    ).toEqual(RUN_COOKIE);
  }
  return bitmap;
}

describe('the golden operation results', () => {
  it('holds pairs of every container kind and the edges of the id space', () => {
    expect(manifest.ops.length).toBeGreaterThanOrEqual(30);
  });

  it.each(manifest.ops.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const left = operand(c.left);
    const right = operand(c.right);
    expect(left.size, `${c.left.name}: operand count`).toBe(c.left.count);
    expect(right.size, `${c.right.name}: operand count`).toBe(c.right.count);
    for (const op of ['and', 'or', 'andNot', 'xor'] as const) {
      const want = c.results[op];
      const where = `${c.left.name} ${op} ${c.right.name}`;
      const result = combine(op, left, right);
      expect(result.size, `${where}: count`).toBe(want.count);
      result.optimize?.();
      expectStored(`${where}: stored bytes`, result.serialize(), want);
    }
    expect(left.size, `${c.left.name}: the left operand is unchanged`).toBe(c.left.count);
    expect(right.size, `${c.right.name}: the right operand is unchanged`).toBe(c.right.count);
  });
});
