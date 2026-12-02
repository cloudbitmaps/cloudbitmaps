import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The site's type and spacing scale is written once, in the `:root` block of `site/cloudbitmaps.css`, and every page
 * uses it by name. A page that writes its own `font-size: 17px` or its own `padding: 96px 28px` drifts from the
 * scale the next time the scale moves, and the phone and the desktop scale then disagree about it. This reads the
 * markup and the stylesheet as text and fails on a literal size outside the one kind of place that may hold one: a
 * drawing whose type is relative to its own geometry.
 *
 * Known limit: it reads markup as text, so a size set from a script would pass it. `site.js` and `theme.js` set none.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = resolve(ROOT, 'site');

/** The only elements that may carry `data-drawing`, each with why its type is not on the scale. */
const DRAWING_ROOTS: Readonly<Record<string, string>> = {
  'hw-d': 'a scaled picture whose type is relative to its own geometry',
};

const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);
/** SVG shapes that are written self-closing or without children; they never hold a drawing. */
const SELF_CLOSING = /\/\s*>$/;

/** A font size a page may write: a token, an em value (relative to its parent), or inherit. */
const ALLOWED_SIZE = /^(var\(\s*--t-[a-z0-9-]+\s*\)|[\d.]+em|inherit)$/;

interface Tag {
  readonly name: string;
  readonly attrs: string;
  readonly raw: string;
}

/** The value of one attribute in a start tag's text, or undefined. */
function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m === null ? undefined : (m[1] ?? m[2]);
}

/** The declarations of one property in a style attribute or a CSS body, in order. */
function declared(style: string, prop: string): string[] {
  return [...style.matchAll(new RegExp(`(?<![\\w-])${prop}\\s*:\\s*([^;}]+)`, 'g'))].map((m) =>
    (m[1] ?? '').trim(),
  );
}

/** The top-level parts of a CSS value, split on spaces outside parentheses. */
function parts(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of value) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (/\s/.test(ch) && depth === 0) {
      if (cur !== '') out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur !== '') out.push(cur);
  return out;
}

const PX = /^(\d+(?:\.\d+)?)px$/;

/** What is wrong with one element's own `style` outside a drawing. */
function styleProblems(tag: Tag, style: string, where: string): string[] {
  const problems: string[] = [];
  for (const size of declared(style, 'font-size')) {
    if (!ALLOWED_SIZE.test(size)) problems.push(`${where}: <${tag.name}> has font-size: ${size}`);
  }
  const isBand =
    tag.name === 'section' ||
    tag.name === 'header' ||
    tag.name === 'footer' ||
    /max-width:\s*1200px/.test(style);
  if (!isBand) return problems;
  for (const prop of ['padding-top', 'padding-bottom', 'margin-top', 'margin-bottom']) {
    for (const v of declared(style, prop)) {
      const px = PX.exec(v);
      if (px !== null && Number(px[1]) >= 56) {
        problems.push(`${where}: <${tag.name}> has ${prop}: ${v}, which is a --sp-band token`);
      }
    }
  }
  for (const v of declared(style, 'padding')) {
    const p = parts(v);
    if (p.length < 2) continue;
    const vertical = p.length === 2 ? [0] : [0, 2];
    const horizontal = p.length === 2 || p.length === 3 ? [1] : [1, 3];
    for (const i of vertical) {
      const px = PX.exec(p[i] ?? '');
      if (px !== null && Number(px[1]) >= 56) {
        problems.push(
          `${where}: <${tag.name}> has padding: ${v}, whose ${p[i]} is a --sp-band token`,
        );
      }
    }
    for (const i of horizontal) {
      if (p[i] === '28px') {
        problems.push(
          `${where}: <${tag.name}> has padding: ${v}, whose 28px is the --gutter token`,
        );
      }
    }
  }
  return problems;
}

/** The tokens a document uses: every `var(--t-…)` and `var(--sp-…)`. */
function usedTokens(text: string): string[] {
  return [...text.matchAll(/var\(\s*(--(?:t|sp)-[a-z0-9-]+)\s*[,)]/g)].map((m) => m[1] ?? '');
}

/** The tokens the stylesheet defines in its `:root` block. */
function definedTokens(css: string): Set<string> {
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css.replace(/\/\*[\s\S]*?\*\//g, ''));
  return new Set([...(root?.[1] ?? '').matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1] ?? ''));
}

/**
 * What is wrong with one page's markup: a literal size or band spacing outside a drawing, a `data-drawing` on an
 * element that is not a named drawing root, and a token the stylesheet does not define.
 */
function markupProblems(html: string, defined: ReadonlySet<string>, file = 'page'): string[] {
  const problems: string[] = [];
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  let m: RegExpExecArray | null;
  const scan = (text: string, inDrawing: boolean): void => {
    const local: { name: string; drawing: boolean }[] = [];
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      if (m[0].startsWith('<!--')) continue;
      const closing = m[1] === '/';
      const name = (m[2] ?? '').toLowerCase();
      if (closing) {
        for (let i = local.length - 1; i >= 0; i--) {
          if (local[i]?.name === name) {
            local.length = i;
            break;
          }
        }
        continue;
      }
      const attrs = m[3] ?? '';
      const tag: Tag = { name, attrs, raw: m[0] };
      const drawingAttr = /(?:^|\s)data-drawing(?:\s|=|$)/.test(attrs);
      if (drawingAttr) {
        const classes = (attr(attrs, 'class') ?? '').split(/\s+/);
        if (!classes.some((c) => c in DRAWING_ROOTS)) {
          problems.push(`${file}: data-drawing on <${name}>, which is not a named drawing root`);
        }
      }
      const drawing = inDrawing || local.some((e) => e.drawing) || drawingAttr;
      if (!drawing) {
        const style = attr(attrs, 'style');
        if (style !== undefined) problems.push(...styleProblems(tag, style, file));
        const svgSize = attr(attrs, 'font-size');
        if (svgSize !== undefined && !ALLOWED_SIZE.test(svgSize.trim())) {
          problems.push(`${file}: <${name}> has font-size="${svgSize}"`);
        }
      }
      if (name === 'script' && /type\s*=\s*["']text\/x-template["']/.test(attrs)) {
        const end = text.indexOf('</script>', re.lastIndex);
        const body = text.slice(re.lastIndex, end);
        const saved = re.lastIndex;
        scan(body, drawing);
        re.lastIndex = saved + body.length;
        continue;
      }
      if (name === 'script' || name === 'style') {
        const end = text.indexOf(`</${name}>`, re.lastIndex);
        if (name === 'style' && !drawing) {
          const body = text.slice(re.lastIndex, end);
          for (const size of declared(body, 'font-size')) {
            if (!ALLOWED_SIZE.test(size)) problems.push(`${file}: <style> has font-size: ${size}`);
          }
        }
        re.lastIndex = end < 0 ? text.length : end;
        continue;
      }
      if (!VOID.has(name) && !SELF_CLOSING.test(m[0])) local.push({ name, drawing: drawingAttr });
    }
  };
  scan(html, false);
  for (const token of new Set(usedTokens(html))) {
    if (!defined.has(token)) problems.push(`${file}: var(${token}) is not defined in :root`);
  }
  return problems;
}

/** What is wrong with the stylesheet: a px `font-size` anywhere, and a token used but not defined. */
function cssProblems(css: string): string[] {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const problems: string[] = [];
  for (const size of declared(code, 'font-size')) {
    if (!ALLOWED_SIZE.test(size)) problems.push(`stylesheet: font-size: ${size}`);
  }
  const defined = definedTokens(css);
  for (const token of new Set(usedTokens(code))) {
    if (!defined.has(token)) problems.push(`stylesheet: var(${token}) is not defined in :root`);
  }
  return problems;
}

/** Every `.html` file under `site/`, as a path relative to it. */
function pagesUnder(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'assets' ? [] : pagesUnder(full, base);
    return entry.name.endsWith('.html') ? [full.slice(base.length + 1)] : [];
  });
}

const css = readFileSync(resolve(SITE, 'cloudbitmaps.css'), 'utf8');
const defined = definedTokens(css);

describe('site type and spacing scale', () => {
  it('the stylesheet defines the scale once and writes no literal font size elsewhere', () => {
    expect(cssProblems(css)).toEqual([]);
    for (const token of ['--t-body', '--t-cap', '--t-tagline', '--sp-band', '--gutter']) {
      expect(defined.has(token)).toBe(true);
    }
  });

  const pages = pagesUnder(SITE);
  it('finds the pages', () => {
    expect(pages.length).toBeGreaterThanOrEqual(8);
  });
  for (const page of pages) {
    it(`${page} uses the scale outside its drawings`, () => {
      expect(markupProblems(readFileSync(resolve(SITE, page), 'utf8'), defined, page)).toEqual([]);
    });
  }

  describe('refuses what drifts from the scale', () => {
    const bad = (html: string): string[] => markupProblems(html, defined);
    it('a literal font size', () => {
      expect(bad('<p style="font-size: 17px">x</p>')).not.toEqual([]);
      expect(bad('<p style="margin: 0; font-size: 13px; color: red">x</p>')).not.toEqual([]);
      expect(bad('<text font-size="12">x</text>')).not.toEqual([]);
      expect(bad('<style>p { font-size: 12px }</style>')).not.toEqual([]);
      expect(bad('<p style="font-size: calc(12px / var(--zoom-applied))">x</p>')).not.toEqual([]);
    });
    it('a literal font size inside the stepper template', () => {
      expect(
        bad(
          '<script type="text/x-template" id="t"><span style="font-size: 20px">x</span></script>',
        ),
      ).not.toEqual([]);
    });
    it('a band padding or a gutter written as a literal', () => {
      expect(bad('<section style="padding: 96px 28px">x</section>')).not.toEqual([]);
      expect(bad('<section style="padding: var(--sp-band) 28px">x</section>')).not.toEqual([]);
      expect(bad('<div style="max-width: 1200px; padding-bottom: 72px">x</div>')).not.toEqual([]);
      expect(bad('<footer style="margin-top: 64px">x</footer>')).not.toEqual([]);
    });
    it('data-drawing on an element that is not a named root', () => {
      expect(bad('<div class="card" data-drawing>x</div>')).not.toEqual([]);
    });
    it('a token that is not defined', () => {
      expect(bad('<p style="font-size: var(--t-bdy)">x</p>')).not.toEqual([]);
      expect(bad('<p style="padding: var(--sp-nope) 0">x</p>')).not.toEqual([]);
      expect(cssProblems(`${css}\n.x{font-size:12px}`)).not.toEqual([]);
      expect(cssProblems(`${css}\n.x{font-size:var(--t-nope)}`)).not.toEqual([]);
    });
  });

  describe('lets the look-alikes through', () => {
    const ok = (html: string): string[] => markupProblems(html, defined);
    it('em, inherit, tokens and line-height', () => {
      expect(ok('<code style="font-size: 0.88em">x</code>')).toEqual([]);
      expect(ok('<p style="font-size: inherit">x</p>')).toEqual([]);
      expect(ok('<p style="font-size: var(--t-body); line-height: 17px">x</p>')).toEqual([]);
      expect(ok('<p style="--tbl-min: 760px">x</p>')).toEqual([]);
    });
    it('small spacing, a card padding, and the tokens', () => {
      expect(ok('<div style="padding: 24px 0">x</div>')).toEqual([]);
      expect(ok('<div style="padding: 24px 28px">x</div>')).toEqual([]);
      expect(ok('<section style="padding: var(--sp-band) var(--gutter) 8px">x</section>')).toEqual(
        [],
      );
      expect(ok('<section style="padding: 48px var(--gutter) 28px">x</section>')).toEqual([]);
    });
    it('a literal inside a named drawing', () => {
      expect(
        ok(
          '<div class="hw-d" data-drawing><span style="font-size: 14px; padding: 96px 28px">x</span></div>',
        ),
      ).toEqual([]);
      expect(
        ok('<div class="hw-d" data-drawing><svg><text font-size="12">x</text></svg></div>'),
      ).toEqual([]);
    });
    it('the phone drawing is on the scale like any other markup', () => {
      const bad = (html: string): string[] => markupProblems(html, defined);
      expect(bad('<div class="hw-p" data-drawing>x</div>')).not.toEqual([]);
      expect(bad('<div class="hw-p"><b style="font-size: 15px">x</b></div>')).not.toEqual([]);
      expect(bad('<div class="hw-p"><b style="font-size: var(--t-small)">x</b></div>')).toEqual([]);
    });
    it('the size ends with the drawing', () => {
      const bad = (html: string): string[] => markupProblems(html, defined);
      expect(
        bad('<div class="hw-d" data-drawing><i></i></div><p style="font-size: 14px">x</p>'),
      ).not.toEqual([]);
    });
  });
});
