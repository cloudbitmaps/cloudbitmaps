import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CHUNK_COUNT, U32_MAX } from '@/core/bit-route';
import { DEFAULT_BUDGET } from '@/core/budget';
import { ELEMENT_WIDTH_32 } from '@/core/crbm/format';
import {
  DEFAULT_MAX_BITMAP_BYTES,
  DEFAULT_MAX_INDEX_BYTES,
  MAX_CHUNK_CARDINALITY,
} from '@/core/crbm/format';
import { MAX_RANGES_IN_FLIGHT } from '@/core/crbm/plan-reads';
import {
  DEFAULT_CURRENT_GEN_TTL_MS,
  DEFAULT_MAX_OPEN_INDEX_BYTES,
  DEFAULT_MAX_OPEN_SEGMENTS,
} from '@/core/reader-defaults';
import { MAX_NAME_LENGTH } from '@/core/validate';

import { Ledger, scannedLines, tokensOf, tokensWithAt, type Line } from './limits-claims';

/**
 * The FAQ page (`docs/guide/faq.md`): every figure in it is claimed by the same detector as the limits page and the
 * scale playbook (`limits-claims.ts`), or the test fails with the figure's line.
 *
 * WHAT HOLDS EACH FIGURE. A figure is held in one of three ways, and the claims below say which:
 *   - CODE: computed from a constant the library exports or declares (`U32_MAX`, `CHUNK_COUNT`, the budget and the
 *     reader defaults), or from a number the code states in a file (the cache's chunk count);
 *   - EVIDENCE: read from a committed run's file under `bench/calibration/`, the same files the playbook's measured
 *     table is held to;
 *   - PAGE: a figure of the billion-id model that only the scale playbook derives (the object, the load's memory, the
 *     cold intersect's reads). The playbook's own test (`limits.test.ts`) holds each one to the code, so here the FAQ is
 *     held to the playbook: its figure must be the one the playbook's paragraph or table row prints.
 *
 *   - RECORD: a figure of the local one-billion-id run, read from the committed record `bench/billion-local-2026-12-06-eeaa7.json`
 *     through the writer's `readCount` (the object's bytes, the sorted load's process peak, a cold `intersect`'s median).
 *   - S3 RUN: a figure of the one-billion-id run on S3, read from its committed evidence
 *     `bench/calibration/billion/2026-12-20-b21fc.json` (the wide pair's cold `intersect` median, its GET-class count, the
 *     process high-water mark after the loads).
 *
 * WHAT ELSE IT HOLDS. The page keeps its promises about itself: each answer is two to five sentences and ends in a
 * link to a page that holds it, the questions are 12 to 20, and the things the page must never say as a measurement
 * (a billion-id figure that no committed run holds; a run above the largest measured) are absent. A billion-id figure
 * may be stated as measured only in a sentence that says "on local disk", does not mention S3, and holds only figures
 * of the committed record, or in a sentence that says "measured on S3", does not say "local disk", and holds only figures
 * of the S3 run's evidence, and is one of the sentences registered in `S3_SENTENCES` by the words its claim is anchored on
 * (a new "measured on S3" sentence needs a reviewed edit of that list); the three billion-id answers each say what was
 * measured on local disk and what is, or is not, measured on S3.
 *
 * KNOWN LIMITS. The "measured on local disk" class is as open as the "measured on S3" class was: a new sentence that says
 * "on local disk" and holds only figures of the record passes the sentence guard, and is stopped only by the unclaimed-figure
 * gate below; only the S3 class is closed by a registered list. A claim binds the figures of an answer, not its words: an answer reworded around the same figures still
 * passes, and a sentence's truth beside a correct figure is read by a reviewer. A figure in a unit the tokenizer does
 * not read gives no token and is not held, and cost wording is not judged. A record figure of the wrong shape (the dense
 * shape's median for the wide one) passes the sentence guard and is caught by the claims, which compute each figure from
 * the record.
 */
const ROOT = join(__dirname, '..', '..');
const read = (...rel: string[]): string => readFileSync(join(ROOT, ...rel), 'utf8');
const readPath = (file: string): string => read(...file.split('/'));
const fmt = (n: number): string => n.toLocaleString('en-US');
const u = (n: number | string, unit: string): string =>
  `${typeof n === 'number' ? fmt(n) : n}${unit === '%' || unit.startsWith('-') ? '' : ' '}${unit}`;
const WORD: Readonly<Record<number, string>> = { 2: 'two', 3: 'three' };
const BITS = Math.log2(U32_MAX + 1);

const faqMd = read('docs', 'guide', 'faq.md');
const playbookMd = read('docs', 'playbooks', 'segmenting-at-scale.md');
const faq = new Ledger('faq.md', scannedLines(faqMd));
const playbookLines = scannedLines(playbookMd);

// ---- CODE ----------------------------------------------------------------------------------------------------------

/** The one line of a source file that declares a plain numeric constant. */
function declared(file: string, name: string): number {
  const m = new RegExp(`(?:const|let) ${name}(?::[^=]+)? = (\\d+);`).exec(readPath(file));
  if (m === null) throw new Error(`${file} does not declare ${name}`);
  return Number(m[1]);
}
const cacheChunks = declared('packages/roaring/src/index.ts', 'DEFAULT_CACHE_MAX_CHUNKS');
const width64 = Number(
  /`(\d+)` is the \*reserved\* escape/.exec(readPath('packages/core/src/core/crbm/format.ts'))?.[1],
);

// ---- EVIDENCE ------------------------------------------------------------------------------------------------------

const INREGION = 'bench/calibration/2026-11-03-56b81.json';
const inRegion = JSON.parse(readPath(INREGION)) as {
  workload: { largeIdsPerSegment: number };
  phases: { sweep: { entries: { chunksPerSegment: number }[] } };
};
const widestS3 = Math.max(...inRegion.phases.sweep.entries.map((e) => e.chunksPerSegment));
const large = JSON.parse(readPath('bench/calibration/large/2026-11-03-fbbb8.json')) as {
  workload: { sizes: { idsPerSegment: number }[] };
};
const widestOperand = {
  idsPerSegment: Math.max(...large.workload.sizes.map((x) => x.idsPerSegment)),
};

const require_ = createRequire(import.meta.url);
const { readCount } = require_(join(ROOT, 'bench/lib/billion-record.cjs')) as {
  readCount: (v: number | string) => number;
};
interface BillionShape {
  shape: string;
  phases: {
    load: { objectBytes: (number | string)[] };
    intersect: { latency: { p50ms: number } };
  };
  measured: { name: string; rssPeakMiB: number }[];
}
const billionRecord = JSON.parse(readPath('bench/billion-local-2026-12-06-eeaa7.json')) as {
  idsPerSegment: number;
  shapes: BillionShape[];
};
const wideShape = billionRecord.shapes.find((s) => s.shape === 'wide') as BillionShape;
const loadPeakMiB = Math.max(
  ...billionRecord.shapes.map(
    (s) => (s.measured.find((m) => m.name === 'load') as { rssPeakMiB: number }).rssPeakMiB,
  ),
);
const s3Run = JSON.parse(readPath('bench/calibration/billion/2026-12-20-b21fc.json')) as {
  phases: {
    billionIntersect: { shapes: { shape: string; p50ms: number; medianGets: number }[] };
    billionLoad: { peakRssMB: number };
  };
};
const s3Wide = s3Run.phases.billionIntersect.shapes.find((s) => s.shape === 'wide') as {
  p50ms: number;
  medianGets: number;
};
const wideObjectBytes = readCount(wideShape.phases.load.objectBytes[0] as number | string);
/** A latency as the benchmarks page prints it: whole milliseconds. */
const ms = (x: number): string => `${fmt(Math.round(x))} ms`;
const widePeakMs = wideShape.phases.intersect.latency.p50ms;
/**
 * The figures a sentence of the local run may state as measured: the record's, and nothing else. The words are the
 * counts the record itself holds (a billion ids, three shapes, two segments).
 */
const RECORD_FIGURES: ReadonlySet<string> = new Set([
  'one billion',
  WORD[billionRecord.shapes.length] as string,
  WORD[2] as string,
  `${fmt(billionRecord.idsPerSegment)} ids`,
  ...billionRecord.shapes.flatMap((s) => [
    ...s.phases.load.objectBytes.map((b) => `${fmt(readCount(b))} bytes`),
    ms(s.phases.intersect.latency.p50ms),
  ]),
  ...billionRecord.shapes.map(
    (s) =>
      `${(s.measured.find((m) => m.name === 'load') as { rssPeakMiB: number }).rssPeakMiB.toFixed(1)} MiB`,
  ),
]);

/**
 * The sentences that may say "measured on S3", each by the words its claim below is anchored on: a new one needs a
 * reviewed edit here, beside the claim that holds its figures.
 */
const S3_SENTENCES: readonly string[] = [
  'A run on S3 from AWS CloudShell in the same region loaded',
  'Measured on S3 from AWS CloudShell',
];

/** The figures a sentence of the S3 run may state as measured: the evidence's, and nothing else. */
const S3_FIGURES: ReadonlySet<string> = new Set([
  'one billion',
  WORD[2] as string,
  WORD[3] as string,
  `${fmt(Math.round(s3Wide.p50ms))} ms`,
  `${fmt(s3Wide.medianGets)} GETs`,
  `${s3Run.phases.billionLoad.peakRssMB} MiB`,
]);

// ---- PAGE ----------------------------------------------------------------------------------------------------------

/** The bare number of a figure: its unit is not what a page-to-page comparison reads. */
const bare = (token: string): string => token.split(/[ -]/)[0] as string;

/** The scale playbook's paragraph or table row holding `anchor` must print `figure`, and no other page line may. */
function heldByPlaybook(anchor: string, figure: string): string {
  const hits = playbookLines.filter((l: Line) => l.text.includes(anchor));
  expect(
    hits.map((h) => h.no),
    `lines of the playbook that hold "${anchor}"`,
  ).toHaveLength(1);
  const printed = tokensOf((hits[0] as Line).text).map(bare);
  expect(printed, `the playbook line "${anchor}"`).toContain(bare(figure));
  return figure;
}

/** The most ids one segment held in any run the page or the playbook publishes: no id count may exceed it unless it is derived. */
const IN_MEMORY_LOAD = Number(
  /\| A load onto in-memory storage[^|]*\| ([\d,]+) ids/.exec(playbookMd)?.[1]?.replace(/,/g, ''),
);
const MEASURED_CEILING = Math.max(
  inRegion.workload.largeIdsPerSegment,
  widestOperand.idsPerSegment,
  IN_MEMORY_LOAD,
);

const T = (...pieces: Array<number | string>): string[] =>
  pieces.flatMap((p) => (typeof p === 'number' ? [fmt(p)] : tokensOf(p)));

describe('the FAQ holds every figure to the code, the evidence or the page that derives it', () => {
  it('scale: the ids a segment holds and what has been measured', () => {
    faq.claim(
      'A segment holds up to',
      T(
        u(U32_MAX + 1, 'ids'),
        u(BITS, '-bit'),
        U32_MAX,
        u(CHUNK_COUNT, 'chunks'),
        u(MAX_CHUNK_CARDINALITY, 'ids'),
      ),
    );
    faq.claim(
      'On S3, operands of',
      T(
        u(widestOperand.idsPerSegment, 'ids'),
        u(inRegion.workload.largeIdsPerSegment, 'ids'),
        heldByPlaybook('| A load onto in-memory storage', u(IN_MEMORY_LOAD, 'ids')),
        u(widestS3, 'chunks'),
      ),
    );
    expect(widestS3).toBeGreaterThan(0);
    expect(IN_MEMORY_LOAD).toBeGreaterThan(inRegion.workload.largeIdsPerSegment);
  });

  it('scale: the billion-id model, derived and held to the playbook', () => {
    faq.claim(
      'The format can:',
      T('one billion', heldByPlaybook('**538,574,960 bytes**', u(538574960, 'bytes'))),
    );
    faq.claim(
      'segments of one billion ids in three shapes',
      T('one billion', WORD[billionRecord.shapes.length] as string, u(wideObjectBytes, 'bytes')),
    );
    expect(billionRecord.idsPerSegment).toBe(1_000_000_000);
    faq.claim('segments of 1,000,000,000 ids', T(u(billionRecord.idsPerSegment, 'ids')));
    expect(wideObjectBytes).toBe(538574960);
    faq.claim(
      'Derived, not measured: an unsorted load',
      T(
        heldByPlaybook('about **0.54 GiB**', '0.54 GiB'),
        heldByPlaybook('about **7 MiB** of its own heap', '7 MiB'),
      ),
    );
    faq.claim('Measured on local disk, a load', T('one billion', `${loadPeakMiB.toFixed(1)} MiB`));
    faq.claim('On S3 the run recorded only', T(`${s3Run.phases.billionLoad.peakRssMB} MiB`));
    faq.claim(
      'Derived, not measured: when both segments',
      T(
        u(CHUNK_COUNT, 'chunks'),
        heldByPlaybook('| Chunk bytes read |', u(1075838976, 'bytes')),
        heldByPlaybook('| GETs, each operand', u(1038, 'GETs')),
        WORD[2] as string,
        // the encrypted pair: 1 more range read for each of two operands
        WORD[2] as string,
        bare(heldByPlaybook('so the same intersect makes 1,040 GETs', u(1040, 'GETs'))),
      ),
    );
    expect(1040 - 1038).toBe(2);
    faq.claim(
      'Measured on local disk, a cold',
      T(WORD[2] as string, 'one billion', ms(widePeakMs)),
    );
    faq.claim(S3_SENTENCES[1] as string, T(u(s3Wide.medianGets, 'GETs'), ms(s3Wide.p50ms)));
    faq.claim(S3_SENTENCES[0] as string, T(WORD[3] as string, WORD[2] as string, ms(s3Wide.p50ms)));
    faq.claim('What would a cold intersect of', ['two']);
  });

  it('scale: ids above the largest', () => {
    const ways = (playbookMd.match(/^\*\*\d+\. /gm) ?? []).length;
    faq.claim('What happens to an id above', T(U32_MAX));
    faq.claim(
      'It is refused with a',
      T(u(WORD[ways] as string, 'ways'), U32_MAX + 1, u(U32_MAX + 1, 'ids'), u(width64, '-bit')),
    );
    expect(ELEMENT_WIDTH_32).toBe(BITS);
    expect(width64).toBe(2 * ELEMENT_WIDTH_32);
  });

  it('limits: the main caps, the budget and the names', () => {
    faq.claim(
      'An id above 4,294,967,295 is a',
      T(
        U32_MAX,
        u(DEFAULT_MAX_BITMAP_BYTES, 'bytes'),
        u(DEFAULT_MAX_INDEX_BYTES, 'bytes'),
        u(DEFAULT_BUDGET.maxRequests, 'chunks'),
        u(MAX_NAME_LENGTH, 'characters'),
      ),
    );
    faq.claim(
      'It throws a `BudgetExceededError`',
      T(
        DEFAULT_BUDGET.maxRequests,
        WORD[2] as string,
        u(CHUNK_COUNT, 'chunks'),
        u(2 * CHUNK_COUNT, 'chunk'),
      ),
    );
    // the default budget does not refuse an intersect of two full segments, as the answer says
    expect(DEFAULT_BUDGET.maxRequests).toBeGreaterThan(2 * CHUNK_COUNT);
  });

  it('cost: the cluster the saving is modelled against', () => {
    // the sizing guide's Redis price is the cheapest cluster of one kind, every shard with two replicas, on Redis OSS
    const sizing = read('docs', 'guide', 'sizing.md');
    expect(sizing).toContain('the cheapest cluster of one kind, not the least Redis could cost');
    expect(sizing).toContain('every shard has two replicas');
    expect(sizing).toContain('the engine is Redis OSS');
    faq.claim('The sizing guide prices', [WORD[2] as string]);
  });

  it('operations: freshness, the cache and the combine window', () => {
    faq.claim('Within `cache.genTtlMs`', T(u(fmt(DEFAULT_CURRENT_GEN_TTL_MS), 'ms')));
    faq.claim(
      'By default it holds',
      T(cacheChunks, DEFAULT_MAX_OPEN_SEGMENTS, u(DEFAULT_MAX_OPEN_INDEX_BYTES, 'bytes')),
    );
    // "a merge of two" and "span two generations": the reading guide's "two instants" of one long call
    expect(readPath('docs/guide/reading.md')).toContain('A long call can describe two instants.');
    faq.claim(
      'A load never changes a stored object',
      T(WORD[2] as string, WORD[2] as string, u(MAX_RANGES_IN_FLIGHT, 'range')),
    );
  });
});

interface Faq {
  readonly question: string;
  /** The first paragraph: the answer. */
  readonly answer: string;
  /** The line that links the page holding it. */
  readonly see: string;
  /** Every paragraph of the answer, the link line excluded. */
  readonly body: readonly string[];
}

function parse(md: string): Faq[] {
  return md
    .split('\n## ')
    .slice(1)
    .filter((g) => !g.startsWith('Contents'))
    .flatMap((g) => g.split('\n### ').slice(1))
    .map((block) => {
      const [question = '', ...rest] = block.split('\n');
      const paragraphs = rest.join('\n').trim().split(/\n\n+/);
      return {
        question,
        answer: paragraphs[0] ?? '',
        see: paragraphs[1] ?? '',
        body: paragraphs.filter((p) => !p.startsWith('See ')),
      };
    });
}

/** A sentence that says its figure is derived or not measured. */
const MARKED = /(?<!\bnot )\bderived\b|not (yet )?(been )?measured/i;
/** "e.g." and "i.e." end no sentence: their stops are hidden from the split and put back after it. */
const HIDDEN_STOP = '\u0001';
const sentencesOf = (paragraph: string): string[] =>
  paragraph
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b(e\.g|i\.e)\./gi, (m) => m.replace(/\.$/, HIDDEN_STOP))
    .split(/(?<=[.!?])\s+/)
    .map((x) => x.replaceAll(HIDDEN_STOP, '.'));
const NUMBER_VALUES: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};
const SCALES: Readonly<Record<string, number>> = { million: 1e6, billion: 1e9 };
/**
 * The count of ids a token states: "4,294,967,296 ids", "50 million", "one billion", or a bare count with no unit. A
 * token in another unit (bytes, chunks, ms) counts something else and has none.
 */
const idCount = (token: string): number | undefined => {
  const word = /^([a-z]+) (million|billion)$/.exec(token);
  if (word !== null) {
    const base = NUMBER_VALUES[word[1] as string];
    return base === undefined ? undefined : base * (SCALES[word[2] as string] as number);
  }
  const m = /^(\d[\d,]*(?:\.\d+)?)(?: (million|billion|ids?))?$/.exec(token);
  if (m === null) return undefined;
  const scale = SCALES[m[2] ?? ''] ?? 1;
  return Number((m[1] as string).replace(/,/g, '')) * scale;
};
const FORMAT_LIMITS: readonly number[] = [U32_MAX, U32_MAX + 1];

/**
 * A sentence that states a billion-id figure as measured: it says "on local disk", never names S3, and every figure in
 * it is one of the committed record's. A figure the record does not hold, or a sentence that puts the figure on S3,
 * is not measured locally and is held to the rules below.
 */
const NOT_LOCAL =
  /\b(?:s3|bucket|buckets|object storage|cloud|aws|gcs|azure|production|region|remote)\b/i;
const measuredOnS3 = (sentence: string): boolean =>
  /\bmeasured on S3\b/i.test(sentence) &&
  !/\blocal disk\b/i.test(sentence) &&
  S3_SENTENCES.some((anchor) => sentence.includes(anchor)) &&
  tokensOf(sentence).every((token) => S3_FIGURES.has(token));
const measuredLocally = (sentence: string): boolean =>
  /\bon local disk\b/i.test(sentence) &&
  !NOT_LOCAL.test(sentence) &&
  tokensOf(sentence).every((token) => RECORD_FIGURES.has(token));

/**
 * What an answer says beyond what is measured, without saying so in the same sentence:
 *   - in an answer about a billion ids (the question or any paragraph says it), every sentence that holds a figure
 *     says "derived" or "not measured" itself, for every paragraph, so a neighbouring sentence cannot vouch for it;
 *   - in every answer, whether or not it mentions a billion, an id count above the most a committed run or the playbook's
 *     table holds, and not a limit of the format, stands only in a sentence that says "derived" or "not measured". The
 *     count may be written "N ids", "N million", "N billion", "one billion" or as a bare number with no unit.
 */
function unmarked(answers: readonly Faq[]): string[] {
  const out: string[] = [];
  for (const a of answers) {
    const billion = /billion/i.test(`${a.question} ${a.body.join(' ')}`);
    for (const sentence of a.body.flatMap(sentencesOf)) {
      if (MARKED.test(sentence) || measuredLocally(sentence) || measuredOnS3(sentence)) continue;
      const tokens = tokensOf(sentence);
      const beyond = tokensWithAt(sentence).filter(({ text, at }) => {
        // "50 million bytes": the scale word is the figure's unit, so the noun after it says what is counted
        const counted =
          /^\S*\s+(?:million|billion)?\s*([A-Za-z]+)/.exec(sentence.slice(at))?.[1] ?? '';
        if (/^(?:bytes?|chunks?|requests?|GETs?|ms|ranges?|parts?|keys?|characters)$/.test(counted))
          return false;
        const n = idCount(text);
        return n !== undefined && n > MEASURED_CEILING && !FORMAT_LIMITS.includes(n);
      });
      if (billion && tokens.length > 0)
        out.push(
          `"${a.question}": "${sentence}" holds a figure and does not say it is derived or not measured`,
        );
      else if (beyond.length > 0)
        out.push(
          `"${a.question}": "${sentence}" counts ids above the largest measured and does not say so`,
        );
    }
  }
  return out;
}

describe('the FAQ page keeps its promises about itself', () => {
  const questions = parse(faqMd);

  it('has 12 to 20 questions, each ending in a question mark and none twice', () => {
    expect(questions.length).toBeGreaterThanOrEqual(12);
    expect(questions.length).toBeLessThanOrEqual(20);
    expect(questions.every((q) => q.question.endsWith('?'))).toBe(true);
    expect(new Set(questions.map((q) => q.question)).size).toBe(questions.length);
  });

  it('answers each in two to five sentences, then a link to the page that holds it', () => {
    for (const { question, answer, see } of questions) {
      // a sentence ends in a full stop, question mark or colon-free stop; code spans hold none that count
      const sentences = answer.replace(/`[^`]*`/g, 'x').match(/[.!?](\s|$)/g) ?? [];
      expect(sentences.length, `sentences of "${question}"`).toBeGreaterThanOrEqual(2);
      expect(sentences.length, `sentences of "${question}"`).toBeLessThanOrEqual(5);
      expect(see.startsWith('See '), `the link line of "${question}"`).toBe(true);
      expect(/\]\([^)]+\)/.test(see), `a link in "${question}"`).toBe(true);
    }
  });

  it('states no billion-id time, latency or cost as measured, and no run above the largest', () => {
    for (const { question, body } of questions) {
      const text = `${question} ${body.join(' ')}`;
      if (/billion/i.test(text) && /(latency|cost|peak memory|time)/i.test(text)) {
        expect(text, `"${question}" must say it is not measured`).toMatch(
          /not (yet )?(been )?measured/,
        );
      }
    }
    // the evidence, not a list of figures, decides what is beyond the largest measured
    expect(MEASURED_CEILING).toBeGreaterThanOrEqual(widestOperand.idsPerSegment);
    expect(unmarked(questions)).toEqual([]);
  });

  it('says in each billion-id answer what was measured on local disk and what is, or is not, measured on S3', () => {
    const billionAnswers = questions.filter((q) => /billion/i.test(q.question));
    expect(billionAnswers).toHaveLength(3);
    for (const { question, body } of billionAnswers) {
      const sentences = body.flatMap(sentencesOf);
      expect(
        sentences.some((s) => /\bon local disk\b/i.test(s)),
        `"${question}" says what was measured on local disk`,
      ).toBe(true);
      expect(
        sentences.some(
          (s) => /\bS3\b/.test(s) && (/not (yet )?(been )?measured/.test(s) || measuredOnS3(s)),
        ),
        `"${question}" says what is, or is not, measured on S3`,
      ).toBe(true);
    }
  });

  it('binds "derived" and "not measured" to the sentence of each billion-id figure, in every paragraph', () => {
    const flaws = (md: string): string[] => unmarked(parse(md));
    expect(flaws(faqMd)).toEqual([]);
    const mutate = (from: string, to: string): string => {
      expect(faqMd.split(from)).toHaveLength(2);
      return faqMd.replace(from, to);
    };
    // another sentence of the same answer still says "not been measured"; only the figure's own sentence changed
    expect(
      flaws(mutate('Derived, not measured: an unsorted load', 'An unsorted load')),
    ).toHaveLength(1);
    expect(flaws(mutate('derived from the format and worked out', 'and worked out'))).toHaveLength(
      1,
    );
    // a sentence that says "measured on S3" with figures of the S3 run passes only if it is a registered one
    for (const extra of [
      'The peak memory of a load was 258 MiB, measured on S3.',
      'The throughput at one billion ids is excellent, measured on S3.',
    ]) {
      expect(
        flaws(mutate('was not measured on S3.\n', `was not measured on S3.\n\n${extra}\n`)),
        extra,
      ).toHaveLength(1);
    }
    expect(flaws(mutate('Also derived: a load with', 'A load with'))).toHaveLength(1);
    expect(
      flaws(mutate('Derived the same way, an encrypted pair', 'An encrypted pair')),
    ).toHaveLength(1);
    // a figure in a later paragraph of an answer is checked too
    expect(
      flaws(
        mutate('was not measured on S3.\n', 'was not measured on S3.\n\nIt reads 12 MiB more.\n'),
      ),
    ).toHaveLength(1);
    // an id count above the largest measured, in a sentence that does not say it is derived
    expect(
      flaws(mutate('a segment of 12,582,912 ids', `a segment of ${fmt(MEASURED_CEILING + 1)} ids`)),
    ).toHaveLength(1);
    // a billion-id figure stated as measured passes only on local disk and as the record holds it
    expect(flaws(mutate('at most 124.4 MiB', 'at most 125.4 MiB'))).toHaveLength(1);
    expect(
      flaws(mutate('took 3,833 ms at the median', 'took 3,833 ms at the median on S3')),
    ).toHaveLength(1);
    expect(flaws(mutate('Measured on local disk, a cold', 'Measured, a cold'))).toHaveLength(1);
    // an S3 figure passes only as the evidence holds it, in a sentence that says it was measured on S3
    expect(
      flaws(
        mutate(
          'took 11,506 ms at the median, measured on S3',
          'took 11,507 ms at the median, measured on S3',
        ),
      ),
    ).toHaveLength(1);
    expect(
      flaws(mutate('took 11,506 ms at the median, measured on S3', 'took 11,506 ms at the median')),
    ).toHaveLength(1);
    expect(
      flaws(
        mutate(
          'Measured on S3 from AWS CloudShell in the same region, the same call',
          'Measured on local disk and S3, the same call',
        ),
      ),
    ).toHaveLength(1);
    expect(
      flaws(
        mutate(
          "the wide shape's object was 538,574,960 bytes",
          "the wide shape's object was 538,574,961 bytes",
        ),
      ),
    ).toHaveLength(1);
    // a place or store word other than S3 keeps a sentence out of the measured-locally class
    const dropped =
      'Measured on local disk, a cold `intersect` of two wide segments of one billion ids, drained to the end, took 3,833 ms at the median in one run on one Mac.';
    for (const probe of [
      'In a bucket, a cold intersect of one billion ids took 3,833 ms on local disk.',
      'On local disk and on object storage, a cold intersect took 3,833 ms.',
      'A cold intersect of one billion ids took 3,833 ms on local disk and in production.',
    ]) {
      expect(flaws(mutate(dropped, `${dropped} ${probe}`)), probe).toHaveLength(1);
    }
    // a record figure of the wrong shape is caught by the claims, not the sentence guard
    const wrongShape = faqMd.replace('took 3,833 ms at the median', 'took 6,304 ms at the median');
    expect(wrongShape).not.toBe(faqMd);
    expect(() =>
      new Ledger('mutant', scannedLines(wrongShape)).claim('Measured on local disk, a cold', [
        WORD[2] as string,
        'one billion',
        ms(widePeakMs),
      ]),
    ).toThrow();
    const extraSentence = mutate(
      dropped,
      `${dropped} On local disk, a cold intersect of the dense shape took 6,304 ms.`,
    );
    expect(flaws(extraSentence)).toEqual([]);
    const extra = new Ledger('mutant', scannedLines(extraSentence));
    extra.claim('Measured on local disk, a cold', [
      WORD[2] as string,
      'one billion',
      ms(widePeakMs),
    ]);
    expect(extra.unclaimed().some((l) => l.includes('6,304 ms'))).toBe(true);
    // look-alikes pass: the figure's sentence says it, the limits of the format stand, a code span holds no sentence end
    expect(
      flaws(mutate('Derived, not measured: an unsorted load', 'Derived: an unsorted load')),
    ).toEqual([]);
    expect(
      flaws(mutate('at most 4,294,967,296 distinct', 'at most 4,294,967,296 ids distinct')),
    ).toEqual([]);
  });

  it('holds every answer to the measured ceiling, whatever the unit and whether or not it mentions a billion', () => {
    const flaws = (md: string): string[] => unmarked(parse(md));
    // an answer that never says "billion", so only the id-count guard can catch these
    const host = 'is not an option. Others have one';
    const mutate = (sentence: string): string => {
      expect(faqMd.split(host)).toHaveLength(2);
      const hostAnswer = parse(faqMd).find((q) => q.body.join(' ').includes('Others have one'));
      expect(`${hostAnswer?.question} ${hostAnswer?.body.join(' ')}`).not.toMatch(/billion/i);
      return faqMd.replace(host, `is not an option. ${sentence} Others have one`);
    };
    // mutants: a count above the ceiling in a unit the old guard did not read
    expect(flaws(mutate('Segments of 50 million ids have been read.'))).toHaveLength(1);
    expect(flaws(mutate('Segments of 30,000,000 members have been read.'))).toHaveLength(1);
    expect(flaws(mutate('Segments of 2 billion ids have been read.'))).toHaveLength(1);
    expect(flaws(mutate('Segments of 20.5 million ids have been read.'))).toHaveLength(1);
    // look-alikes: a figure marked in its own sentence, a count at or under the ceiling, a format limit, other units
    expect(flaws(mutate('Segments of 50 million ids are derived, not measured.'))).toEqual([]);
    expect(flaws(mutate('Segments of 50 million ids have not been measured.'))).toEqual([]);
    expect(flaws(mutate(`Segments of ${fmt(MEASURED_CEILING)} ids have been read.`))).toEqual([]);
    expect(flaws(mutate('Segments of 5 million ids have been read.'))).toEqual([]);
    expect(flaws(mutate('Segments of 4,294,967,296 ids are allowed.'))).toEqual([]);
    expect(flaws(mutate('An object of 50 million bytes is refused.'))).toEqual([]);
    expect(flaws(mutate('A call of 50 million chunks is refused.'))).toEqual([]);
  });

  it('reads "derived" as a marker only when it is not negated, and keeps "e.g." and "i.e." inside a sentence', () => {
    const flaws = (md: string): string[] => unmarked(parse(md));
    const host = 'is not an option. Others have one';
    const mutate = (sentence: string): string =>
      faqMd.replace(host, `is not an option. ${sentence} Others have one`);
    // "not derived" vouches for nothing
    expect(
      flaws(mutate('Segments of 50 million ids, which are not derived, were read.')),
    ).toHaveLength(1);
    expect(flaws(mutate('Segments of 50 million ids, which are derived, were read.'))).toEqual([]);
    // the splitter keeps one sentence whole: the marker after "e.g." or "i.e." still belongs to the figure
    expect(
      flaws(mutate('A set of 50 million ids (e.g. a big tenant) is derived, not measured.')),
    ).toEqual([]);
    expect(
      flaws(mutate('A set of 50 million ids, i.e. a big tenant, is derived, not measured.')),
    ).toEqual([]);
    expect(sentencesOf('Use a set, e.g. a tenant. Then stop, i.e. now.')).toHaveLength(2);
    expect(sentencesOf('One. Two? Three!')).toHaveLength(3);
  });

  it('claims every figure: nothing is left unclaimed', () => {
    expect(faq.unclaimed()).toEqual([]);
  });

  it('catches a changed figure, a changed unit and a number nobody claimed', () => {
    const claimOnce = (page: string, anchor: string, expected: string[]): void =>
      new Ledger('mutant', scannedLines(page)).claim(anchor, expected);
    const expected = T(u(DEFAULT_CURRENT_GEN_TTL_MS, 'ms'));
    claimOnce(faqMd, 'Within `cache.genTtlMs`', expected);
    expect(() =>
      claimOnce(
        faqMd.replace('2,000 ms by default', '2,500 ms by default'),
        'Within `cache.genTtlMs`',
        expected,
      ),
    ).toThrow();
    expect(() =>
      claimOnce(
        faqMd.replace('2,000 ms by default', '2,000 s by default'),
        'Within `cache.genTtlMs`',
        expected,
      ),
    ).toThrow();
    const extra = new Ledger(
      'mutant',
      scannedLines(`${faqMd}\nA new sentence with 12,345 in it.\n`),
    );
    expect(extra.unclaimed().some((l) => l.includes('12,345'))).toBe(true);
  });
});
