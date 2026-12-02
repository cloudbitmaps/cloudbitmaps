import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { MINOR_FEATURES } from '@/core/crbm/version';

/**
 * The feature-to-minor table in `docs/format.md` section 11 is the spec's statement of what stamp each feature needs.
 * The code's table, `MINOR_FEATURES`, is what the writer stamps and the reader checks, so the two are compared row for
 * row: a feature added in one place and not the other, or a minor changed in one, fails here.
 */
const page = readFileSync(join(__dirname, '..', '..', 'docs/format.md'), 'utf8');
const section = page.slice(
  page.indexOf('## 11. Versioning and compatibility'),
  page.indexOf('## 12. Reserved fields'),
);
const ROW = /^\| `([a-z-]+:[\w-]+)` \| [^|]+ \| (\d+) \|$/gm;
const rows = [...section.matchAll(ROW)].map((m) => [m[1] ?? '', Number(m[2])] as const);

describe('the spec feature-to-minor table equals the code', () => {
  it('lists the same features with the same minors, in the same order', () => {
    expect(rows).toEqual(MINOR_FEATURES.map((f) => [f.id, f.minor] as const));
  });

  it('has a row to compare', () => {
    expect(rows.length).toBeGreaterThan(0);
  });

  it('control: a row the code lacks is caught', () => {
    expect([...rows, ['flag:invented', 1] as const]).not.toEqual(
      MINOR_FEATURES.map((f) => [f.id, f.minor] as const),
    );
  });
});
