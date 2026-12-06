import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// How a billion-id record writes its numbers: no run of twelve or more digits (the leak scan reads one as an account
// identifier), every large integer a grouped string that reads back as the number it spells.
const require_ = createRequire(import.meta.url);
const { stringifyRecord, readCount } = require_('../../bench/lib/billion-record.cjs');

const TB = 1000 ** 4;
const worst = {
  expected: { count: 800_000_000, hi: 2 ** 53 - 1, lo: 9_007_199_254_740_000 },
  phases: {
    intersect: { runs: [{ result: { hi: 2 ** 53 - 1, lo: 304_624_435_200 }, ms: 1234.5 }] },
  },
  machineAtStart: { diskFreeBytes: 10 * TB, memoryTotalBytes: 18 * 1024 ** 3 },
  thresholds: { rssMaxBytes: 4 * 1024 ** 3, budgetMs: 9_000_000 },
  bytesSummed: 99_999_999_999,
  negative: -3_274_862_592_000,
};

describe('a billion-id record', () => {
  it('has no run of twelve or more decimal digits, with checksums near 2^53 and 10 TB of free disk', () => {
    const text = stringifyRecord(worst);
    expect(text).not.toMatch(/\d{12,}/);
    expect(text.endsWith('}\n')).toBe(true);
  });

  it('groups a large integer in threes, and leaves a smaller number a number', () => {
    const rec = JSON.parse(stringifyRecord(worst));
    expect(rec.machineAtStart.diskFreeBytes).toBe('10,000,000,000,000');
    expect(rec.negative).toBe('-3,274,862,592,000');
    expect(rec.expected.count).toBe(800_000_000);
    expect(rec.bytesSummed).toBe(99_999_999_999);
    expect(rec.phases.intersect.runs[0].ms).toBe(1234.5);
  });

  it('reads a grouped string back as the same number', () => {
    const rec = JSON.parse(stringifyRecord(worst));
    expect(readCount(rec.expected.hi)).toBe(worst.expected.hi);
    expect(readCount(rec.expected.lo)).toBe(worst.expected.lo);
    expect(readCount(rec.machineAtStart.diskFreeBytes)).toBe(10 * TB);
    expect(readCount(rec.negative)).toBe(worst.negative);
    expect(readCount(rec.expected.count)).toBe(800_000_000);
  });

  it('refuses a value that is not a count it writes', () => {
    for (const bad of ['12345', '1,23', 'abc', null, undefined, {}]) {
      expect(() => readCount(bad)).toThrow(TypeError);
    }
  });
});
