import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { tokensOf } from './limits-claims';

/**
 * The site's FAQ page (`site/faq.html`) against the docs FAQ (`docs/guide/faq.md`) and against its own structured data.
 *
 * WHAT IT HOLDS
 *   - the questions are the docs page's, in its order, and each answer carries the same figures in the same order as the
 *     docs answer (the docs page is held to the code, the evidence and the playbook by `faq.test.ts`, so a site figure
 *     that nothing holds cannot exist here);
 *   - the `FAQPage` JSON-LD block (one, in the head) lists exactly the visible questions and the visible answer text, in
 *     order, so the two cannot drift, and holds no URL;
 *   - outside the answers the page states no figure, and every answer ends in a link;
 *   - the comparison itself fires on a changed answer, a changed question, a dropped entry and a figure that differs.
 *
 * KNOWN LIMITS. Voice may differ between the two pages: only the questions, the figures and the visible text against
 * the structured data are held, not the docs answer's wording.
 */
const ROOT = join(__dirname, '..', '..');
const read = (...rel: string[]): string => readFileSync(join(ROOT, ...rel), 'utf8');

const decode = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#8217;/g, '’')
    .replace(/&amp;/g, '&');
const textOf = (html: string): string =>
  decode(html.replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();

interface Qa {
  readonly question: string;
  readonly answer: string;
}

/** The visible questions and answers of the page: each `h3` and the `p data-faq-answer` after it. */
function visible(html: string): Qa[] {
  const out: Qa[] = [];
  for (const m of html.matchAll(/<h3[^>]*>(.*?)<\/h3><p data-faq-answer[^>]*>(.*?)<\/p>/gs)) {
    out.push({ question: textOf(m[1] as string), answer: textOf(m[2] as string) });
  }
  return out;
}

/** The structured data: the one `application/ld+json` block, as the questions and answers it lists. */
function structured(html: string): Qa[] {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)];
  expect(blocks, 'one JSON-LD block').toHaveLength(1);
  const data = JSON.parse((blocks[0] as RegExpMatchArray)[1] as string) as {
    '@context': string;
    '@type': string;
    mainEntity: {
      '@type': string;
      name: string;
      acceptedAnswer: { '@type': string; text: string };
    }[];
  };
  expect(data['@context']).toBe('https://schema.org');
  expect(data['@type']).toBe('FAQPage');
  return data.mainEntity.map((q) => {
    expect(q['@type']).toBe('Question');
    expect(q.acceptedAnswer['@type']).toBe('Answer');
    return { question: q.name, answer: q.acceptedAnswer.text };
  });
}

/** The docs page's questions and answers, a code span written without its backticks, as the site shows it. */
function docs(md: string): Qa[] {
  return md
    .split('\n## ')
    .slice(1)
    .filter((g) => !g.startsWith('Contents'))
    .flatMap((g) => g.split('\n### ').slice(1))
    .map((block) => {
      const [question = '', ...rest] = block.split('\n');
      const answer = (rest.join('\n').trim().split(/\n\n+/)[0] ?? '').replace(/`/g, '');
      return { question, answer: answer.replace(/\s+/g, ' ') };
    });
}

/** What differs between two lists of questions and answers, as sentences; empty when they agree exactly. */
function differences(a: readonly Qa[], b: readonly Qa[]): string[] {
  const out: string[] = [];
  if (a.length !== b.length) out.push(`${a.length} entries against ${b.length}`);
  a.forEach((x, i) => {
    const y = b[i];
    if (y === undefined) return;
    if (x.question !== y.question)
      out.push(`question ${i + 1}: "${x.question}" against "${y.question}"`);
    else if (x.answer !== y.answer) out.push(`answer to "${x.question}" differs`);
  });
  return out;
}

const html = read('site', 'faq.html');
const faqMd = read('docs', 'guide', 'faq.md');

describe('the site FAQ page', () => {
  it('asks the questions of the docs FAQ, in its order', () => {
    expect(visible(html).map((q) => q.question)).toEqual(docs(faqMd).map((q) => q.question));
  });

  it('gives every answer the figures of the docs answer, in the same order', () => {
    const site = visible(html);
    const doc = docs(faqMd);
    expect(site).toHaveLength(doc.length);
    site.forEach((q, i) => {
      expect(tokensOf(q.answer), `the figures of "${q.question}"`).toEqual(
        tokensOf((doc[i] as Qa).answer),
      );
    });
  });

  it('says what the docs answer says: the visible text is the docs text, caveats included', () => {
    expect(differences(visible(html), docs(faqMd))).toEqual([]);
  });

  it('states no figure outside its answers', () => {
    const main = /<main[^>]*>(.*)<\/main>/s.exec(html)?.[1] as string;
    const outside = main
      .replace(/<p data-faq-answer[^>]*>.*?<\/p>/gs, ' ')
      .replace(/<h3[^>]*>.*?<\/h3>/gs, ' ');
    expect(tokensOf(textOf(outside))).toEqual([]);
  });

  it('ends every answer in a link to the page that holds it', () => {
    const blocks = [
      ...html.matchAll(/<p data-faq-answer[^>]*>.*?<\/p><span[^>]*>(See .*?)<\/span>/gs),
    ];
    expect(blocks).toHaveLength(visible(html).length);
    for (const b of blocks) expect(b[1]).toMatch(/<a href="[^"]+"/);
  });

  it('lists in its structured data exactly the visible questions and answers', () => {
    expect(differences(visible(html), structured(html))).toEqual([]);
  });

  it('puts no URL in the structured data but the schema.org vocabulary', () => {
    const block = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html)?.[1] as string;
    const urls = block.match(/https?:\/\/[^"\s]+/g) ?? [];
    expect(urls).toEqual(['https://schema.org']);
  });
});

describe('the comparison', () => {
  const base = visible(html);
  const swapped = (i: number, change: Partial<Qa>): Qa[] =>
    base.map((q, j) => (j === i ? { ...q, ...change } : q));

  it('passes the page against itself', () => {
    expect(differences(base, structured(html))).toEqual([]);
  });

  it('fires on a changed answer, a changed question and a dropped entry', () => {
    expect(differences(base, swapped(3, { answer: `${base[3]?.answer} more` }))).toHaveLength(1);
    expect(differences(base, swapped(3, { question: 'Another question?' }))).toHaveLength(1);
    expect(differences(base, base.slice(1)).length).toBeGreaterThan(0);
  });

  it('fires on a figure that differs, and reads the unit', () => {
    const answer = base.find((q) => q.answer.includes('2,000 ms'))?.answer as string;
    expect(tokensOf(answer.replace('2,000 ms', '2,500 ms'))).not.toEqual(tokensOf(answer));
    expect(tokensOf(answer.replace('2,000 ms', '2,000 s'))).not.toEqual(tokensOf(answer));
  });

  it('fires on a site answer that drops a caveat, or names S3 where the docs say local disk', () => {
    const doc = docs(faqMd);
    const dropped = html.replaceAll('Measured on local disk, a cold', 'A cold');
    expect(dropped).not.toBe(html);
    expect(differences(visible(dropped), doc)).toHaveLength(1);
    const moved = html.replaceAll('Measured on local disk, a cold', 'Measured on S3, a cold');
    expect(moved).not.toBe(html);
    expect(differences(visible(moved), doc)).toHaveLength(1);
  });

  it('does not fire on look-alikes: a code span, an apostrophe, an entity', () => {
    expect(textOf('<code>cache.genTtlMs</code> it&#39;s &amp; more')).toBe(
      "cache.genTtlMs it's & more",
    );
    expect(
      differences([{ question: 'q?', answer: 'a' }], [{ question: 'q?', answer: 'a' }]),
    ).toEqual([]);
  });
});
