import { CloudRoaring, MemoryStorage } from '@/index';
import { openGenerationReader } from '@/core/crbm-open';
import { craftPortable, type CraftedContainer } from '../helpers/portable-bytes';

/**
 * A segment whose count is above 2^31 and up to 2^32 reports exactly, on every path that sums or carries a cardinality:
 * the footer's total, the row's summary, `count`, and the three combine counts.
 *
 * A full chunk (all 65,536 ids of a key) is one run container of a few bytes, so a segment of 2^32 ids, the whole id
 * space, is a few hundred kilobytes loaded from a portable bitmap built here, and these tests hold the arithmetic
 * above 2^31 (where a 32-bit signed operation would turn negative) and at 2^32 (where an unsigned 32-bit one would wrap
 * to zero) without streaming billions of ids.
 */

const SPAN = 65_536;
const TWO_31 = 2 ** 31;
const TWO_32 = 2 ** 32;

/** A chunk that holds all of its 65,536 ids, as one run. */
const full = (key: number): CraftedContainer => ({ key, kind: 'run', runs: [[0, SPAN - 1]] });
/** A chunk that holds one id, at its base. */
const one = (key: number): CraftedContainer => ({ key, kind: 'array', values: [0] });

/** Full chunks `from` up to but not including `to`, then the lone-id chunks `lone`. */
function bitmapOf(from: number, to: number, lone: readonly number[] = []): Uint8Array {
  const containers: CraftedContainer[] = [];
  for (let key = from; key < to; key += 1) containers.push(full(key));
  for (const key of lone) containers.push(one(key));
  return craftPortable(containers);
}

/** What each segment holds: its ids, as the chunks it is built from, and its exact count. */
const SEGMENTS = {
  // Every id of the 32-bit space: 2^32.
  all: { bytes: () => bitmapOf(0, SPAN), count: TWO_32 },
  // The lower half of the space, exactly 2^31.
  half: { bytes: () => bitmapOf(0, SPAN / 2), count: TWO_31 },
  // One id more than 2^31.
  above: { bytes: () => bitmapOf(0, SPAN / 2, [SPAN / 2]), count: TWO_31 + 1 },
  // The upper three quarters: 3 x 2^30.
  upper: { bytes: () => bitmapOf(SPAN / 4, SPAN), count: 3 * 2 ** 30 },
  // One id less than 2^32.
  nearlyAll: { bytes: () => bitmapOf(0, SPAN - 1, [SPAN - 1]), count: TWO_32 - SPAN + 1 },
} as const;
type Name = keyof typeof SEGMENTS;

async function world() {
  const backend = new MemoryStorage();
  const store = new CloudRoaring({ storage: backend, cache: { genTtlMs: 0 } });
  for (const [name, s] of Object.entries(SEGMENTS)) {
    const written = await store.load({ segment: name }, { serialized: s.bytes() });
    expect(written.published).toBe(true);
  }
  return { backend, store, seg: (n: Name) => store.segment(n) };
}

describe('a count above 2^31 and up to 2^32 is exact', { timeout: 120_000 }, () => {
  it.each(Object.keys(SEGMENTS) as Name[])('count() of %s is its cardinality', async (name) => {
    const { seg } = await world();
    expect(await seg(name).count()).toBe(SEGMENTS[name].count);
  });

  it.each(Object.keys(SEGMENTS) as Name[])(
    'the footer total and the index sum of %s are its cardinality',
    async (name) => {
      const { backend } = await world();
      const reader = await openGenerationReader(
        backend.storage,
        { segment: name, generation: 0 },
        undefined,
      );
      expect(reader.count()).toBe(SEGMENTS[name].count);
      let sum = 0;
      for (const n of reader.cardinalities().values()) sum += n;
      expect(sum).toBe(SEGMENTS[name].count);
    },
  );

  it('the row carries the cardinality, up to 2^32, and a cold count answers from it', async () => {
    const { backend, store } = await world();
    for (const [name, s] of Object.entries(SEGMENTS)) {
      const row = await backend.registry.get({ segment: name });
      expect(row?.summary && 'cardinality' in row.summary ? row.summary.cardinality : null).toBe(
        s.count,
      );
    }
    expect(await store.segment('all').count()).toBe(TWO_32);
  });

  it('intersectCount of two segments whose overlap is above 2^31 is exact', async () => {
    const { seg } = await world();
    // all ∩ upper = upper (3 x 2^30); all ∩ all = 2^32; all ∩ nearlyAll = nearlyAll; above ∩ half = 2^31.
    expect(await seg('all').intersectCount([seg('upper')])).toBe(3 * 2 ** 30);
    expect(await seg('upper').intersectCount([seg('all')])).toBe(3 * 2 ** 30);
    expect(await seg('all').intersectCount([seg('all')])).toBe(TWO_32);
    expect(await seg('all').intersectCount([seg('nearlyAll')])).toBe(SEGMENTS.nearlyAll.count);
    expect(await seg('above').intersectCount([seg('half')])).toBe(TWO_31);
    expect(await seg('above').intersectCount([seg('all')])).toBe(TWO_31 + 1);
  });

  it('intersectCount of three segments is exact above 2^31', async () => {
    const { seg } = await world();
    // all ∩ nearlyAll ∩ upper = upper minus the one id nearlyAll lacks in the last chunk.
    expect(await seg('all').intersectCount([seg('nearlyAll'), seg('upper')])).toBe(
      3 * 2 ** 30 - (SPAN - 1),
    );
    expect(await seg('all').intersectCount([seg('all'), seg('all')])).toBe(TWO_32);
  });

  it('unionCount is exact above 2^31 and at 2^32', async () => {
    const { seg } = await world();
    // half ∪ upper = the whole space; above ∪ upper = the whole space; half ∪ half = 2^31.
    expect(await seg('half').unionCount([seg('upper')])).toBe(TWO_32);
    expect(await seg('above').unionCount([seg('upper')])).toBe(TWO_32);
    expect(await seg('half').unionCount([seg('half')])).toBe(TWO_31);
    expect(await seg('upper').unionCount([seg('half')])).toBe(TWO_32);
  });

  it('andNotCount is exact above 2^31 and at 2^32', async () => {
    const { seg } = await world();
    // all \ half = the upper half (2^31); all \ upper = a quarter (2^30); upper \ half = the top half (2^31).
    expect(await seg('all').andNotCount([seg('half')])).toBe(TWO_31);
    expect(await seg('all').andNotCount([seg('upper')])).toBe(2 ** 30);
    expect(await seg('upper').andNotCount([seg('half')])).toBe(TWO_31);
    expect(await seg('all').andNotCount([seg('nearlyAll')])).toBe(SPAN - 1);
  });

  it('a load reports its cardinality, and a guard compares it with the one before, above 2^31', async () => {
    const backend = new MemoryStorage();
    const store = new CloudRoaring({ storage: backend, cache: { genTtlMs: 0 } });
    const first = await store.load({ segment: 'g' }, { serialized: SEGMENTS.above.bytes() });
    expect(first.cardinality).toBe(TWO_31 + 1);
    // 2^32 over 2^31 + 1 is just under a doubling: a growth bound of 2 admits it, one of 1.9 refuses it.
    const refused = await store.load(
      { segment: 'g' },
      { serialized: SEGMENTS.all.bytes() },
      { guard: { maxGrowth: 1.9 } },
    );
    expect(refused.published).toBe(false);
    expect(refused.cardinalityBefore).toBe(TWO_31 + 1);
    const admitted = await store.load(
      { segment: 'g' },
      { serialized: SEGMENTS.all.bytes() },
      { guard: { maxGrowth: 2 } },
    );
    expect(admitted.published).toBe(true);
    expect(admitted.cardinality).toBe(TWO_32);
    expect(admitted.cardinalityBefore).toBe(TWO_31 + 1);
  });
});
