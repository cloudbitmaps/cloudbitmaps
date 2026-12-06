/**
 * The detector behind `limits.test.ts`: every figure a page prints is CLAIMED by an assertion that binds it where it
 * stands, or the test fails with the figure's file and line.
 *
 * HOW IT WORKS
 *
 *   page text ──▶ scannedLines() ──▶ logical lines: a table row, a heading, a comment, a list item with its continuation
 *                       │            lines, or the lines of one prose paragraph joined by single spaces; the line's
 *                       │            number is its first physical line (a `text` figure marked not-run is scanned
 *                       │            line by line, the other fences are skipped)
 *                       │
 *   a claim ────────────┤   claim(anchor, expected): finds the ONE logical line that holds `anchor`, then the run of
 *                       │   figures that equals `expected` (each value computed by the test from the code or the
 *                       │   evidence) nearest the anchor among the figures no claim has bound yet; row(label, expected)
 *                       │   binds every figure of the table row whose first cell is `label`, and nothing else may stand
 *                       ▼   in it
 *   unclaimed() ──▶ a figure that no claim bound (and the allow-list does not cover) is listed
 *
 * WHAT COUNTS AS A FIGURE (a token)
 *   - a run of digits with thousands commas and an optional decimal part, TOGETHER WITH the unit word that follows it
 *     (`8 MiB`, `1048576B`, `4-byte`, `18,311 chunks`, `83%`): a unit edit is a figure edit. The unit is normalised
 *     (`1048576B` reads `1048576 B`, `83%` stays `83%`, a hyphenated unit keeps its hyphen);
 *   - a number word, two to twelve (`four`, `Ten`), with the unit word that follows it, an ordinal, second to twelfth
 *     (`fourth`), and `<number word> million|billion` (`one billion`);
 *   - a dated run id (`2026-11-03-fbbb8`, `2026-11-18`).
 *   A markdown link target (`](...)` ) is not read: `links.test.ts` holds the anchors and files it names. A token that is
 *   not a figure (a product name's digit, a version, a list marker, a narrative count) is on {@link ALLOWED}, each with
 *   its reason and the words around it, and a changed allowed token is the one change the test cannot see.
 *
 * KNOWN LIMITS
 *   - A claim binds the figures of a paragraph, not its words: a sentence reworded around the same figures still passes.
 *   - `one` and `a few` ("a few million people") stay narrative: they are not tokens, so a change of either is not seen.
 *   - Two claims in one paragraph that expect the same run of figures can swap places unseen.
 *   - A unit not on {@link UNIT_WORDS} is not part of its number: add the word to the list when a page starts using one.
 */

export interface Line {
  readonly no: number;
  readonly text: string;
}

/** One class of token that is not a figure, and why it is not held. */
export interface Allowance {
  readonly name: string;
  readonly reason: string;
  readonly test: (token: string, before: string, after: string, line: string) => boolean;
}

const endsWith = (before: string, tail: string): boolean => before.toLowerCase().endsWith(tail);
const startsWith = (after: string, head: string): boolean => after.toLowerCase().startsWith(head);

export const ALLOWED: readonly Allowance[] = [
  {
    name: 'S3',
    reason: 'the digit of the service name Amazon S3',
    test: (token, before) => token === '3' && /(^|[^A-Za-z0-9])S$/.test(before),
  },
  {
    name: 'u16',
    reason: 'the digit run of the type name u16 in a quoted error text',
    test: (token, before) => token === '16' && /(^|[^A-Za-z0-9])u$/.test(before),
  },
  {
    name: 'version 1.0',
    reason: 'the release the compatibility promise starts with, a version name and not a figure',
    test: (token) => token === '1.0',
  },
  {
    name: 'version 1.x',
    reason: 'the major version line a promise covers, a version name and not a figure',
    test: (token, _before, after) => token === '1' && after.startsWith('.x'),
  },
  {
    name: 'HTTP 503',
    reason:
      'the status code S3 answers with while it scales a prefix, named by the service and not set by the library',
    test: (token, _before, after) => token === '503' && after.startsWith(' Slow Down'),
  },
  {
    name: 'list marker',
    reason: 'the number of a numbered paragraph at the start of a line',
    test: (token, before, _after, line) =>
      /^\*\*\d+\.$/.test(`${before}${token}.`) && line.startsWith(`**${token}.`),
  },
  {
    name: 'rate unit',
    reason: 'the noun "a second" that closes a rate such as "requests a second", not a count',
    test: (token, before) => token === 'second' && endsWith(before, 'requests a '),
  },
  {
    name: 'rate unit, short form',
    reason: 'the noun "a second" that closes a rate such as "of them a second", not a count',
    test: (token, before) => token === 'second' && endsWith(before, 'of them a '),
  },
  {
    name: 'a second request',
    reason:
      'a narrative step ("read with a second request"): the second of two requests, not a limit',
    test: (token, before, after) =>
      token === 'second' && endsWith(before, 'read with a ') && startsWith(after, ' request'),
  },
  {
    name: 'two chunks',
    reason: 'the gap between any two chunks, a narrative pair and not a limit',
    test: (token, before, after) =>
      token === 'two' && endsWith(before, 'bytes between ') && startsWith(after, ' chunks'),
  },
  {
    name: 'three things',
    reason: 'the three kinds of figure the playbook names in the same sentence, a narrative count',
    test: (token, before, after) =>
      token === 'three' && endsWith(before, 'it keeps ') && startsWith(after, ' things apart'),
  },
  {
    name: 'first two rows',
    reason: 'a pointer at the first two rows of the table above it, a narrative count',
    test: (token, before, after) =>
      token === 'two' && endsWith(before, 'the first ') && startsWith(after, ' rows are'),
  },
  {
    name: 'first two ways',
    reason: 'a pointer at the first two of the numbered ways, a narrative count',
    test: (token, before, after) =>
      token === 'two' && endsWith(before, 'use the first ') && startsWith(after, ' ways'),
  },
  {
    name: 'ten operands',
    reason:
      'the page\'s own threshold for what is not measured ("more than ten operands"): no evidence file records the operand count of the widest single combine, so nothing computes it',
    test: (token, before, after) =>
      token === 'ten' && endsWith(before, 'more than ') && startsWith(after, ' operands'),
  },
  {
    name: 'two of them',
    reason: 'two neighbouring pins in a loop, a narrative pair and not a limit',
    test: (token, before, after) =>
      token === 'two' && endsWith(before, 'between ') && startsWith(after, ' of them'),
  },
];

/**
 * The unit words that stay with the number before them. Add a word when a page starts to use another; the sweep
 * of the pages for `number + word` pairs is in `limits.test.ts` ("units on the pages").
 */
export const UNIT_WORDS: readonly string[] = [
  'KiB',
  'MiB',
  'GiB',
  'TiB',
  'Ki',
  'KB',
  'MB',
  'GB',
  'TB',
  'B',
  'bytes',
  'byte',
  'ms',
  'ids',
  'id',
  'chunks',
  'chunk',
  'parts',
  'part',
  'ranges',
  'range',
  'operands',
  'operand',
  'keys',
  'key',
  'nodes',
  'node',
  'entries',
  'operators',
  'days',
  'blocks',
  'block',
  'characters',
  'people',
  'bits',
  'bit',
  'GETs',
  'GET',
  'PUT-class',
  'PUTs',
  'PUT',
  'requests',
  'attempts',
  'varints',
  'times',
  'ways',
  'limit',
  'billion',
  'million',
];
const SYMBOL_UNITS = ['%', '×'];

const NUMBER_WORDS = [
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
];
const ORDINALS = [
  'second',
  'third',
  'fourth',
  'fifth',
  'sixth',
  'seventh',
  'eighth',
  'ninth',
  'tenth',
  'eleventh',
  'twelfth',
];
const anyCase = (w: string): string => `[${w[0]?.toUpperCase()}${w[0]}]${w.slice(1)}`;
const NUMBER_WORD = `(?:${['one', ...NUMBER_WORDS].map(anyCase).join('|')})`;
const ORDINAL = ORDINALS.map(anyCase).join('|');
const PLAIN_WORD = NUMBER_WORDS.map(anyCase).join('|');
const UNIT = [...UNIT_WORDS]
  .sort((a, b) => b.length - a.length)
  .map((u) => u.replace(/[-]/g, '\\-'))
  .join('|');
const SYMBOL = SYMBOL_UNITS.join('|');
const NUM = String.raw`\d+(?:,\d{3})*(?:\.\d+)?`;
const TOKEN = new RegExp(
  [
    String.raw`\d{4}-\d{2}-\d{2}(?:-[0-9a-f]{5})?`,
    // a figure in words with a scale: "one billion", "ten million"
    String.raw`\b${NUMBER_WORD} (?:million|billion)\b`,
    // digits with their unit: a space, a hyphen or nothing between them
    String.raw`(${NUM})(?:(${SYMBOL})|([- ]?)(${UNIT})(?![A-Za-z0-9]))?`,
    // a number word or an ordinal, with its unit when one follows
    String.raw`\b((?:${PLAIN_WORD}|${ORDINAL}))\b(?: (${UNIT})(?![A-Za-z0-9]))?`,
  ].join('|'),
  'g',
);

export interface Token {
  readonly text: string;
  readonly at: number;
}

function normalise(m: RegExpMatchArray): string {
  const [whole, digits, symbol, sep, unit, word, wordUnit] = m;
  if (digits !== undefined) {
    if (symbol !== undefined) return `${digits}${symbol}`;
    if (unit !== undefined) return `${digits}${sep === '-' ? '-' : ' '}${unit}`;
    return digits;
  }
  if (word !== undefined) {
    const lower = word.toLowerCase();
    return wordUnit === undefined ? lower : `${lower} ${wordUnit}`;
  }
  return whole.toLowerCase();
}

/** The tokens of one logical line with their offsets in the text with link targets blanked, allowed tokens left out unless asked for. */
export function tokensWithAt(text: string, keepAllowed = false): Token[] {
  const visible = text.replace(/\]\([^)]*\)/g, (m) => `]${' '.repeat(m.length - 1)}`);
  const out: Token[] = [];
  for (const match of visible.matchAll(TOKEN)) {
    const whole = match[0];
    const at = match.index ?? 0;
    const token = normalise(match);
    const before = visible.slice(0, at);
    const bare = (match[1] ?? match[5] ?? whole).length;
    const after = visible.slice(at + bare);
    const allowed = ALLOWED.some((a) => a.test(allowedForm(token), before, after, visible));
    if (keepAllowed || !allowed) out.push({ text: token, at });
  }
  return out;
}

/** An allowance reads the bare figure: its unit and the word it is written in are not what it tests. */
const allowedForm = (token: string): string => token.split(/[ -]/)[0] as string;

/** The numeric tokens of one line of text, a link's target left out; allowed tokens are left out unless asked for. */
export function tokensOf(text: string, keepAllowed = false): string[] {
  return tokensWithAt(text, keepAllowed).map((t) => t.text);
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s/;

/**
 * The logical lines outside fenced code, plus the inside of a `text` fence that a `not-run` comment introduces (a
 * figure). Lines of one prose paragraph, and of one list item, are joined with single spaces and reported by the number
 * of their first line, so re-wrapping a paragraph changes nothing; a table row, a heading and a comment are one line each.
 */
export function scannedLines(markdown: string): Line[] {
  const out: Line[] = [];
  let fence: 'none' | 'skip' | 'scan' = 'none';
  let figureNext = false;
  let open: { no: number; parts: string[] } | null = null;
  const close = (): void => {
    if (open !== null) out.push({ no: open.no, text: open.parts.join(' ') });
    open = null;
  };
  markdown.split('\n').forEach((text, index) => {
    const no = index + 1;
    if (text.startsWith('```')) {
      close();
      if (fence === 'none') fence = figureNext && text.trim() === '```text' ? 'scan' : 'skip';
      else fence = 'none';
      figureNext = false;
      return;
    }
    if (fence === 'skip') return;
    if (fence === 'scan') {
      out.push({ no, text });
      return;
    }
    if (text.trim() === '') {
      close();
      return;
    }
    const standalone = text.startsWith('|') || text.startsWith('#') || text.startsWith('<!--');
    if (text.startsWith('<!--')) figureNext = text.includes('not-run');
    else figureNext = false;
    if (standalone) {
      close();
      out.push({ no, text });
      return;
    }
    if (open !== null && !LIST_ITEM.test(text)) {
      open.parts.push(text.trim());
      return;
    }
    close();
    open = { no, parts: [text.trim()] };
  });
  close();
  return out;
}

interface Logical {
  readonly line: Line;
  readonly tokens: readonly Token[];
  readonly covered: boolean[];
}

export class Ledger {
  private readonly logical: Logical[];

  constructor(
    readonly name: string,
    readonly lines: readonly Line[],
  ) {
    this.logical = lines.map((line) => {
      const tokens = tokensWithAt(line.text);
      return { line, tokens, covered: tokens.map(() => false) };
    });
  }

  private fail(message: string): never {
    throw new Error(`${this.name}: ${message}`);
  }

  /**
   * Claim the figures near `anchor`: the one logical line (a paragraph, a list item, a row, a heading) that holds
   * `anchor` must hold the figures `expected`, in order, and next to each other, among those no claim has bound.
   */
  claim(anchor: string, expected: readonly string[]): void {
    const hits = this.logical.filter((l) => l.line.text.includes(anchor));
    if (hits.length === 0)
      this.fail(
        `no paragraph holds "${anchor}": if you reworded it, update this claim's anchor in tests/docs/limits.test.ts`,
      );
    if (hits.length > 1)
      this.fail(
        `${hits.length} paragraphs hold "${anchor}" (lines ${hits.map((h) => h.line.no).join(', ')}): lengthen the anchor in tests/docs/limits.test.ts`,
      );
    const hit = hits[0] as Logical;
    const anchorAt = hit.line.text.indexOf(anchor);
    const starts: number[] = [];
    for (let k = 0; k + expected.length <= hit.tokens.length; k += 1) {
      const fits = expected.every(
        (e, j) => hit.tokens[k + j]?.text === e && hit.covered[k + j] === false,
      );
      if (fits) starts.push(k);
    }
    if (starts.length === 0)
      this.fail(
        `line ${hit.line.no}, near "${anchor}": the page's figures changed or the claim did. The claim expects ` +
          `[${expected.join(' | ')}] and the paragraph holds [${hit.tokens
            .map((t, i) => (hit.covered[i] ? `(${t.text})` : t.text))
            .join(' | ')}] (bound ones in brackets)`,
      );
    const at = (k: number): number => Math.abs((hit.tokens[k] as Token).at - anchorAt);
    const best = starts.reduce((a, b) => (at(b) < at(a) ? b : a));
    for (let j = 0; j < expected.length; j += 1) hit.covered[best + j] = true;
  }

  /** Claim the table row whose first cell is `label`: its figures must be exactly `expected`, in order. */
  row(label: string, expected: readonly string[]): void {
    const hits = this.logical.filter((l) => l.line.text.startsWith(`| ${label} |`));
    if (hits.length !== 1)
      this.fail(
        `${hits.length === 0 ? 'no row' : `${hits.length} rows`} start with "${label}": if you renamed the row, update its label in tests/docs/limits.test.ts`,
      );
    const hit = hits[0] as Logical;
    const actual = hit.tokens.map((t) => t.text);
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      this.fail(
        `line ${hit.line.no}, the row "${label}": its figures changed or the claim did. The claim expects ` +
          `[${expected.join(' | ')}] and the row holds [${actual.join(' | ')}]`,
      );
    hit.covered.fill(true);
  }

  /** Every figure that no claim bound, as `file:line: tokens in "text"`. */
  unclaimed(): string[] {
    return this.logical.flatMap((l) => {
      const left = l.tokens.filter((_, i) => !l.covered[i]).map((t) => t.text);
      return left.length === 0
        ? []
        : [`${this.name}:${l.line.no}: ${left.join(' ')} in "${l.line.text.trim().slice(0, 70)}"`];
    });
  }
}
