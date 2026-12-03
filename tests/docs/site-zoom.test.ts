import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The site's desktop scale is written once. `html { zoom: … }` lives inside `@media (pointer: fine)`, the one place
 * the stylesheet scales anything, and `--site-zoom` (the knob) is read only by the rule that copies it into the scale in
 * effect. A second `zoom:` declaration, or a size that divides by the knob itself instead of the scale in effect,
 * would scale a phone's page as well, because the knob is 0.75 on every device.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CSS_FILE = resolve(ROOT, 'site/cloudbitmaps.css');

/** What is wrong with a stylesheet's zoom, empty when nothing is. */
function zoomProblems(css: string): string[] {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const problems: string[] = [];

  const declarations = [...code.matchAll(/(?<![\w-])zoom\s*:/g)];
  if (declarations.length !== 1) {
    problems.push(`expected exactly one \`zoom:\` declaration, found ${declarations.length}`);
  }

  const media = /@media\s*\(\s*pointer\s*:\s*fine\s*\)\s*\{/.exec(code);
  if (media === null) {
    problems.push('no `@media (pointer: fine)` block');
  } else {
    let depth = 1;
    let end = media.index + media[0].length;
    while (depth > 0 && end < code.length) {
      if (code[end] === '{') depth += 1;
      if (code[end] === '}') depth -= 1;
      end += 1;
    }
    const inside = code.slice(media.index, end);
    const total = declarations.length;
    const within = [...inside.matchAll(/(?<![\w-])zoom\s*:/g)].length;
    if (total > 0 && within !== total) {
      problems.push('a `zoom:` declaration sits outside `@media (pointer: fine)`');
    }
    const uses = [...code.matchAll(/--site-zoom\b/g)];
    const usesInside = [...inside.matchAll(/--site-zoom\b/g)];
    const token = [...code.matchAll(/--site-zoom\s*:/g)];
    if (token.length !== 1) problems.push(`expected one --site-zoom token, found ${token.length}`);
    if (uses.length !== token.length + usesInside.length || usesInside.length !== 1) {
      problems.push(
        '`--site-zoom` appears somewhere other than its token and the one rule in `@media (pointer: fine)`',
      );
    }
  }
  return problems;
}

describe('site desktop scale', () => {
  const real = readFileSync(CSS_FILE, 'utf8');

  it('the real stylesheet declares one zoom, inside the pointer: fine media block', () => {
    expect(zoomProblems(real)).toEqual([]);
  });

  it('refuses a second zoom declaration', () => {
    expect(zoomProblems(`${real}\n.x{zoom:0.5}`)).not.toEqual([]);
    const inside = real.replace(/zoom:\s*var\(--zoom-applied\);/, '$& zoom: 1;');
    expect(inside).not.toBe(real);
    expect(zoomProblems(inside)).not.toEqual([]);
  });

  it('refuses a zoom outside the media block', () => {
    const moved = real.replace(/zoom:\s*var\(--zoom-applied\);/, '');
    expect(moved).not.toBe(real);
    expect(zoomProblems(`${moved}\nhtml{zoom:var(--zoom-applied)}`)).not.toEqual([]);
  });

  it('refuses a size divided by the knob itself', () => {
    expect(zoomProblems(`${real}\n.x{font-size:calc(12px / var(--site-zoom))}`)).not.toEqual([]);
  });
});

/** Every `.html` file under `site/`, as a path relative to it. */
function pagesUnder(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'assets' ? [] : pagesUnder(full, base);
    return entry.name.endsWith('.html') ? [full.slice(base.length + 1)] : [];
  });
}

/**
 * The viewport-relative lengths a page writes in its inline styles and `<style>` bodies that are not divided by
 * the scale in effect. The pages are edited by hand, so this is the realistic way the rule gets broken: `3vw`
 * would be 25% too wide on the desktop, where the scale is 0.75.
 */
function undividedViewportUnits(html: string): string[] {
  const styled = [
    ...[...html.matchAll(/\sstyle="([^"]*)"/g)].map((m) => m[1]!),
    ...[...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]!),
  ];
  const bad: string[] = [];
  for (const value of styled) {
    for (const m of value.matchAll(
      /\b\d+(?:\.\d+)?(?:vw|vh|vmin|vmax)\b(?!\s*\/\s*var\(--zoom-applied\))/g,
    )) {
      bad.push(m[0]);
    }
  }
  return bad;
}

describe('site pages divide viewport units by the desktop scale', () => {
  const pages = pagesUnder(resolve(ROOT, 'site'));

  it('finds the pages', () => {
    expect(pages).toContain('index.html');
    expect(pages).toContain('flavors/roaring.html');
  });

  it.each(pages)('%s has no undivided vw, vh, vmin or vmax', (page) => {
    expect(undividedViewportUnits(readFileSync(resolve(ROOT, 'site', page), 'utf8'))).toEqual([]);
  });

  it('refuses an undivided unit planted in an inline style and in a style body', () => {
    const real = readFileSync(resolve(ROOT, 'site/index.html'), 'utf8');
    const inline = real.replace('<body', '<body style="width: 3vw"');
    expect(inline).not.toBe(real);
    expect(undividedViewportUnits(inline)).toEqual(['3vw']);
    expect(undividedViewportUnits('<style>.a { height: 40.5vh }</style>')).toEqual(['40.5vh']);
  });

  it('accepts a unit divided by the scale in effect', () => {
    expect(
      undividedViewportUnits('<p style="font-size: calc(2.1vw / var(--zoom-applied))">x</p>'),
    ).toEqual([]);
  });
});
