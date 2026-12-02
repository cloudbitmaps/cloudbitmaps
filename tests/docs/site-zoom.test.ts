import { readFileSync } from 'node:fs';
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
