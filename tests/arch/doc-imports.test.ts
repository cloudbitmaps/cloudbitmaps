import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The scanner `scripts/smoke.cjs` finds the docs' imports with, fired at planted inputs in BOTH directions.
 *
 * The smoke test compiles what this finds against the built packages, so a form it misses is a sample nobody
 * compiles: a guide can import a name its package does not export, and the check stays green. A form it matches
 * wrongly is the other failure: a line that is not an import becomes a compile error asserting something false, and
 * the remedy a contributor reaches for is to reword the page. Every form it must read and must pass is planted here,
 * and so is every malformed import it must report rather than skip.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { derivedForms, docImports, docImportPages, pageText, stripMarkup, unparsedImports } =
  createRequire(import.meta.url)('../../scripts/doc-imports.cjs') as {
    derivedForms: (
      text: string,
      mark: string,
    ) => Array<{
      body: string;
      firstLine: number;
      aliases: Array<{ name: string; port: string; line: number }>;
    }>;
    docImports: (text: string) => Array<{ line: number; specifier: string; statement: string }>;
    docImportPages: (root: string) => string[];
    pageText: (root: string, rel: string) => string;
    stripMarkup: (html: string) => string;
    unparsedImports: (text: string) => Array<{ line: number; text: string }>;
  };

const specifiers = (text: string): string[] => docImports(text).map((i) => i.specifier);
const unparsedLines = (text: string): number[] => unparsedImports(text).map((u) => u.line);

describe('the docs-import scanner smoke compiles', () => {
  it('finds an import on one line, across lines, typed, in a list item, in a block quote and after a comment', () => {
    expect(specifiers("import { CloudRoaring } from '@cloudbitmaps/roaring';")).toEqual([
      '@cloudbitmaps/roaring',
    ]);
    expect(
      specifiers('import type {\n  IStorageDriver,\n} from "@cloudbitmaps/core/driver-kit"'),
    ).toEqual(['@cloudbitmaps/core/driver-kit']);
    expect(
      specifiers("1. Run it:\n\n   import { destroySegment } from '@cloudbitmaps/roaring';"),
    ).toEqual(['@cloudbitmaps/roaring']);
    expect(specifiers("> import { S3Storage } from '@cloudbitmaps/s3';")).toEqual([
      '@cloudbitmaps/s3',
    ]);
    expect(specifiers("// For S3 instead: import { S3Storage } from '@cloudbitmaps/s3';")).toEqual([
      '@cloudbitmaps/s3',
    ]);
    expect(
      specifiers("Write `import { CloudRoaring } from '@cloudbitmaps/roaring'` first."),
    ).toEqual(['@cloudbitmaps/roaring']);
    expect(
      specifiers(
        "```ts\nimport { CloudRoaring } from '@cloudbitmaps/roaring';\nimport { S3Storage } from '@cloudbitmaps/s3';\n```",
      ),
    ).toEqual(['@cloudbitmaps/roaring', '@cloudbitmaps/s3']);
  });

  it('finds a namespace import and a default import, which the compiler then holds to the package', () => {
    expect(specifiers("import * as roaring from '@cloudbitmaps/roaring';")).toEqual([
      '@cloudbitmaps/roaring',
    ]);
    expect(specifiers("import roaring from '@cloudbitmaps/roaring';")).toEqual([
      '@cloudbitmaps/roaring',
    ]);
    expect(specifiers("import roaring, { CloudRoaring } from '@cloudbitmaps/roaring';")).toEqual([
      '@cloudbitmaps/roaring',
    ]);
  });

  it('reports the line an import starts on, and the statement as a reader copies it', () => {
    expect(
      docImports(
        "# Title\n\n```ts\n  > import {\n  >   CloudRoaring,\n  >   type SegmentRef,\n  > } from '@cloudbitmaps/roaring';\n```",
      ),
    ).toEqual([
      {
        line: 4,
        specifier: '@cloudbitmaps/roaring',
        statement: "import {\nCloudRoaring,\ntype SegmentRef,\n} from '@cloudbitmaps/roaring';",
      },
    ]);
  });

  it('passes what it does not read: another scope, a require, a dynamic import, a placeholder in prose', () => {
    expect(specifiers("import { readFileSync } from 'node:fs';")).toEqual([]);
    expect(specifiers("import { thing } from '@other/roaring';")).toEqual([]);
    expect(specifiers("const { CloudRoaring } = require('@cloudbitmaps/roaring');")).toEqual([]);
    expect(specifiers("const m = await import('@cloudbitmaps/roaring');")).toEqual([]);
    expect(specifiers("Every `import { … } from '@cloudbitmaps/…'` line is compiled.")).toEqual([]);
  });

  it('reports a line that starts an import of a workspace package and does not parse', () => {
    // a closing brace missing, on one line and across lines
    expect(
      unparsedLines("```ts\nimport { CloudRoaring from '@cloudbitmaps/roaring';\n```"),
    ).toEqual([2]);
    expect(
      unparsedLines(
        "```ts\nimport {\n  CloudRoaring,\n  MemoryStorage\nfrom '@cloudbitmaps/roaring';\n```",
      ),
    ).toEqual([2]);
    // a brace missing does not run on to a later import's closing brace: that import is still read on its own line
    const two =
      "```ts\nimport { CloudRoaring from '@cloudbitmaps/roaring';\n```\n\nProse.\n\n```ts\nimport { CloudRoaring, MemoryStorage } from '@cloudbitmaps/roaring';\n```";
    expect(unparsedLines(two)).toEqual([2]);
    expect(docImports(two).map((i) => i.line)).toEqual([8]);
    // a closing quote missing
    expect(unparsedLines("import { CloudRoaring } from '@cloudbitmaps/roaring;")).toEqual([1]);
  });

  it('reports nothing for a well-formed import, another scope, or a line of prose that starts with the word', () => {
    expect(unparsedLines("import { CloudRoaring } from '@cloudbitmaps/roaring';")).toEqual([]);
    expect(
      unparsedLines("import type {\n  IStorageDriver,\n} from '@cloudbitmaps/core/driver-kit';"),
    ).toEqual([]);
    expect(unparsedLines("import { readFileSync } from 'node:fs';")).toEqual([]);
    expect(
      unparsedLines('import it from `@cloudbitmaps/core/driver-kit`, as the guide says.'),
    ).toEqual([]);
    expect(
      unparsedLines("Then import { CloudRoaring } from '@cloudbitmaps/roaring' once."),
    ).toEqual([]);
  });

  it('reads an HTML page through its markup, keeping each line where it is', () => {
    const html =
      '<!-- a\ncomment -->\n<pre><code><span class="k">import</span> { CloudRoaring } <span class="k">from</span> <span class="s">&#39;@cloudbitmaps/roaring&#39;</span>;</code></pre>';
    expect(docImports(stripMarkup(html))).toEqual([
      {
        line: 3,
        specifier: '@cloudbitmaps/roaring',
        statement: "import { CloudRoaring } from '@cloudbitmaps/roaring';",
      },
    ]);
    expect(pageText(ROOT, join('site', 'usage.html'))).not.toContain('<span');
    expect(pageText(ROOT, 'README.md')).toBe(readFileSync(join(ROOT, 'README.md'), 'utf8'));
  });

  it("reads a built code figure's first line as the sample's, not as the tail of its caption and Copy button", () => {
    const figure = (code: string): string =>
      `<figure><figcaption><span>quickstart.mjs</span><span>setup</span><button type="button" data-copy class="copy-btn">Copy</button></figcaption><pre tabindex="0"><code>${code}</code></pre></figure>`;
    const text = stripMarkup(
      figure("import { Missing } from '@cloudbitmaps/roaring/no-such-entry';"),
    );
    expect(text).not.toContain('Copy');
    expect(text).not.toMatch(/setup\S/);
    expect(docImports(text).map((i) => i.specifier)).toEqual([
      '@cloudbitmaps/roaring/no-such-entry',
    ]);
    // a malformed first line is reported, which it was not while the caption's words sat before it
    expect(
      unparsedLines(stripMarkup(figure("import { Missing from '@cloudbitmaps/roaring';"))),
    ).toHaveLength(1);
    // look-alikes: a figure whose code is not an import, and a button's label that is not code
    expect(docImports(stripMarkup(figure("const x = 'Copy';")))).toEqual([]);
    expect(
      docImports(stripMarkup("<p><button>import { A } from '@cloudbitmaps/roaring'</button></p>")),
    ).toEqual([]);
  });

  it('reads every import the site pages write in a code figure', () => {
    for (const page of docImportPages(ROOT).filter((p) => p.endsWith('.html'))) {
      const text = pageText(ROOT, page);
      const written =
        text.match(/^[ \t]*import\s+(?:type\s+)?\{[^}]*\}\s*from\s*'@cloudbitmaps\//gm) ?? [];
      expect(docImports(text).length, page).toBeGreaterThanOrEqual(written.length);
    }
    expect(docImports(pageText(ROOT, join('site', 'usage.html'))).length).toBeGreaterThanOrEqual(4);
  });

  it('reads the README, every guide page, every package README and the site, and no other page', () => {
    const pages = docImportPages(ROOT);
    expect(pages[0]).toBe('README.md');
    for (const page of [
      join('docs', 'guide', 'getting-started.md'),
      join('docs', 'guide', 'api-reference.md'),
      join('packages', 'roaring', 'README.md'),
      join('packages', 's3', 'README.md'),
      join('site', 'usage.html'),
      join('site', 'flavors', 'roaring.html'),
      join('site', 'llms.txt'),
    ]) {
      expect(pages).toContain(page);
    }
    expect(
      pages.filter((p) => !/^(?:README\.md|docs[/\\]guide[/\\]|packages[/\\]|site[/\\])/.test(p)),
    ).toEqual([]);
  });

  it("finds the docs' imports today, the site's among them, above the floor smoke refuses to run under", () => {
    const smoke = readFileSync(join(ROOT, 'scripts', 'smoke.cjs'), 'utf8');
    const floor = Number(/const FLOOR = (\d+);/.exec(smoke)?.[1]);
    expect(floor).toBeGreaterThan(0);
    const found = docImportPages(ROOT).flatMap((p) =>
      docImports(pageText(ROOT, p)).map((i) => ({ page: p, ...i })),
    );
    expect(found.length).toBeGreaterThanOrEqual(floor);
    expect(found.filter((i) => i.page.startsWith('site')).length).toBeGreaterThan(0);
    expect(docImportPages(ROOT).flatMap((p) => unparsedImports(pageText(ROOT, p)))).toEqual([]);
  });

  it('reads a CRLF checkout of a page as it reads the page: the same imports, lines, statements and refusals', () => {
    const crlf = (text: string): string => text.replace(/\n/g, '\r\n');
    for (const page of docImportPages(ROOT)) {
      const text = pageText(ROOT, page);
      expect(docImports(crlf(text)), page).toEqual(docImports(text));
      expect(unparsedImports(crlf(text)), page).toEqual(unparsedImports(text));
    }
    // a blank line still ends a statement, so a brace missing is still reported, not read through the page
    const two =
      "```ts\nimport { CloudRoaring from '@cloudbitmaps/roaring';\n```\n\nProse.\n\n```ts\nimport { CloudRoaring } from '@cloudbitmaps/roaring';\n```";
    expect(unparsedLines(crlf(two))).toEqual([2]);
    expect(docImports(crlf(two)).map((i) => i.line)).toEqual([8]);
    // the API reference's block of derived forms, which smoke compiles, is found the same way
    const smoke = readFileSync(join(ROOT, 'scripts', 'smoke.cjs'), 'utf8');
    const mark = /const DERIVED_FORMS_MARK = "([^"]+)";/.exec(smoke)?.[1] ?? '';
    expect(mark).not.toBe('');
    const api = pageText(ROOT, join('docs', 'guide', 'api-reference.md'));
    const blocks = derivedForms(api, mark);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.aliases.length).toBeGreaterThanOrEqual(4);
    expect(derivedForms(crlf(api), mark)).toEqual(blocks);
  });

  it('reads a page checked out with CRLF from disk, an HTML page included, as it reads the page', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doc-imports-'));
    try {
      mkdirSync(join(dir, 'site'));
      const md = "Intro\n\n```ts\nimport { CloudRoaring } from '@cloudbitmaps/roaring';\n```\n";
      const html =
        '<!-- a\ncomment -->\n<pre><code><span class="k">import</span> { S3Storage } <span class="k">from</span> <span class="s">&#39;@cloudbitmaps/s3&#39;</span>;</code></pre>\n';
      writeFileSync(join(dir, 'README.md'), md.replace(/\n/g, '\r\n'));
      writeFileSync(join(dir, 'site', 'x.html'), html.replace(/\n/g, '\r\n'));
      expect(pageText(dir, 'README.md')).toBe(md);
      expect(docImports(pageText(dir, join('site', 'x.html')))).toEqual([
        {
          line: 3,
          specifier: '@cloudbitmaps/s3',
          statement: "import { S3Storage } from '@cloudbitmaps/s3';",
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes a comment inside the braces whole, so a `;` or a backtick in one is the comment, not the import', () => {
    const commented =
      "```ts\nimport {\n  CloudRoaring, // the store; it takes a `storage`\n  /* the backend; `MemoryStorage` */ MemoryStorage,\n} from '@cloudbitmaps/roaring';\n```";
    expect(docImports(commented).map((i) => i.line)).toEqual([2]);
    expect(unparsedLines(commented)).toEqual([]);
    // a brace left open over many comment markers is refused at once: each character has one way to match, where an
    // ambiguous pattern backtracks exponentially and would hold this test past its timeout
    for (const open of ['import {' + '//'.repeat(60), 'import {/*' + '*//*'.repeat(60)]) {
      expect(docImports(open)).toEqual([]);
      expect(unparsedLines(open)).toEqual([]);
    }
    // outside a comment, a `;` or a backtick in the braces still breaks the import, and it is reported
    expect(
      unparsedLines("import { CloudRoaring; MemoryStorage } from '@cloudbitmaps/roaring';"),
    ).toEqual([1]);
    expect(
      unparsedLines("import { CloudRoaring, `MemoryStorage` } from '@cloudbitmaps/roaring';"),
    ).toEqual([1]);
  });

  it('passes a placeholder, an ellipsis in the braces, in prose or starting a line, and still reads an import beside one', () => {
    expect(specifiers("Every `import { … } from '@cloudbitmaps/roaring'` keeps working.")).toEqual(
      [],
    );
    expect(unparsedLines("import { … } from '@cloudbitmaps/roaring';")).toEqual([]);
    expect(unparsedLines('import {\n  …\n} from "@cloudbitmaps/roaring";')).toEqual([]);
    expect(
      specifiers("import { CloudRoaring } from '@cloudbitmaps/roaring'; // not `import { … }`"),
    ).toEqual(['@cloudbitmaps/roaring']);
  });

  it('passes a dynamic import and import.meta that start a line, and still reports a broken declaration', () => {
    expect(unparsedLines("import('@cloudbitmaps/roaring').then((m) => m);")).toEqual([]);
    expect(unparsedLines("import ('@cloudbitmaps/roaring');")).toEqual([]);
    expect(unparsedLines("import.meta.resolve('@cloudbitmaps/roaring');")).toEqual([]);
    expect(unparsedLines("import {CloudRoaring from '@cloudbitmaps/roaring';")).toEqual([1]);
  });

  it('reports an import broken by a blank line inside its braces, and passes two imports a blank line apart', () => {
    const broken =
      "```ts\nimport {\n  CloudRoaring,\n\n  MemoryStorage,\n} from '@cloudbitmaps/roaring';\n```";
    expect(docImports(broken)).toEqual([]);
    expect(unparsedLines(broken)).toEqual([2]);
    const apart =
      "import { CloudRoaring } from '@cloudbitmaps/roaring';\n\nimport { S3Storage } from '@cloudbitmaps/s3';";
    expect(docImports(apart).map((i) => i.line)).toEqual([1, 3]);
    expect(unparsedLines(apart)).toEqual([]);
    // prose that starts with the word ends at a blank line: a specifier quoted after it is not its
    expect(
      unparsedLines(
        "import it from `@cloudbitmaps/core`, then\n\nthe page quotes '@cloudbitmaps/roaring'.",
      ),
    ).toEqual([]);
  });

  it('decodes every numeric character reference in an HTML page, and an escaped one only once', () => {
    expect(stripMarkup('&#x27;a&#X27; &#39;b&#39; &#8230;')).toBe("'a' 'b' …");
    expect(stripMarkup('&amp;#x27; &amp;#39;')).toBe('&#x27; &#39;');
    expect(
      specifiers(
        stripMarkup('<code>import { S3Storage } from &#x27;@cloudbitmaps/s3&#x27;;</code>'),
      ),
    ).toEqual(['@cloudbitmaps/s3']);
  });
});
