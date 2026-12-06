import { readFileSync } from 'node:fs';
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

import { Ledger, scannedLines, tokensOf, type Line } from './limits-claims';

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
 * WHAT ELSE IT HOLDS. The page keeps its promises about itself: each answer is two to five sentences and ends in a
 * link to a page that holds it, the questions are 12 to 20, and the three things the page must never say as a
 * measurement (a billion-id time, latency or cost; a run above the largest measured) are absent.
 *
 * KNOWN LIMITS. A claim binds the figures of an answer, not its words: an answer reworded around the same figures still
 * passes, and a sentence's truth beside a correct figure is read by a reviewer.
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
const widestOperand = large.workload.sizes[large.workload.sizes.length - 1] as {
  idsPerSegment: number;
};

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
        u(widestS3, 'chunks'),
      ),
    );
    expect(widestS3).toBeGreaterThan(0);
  });

  it('scale: the billion-id model, derived and held to the playbook', () => {
    faq.claim(
      'The format can:',
      T('one billion', heldByPlaybook('**538,574,960 bytes**', u(538574960, 'bytes'))),
    );
    faq.claim(
      'Derived, not measured: an unsorted load',
      T(
        heldByPlaybook('about **0.54 GiB**', '0.54 GiB'),
        heldByPlaybook('about **7 MiB** of its own heap', '7 MiB'),
      ),
    );
    faq.claim(
      'Derived, not measured: when both segments',
      T(
        u(CHUNK_COUNT, 'chunks'),
        heldByPlaybook('| Chunk bytes read |', u(1075838976, 'bytes')),
        heldByPlaybook('| GETs, each operand', u(1038, 'GETs')),
        WORD[2] as string,
      ),
    );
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

  it('operations: freshness, the cache and the combine window', () => {
    faq.claim('Within `cache.genTtlMs`', T(u(fmt(DEFAULT_CURRENT_GEN_TTL_MS), 'ms')));
    faq.claim(
      'By default it holds',
      T(cacheChunks, DEFAULT_MAX_OPEN_SEGMENTS, u(DEFAULT_MAX_OPEN_INDEX_BYTES, 'bytes')),
    );
    faq.claim('A load never changes a stored object', T(u(MAX_RANGES_IN_FLIGHT, 'range')));
  });
});

describe('the FAQ page keeps its promises about itself', () => {
  const questions = faqMd
    .split('\n## ')
    .slice(1)
    .filter((g) => !g.startsWith('Contents'))
    .flatMap((g) => g.split('\n### ').slice(1))
    .map((block) => {
      const [question = '', ...rest] = block.split('\n');
      const paragraphs = rest.join('\n').trim().split(/\n\n+/);
      return { question, answer: paragraphs[0] ?? '', see: paragraphs[1] ?? '' };
    });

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
    for (const { question, answer } of questions) {
      const text = `${question} ${answer}`;
      if (/billion/i.test(text) && /(latency|cost|peak memory|time)/i.test(text)) {
        expect(text, `"${question}" must say it is not measured`).toMatch(
          /not (yet )?(been )?measured/,
        );
      }
    }
    for (const never of ['18,000,000', '50,000,000', '1.2 billion']) {
      expect(faqMd, `the page must not state ${never}`).not.toContain(never);
    }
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
