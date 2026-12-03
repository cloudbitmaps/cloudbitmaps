import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const lib = createRequire(import.meta.url)(resolve(ROOT, 'scripts/site-code-colors.cjs')) as {
  uncolour(html: string): string;
};

/**
 * What a check that reads code text out of a file should read. A site page holds its code samples with a
 * `<span class="tok-...">` around each coloured token, which splits a command or an import in the middle; this removes
 * those spans, and only those, so every other character and line stays where it was. Any other file is returned as
 * it is.
 */
export function pageText(rel: string, raw: string): string {
  return rel.endsWith('.html') ? lib.uncolour(raw) : raw;
}
