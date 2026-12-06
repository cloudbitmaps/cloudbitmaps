import { expect } from 'vitest';

/**
 * The detector behind `limits.test.ts`: every number a page prints is CLAIMED by an assertion that binds it where it
 * stands, or it fails the test with its file and line.
 *
 * HOW IT WORKS
 *
 *   page text ──▶ scannedLines() ──▶ lines outside code fences      (a `text` figure marked not-run is scanned)
 *                       │
 *   a claim ────────────┤   claim(anchor, expected): finds the ONE line the anchor names and requires the line's
 *                       │   numeric tokens, in order, to equal `expected` (each value computed by the test from the
 *                       │   code or the evidence); the line is then CLAIMED
 *                       ▼
 *   unclaimed() ──▶ a line that still holds a token nobody claimed (and the allow-list does not cover) is listed
 *
 * WHAT COUNTS AS A NUMBER. A run of digits with thousands commas and an optional decimal part, or a dated run id
 * (`2026-11-03-fbbb8`, `2026-11-18`). A markdown link target (`](...)`) is not read: `links.test.ts` holds the anchors
 * and files it names. A token that is not a figure (a product name's digit, a version, a list marker) is on
 * {@link ALLOWED}, each with its reason; a changed allowed token is the one change the test cannot see.
 *
 * KNOWN LIMITS. A claim binds the tokens of a line, not its words: a sentence reworded around the same figures still
 * passes, and a figure written out in words ("three") is not a token.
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
];

const TOKEN = /\d{4}-\d{2}-\d{2}(?:-[0-9a-f]{5})?|\d+(?:,\d{3})*(?:\.\d+)?/g;

/** The numeric tokens of one line of text, a link's target left out; allowed tokens are left out unless asked for. */
export function tokensOf(text: string, keepAllowed = false): string[] {
  const visible = text.replace(/\]\([^)]*\)/g, ']');
  const out: string[] = [];
  for (const match of visible.matchAll(TOKEN)) {
    const token = match[0];
    const at = match.index ?? 0;
    const before = visible.slice(0, at);
    const after = visible.slice(at + token.length);
    const allowed = ALLOWED.some((a) => a.test(token, before, after, visible));
    if (keepAllowed || !allowed) out.push(token);
  }
  return out;
}

/** The lines outside fenced code, plus the inside of a `text` fence that a `not-run` comment introduces (a figure). */
export function scannedLines(markdown: string): Line[] {
  const out: Line[] = [];
  let fence: 'none' | 'skip' | 'scan' = 'none';
  let figureNext = false;
  markdown.split('\n').forEach((text, index) => {
    const no = index + 1;
    if (text.startsWith('```')) {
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
    if (text.startsWith('<!--')) figureNext = text.includes('not-run');
    else if (text.trim() !== '') figureNext = false;
    out.push({ no, text });
  });
  return out;
}

export class Ledger {
  private readonly claimed = new Set<number>();

  constructor(
    readonly name: string,
    readonly lines: readonly Line[],
  ) {}

  /** The one line that satisfies `match`; no line, or several, fails. */
  find(describe: string, match: (line: Line) => boolean): Line {
    const hits = this.lines.filter(match);
    expect(
      hits.map((l) => l.no),
      `${this.name}: exactly one line ${describe}`,
    ).toHaveLength(1);
    return hits[0] as Line;
  }

  /** Claim the line holding `anchor`: its numeric tokens must be exactly `expected`, in order. */
  claim(anchor: string, expected: readonly string[]): void {
    this.bind(
      this.find(`holds "${anchor}"`, (l) => l.text.includes(anchor)),
      expected,
    );
  }

  /** Claim the table row whose first cell is `label`. */
  row(label: string, expected: readonly string[]): void {
    this.bind(
      this.find(`is the row "${label}"`, (l) => l.text.startsWith(`| ${label} |`)),
      expected,
    );
  }

  private bind(line: Line, expected: readonly string[]): void {
    this.claimed.add(line.no);
    expect(tokensOf(line.text), `${this.name}:${line.no} ${line.text.trim().slice(0, 60)}`).toEqual(
      [...expected],
    );
  }

  /** Every line that still holds a number no claim bound, as `file:line: tokens`. */
  unclaimed(): string[] {
    return this.lines
      .filter((l) => !this.claimed.has(l.no) && tokensOf(l.text).length > 0)
      .map(
        (l) =>
          `${this.name}:${l.no}: ${tokensOf(l.text).join(' ')} in "${l.text.trim().slice(0, 70)}"`,
      );
  }
}
