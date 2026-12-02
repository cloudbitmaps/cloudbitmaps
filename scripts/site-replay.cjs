#!/usr/bin/env node
/**
 * Holds the worked example on /architecture (`#hw-example`, the request-by-request stepper, and the record items that
 * replay the run behind it) to the benchmark it replays: `bench/scale-results.json`, the output of `bench/scale.cjs`.
 *
 * WHY THIS EXISTS
 *
 * The example's whole claim is that it replays a run that was actually measured. Its numbers are in its own markup —
 * the page is deliberately static, so it works with no JavaScript and from `file://` — and a number in markup
 * can drift from the benchmark while the page keeps saying "measured". So every figure the page states is either
 *   (a) read straight out of `bench/scale-results.json`, or
 *   (b) DERIVED from the construction in `bench/scale.cjs`, which is deterministic —
 *
 * and the two are cross-checked against each other first. If the benchmark's reported totals stop matching what
 * its construction implies, this fails rather than vouching for the page.
 *
 * THE CONSTRUCTION, from bench/scale.cjs::measureIntersect
 *
 *   Segment A: chunk keys [0, CHUNKS), DENSITY ids each.
 *   Segment B: for c in [0, CHUNKS), key = c < sharedChunks ? c : c + CHUNKS.
 *              So B is [0, sharedChunks) followed by [CHUNKS + sharedChunks, 2 * CHUNKS).
 *
 * Which gives, with no measurement needed:
 *   shared keys   = [0, sharedChunks)                      -> sharedChunks
 *   A-only keys   = [sharedChunks, CHUNKS)                  -> CHUNKS - sharedChunks
 *   B-only keys   = [CHUNKS + sharedChunks, 2 * CHUNKS)     -> CHUNKS - sharedChunks
 *   ids in common = sharedChunks * DENSITY   (B's shared prefix carries A's ids exactly)
 *
 * Usage: node scripts/site-replay.cjs [--check] — it only checks, and writes nothing; `--check` is accepted for
 * the `site:replay:check` script and CI, which pass it.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { removeAll } = require('../bench/lib/remove-all.cjs');
const { readTailBytes, tailsRead: tailsReadOf } = require('../bench/lib/tail-bytes.cjs');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'bench', 'scale-results.json');

function fail(msg) {
  console.error(`site-replay: ${msg}`);
  process.exit(1);
}

const raw = JSON.parse(fs.readFileSync(SOURCE, 'utf8'));
const m = raw.intersect;
if (!m) fail(`no \`intersect\` block in ${path.relative(ROOT, SOURCE)}`);

const need = [
  'chunksPerSegment',
  'idsPerSegment',
  'sharedChunks',
  'intersectMs',
  'resultCount',
  'fetchedChunks',
  'skippedChunks',
  'storageBytesRead',
];
for (const k of need) {
  if (typeof m[k] !== 'number') fail(`\`intersect.${k}\` missing or not a number`);
}

/**
 * The page also states figures that belong to the FORMAT rather than to this run — the size of the chunk key
 * space, and where an array container stops being smaller than a bitset. Those are read or derived here for
 * the same reason the benchmark numbers are: so nothing on the page is a figure with no stated origin.
 *
 * CHUNK_COUNT is parsed out of the source rather than restated, because a constant copied into a second file
 * is a constant that can disagree with the first.
 */
function formatConstants() {
  const src = fs.readFileSync(
    path.join(ROOT, 'packages', 'core', 'src', 'core', 'bit-route.ts'),
    'utf8',
  );
  const found = /export const CHUNK_COUNT = (0x[0-9a-f_]+|\d+)/i.exec(src);
  if (!found)
    fail('CHUNK_COUNT is no longer declared where this script looks for it (core/bit-route.ts)');
  const chunkCount = Number(found[1].replace(/_/g, ''));
  if (chunkCount !== 65536)
    fail(`CHUNK_COUNT is ${chunkCount}; the worked example's copy assumes a 16-bit split`);
  // A bitset container is one bit per possible remainder. An array is two bytes per id present. The two costs
  // cross where `ids * 2 === bitsetBytes` — arithmetic, not a claim about any codec's source.
  const bitsetBytes = chunkCount / 8;
  const arrayCrossoverIds = bitsetBytes / 2;
  return { chunkCount, bitsetBytes, arrayCrossoverIds };
}
const fc = formatConstants();

const chunks = m.chunksPerSegment;
const shared = m.sharedChunks;
// Not read from the file: the benchmark records ids-per-segment, and density follows from it. Deriving it
// rather than trusting a second recorded field means a change to either one is caught below.
const density = m.idsPerSegment / chunks;
if (!Number.isInteger(density))
  fail(`idsPerSegment / chunksPerSegment is not an integer (${density})`);

// ── the cross-checks. Each one compares a MEASURED total against what the construction implies. ───────────
const checks = [
  ['fetchedChunks', m.fetchedChunks, shared, 'only the aligned keys may be fetched'],
  [
    'skippedChunks',
    m.skippedChunks,
    2 * (chunks - shared),
    'every non-aligned key in either segment is skipped',
  ],
  ['resultCount', m.resultCount, shared * density, "B's shared prefix carries A's ids exactly"],
];
for (const [name, measured, derived, why] of checks) {
  if (measured !== derived) {
    fail(
      `${name}: benchmark reports ${measured}, construction implies ${derived} (${why}).\n` +
        `  The benchmark and this check disagree. Do not "fix" this by editing the expected value —\n` +
        `  one of the two is wrong, and the worked example must not claim to replay a run it cannot explain.`,
    );
  }
}

if (m.storageBytesRead % shared !== 0) {
  fail(`storageBytesRead (${m.storageBytesRead}) is not divisible by the ${shared} fetched chunks`);
}
const bytesPerChunk = m.storageBytesRead / shared;
// Each reader's first read, which the byte counter leaves out: parsed from the format source, not restated.
let TAIL_BYTES;
try {
  TAIL_BYTES = readTailBytes(ROOT);
} catch (e) {
  fail(e.message);
}
// The two objects' first reads: one tail each, or the whole object where it is smaller than a tail.
const tailsRead = tailsReadOf(TAIL_BYTES, m.objectBytes);

// ── key-space geometry, entirely derived ──────────────────────────────────────────────────────────────────
const axisKeys = 2 * chunks; // A occupies the low half, B's disjoint tail the high half

/**
 * The page is deliberately STATIC — every number is in architecture.html's markup, and the stepper's geometry is in
 * data attributes on its root. That is what lets the example read with no JavaScript, no network and from
 * `file://`. The cost is a second place a number can live, so the check covers it: if the page and the benchmark
 * disagree, the gate fails rather than the argument.
 *
 * Two parts of the page are held, found by what they are and not by position, and a part that cannot be found is a
 * failure rather than a pass over nothing:
 *   - the stepper: the `<section id="hw-example">`;
 *   - the replay record: the full record's items from "100 of 2,000 keys. The other 1,900 in each are never
 *     requested." through "What this does not prove".
 * The rest of the page (the film, the format's drawings, the errors and the costs) states figures that belong to other
 * gates, so this one reads neither side of them.
 */
const REPLAY_FIRST =
  '<summary>100 of 2,000 keys. The other 1,900 in each are never requested.</summary>';
const REPLAY_LAST = '<summary>What this does not prove</summary>';

function checkPage() {
  const PAGE = path.join(ROOT, 'site', 'architecture.html');
  let html;
  try {
    html = fs.readFileSync(PAGE, 'utf8');
  } catch {
    return [`${path.relative(ROOT, PAGE)} is missing`];
  }
  const problems = [];

  const sectionAt = html.indexOf('<section id="hw-example"');
  const sectionEnd = sectionAt === -1 ? -1 : html.indexOf('</section>', sectionAt);
  const recordAt = html.indexOf(REPLAY_FIRST);
  const lastAt = recordAt === -1 ? -1 : html.indexOf(REPLAY_LAST, recordAt);
  const recordEnd = lastAt === -1 ? -1 : html.indexOf('</details>', lastAt);
  if (sectionEnd === -1)
    problems.push('architecture.html has no <section id="hw-example"> (the stepper)');
  if (recordEnd === -1) {
    problems.push(
      `architecture.html has no replay record: the items from "${REPLAY_FIRST.replace(/<[^>]+>/g, '')}" ` +
        `through "${REPLAY_LAST.replace(/<[^>]+>/g, '')}"`,
    );
  }
  if (problems.length) return problems;
  const stepper = html.slice(sectionAt, sectionEnd);
  const record = html.slice(recordAt, recordEnd);
  const held = stepper + '\n' + record;

  // Rendered form, as a reader sees it — a page that says 403200 where the benchmark says 403,200 is still
  // consistent, but a page that says 41,208 where the benchmark says 100,000 is exactly what this catches.
  const grouped = (n) => n.toLocaleString('en-US');
  const mustAppear = [
    ['chunksPerSegment', grouped(chunks)],
    ['idsPerSegment', grouped(m.idsPerSegment)],
    ['skippedChunks', grouped(m.skippedChunks)],
    ['storageBytesRead', grouped(m.storageBytesRead)],
    ['resultCount', grouped(m.resultCount)],
    ['intersectMs', String(m.intersectMs)],
    ['bytesPerFetchedChunk', grouped(bytesPerChunk)],
    ['density', grouped(density)],
  ];
  for (const [name, text] of mustAppear) {
    if (!record.includes(text)) {
      problems.push(`architecture.html's replay record never states ${name} (${text})`);
    }
  }

  // The run's provenance line: the machine, Node, commit, day and loads the record carries. Compared as the page
  // states them, with the whitespace of the markup folded; the loads as numbers, so 2.0 on the page is 2 in the record.
  const text = record.replace(/\s+/g, ' ');
  const env = raw.env || {};
  // The sentence that holds it: the text after "checked into the repository (", of which the record has exactly one.
  const opener = 'checked into the repository (';
  const sentences = text.split(opener).length - 1;
  const sentence = sentences === 1 ? text.slice(text.indexOf(opener) + opener.length) : '';
  const provenance =
    /^([^()]+), Node (v[\d.]+), commit ([0-9a-f]{8}), (\d{4}-\d{2}-\d{2}), 1-minute load ([\d.]+) at the start and ([\d.]+) at the end\)/.exec(
      sentence,
    );
  if (sentences !== 1) {
    problems.push(
      `architecture.html has ${sentences} sentences that open with "${opener}", not exactly one`,
    );
  } else if (!provenance) {
    problems.push(
      'architecture.html has no provenance line of the form "(machine, Node vX, commit, day, 1-minute load N at the start and N at the end)"',
    );
  } else {
    const [, cpu, node, commit, day, loadStart, loadEnd] = provenance;
    const stated = [
      ['machine', cpu, env.cpu],
      ['Node version', node, env.node],
      ['commit', commit, typeof env.commit === 'string' ? env.commit.slice(0, 8) : undefined],
      ['day', day, raw.measuredOn],
      ['load at the start', Number(loadStart), env.loadavgStart && env.loadavgStart[0]],
      ['load at the end', Number(loadEnd), env.loadavgEnd && env.loadavgEnd[0]],
    ];
    for (const [name, onPage, recorded] of stated) {
      if (recorded === undefined) {
        problems.push(`the record carries no ${name}, which architecture.html states (${onPage})`);
      } else if (onPage !== recorded) {
        problems.push(`architecture.html states ${name} ${onPage}, but the record has ${recorded}`);
      }
    }
  }

  // Presence alone is NOT enough. A check that only asserts "each right number appears somewhere" cannot see a
  // WRONG number being added: swap one instance of 100,000 for 41,208 and the other instances stay intact, so
  // the check passes. It is an observable that cannot distinguish the two cases.
  //
  // So the held parts' grouped numbers are also checked the other way round: every thousands-separated figure in
  // their visible text must be one the benchmark can account for. Ungrouped integers are not policed — 100, 99
  // and 80 are too ordinary to be evidence of anything.
  const allowed = new Set(
    [
      m.idsPerSegment,
      chunks,
      chunks - shared,
      chunks - 1, // A's last key, as a range endpoint
      chunks + shared, // B's first key
      axisKeys,
      axisKeys - 1, // B's last key
      density,
      bytesPerChunk,
      m.storageBytesRead,
      m.skippedChunks,
      m.resultCount,
      // the objects' recorded sizes, and the tail reads the byte counter leaves out (each reader's first read, the
      // object's last DEFAULT_TAIL_BYTES, parsed from the format source) added to the counter
      m.objectBytes.A,
      m.objectBytes.B,
      TAIL_BYTES,
      m.storageBytesRead + tailsRead,
      // format constants, sourced above rather than allow-listed
      fc.chunkCount,
      fc.arrayCrossoverIds,
    ].map((n) => n.toLocaleString('en-US')),
  );
  const visible = removeAll(
    removeAll(removeAll(held, /<!--[\s\S]*?-->/g), /<(script|style)[^>]*>[\s\S]*?<\/\1>/g),
    /<[^>]+>/g,
    ' ',
  );
  const statedNumbers = new Set(visible.match(/\d{1,3}(?:,\d{3})+/g) || []);
  for (const n of statedNumbers) {
    if (!allowed.has(n)) {
      problems.push(
        `architecture.html states ${n} in the worked example, which the benchmark cannot account for ` +
          `(allowed: ${[...allowed].join(', ')})`,
      );
    }
  }

  // The stepper's geometry is on its root, where the markup states it once: how many chunks a list has, how many are
  // shared, and how many chunks one square of the bucket drawing stands for.
  const root = /<div data-d1-root([^>]*)>/.exec(stepper);
  if (!root) {
    problems.push('the stepper has no data-d1-root element to carry its geometry');
    return problems;
  }
  const attr = (name) => new RegExp(`${name}="([^"]*)"`).exec(root[1])?.[1];
  const perSquare = Number(attr('data-chunks-per-square'));
  const attrs = [
    ['data-chunks-per-list', chunks],
    ['data-shared-chunks', shared],
  ];
  for (const [name, want] of attrs) {
    const found = attr(name);
    if (found === undefined) problems.push(`the stepper's data-d1-root is missing ${name}`);
    else if (Number(found) !== want) {
      problems.push(`the stepper's ${name}="${found}" but the benchmark implies ${want}`);
    }
  }
  if (
    !Number.isInteger(perSquare) ||
    perSquare <= 0 ||
    chunks % perSquare !== 0 ||
    shared % perSquare !== 0
  ) {
    problems.push(
      `the stepper's data-chunks-per-square="${attr('data-chunks-per-square')}" must be a whole number ` +
        `that divides ${chunks} chunks and ${shared} shared chunks`,
    );
    return problems;
  }
  // What a reader sees, stated as words: "one square = N chunks", and a fetch that names the shared count.
  const words = visible.replace(/\s+/g, ' ');
  if (!words.includes(`one square = ${perSquare} chunks`)) {
    problems.push(`the stepper does not say "one square = ${perSquare} chunks"`);
  }
  if (!words.includes(`GET range, ${shared} chunks`)) {
    problems.push(`the stepper's ranged reads do not say "${shared} chunks"`);
  }
  // The bucket drawing is hand-written markup so it survives with no JavaScript: one square per `perSquare` chunks, in
  // two rows, and in the stepper's resting state (its last step) the squares of the shared chunks are lit. That is a
  // second statement of the geometry, so it is counted against the same figures everything else derives from.
  // (The stepper's own template holds one more square, with a `{{ }}` binding in place of a style: not drawn, so not counted.)
  const squares = [...stepper.matchAll(/<span style="aspect-ratio: 1;[^"{]*"><\/span>/g)].map(
    (x) => x[0],
  );
  const lit = squares.filter((sq) => sq.includes('background: var(--chunk)')).length;
  const perList = chunks / perSquare;
  if (squares.length !== 2 * perList) {
    problems.push(
      `the stepper draws ${squares.length} squares, but two lists of ${chunks} chunks at ${perSquare} a square are ${2 * perList}`,
    );
  } else if (lit !== (2 * shared) / perSquare) {
    problems.push(
      `the stepper lights ${lit} squares, but the ${shared} shared chunks of each list are ${(2 * shared) / perSquare} squares at ${perSquare} a square`,
    );
  }
  return problems;
}

const pageProblems = checkPage();
if (pageProblems.length) {
  fail(`site/architecture.html disagrees with the benchmark:\n  - ${pageProblems.join('\n  - ')}`);
}
console.log(
  `site-replay: architecture.html's worked example agrees with the benchmark — ${shared}/${chunks} keys aligned · ` +
    `${m.storageBytesRead.toLocaleString()} bytes read · ${m.resultCount.toLocaleString()} ids · ` +
    `${m.intersectMs} ms.`,
);
