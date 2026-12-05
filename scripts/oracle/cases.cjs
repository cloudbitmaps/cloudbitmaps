'use strict';
/**
 * The cases the goldens are generated for: what to build, never what CRoaring answered. The generator runs each case
 * against CRoaring and records the answers; the tests rebuild the same inputs from the recipes in the manifest.
 */
const { createHash } = require('node:crypto');
const { buildRecipe } = require('./corpus.cjs');
const { craft, headerOnly } = require('./craft.cjs');

/** A digest of the ids a recipe builds, so two recipes for one set are told apart from two sets. */
const setDigest = (recipe) =>
  `set:${createHash('sha256')
    .update(Uint32Array.from(buildRecipe(recipe)))
    .digest('hex')}`;

const FOUR_GIB = 0xffffffff;
const range = (from, count) => ({ k: 'range', from, count });
const spaced = (count, step, from = 0) => ({ k: 'spaced', count, step, from });
const runs = (lengths, pitch, from = 0) => ({ k: 'runs', lengths, pitch, from });
const ids = (...list) => ({ k: 'ids', ids: list });
const union = (...parts) => ({ k: 'union', parts });
const shape = (s, key = 0) => ({ k: 'spec', spec: [{ key, shape: s }] });
const keyed = (key, count, from = 0) => range(key * 65_536 + from, count);

/** The cases whose bytes are stored: `[name, recipe]`, each written run-optimized and plain. */
function byteCases() {
  const cases = [['empty', ids()]];
  for (const v of [0, 1, 65_535, 65_536, 2 ** 31 - 1, 2 ** 31, 2 ** 31 + 65_535, FOUR_GIB]) {
    cases.push([`single ${v}`, ids(v)]);
  }
  for (const n of [2, 3, 4, 5, 6, 7]) cases.push([`${n} consecutive values`, range(1_000, n)]);
  for (const n of [2, 3, 4, 5, 6, 7]) cases.push([`${n} values, every other`, spaced(n, 2, 500)]);
  cases.push([
    'ids at and above 2^31',
    ids(2 ** 31, 2 ** 31 + 1, 2 ** 31 + 70_000, FOUR_GIB - 1, FOUR_GIB),
  ]);
  cases.push(['a run across the 2^31 boundary', range(2 ** 31 - 40, 80)]);
  cases.push(['last chunk, full', range(FOUR_GIB - 65_535, 65_536)]);
  for (const card of [4_093, 4_094, 4_095, 4_096, 4_097, 4_098, 4_099]) {
    cases.push([`${card} values, spread`, spaced(card, 15)]);
    cases.push([
      `${card} values, clustered`,
      { k: 'clustered', count: card, from: 200, every: 700 },
    ]);
  }
  cases.push(['4,096 values in one run', range(0, 4_096)]);
  cases.push(['4,097 values in one run', range(9, 4_097)]);
  cases.push(['65,535 values', range(0, 65_535)]);
  cases.push(['65,536 values: one full container', range(0, 65_536)]);
  cases.push(['full container missing its first value', range(1, 65_535)]);
  cases.push([
    'full container with a hole in the middle',
    union(range(0, 30_000), range(30_001, 35_535)),
  ]);
  for (const removed of [1, 8, 100, 1_000, 3_000, 30_000]) {
    cases.push([
      `full container minus ${removed} scattered values`,
      shape({ kind: 'holes', seed: removed, removed }),
    ]);
  }
  cases.push(['dense random', shape({ kind: 'dense', seed: 11, card: 40_000 })]);
  cases.push(['half the bits, alternating', spaced(32_768, 2)]);
  cases.push(['tie: 3 consecutive values', ids(1, 2, 3)]);
  cases.push(['tie: 5 values in two runs, 3 then 2', ids(10, 11, 12, 40, 41)]);
  cases.push(['tie: 5 values in two runs, 2 then 3', ids(10, 11, 40, 41, 42)]);
  for (const n of [1, 2, 3, 10, 100, 1_000, 2_000, 2_047]) {
    for (const delta of [-1, 0, 1, 2]) {
      // One run with a stated cardinality two above its own is the set of three values in one run, already listed.
      if (n === 1 && delta === 2) continue;
      cases.push([
        `${n} runs, cardinality 2 x runs ${delta < 0 ? 'minus 1' : `plus ${delta}`}`,
        shape({ kind: 'tie', seed: n * 7 + delta, runs: n, delta }),
      ]);
    }
  }
  for (const n of [2_040, 2_046, 2_047, 2_048, 2_049, 2_055, 2_056, 2_100]) {
    cases.push([
      `${n} runs, more than 4,096 values`,
      shape({ kind: 'band', seed: n, runs: Math.max(n, 2_040) }),
    ]);
    cases.push([`${n} runs of 4`, { k: 'runs', length: 4, times: n, pitch: 30, from: 0 }]);
  }
  for (const total of [4_094, 4_095, 4_096, 4_097, 4_098]) {
    for (const split of [
      [total],
      [1, total - 1],
      [total - 1, 1],
      [total / 2, total / 2],
      [3, 4, total - 7],
    ]) {
      const lengths = split.map(Math.floor);
      cases.push([`runs of ${lengths.join(' + ')}`, runs(lengths, 20_000)]);
    }
  }
  cases.push(['a run at the top of the container', range(65_000, 536)]);
  cases.push(['runs at both ends', union(range(0, 300), range(65_236, 300))]);
  cases.push(['two chunks', union(range(0, 5_000), range(65_536 + 9, 3))]);
  const eight = [
    { kind: 'sparse', seed: 1, card: 50 },
    { kind: 'boundary', seed: 2, card: 4_097 },
    { kind: 'dense', seed: 3, card: 30_000 },
    { kind: 'runs', seed: 4, runs: 500, maxLen: 20 },
    { kind: 'tie', seed: 5, runs: 300, delta: 1 },
    { kind: 'band', seed: 6, runs: 2_047 },
    { kind: 'holes', seed: 7, removed: 20 },
    { kind: 'cluster', seed: 8, centre: 1_000, width: 3_000, card: 2_500 },
  ];
  cases.push([
    'one chunk of each shape',
    { k: 'spec', spec: eight.map((s, key) => ({ key, shape: s })) },
  ]);
  cases.push([
    '2,000 chunks of a few values',
    { k: 'scatter', chunks: 2_000, stride: 32 * 65_536, offsets: [5, 6] },
  ]);
  cases.push(['chunks 0 and 65,535 only', ids(3, 4, 5, 65_535 * 65_536, 65_535 * 65_536 + 65_535)]);
  // Whole bitmaps that mix container kinds, and the header shapes the run cookie has: no offsets under four
  // containers, offsets from four, one flag byte up to eight containers and two from nine. A few consecutive values
  // are an array only up to three (or two, with two runs of them); `spaced` makes an array of any size.
  cases.push([
    'three containers: array, bitset, run',
    union(spaced(10, 3), spaced(5_000, 2, 65_536), keyed(2, 900, 40)),
  ]);
  cases.push([
    'three arrays, no run',
    union(spaced(10, 3), spaced(7, 5, 65_536 + 3), spaced(2, 5, 5 * 65_536 + 9)),
  ]);
  cases.push([
    'four containers, the run last',
    union(spaced(10, 3), spaced(4, 5, 65_536 + 20), spaced(6, 5, 3 * 65_536 + 9), keyed(9, 900, 5)),
  ]);
  cases.push([
    'four containers, the run first',
    union(
      range(40, 900),
      spaced(4, 5, 65_536 + 20),
      spaced(6, 5, 3 * 65_536 + 9),
      spaced(3, 5, 9 * 65_536 + 5),
    ),
  ]);
  cases.push([
    'five containers, a run in the middle',
    union(
      spaced(10, 3),
      spaced(4, 5, 65_536 + 20),
      keyed(3, 700, 9),
      keyed(9, 3, 5),
      spaced(5_001, 2, 11 * 65_536),
    ),
  ]);
  cases.push([
    'eight containers, all runs',
    union(...Array.from({ length: 8 }, (_, key) => keyed(key * 3, 100 + key, key))),
  ]);
  cases.push([
    'nine containers, the run in the ninth',
    union(...Array.from({ length: 8 }, (_, key) => keyed(key, 3, 7)), keyed(8, 1_000, 11)),
  ]);
  cases.push([
    'nine containers, runs in the first and ninth',
    union(
      keyed(0, 500, 3),
      ...Array.from({ length: 7 }, (_, k) => keyed(k + 1, 2, 7)),
      keyed(8, 1_000, 11),
    ),
  ]);
  cases.push([
    'seventeen containers, runs in the second and seventeenth',
    union(
      keyed(0, 3, 1),
      keyed(1, 600, 8),
      ...Array.from({ length: 14 }, (_, k) => keyed(k + 2, 2, 9)),
      keyed(16, 800, 3),
    ),
  ]);
  cases.push([
    'full containers at keys 0 and 65,535',
    union(range(0, 65_536), range(65_535 * 65_536, 65_536)),
  ]);
  cases.push([
    'a full container between two arrays',
    union(spaced(5, 9), keyed(1, 65_536, 0), spaced(5, 3, 2 * 65_536 + 3)),
  ]);
  cases.push([
    'ties in several chunks',
    union(
      range(1, 3),
      keyed(1, 3, 5),
      ids(2 * 65_536 + 10, 2 * 65_536 + 11, 2 * 65_536 + 40, 2 * 65_536 + 41, 2 * 65_536 + 42),
      keyed(3, 3, 0),
    ),
  ]);
  cases.push([
    'two chunks, 2,047 runs and 2,048 runs',
    union(
      shape({ kind: 'band', seed: 2_047, runs: 2_047 }),
      shape({ kind: 'band', seed: 2_048, runs: 2_048 }, 1),
    ),
  ]);
  // A split that rounds to one already listed is the same set under the same name, and a recipe that builds a set
  // already listed is the same case under another name: keep the first.
  const seen = new Set();
  return cases.filter(([name, recipe]) => {
    const key = setDigest(recipe);
    if (seen.has(name) || seen.has(key)) return false;
    seen.add(name);
    seen.add(key);
    return true;
  });
}

/** The 25 bytes the format specification's README lists for its worked example, in the order it lists them. */
const SPEC_WORKED_EXAMPLE = Uint8Array.from(
  ['3b 30 01 00', '02', '00 00 02 00', '02 00 63 00', '05 00 0a 00 e8 03', '01 00 00 00 63 00']
    .join(' ')
    .split(' ')
    .map((h) => parseInt(h, 16)),
);

/**
 * The cases for reading: each gives its bytes, the set a reader must decode (a recipe, or none to record a count and a
 * digest), and `format`, what the Roaring format specification and docs/format.md section 3 require of a reader handed
 * one whole bitmap: `accepted`, or `rejected` with the rule it breaks. CRoaring's verdict is recorded beside it. Where CRoaring accepts bytes the format
 * refuses, only `format` is the expectation.
 */
function readCases(ctx) {
  const array = (key, values) => ({ key, kind: 'array', values });
  const run = (key, rs, extra = {}) => ({ key, kind: 'run', runs: rs, ...extra });
  const out = [];
  const ok = (name, bytes, expect) => out.push({ name, bytes, expect, format: 'accepted' });
  const no = (name, bytes, rule) => out.push({ name, bytes, format: 'rejected', rule });

  ok('the empty bitmap', headerOnly(12_346, 0), ids());
  ok('valid: one array', craft([array(0, [3, 9])]), ids(3, 9));
  ok(
    'valid: runs 0-10 and 20-23',
    craft([
      run(0, [
        [0, 10],
        [20, 3],
      ]),
    ]),
    union(range(0, 11), range(20, 4)),
  );
  ok('valid: a full bitset', craft([{ key: 0, kind: 'bitset', all: true }]), range(0, 65_536));
  ok(
    'valid: two arrays, keys 0 and 7',
    craft([array(0, [1]), array(7, [2])]),
    ids(1, 7 * 65_536 + 2),
  );
  ok('valid: a run of one value, where an array is smaller', craft([run(0, [[5, 0]])]), ids(5));
  ok(
    'valid: a run of three, the tie a writer writes as an array',
    craft([run(0, [[1, 2]])]),
    range(1, 3),
  );
  ok('valid: a run to the top of the container', craft([run(0, [[65_535, 0]])]), ids(65_535));
  ok(
    'valid: one run over the whole container',
    craft([run(3, [[0, 65_535]])]),
    range(3 * 65_536, 65_536),
  );
  ok(
    'valid: an array of 4,096 values',
    craft([
      array(
        0,
        Array.from({ length: 4_096 }, (_, i) => i * 3),
      ),
    ]),
    spaced(4_096, 3),
  );
  ok(
    'valid: a bitset of 4,097 values',
    craft([{ key: 0, kind: 'bitset', values: Array.from({ length: 4_097 }, (_, i) => i * 2) }]),
    spaced(4_097, 2),
  );
  ok(
    'valid: a bitset of 5,000 values and an array, keys 4 and 9',
    craft([
      { key: 4, kind: 'bitset', values: Array.from({ length: 5_000 }, (_, i) => i * 2) },
      array(9, [1]),
    ]),
    union(spaced(5_000, 2, 4 * 65_536), ids(9 * 65_536 + 1)),
  );
  ok('valid: the highest key', craft([array(65_535, [65_535])]), ids(FOUR_GIB));
  const four = [array(0, [1, 2]), array(1, [3]), array(5, [4, 9]), array(9, [7])];
  const fourIds = ids(1, 2, 65_536 + 3, 5 * 65_536 + 4, 5 * 65_536 + 9, 9 * 65_536 + 7);
  ok(
    '12347 cookie, one array, no run flag',
    craft([array(0, [3, 9, 10])], { runCookie: true }),
    ids(3, 9, 10),
  );
  ok(
    '12347 cookie, four arrays, no run flag, with offsets',
    craft(four, { runCookie: true }),
    fourIds,
  );
  ok(
    '12347 cookie, five arrays, offsets',
    craft([...four, array(20, [1])], { runCookie: true }),
    union(fourIds, ids(20 * 65_536 + 1)),
  );
  const eight = Array.from({ length: 8 }, (_, i) => array(i, [i]));
  const eightIds = { k: 'ids', ids: Array.from({ length: 8 }, (_, i) => i * 65_536 + i) };
  ok('12347 cookie, eight arrays, one flag byte', craft(eight, { runCookie: true }), eightIds);
  ok(
    '12347 cookie, nine arrays, two flag bytes',
    craft([...eight, array(8, [8])], { runCookie: true }),
    union(eightIds, ids(8 * 65_536 + 8)),
  );
  ok(
    'valid: four containers, a run among them',
    craft([array(0, [1]), run(1, [[5, 20]]), array(2, [3]), { key: 3, kind: 'bitset', all: true }]),
    union(ids(1), range(65_536 + 5, 21), ids(2 * 65_536 + 3), range(3 * 65_536, 65_536)),
  );
  ok(
    'the format specification worked example',
    SPEC_WORKED_EXAMPLE,
    union(ids(5, 10, 1_000), range(131_072, 100)),
  );
  const viaApi = (name, list, how) => ok(name, ctx.apiBytes(list, how), { k: 'ids', ids: list });
  viaApi(
    'written by addRange: every container a run',
    [1, 2, 3, 10, 11, 12, 13, 20, 70_000, 70_001, 70_002],
    'ranges',
  );
  viaApi('written by addRange: a single value stays an array', [42], 'ranges');
  const viaRanges = (name, recipe) => ok(name, ctx.apiBytes(buildRecipe(recipe), 'ranges'), recipe);
  viaRanges(
    'written by addRange: a lone value, then runs, in one chunk',
    union(ids(100), range(200, 60), range(300, 10), range(65_536 + 7, 40)),
  );
  viaRanges('written by addRange: one run of all 65,536 values', range(0, 65_536));
  viaRanges(
    'written by addRange: a run long enough to be bitset-sized',
    union(range(1_000, 29_000), range(65_536 + 5, 6_000)),
  );
  viaRanges(
    'written by addRange: more than 2,048 runs in one container',
    runs(Array(3_000).fill(2), 4, 0),
  );
  viaApi('written plain, never run-optimized', [0, 1, 2, 3, 4, 100, 200, 65_536, 70_000], 'plain');

  // What the same library writes in its two other layouts: not the portable format, so a reader of portable bytes refuses them.
  const foreign = (name, list, format) =>
    no(name, ctx.foreignBytes(buildRecipe(list), format), 'the cookie must be 12346 or 12347');
  const sample = union(ids(3, 9, 70_000), range(131_072, 5_000), spaced(300, 7, 3 * 65_536));
  foreign('the library native layout (croaring), a few containers', sample, 'croaring');
  foreign(
    'the library frozen layout (unsafe_frozen_croaring), a few containers',
    sample,
    'unsafe_frozen_croaring',
  );
  foreign('the library native layout (croaring), one value', ids(42), 'croaring');
  foreign(
    'the library frozen layout (unsafe_frozen_croaring), one value',
    ids(42),
    'unsafe_frozen_croaring',
  );

  const hostile = (name, containers, rule, options) => no(name, craft(containers, options), rule);
  hostile('containers out of order', [array(1, [5]), array(0, [7])], 'container keys must ascend');
  hostile(
    'a container key listed twice',
    [array(0, [5]), array(0, [7])],
    'container keys must ascend',
  );
  hostile('array values out of order', [array(0, [9, 3])], 'array values must ascend');
  hostile('array values repeated', [array(0, [3, 3])], 'array values must ascend');
  hostile(
    'an array whose odd last value repeats the one before it',
    [array(0, [1, 2, 2])],
    'array values must ascend',
  );
  hostile(
    'array values out of order from one pair of values to the next',
    [array(0, [1, 5, 3, 7])],
    'array values must ascend',
  );
  hostile(
    'an array whose last value, an odd one out, is out of order',
    [array(0, [1, 2, 0])],
    'array values must ascend',
  );
  hostile(
    'runs out of order',
    [
      run(0, [
        [100, 1],
        [10, 1],
      ]),
    ],
    'runs must ascend',
  );
  hostile(
    'runs overlapping',
    [
      run(0, [
        [0, 10],
        [5, 3],
      ]),
    ],
    'runs must not overlap',
  );
  hostile(
    'overlapping runs of five',
    [
      run(0, [
        [10, 5],
        [12, 5],
      ]),
    ],
    'runs must not overlap',
  );
  hostile(
    'runs touching',
    [
      run(0, [
        [0, 3],
        [4, 3],
      ]),
    ],
    'runs must not touch',
  );
  hostile(
    'adjacent runs a writer would have merged',
    [
      run(0, [
        [10, 1],
        [12, 1],
      ]),
    ],
    'runs must not touch',
  );
  hostile(
    'a run past the end of its container',
    [run(0, [[65_530, 20]])],
    'a run must stay inside its container',
  );
  hostile(
    'a run past the end of its container, by 16',
    [run(0, [[0xfff0, 0x20]])],
    'a run must stay inside its container',
  );
  hostile(
    'a run that ends one value past the end',
    [run(0, [[0xffff, 1]])],
    'a run must stay inside its container',
  );
  hostile(
    'a run container with no runs',
    [run(0, [], { cardinality: 1 })],
    'a run container holds at least one run',
  );
  hostile(
    'a bitset whose cardinality is too low',
    [{ key: 0, kind: 'bitset', all: true, cardinality: 5_000 }],
    'a bitset must hold as many values as it states',
  );
  hostile(
    'a bitset whose cardinality is too low, 4,097',
    [{ key: 0, kind: 'bitset', all: true, cardinality: 4_097 }],
    'a bitset must hold as many values as it states',
  );
  hostile(
    'a bitset stating 4,097 that holds 4,096',
    [
      {
        key: 0,
        kind: 'bitset',
        values: Array.from({ length: 4_096 }, (_, i) => i * 2),
        cardinality: 4_097,
      },
    ],
    'a bitset must hold as many values as it states',
  );
  hostile(
    'a bitset of one value stating 5,000',
    [{ key: 0, kind: 'bitset', values: [0], cardinality: 5_000 }],
    'a bitset must hold as many values as it states',
  );
  hostile(
    'a run container whose cardinality is not what its runs cover',
    [run(0, [[0, 9]], { cardinality: 4 })],
    'a run container must state what its runs cover',
  );
  hostile(
    'a run container stating 500 for one value',
    [run(0, [[10, 0]], { cardinality: 500 })],
    'a run container must state what its runs cover',
  );
  hostile(
    'an offset that is not where its container starts',
    [array(0, [1]), array(1, [2])],
    'an offset must be where its container starts',
    { offsets: [24, 99] },
  );
  hostile(
    'offsets that both name the first container',
    [array(0, [1]), array(1, [2])],
    'an offset must be where its container starts',
    { offsets: [24, 24] },
  );
  hostile(
    'offsets far past the end',
    [array(0, [1]), array(1, [2])],
    'an offset must be where its container starts',
    { offsets: [1_000, 1_000] },
  );
  hostile(
    '12347 cookie, four arrays, offsets absent',
    four,
    'a run cookie over four or more containers has an offset header, so without one the header does not fit the bytes',
    { runCookie: true, offsets: false },
  );
  hostile(
    '12347 cookie, four arrays, a wrong offset',
    four,
    'an offset must be where its container starts',
    { runCookie: true, offsets: [32, 99, 36, 40] },
  );
  hostile(
    'a run flag set on an array whose bytes read as one run',
    [array(0, [1, 2]), array(1, [3]), array(5, [1, 10, 20]), array(9, [7])],
    'a run container must state what its runs cover',
    { runCookie: true, flags: [0b0000_0100] },
  );

  no(
    'zero bytes',
    new Uint8Array(0),
    'an empty bitmap is its 8-byte header (cookie 12346, count 0), not zero bytes',
  );

  const valid = craft([array(0, [1, 2, 3])]);
  for (const cookie of [0, 1, 12_345, 12_348, 0x303a_0000, 0xffff_ffff, 12_346 | 0x1_0000]) {
    const bytes = valid.slice();
    new DataView(bytes.buffer).setUint32(0, cookie >>> 0, true);
    no(`cookie ${cookie}`, bytes, 'the cookie must be 12346 or 12347');
  }
  for (const count of [65_537, 65_538, 0x7fff_ffff, 0xffff_ffff]) {
    no(
      `container count ${count}`,
      headerOnly(12_346, count, 64),
      'a bitmap holds at most 65,536 containers',
    );
  }
  no(
    'a cookie and a count of 2 and no containers',
    headerOnly(12_346, 2),
    'the header must fit the bytes',
  );
  no(
    'a run cookie and nothing else',
    Uint8Array.from([0x3b, 0x30, 0, 0]),
    'the header must fit the bytes',
  );

  const oneBitmap = craft([array(0, [5, 6])]);
  no(
    'one byte after a bitmap',
    new Uint8Array([...oneBitmap, 0]),
    'no bytes may follow the bitmap',
  );
  no(
    'two bitmaps back to back',
    new Uint8Array([...oneBitmap, ...craft([array(0, [9])])]),
    'no bytes may follow the bitmap',
  );
  no(
    'the empty bitmap and a byte after it',
    new Uint8Array([...headerOnly(12_346, 0), 7]),
    'no bytes may follow the bitmap',
  );
  return out;
}

/** Sources whose every proper prefix (one byte up to one short of the whole) a reader must refuse. */
function prefixCases() {
  const array = (key, values) => ({ key, kind: 'array', values });
  return [
    ['12346, two containers', craft([array(0, [1, 2]), array(3, [9])])],
    [
      '12347, four containers with a run',
      craft([
        array(0, [1, 2]),
        { key: 1, kind: 'run', runs: [[10, 5]] },
        array(2, [3]),
        array(3, [4]),
      ]),
    ],
    ['12347, one run', craft([{ key: 0, kind: 'run', runs: [[0, 9]] }])],
    [
      '12347, no run flag, four arrays',
      craft([array(0, [1, 2]), array(1, [3]), array(5, [4, 9]), array(9, [7])], {
        runCookie: true,
      }),
    ],
    [
      '12346, a bitset',
      craft([{ key: 2, kind: 'bitset', values: Array.from({ length: 4_100 }, (_, i) => i * 3) }]),
    ],
  ];
}

/** Operand pairs, one of each container kind laid over another so a combine finds work, and the edges. */
function opCases() {
  const plain = ([name, recipe]) => [name, recipe, 'plain'];
  const optimized = ([name, recipe]) => [name, recipe, 'optimized'];
  // `[name, recipe, form]`: `plain` operands are built from their ids; `optimized` ones are run-optimized first, so a
  // run container reaches the combine. A name starting `run:` must come out with a run container (the generator checks).
  const array = [
    ['array: every 7th from 5', spaced(300, 7, 5)],
    ['array: three consecutive', ids(1, 2, 3)],
    ['array: five and a stray', ids(100, 101, 102, 103, 104, 999)],
    ['array: 4,096 values', spaced(4_096, 3)],
  ].map(plain);
  const bitset = [
    ['bitset: every 11th from 3', spaced(5_000, 11, 3)],
    ['bitset: 4,097 consecutive', range(0, 4_097)],
    ['bitset: a long band', range(100, 60_000)],
  ].map(plain);
  const run = [
    ['run: 100-199 and 300-349', union(range(100, 100), range(300, 50))],
    ['run: 150-199', range(150, 50)],
    ['run: 199-299', range(199, 102)],
    ['run: 100-349', range(100, 250)],
    ['run: three then a run of five', union(ids(1, 2, 3), range(100, 5))],
    ['run: a full container', range(0, 65_536)],
    ['run: six runs of mixed length', runs([30, 1, 200, 2, 60, 700], 1_000, 10)],
  ].map(optimized);
  const pairs = [];
  const pick = (listA, listB, ia, ib) =>
    pairs.push([listA[ia % listA.length], listB[ib % listB.length]]);
  const kinds = [array, bitset, run];
  for (const a of kinds) {
    for (const b of kinds) {
      pick(a, b, 0, 0);
      pick(a, b, 1, 2);
      pick(a, b, 3, 4);
    }
  }
  pick(run, array, 5, 0);
  pick(run, bitset, 5, 0);
  pick(run, bitset, 6, 2);
  const named = (name, recipe, form = 'plain') => [name, recipe, form];
  pairs.push(
    [named('empty', ids()), array[0]],
    [array[0], named('empty', ids())],
    [named('single 0', ids(0)), named('single 2^32 - 1', ids(FOUR_GIB))],
    [
      named('last chunk, full', range(FOUR_GIB - 65_535, 65_536)),
      named('top 100 ids', range(FOUR_GIB - 99, 100)),
    ],
    [
      named('two chunks', union(range(0, 5_000), range(65_536 + 9, 3))),
      named('chunk 1 and chunk 2', union(range(65_536, 50), range(2 * 65_536, 50))),
    ],
    [
      named('2,000 chunks of a few values', {
        k: 'scatter',
        chunks: 2_000,
        stride: 32 * 65_536,
        offsets: [5, 6],
      }),
      named('1,000 chunks, one value shared', {
        k: 'scatter',
        chunks: 1_000,
        stride: 64 * 65_536,
        offsets: [6, 7],
      }),
    ],
    [
      named('one chunk of each shape', {
        k: 'spec',
        spec: [0, 1, 2, 3].map((key) => ({
          key,
          shape: { kind: 'runs', seed: key + 4, runs: 500, maxLen: 20 },
        })),
      }),
      named('four dense chunks', {
        k: 'spec',
        spec: [0, 1, 2, 3].map((key) => ({
          key,
          shape: { kind: 'dense', seed: key + 9, card: 30_000 },
        })),
      }),
    ],
    [
      named('tie runs', shape({ kind: 'tie', seed: 99, runs: 1_000, delta: 1 }), 'optimized'),
      named('band runs', shape({ kind: 'band', seed: 2_047, runs: 2_047 }), 'optimized'),
    ],
    [
      named('a set across the 2^31 boundary', range(2 ** 31 - 40, 80)),
      named('a set above 2^31', range(2 ** 31 - 10, 90)),
    ],
  );
  const key = ([[a], [b]]) => `${a} with ${b}`;
  return pairs.filter((pair, i) => pairs.findIndex((other) => key(other) === key(pair)) === i);
}

module.exports = { byteCases, readCases, prefixCases, opCases, SPEC_WORKED_EXAMPLE };
