import { randomBytes } from 'node:crypto';
import { CloudRoaring, MemoryStorage } from '@/index';
import { openGenerationReader } from '@/core/crbm-open';
import type { ChunkRef, IRegistryDriver, IStorageDriver } from '@/core/ports';
import { brandAsBackend } from '@/core/ports';
import { InProcessKeystore } from '@/drivers/crypto';
import { collect } from '../helpers/loaded';
import { counting } from '../helpers/counting';
import { MemoryStorageChunkSource } from '../helpers/memory-chunk-source';
import { craftPortable, type CraftedContainer } from '../helpers/portable-bytes';

/**
 * A segment whose count is above 2^31 and up to 2^32 reports exactly, on every path that sums or carries a cardinality:
 * the footer's total, the row's summary, `count`, and the three combine counts.
 *
 * A full chunk (all 65,536 ids of a key) is one run container of a few bytes, so a segment of 2^32 ids, the whole id
 * space, is a few hundred kilobytes loaded from a portable bitmap built here, and these tests hold the arithmetic
 * above 2^31 (where a 32-bit signed operation would turn negative) and at 2^32 (where an unsigned 32-bit one would wrap
 * to zero) without streaming billions of ids.
 *
 * Every path that sums a count is held here, and each of them was checked by turning its sum into a 32-bit one (`| 0`, or
 * a limit of 2^31) one at a time, which one of these tests then fails: the writers' sums (the non-streaming and the
 * streaming one), the footer and index sums, the row summary sealed in the clear and encrypted, `count` and `stat`, the
 * three combine counts with and without a range, `everyNth`'s ranks, the `*Into` verbs and a dry run of `materializeMany`,
 * the load guard, an erasure's rewrite and its verification, a rollback and a consistency check onto a generation above
 * 2^31, and `count` through a source that has no summary.
 *
 * The export's totals (`export/index.ts`) sum the same counts into plain numbers and are exact by inspection, but a test
 * would have to stream billions of ids out, so none is here.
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
  return { backend, store, seg: (n: string) => store.segment(n) };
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

/** An encrypted store over a backend, and a second, cold one over the same backend and keys that counts what it sends. */
async function encryptedWorld() {
  const keystore = new InProcessKeystore({ keys: { k1: randomBytes(32) }, activeKeyId: 'k1' });
  const backend = new MemoryStorage();
  const writer = new CloudRoaring({
    storage: backend,
    encryption: { keystore },
    cache: { genTtlMs: 0 },
  });
  for (const name of ['all', 'above'] as const) {
    const written = await writer.load({ segment: name }, { serialized: SEGMENTS[name].bytes() });
    expect(written.published).toBe(true);
  }
  const storageCalls: Record<string, number> = {};
  const storage = counting<IStorageDriver>(backend.storage, storageCalls);
  const cold = () =>
    new CloudRoaring({
      storage: brandAsBackend({ storage, registry: backend.registry as IRegistryDriver }),
      encryption: { keystore },
      cache: { genTtlMs: 0 },
    });
  return { backend, writer, cold, storageCalls };
}

describe('an encrypted segment above 2^31', { timeout: 120_000 }, () => {
  it('seals its cardinality in the row, and a cold count and stat answer from it without reading the object', async () => {
    const { backend, cold, storageCalls } = await encryptedWorld();
    for (const name of ['all', 'above'] as const) {
      const row = await backend.registry.get({ segment: name });
      // Sealed: the clear figure is not in the row.
      expect(row?.summary && 'cardinality' in row.summary).toBe(false);
      for (const k of Object.keys(storageCalls)) delete storageCalls[k];
      const store = cold();
      expect(await store.segment(name).count()).toBe(SEGMENTS[name].count);
      const stat = await cold().segment(name).stat();
      expect(stat.cardinality).toBe(SEGMENTS[name].count);
      // Nothing read from the bucket (the driver's capability probe is not a read).
      const reads = { ...storageCalls };
      delete reads.capabilities;
      expect(reads, name).toEqual({});
    }
  });

  it('counts a combine of two encrypted segments exactly', async () => {
    const { cold } = await encryptedWorld();
    const store = cold();
    expect(await store.segment('all').intersectCount([store.segment('above')])).toBe(TWO_31 + 1);
    expect(await store.segment('all').unionCount([store.segment('above')])).toBe(TWO_32);
  });
});

describe('a result written above 2^31', { timeout: 120_000 }, () => {
  it('reports its cardinality and its destination counts it, for union, difference and intersection', async () => {
    const { seg } = await world();
    const cases: [string, () => Promise<{ cardinality: number }>, number][] = [
      ['u1', () => seg('half').unionInto(seg('u1'), [seg('upper')]), TWO_32],
      ['u2', () => seg('above').unionInto(seg('u2'), [seg('upper')]), TWO_32],
      ['d1', () => seg('all').andNotInto(seg('d1'), [seg('half')]), TWO_31],
      ['d2', () => seg('all').andNotInto(seg('d2'), [seg('nearlyAll')]), SPAN - 1],
      ['i1', () => seg('all').intersectInto(seg('i1'), [seg('upper')]), 3 * 2 ** 30],
      ['i2', () => seg('all').intersectInto(seg('i2'), [seg('all')]), TWO_32],
      ['i3', () => seg('above').intersectInto(seg('i3'), [seg('all')]), TWO_31 + 1],
    ];
    for (const [dest, run, want] of cases) {
      const result = await run();
      expect(result.cardinality, `${dest} result`).toBe(want);
      expect(await seg(dest).count(), `${dest} count`).toBe(want);
    }
  });

  it('judges a dry run of materializeMany over a full segment at 2^32', async () => {
    const { store, seg } = await world();
    const run = await store.materializeMany({
      operands: { all: seg('all'), half: seg('half') },
      outputs: [
        { dest: seg('m1'), expr: 'all' },
        { dest: seg('m2'), expr: { andNot: ['all', 'half'] } },
        { dest: seg('m3'), expr: { and: ['all', 'half'] } },
      ],
      keep: 1,
      // The plan's resident-bytes estimate for full chunks is about 1.2 GiB; the chunks themselves are runs of a few bytes.
      maxBufferedBytes: 4 * 2 ** 30,
      dryRun: true,
    });
    expect(run.outputs.map((o) => (o as { cardinality: number }).cardinality)).toEqual([
      TWO_32,
      TWO_31,
      TWO_31,
    ]);
  });
});

describe('a read window and ranks above 2^31', { timeout: 120_000 }, () => {
  it('everyNth over a pinned full segment places the ranks 2^31 and 2^32 exactly', async () => {
    const { seg } = await world();
    const pin = await seg('all').pin();
    expect(await collect(pin.everyNth(2 ** 31))).toEqual([2 ** 31 - 1, 2 ** 32 - 1]);
    // The ranks of a window: ids (after, through] counted from 1.
    expect(await collect(pin.everyNth(2 ** 31, { after: 1 }))).toEqual([2 ** 31 + 1]);
    expect(await collect(pin.everyNth(3 * 2 ** 30))).toEqual([3 * 2 ** 30 - 1]);
    expect(await pin.count()).toBe(TWO_32);
    const half = await seg('above').pin();
    expect(await collect(half.everyNth(2 ** 31))).toEqual([2 ** 31 - 1]);
    expect(await collect(half.everyNth(TWO_31 + 1))).toEqual([2 ** 31]);
  });

  it('counts a range-limited combine of segments above 2^31 exactly', async () => {
    const { seg } = await world();
    const last = TWO_32 - 1;
    // ids in (5, 2^32 - 1]: 2^32 - 6.
    expect(await seg('all').intersectCount([seg('all')], { after: 5, through: last })).toBe(
      TWO_32 - 6,
    );
    expect(await seg('all').intersectCount([seg('all')], { after: 5 })).toBe(TWO_32 - 6);
    expect(await seg('all').intersectCount([seg('all')], { through: last })).toBe(TWO_32);
    expect(await seg('all').intersectCount([seg('half')], { after: 5 })).toBe(TWO_31 - 6);
    expect(await seg('half').intersectCount([seg('all')], { after: 5, through: TWO_31 - 1 })).toBe(
      TWO_31 - 6,
    );
    expect(await seg('half').unionCount([seg('upper')], { after: 70_000 })).toBe(TWO_32 - 70_001);
    expect(await seg('half').unionCount([seg('upper')], { after: 70_000, through: last })).toBe(
      TWO_32 - 70_001,
    );
    // A window that cuts the last chunk, which both operands hold, so it is decoded and cut after 2^32 - 65,536 ids were summed.
    expect(await seg('all').intersectCount([seg('all')], { through: TWO_32 - 2 })).toBe(TWO_32 - 1);
    expect(await seg('all').intersectCount([seg('all')], { after: 5, through: TWO_32 - 2 })).toBe(
      TWO_32 - 7,
    );
    expect(await seg('all').unionCount([seg('half')], { through: TWO_32 - 2 })).toBe(TWO_32 - 1);
    expect(await seg('all').andNotCount([seg('half')], { after: 5 })).toBe(TWO_31);
    expect(await seg('all').andNotCount([seg('upper')], { after: 5 })).toBe(2 ** 30 - 6);
    expect(await seg('all').intersectCount([seg('all'), seg('above')], { after: 5 })).toBe(
      TWO_31 - 5,
    );
  });
});

/** A source with no summary and no per-chunk counts (the in-memory chunk source), holding all 65,536 full chunks. */
class FullChunks extends MemoryStorageChunkSource {
  constructor(private readonly withCardinalities: boolean) {
    super();
    const bytes = craftPortable([full(0)]);
    for (let chunkKey = 0; chunkKey < SPAN; chunkKey += 1) {
      this.seed({ segment: 'full', chunkKey } as ChunkRef, bytes);
    }
  }
  cardinalities = async (): Promise<ReadonlyMap<number, number> | null> =>
    this.withCardinalities ? new Map(Array.from({ length: SPAN }, (_, k) => [k, SPAN])) : null;
}

describe('count through a source with no summary', { timeout: 120_000 }, () => {
  it('sums the per-chunk counts a source reports, past 2^31', async () => {
    const store = new CloudRoaring({ storage: new FullChunks(true) });
    expect(await store.segment('full').count()).toBe(TWO_32);
  });

  it('sums the sizes of the chunks it reads when the source reports no counts, past 2^31', async () => {
    const store = new CloudRoaring({ storage: new FullChunks(false), budget: false });
    expect(await store.segment('full').count()).toBe(TWO_32);
  });
});

describe('an erasure, a rollback and a consistency check above 2^31', { timeout: 180_000 }, () => {
  it('erases an id from a full segment: the rewrite verifies, and the count is 2^32 - 1', async () => {
    const backend = new MemoryStorage();
    const store = new CloudRoaring({ storage: backend, cache: { genTtlMs: 0 } });
    await store.load({ segment: 'e' }, { serialized: SEGMENTS.all.bytes() });
    const report = await store.eraseSubject(70_000, { allNamespaces: true });
    expect(JSON.stringify(report)).toContain('"erased":true');
    expect(await store.segment('e').count()).toBe(TWO_32 - 1);
    expect(await store.segment('e').has(70_000)).toBe(false);
    expect(await store.segment('e').has(70_001)).toBe(true);
    expect((await store.segment('e').stat()).cardinality).toBe(TWO_32 - 1);
    // Erasing it again finds nothing to erase, and the count stays.
    await store.eraseSubject(70_000, { allNamespaces: true });
    expect(await store.segment('e').count()).toBe(TWO_32 - 1);
  });

  it('rolls back onto a generation above 2^31, which a consistency check then finds whole', async () => {
    const backend = new MemoryStorage();
    const store = new CloudRoaring({ storage: backend, cache: { genTtlMs: 0 } });
    const ref = { segment: 'rb' };
    await store.load(ref, { serialized: SEGMENTS.above.bytes() });
    await store.load(ref, { serialized: SEGMENTS.half.bytes() });
    expect(await store.segment('rb').count()).toBe(TWO_31);
    const rolled = await store.rollback(ref, 0);
    expect(rolled).toMatchObject({ generation: 0 });
    expect(await store.segment('rb').count()).toBe(TWO_31 + 1);
    expect((await store.segment('rb').stat()).cardinality).toBe(TWO_31 + 1);
    const report = await store.checkConsistency({ summaries: true, generations: true });
    expect(report).toMatchObject({ checked: 1, inconsistent: [], errored: [] });
    // And onto a full segment, the largest count.
    await store.load(ref, { serialized: SEGMENTS.all.bytes() });
    await store.load(ref, { serialized: SEGMENTS.half.bytes() });
    await store.rollback(ref, 2);
    expect(await store.segment('rb').count()).toBe(TWO_32);
    expect(await store.checkConsistency({ summaries: true, generations: true })).toMatchObject({
      checked: 1,
      inconsistent: [],
    });
  });
});
