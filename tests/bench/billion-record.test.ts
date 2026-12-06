import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// How a billion-id record writes its numbers: no run of twelve or more digits (the leak scan reads one as an account
// identifier), every large integer a grouped string that reads back as the number it spells.
const require_ = createRequire(import.meta.url);
const { stringifyRecord, readCount, FRACTION_PLACES } = require_(
  '../../bench/lib/billion-record.cjs',
);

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
    const bad = [
      '12345',
      '1,23',
      'abc',
      '001,000',
      '01,000',
      '-0',
      '+1,000',
      '1,000,',
      ',000',
      ' 1,000',
      '1,0000',
      '1.5',
      '',
      '9,007,199,254,740,992',
      '-9,007,199,254,740,992',
      '123,456,789,012,345,678,901',
      -0,
      1.5,
      2 ** 53,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
      {},
      10n,
    ];
    for (const value of bad) expect(() => readCount(value), String(value)).toThrow(TypeError);
  });

  it('reads the canonical forms, the safe-integer limits included', () => {
    expect(readCount('0')).toBe(0);
    expect(readCount('1,000')).toBe(1000);
    expect(readCount('999')).toBe(999);
    expect(readCount('-1,000')).toBe(-1000);
    expect(readCount('9,007,199,254,740,991')).toBe(2 ** 53 - 1);
    expect(readCount('-9,007,199,254,740,991')).toBe(-(2 ** 53 - 1));
    expect(readCount(7)).toBe(7);
  });

  it('writes a slow run’s ids a second with no run of twelve digits', () => {
    const slow = {
      idsPerSec: 123_456.789_012_345_6,
      tiny: 1 / 3,
      ms: 0.000_000_123_456_789_012,
      tinyId: Math.PI,
    };
    const text = stringifyRecord(slow);
    expect(text).not.toMatch(/\d{12,}/);
    const rec = JSON.parse(text);
    expect(rec.idsPerSec).toBe(123_456.789_012);
    expect(rec.tiny).toBe(0.333_333);
    expect(rec.ms).toBe(0);
    expect(rec.tinyId).toBe(3.141_593);
    for (const v of Object.values(rec)) {
      expect(String(v).split('.')[1]?.length ?? 0).toBeLessThanOrEqual(FRACTION_PLACES);
    }
  });

  it('writes a non-integer of 10^11 or more as a grouped integer, so no digit run forms', () => {
    const rec = JSON.parse(
      stringifyRecord({ big: 123_456_789_012.5, neg: -98_765_432_109_876.25 }),
    );
    expect(rec.big).toBe('123,456,789,013');
    expect(rec.neg).toBe('-98,765,432,109,876');
  });

  it('writes NaN and Infinity as null, JSON’s own rule, and refuses a bigint by field', () => {
    const rec = JSON.parse(stringifyRecord({ a: Number.NaN, b: Number.POSITIVE_INFINITY }));
    expect(rec).toEqual({ a: null, b: null });
    expect(() => stringifyRecord({ deep: { id: 10n } })).toThrow(/bigint at "id"/);
    expect(() => stringifyRecord({ list: [1n] })).toThrow(TypeError);
  });
});
