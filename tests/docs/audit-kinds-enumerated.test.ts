import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Pages that enumerate the audit event kinds must enumerate ALL of them.
 *
 * WHY THIS EXISTS. Several surfaces promise a complete list. `docs/guide/dashboards.md` introduces "what lands in the log" the same way, and the
 * observability guide's table of kinds, the API reference's compliance-trail row and both copies of the privacy
 * note, the one npm ships included, each list them. A list in any of them that names five of the seven kinds reads as
 * complete, and leaving out `segment.rollback` or `segment.load-refused` is not cosmetic.
 *
 * `segment.rollback` records an operator moving the pointer BACKWARDS, and the disaster-recovery guide tells
 * operators it is the one event whose effect cannot be reconstructed from the objects in the bucket — so a
 * compliance reader building a trail from a list without it would leave out the one event that cannot be rebuilt from the bucket.
 * `segment.load-refused` is how a refused load is distinguished from a job that never ran; without it, the
 * absence of a `segment.publish` means two different things.
 *
 * The site's architecture page was held here for the list in its full record; the record was removed on the
 * maintainer's decision and the designed page names no audit kind, so it is no longer a page that enumerates them.
 *
 * The list is DERIVED from `audit.ts` rather than restated here, so a new kind is covered on the day it is
 * added rather than on the day someone remembers these pages exist.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Every `readonly kind: '…'` in the audit record union. */
function auditKinds(): string[] {
  const src = readFileSync(join(ROOT, 'packages/core/src/core/audit.ts'), 'utf8');
  return [...new Set([...src.matchAll(/readonly kind: '([a-z.-]+)'/g)].map((m) => m[1] as string))];
}

/** Pages whose wording promises the whole set. */
const ENUMERATING_PAGES = [
  'PRIVACY.md',
  join('packages', 'roaring', 'PRIVACY.md'),
  join('docs', 'guide', 'api-reference.md'),
  join('docs', 'guide', 'dashboards.md'),
  join('docs', 'guide', 'observability.md'),
] as const;

describe('a page that lists the audit kinds lists all of them', () => {
  const kinds = auditKinds();

  it('finds the kinds in the source, so this cannot pass vacuously', () => {
    // If the union is ever restructured, an empty list would make every assertion below trivially true.
    expect(kinds.length).toBeGreaterThanOrEqual(7);
    expect(kinds).toContain('segment.publish');
    expect(kinds).toContain('segment.rollback');
    expect(kinds).toContain('segment.load-refused');
  });

  it.each(ENUMERATING_PAGES)('%s names every audit kind', (page) => {
    const src = readFileSync(join(ROOT, page), 'utf8');
    const missing = kinds.filter((k) => !src.includes(k));
    expect(
      missing,
      `${page} enumerates the audit kinds but omits ${missing.join(', ')}. Either name them, or reword so ` +
        'the page no longer promises a complete list.',
    ).toEqual([]);
  });
});
