'use strict';
/*
 * The detector behind the smoke test's check that every import a reader copies out of the docs compiles against
 * the built packages. Kept out of `scripts/smoke.cjs` so `tests/arch` can fire it at planted inputs in both
 * directions: a scanner that silently stops matching leaves the check green with nothing compiled.
 *
 * WHY THE CHECK EXISTS. The smoke test already compiles every `exports` entry, so a lost entry or a broken `.d.ts`
 * fails it. It cannot see a sample in a guide that imports a name its package does not export: that sample
 * fails on the first line a reader copies, and nothing else in the repository compiles it.
 *
 * WHAT IT READS. The pages a reader copies samples from: the root README, every page of `docs/guide/`, every
 * package's README, and the site (every `.html` page under `site/`, read through its markup, and `site/llms.txt`).
 * In each, every import from a workspace package: named bindings (`import { … }` or `import type { … }`, on one line
 * or across lines, indented, in a block quote or after a comment's `//`), a namespace import (`import * as x`) and a
 * default import. And it reports, for the check to fail on, every line that starts an import whose statement quotes
 * a workspace specifier and does not parse as one of those forms: a sample with a missing brace is a sample nobody
 * compiles, and must not pass as one.
 *
 * WHAT IT DOES NOT READ, so nobody over-trusts it: a `require(…)`, a dynamic `import(…)` or `import.meta`, a
 * placeholder written with an ellipsis (`import { … } from '@cloudbitmaps/…'`), a malformed import that does not start
 * its line, and every page outside those places (the changelog, the other docs, the contributor guides). A sample that
 * uses a name it does not import is not compiled either: the check compiles the import alone.
 */
const fs = require('node:fs');
const path = require('node:path');

/** Every `.html` file under `dir` (relative to `root`), sorted, subdirectories included. */
function htmlPages(root, dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...htmlPages(root, rel));
    else if (e.name.endsWith('.html')) out.push(rel);
  }
  return out.sort();
}

/**
 * The pages, relative to `root`: the README, then the guide's pages, then each package's README, then the site's HTML
 * pages and its `llms.txt`, each group sorted.
 */
function docImportPages(root) {
  const guide = path.join('docs', 'guide');
  const guides = fs
    .readdirSync(path.join(root, guide))
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => path.join(guide, f));
  const packages = fs
    .readdirSync(path.join(root, 'packages'))
    .filter((d) => fs.existsSync(path.join(root, 'packages', d, 'README.md')))
    .sort()
    .map((d) => path.join('packages', d, 'README.md'));
  return [
    'README.md',
    ...guides,
    ...packages,
    ...htmlPages(root, 'site'),
    path.join('site', 'llms.txt'),
  ];
}

/**
 * An HTML page's text as a reader sees it: without its tags, and with its quotes, its brackets and every numeric
 * character reference (`&#39;`, `&#x27;`) decoded. A tag that spans lines (a comment, an attribute list) leaves its line
 * breaks, so a line number still points into the page. `&amp;` is decoded last, so `&amp;#39;` reads as `&#39;`.
 *
 * A button's label ("Copy") is not part of a sample, so a button is dropped with its text. A `<pre>` that starts in
 * the middle of a line (a code figure's caption and its code share one line in the built pages) starts a line of its
 * own, so the sample's first line is read as the sample's first line and not as the tail of the caption's text; that
 * one added line break moves the page's later lines, in the text this returns, down by one.
 */
function stripMarkup(html) {
  const lineBreaksOf = (text) => text.replace(/[^\n]/g, '');
  return html
    .replace(/<button\b[^>]*>[\s\S]*?<\/button\s*>/gi, lineBreaksOf)
    .replace(/<pre\b[^>]*>/gi, (tag, at) => (at === 0 || html[at - 1] === '\n' ? tag : `\n${tag}`))
    .replace(/<[^>]*>/g, lineBreaksOf)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** A page's text as `docImports` reads it: its line breaks as `\n`, and an HTML page through `stripMarkup`. */
function pageText(root, rel) {
  const raw = lf(fs.readFileSync(path.join(root, rel), 'utf8'));
  return rel.endsWith('.html') ? stripMarkup(raw) : raw;
}

/**
 * `text` with its line breaks as `\n`. A checkout on Windows can turn every one into `\r\n`, and each reader here
 * starts from this, so a page gives the same imports, statements and line numbers whichever way it was checked out.
 */
function lf(text) {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * An import from a workspace package: named bindings, a namespace import, or a default import with or without named
 * bindings. Named bindings may span lines, but not a blank line, a `;`, a backtick or another brace, so an import with a
 * brace missing cannot run on to the next import's closing brace and swallow the page between them; a comment inside
 * them (`// …` to its line's end, `/* … *\/`) is taken whole, so a `;` or a backtick in one is the comment's. Neither
 * the bindings nor the specifier may hold an ellipsis, which stops the specifier too, so a placeholder such as
 * `import { … } from '@cloudbitmaps/…'` in prose is not an import.
 */
// Each character between the braces is matched one way only, so a match that fails backtracks in linear time: a `/`
// starts a line comment (run to its line's end), a block comment (ended by its first `*/`) or is a `/` alone.
const BINDINGS =
  /\{(?:\/\/[^\n]*(?=\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/|\/(?![/*])|[^{};\x60\n…/]|\n(?![ \t>]*\n))*\}/
    .source;
const IMPORT = new RegExp(
  String.raw`\bimport\s+(?:type\s+)?(?:${BINDINGS}|\*\s+as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*(?:\s*,\s*${BINDINGS})?)` +
    String.raw`\s*from\s*(['"])(@cloudbitmaps\/[^'"\n…]+)\1\s*;?`,
  'g',
);

/**
 * Every such import in `text`, as `{ line, specifier, statement }`: the line it starts on, the package specifier,
 * and the statement as a reader copies it, with each continuation line's indentation and block-quote marker removed.
 */
function docImports(raw) {
  const text = lf(raw);
  const out = [];
  for (const m of text.matchAll(IMPORT)) {
    const line = text.slice(0, m.index).split('\n').length;
    const statement = m[0]
      .split('\n')
      .map((l, i) => (i === 0 ? l : l.replace(/^[ \t>]*/, '')))
      .join('\n');
    out.push({ line, specifier: m[2], statement });
  }
  return out;
}

/**
 * A line that starts an import declaration, after any indentation or block-quote marker: not a dynamic `import(…)` or
 * `import.meta`, which are expressions.
 */
const STARTS_AN_IMPORT = /^[ \t>]*import\b(?!\s*[(.])/;

/**
 * Every line of `text` that starts an import of a workspace package which `docImports` does not read, as
 * `{ line, text }`. The import's statement is its line and the lines after it, up to the first that ends in `;`, a code
 * fence, or a blank line outside its braces (a blank line inside them is part of the statement, so an import broken
 * by one is reported rather than lost); it is one of a workspace package when it quotes a specifier that starts
 * `@cloudbitmaps/`. A line on which `docImports` found an import is never reported, and nor is a statement with an
 * ellipsis in it, which is a placeholder.
 */
function unparsedImports(raw) {
  const text = lf(raw);
  const lines = text.split('\n');
  const read = new Set(docImports(text).map((i) => i.line));
  const out = [];
  lines.forEach((l, i) => {
    if (!STARTS_AN_IMPORT.test(l) || read.has(i + 1)) return;
    let statement = l;
    const open = (t) => (t.match(/\{/g) ?? []).length > (t.match(/\}/g) ?? []).length;
    for (let j = i + 1; !/;\s*$/.test(statement) && j < lines.length; j++) {
      const next = lines[j] ?? '';
      if (/^[ \t>]*```/.test(next) || (next.trim() === '' && !open(statement))) break;
      statement += `\n${next}`;
    }
    if (/['"]@cloudbitmaps\//.test(statement) && !statement.includes('…'))
      out.push({ line: i + 1, text: l.trim() });
  });
  return out;
}

/**
 * The fenced ```ts blocks of a page that contain `mark`, each as `{ body, firstLine, aliases }`: the block's text, the
 * page's line its first line is on, and each `type Name = …; // Port` line in it as `{ name, port, line }` (`line`
 * counted from the block's first). The smoke test compiles the one block of the API reference's derived port types
 * this way, and holds each alias to the port its comment names.
 */
function derivedForms(raw, mark) {
  const text = lf(raw);
  return [...text.matchAll(/^```ts\n([\s\S]*?)^```/gm)]
    .filter((m) => (m[1] ?? '').includes(mark))
    .map((m) => {
      const body = m[1] ?? '';
      const aliases = body.split('\n').flatMap((l, i) => {
        const a = /^type (\w+) = .*;\s*\/\/\s*(.+?)\s*$/.exec(l);
        return a === null ? [] : [{ name: a[1], port: a[2], line: i }];
      });
      return { body, firstLine: text.slice(0, m.index).split('\n').length + 1, aliases };
    });
}

module.exports = {
  derivedForms,
  docImportPages,
  docImports,
  lf,
  pageText,
  stripMarkup,
  unparsedImports,
};
