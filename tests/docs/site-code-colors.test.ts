import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The code samples on the site are coloured by role, by a script that writes `<span class="tok-...">` into the static
 * pages, and a check holds the pages to what the script writes. These tests hold the script itself: each role lands
 * on the tokens it names, the look-alikes that must not take a role do not, no colouring changes a sample's text, the
 * check fails on a sample whose spans were removed and on a `pre` that says what it holds nowhere, and every colour
 * in the palette reads on its frame at the contrast the site's layout check holds all text to.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const lib = createRequire(import.meta.url)(resolve(ROOT, 'scripts/site-code-colors.cjs')) as {
  pages(): string[];
  findings(html: string): string[];
  colourPage(html: string): string;
  coloured(body: string, lang: string): string;
  PM_COMMANDS: Record<string, string>;
};

const sample = (lang: string, body: string): string =>
  `<pre data-code="${lang}"><code>${body}</code></pre>`;
const span = (role: string, text: string): string => `<span class="tok-${role}">${text}</span>`;
const text = (html: string): string => html.replace(/<[^>]*>/g, '');

describe('site code colours: the roles', () => {
  it('colours script by role', () => {
    const out = lib.coloured(
      "const s = new CloudRoaring({ n: 5 });\nawait s.has(1_000); // yes\nconsole.log('a');",
      'js',
    );
    expect(out).toContain(span('kw', 'const'));
    expect(out).toContain(span('cls', 'CloudRoaring'));
    expect(out).toContain(span('num', '5'));
    expect(out).toContain(span('num', '1_000'));
    expect(out).toContain(span('fn', 'has'));
    expect(out).toContain(span('fn', 'log'));
    expect(out).toContain(span('str', "'a'"));
    expect(out).toContain(span('comment', '// yes'));
  });

  it('colours a shell line: the command, a flag, a comment and the prompt', () => {
    const out = lib.coloured('$ git clone --depth 1 repo # now\npnpm install && pnpm test', 'sh');
    expect(out).toContain(span('prompt', '$'));
    expect(out).toContain(span('fn', 'git'));
    expect(out).toContain(span('kw', '--depth'));
    expect(out).toContain(span('num', '1'));
    expect(out).toContain(span('comment', '# now'));
    expect(out).toContain(`${span('fn', 'pnpm')} install &amp;&amp; ${span('fn', 'pnpm')} test`);
  });

  it('reads a `$ ` line inside a script sample as shell', () => {
    const out = lib.coloured('$ npm i x\n\nconst a = 1;', 'js');
    expect(out).toContain(span('fn', 'npm'));
    expect(out).toContain(span('kw', 'const'));
  });
});

describe('site code colours: look-alikes keep no role', () => {
  it('leaves `//` in a URL and `#` inside a word alone in shell', () => {
    const out = lib.coloured('git clone https://example.com/a#b', 'sh');
    expect(out).not.toContain('tok-comment');
  });

  it('leaves a keyword-shaped property and a word inside a string alone', () => {
    const out = lib.coloured("opts.type = 'const // not a comment';", 'js');
    expect(out).not.toContain(span('kw', 'type'));
    expect(out).not.toContain('tok-comment');
    expect(out).toContain(span('str', "'const // not a comment'"));
  });

  it('leaves a keyword-shaped key or shorthand name alone', () => {
    const out = lib.coloured(
      'const o = { from: 1, delete: 2, in: 3 }; const { to, of } = o;',
      'js',
    );
    for (const word of ['from', 'delete', 'in', 'of']) expect(out).not.toContain(span('kw', word));
    expect(out).toContain(span('kw', 'const'));
  });

  it('takes `type` as a keyword only where a declaration starts', () => {
    expect(lib.coloured('type A = string;', 'ts')).toContain(span('kw', 'type'));
  });

  it('leaves a constant and a plain name uncoloured', () => {
    const out = lib.coloured('AWS_US_EAST_1_ONDEMAND; store;', 'js');
    expect(out).toBe('AWS_US_EAST_1_ONDEMAND; store;');
  });

  it('refuses what it cannot colour honestly', () => {
    expect(() => lib.coloured('`a${b}`', 'js')).toThrow(/substitution/);
    expect(() => lib.coloured('x', 'rust')).toThrow(/unknown/);
    expect(() => lib.coloured('a <b>x</b>', 'js')).toThrow(/markup/);
  });
});

describe('site code colours: entities', () => {
  it.each(['&mdash;', '&nbsp;', '&#x27;', '&#8212;', '&apos;'])(
    'refuses %s rather than write it back as typed text',
    (entity) => {
      expect(() => lib.coloured(`a ${entity} b`, 'js')).toThrow(/entity/);
      expect(() => lib.colourPage(sample('js', `a ${entity} b`))).toThrow(/entity/);
      expect(lib.findings(sample('js', `a ${entity} b`)).join(' ')).toMatch(/entity/);
    },
  );

  it('keeps a bare `&&` and the five entities it writes', () => {
    expect(lib.coloured('a && b', 'js')).toBe('a &amp;&amp; b');
    expect(lib.coloured('a &lt; b &gt; c &quot;d&quot; &#39;e&#39; &amp;', 'js')).toContain('&lt;');
  });
});

describe('site code colours: how a sample says what it holds', () => {
  it.each([
    ['an unquoted language', '<pre data-code=js>const a = 1;</pre>'],
    ['a single-quoted language', "<pre data-code='js'>const a = 1;</pre>"],
    ['an upper-case language', '<pre data-code="JS">const a = 1;</pre>'],
    ['an upper-case tag', '<PRE DATA-CODE="js">const a = 1;</PRE>'],
    ['a code element', '<code data-code=js>const a = 1;</code>'],
    ['a wrapped code element', '<pre data-code="ts"><code>const a = 1;</code></pre>'],
  ])('refuses %s left uncoloured', (_name, html) => {
    expect(lib.findings(html)).not.toEqual([]);
    expect(lib.findings(lib.colourPage(html))).toEqual([]);
  });

  it.each([
    ['an unknown language', '<pre data-code="c-sh">x</pre>'],
    ['an empty language', '<pre data-code="">x</pre>'],
    ['a language with no value', '<pre data-code>x</pre>'],
    ['an upper-case pre with neither', '<PRE>x</PRE>'],
    ['a name that only starts like the attribute', '<pre data-code-x="js">x</pre>'],
    ['both attributes', '<pre data-code="js" data-plain>const a = 1;</pre>'],
    ['a pre never closed', '<pre data-code="js">const a = 1;'],
  ])('refuses %s', (_name, html) => {
    expect(lib.findings(html)).not.toEqual([]);
  });

  it('accepts output marked data-plain in any case', () => {
    expect(lib.findings('<pre data-plain>3</pre>')).toEqual([]);
    expect(lib.findings('<PRE DATA-PLAIN>3</PRE>')).toEqual([]);
  });

  it('does not take a quoted `>` for the end of a tag', () => {
    const html = lib.colourPage('<pre data-code="js" title="a > b">const a = 1;</pre>');
    expect(html).toContain('title="a > b"');
    expect(lib.findings(html)).toEqual([]);
  });
});

describe('site code colours: the text never changes', () => {
  it('writes the same text it was given, entities included', () => {
    const body = "const f = (a: number) =&gt; a &amp;&amp; '&lt;b&gt;';\n// 5 &lt; 6";
    const plain = text(body).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const out = lib.coloured(body, 'ts');
    expect(text(out).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')).toBe(
      plain,
    );
  });

  it('is idempotent: colouring coloured text gives the same markup', () => {
    const once = lib.colourPage(sample('js', 'const a = 1; // x'));
    expect(lib.colourPage(once)).toBe(once);
  });
});

describe('site code colours: the check', () => {
  it('passes a sample as the script writes it', () => {
    expect(lib.findings(lib.colourPage(sample('js', 'const a = 1;')))).toEqual([]);
  });

  it('fails a sample whose spans were stripped', () => {
    const good = lib.colourPage(sample('js', 'const a = 1;'));
    const stripped = good.replace(/<span class="tok-[a-z]+">|<\/span>/g, '');
    expect(lib.findings(stripped)).not.toEqual([]);
  });

  it('fails a pre that says neither what it holds nor that it is output', () => {
    expect(lib.findings('<pre>const a = 1;</pre>')).not.toEqual([]);
    expect(lib.findings('<pre data-plain>3</pre>')).toEqual([]);
  });

  it('holds the package-manager commands in the page for each manager', () => {
    const page = (cmd: string): string =>
      lib.colourPage(`<pre data-pm-cmd data-code="sh">${cmd}</pre>`);
    const written = page(lib.PM_COMMANDS.npm!);
    expect(lib.findings(written)).toEqual([]);
    expect(written).toContain('data-cmd-html-pnpm=');
    expect(lib.findings(written.replace(/data-cmd-html-yarn="[^"]*"/, ''))).not.toEqual([]);
  });

  it('holds every page of the site', () => {
    const files = lib.pages();
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files)
      expect({ file, findings: lib.findings(readFileSync(file, 'utf8')) }).toEqual({
        file,
        findings: [],
      });
  });
});

describe('site code colours: the palette', () => {
  const css = readFileSync(resolve(ROOT, 'site/cloudbitmaps.css'), 'utf8');
  const token = (name: string): string => {
    const m = new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`).exec(css);
    if (!m) throw new Error(`--${name} is not a six-digit hex colour in the stylesheet`);
    return m[1]!;
  };
  const luminance = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };

  it.each([
    'code-text',
    'code-keyword',
    'code-string',
    'code-number',
    'code-class',
    'code-fn',
    'code-comment',
  ])('%s reads on the frame at 4.5:1 or more', (name) => {
    expect(contrast(token(name), token('code-bg'))).toBeGreaterThanOrEqual(4.5);
  });

  it('styles every role the script can write', () => {
    for (const role of ['kw', 'str', 'num', 'cls', 'fn', 'comment', 'prompt'])
      expect(css).toContain(`.tok-${role}`);
  });
});
