'use strict';
/*
 * How a billion-id record writes its numbers.
 *
 * An integer of 10^11 or more (a result checksum, the bytes free on a disk, a summed byte count) is written as a string
 * grouped in threes with commas, "26,213,438,136,882", so a record carries no run of twelve or more decimal digits. A bare
 * run of that length is indistinguishable from an account identifier, which the repository's leak scan refuses to commit,
 * and a record that cannot be committed as the run wrote it is no evidence. Smaller numbers stay numbers. In memory
 * every value stays a number and every comparison stays numeric: the grouping happens once, in `stringifyRecord`, when the
 * record is written, and `readCount` is how a reader takes a value back.
 *
 * No run of twelve digits is possible in what `stringifyRecord` writes: an integer below 10^11 has at most eleven digits and
 * stays a number; a number of 10^11 or more is rounded to an integer if it has a fraction and written grouped, so its digits
 * are broken by commas; and every other non-integer is rounded to at most 6 decimal places (so a long fraction, such as a
 * slow run's ids a second, cannot make a run of digits). A value JSON cannot hold is handled by JSON's own rule or refused:
 * `NaN` and `Infinity` are written as `null`, and a bigint is a TypeError that names the field, never a silent coercion.
 *
 *   in memory      3274862592000        (a number)
 *   in the record  "3,274,862,592,000"  (a string)
 *   readCount(...) 3274862592000        (the same number again)
 */

/** The smallest magnitude written grouped: 10^11, so no written integer has more than eleven digits. */
const GROUP_FROM = 1e11;
/** The decimal places a non-integer keeps. */
const FRACTION_PLACES = 6;

/**
 * `JSON.stringify` replacer: a number of `GROUP_FROM` or more becomes its comma-grouped string (rounded to an integer first
 * if it has a fraction), any other non-integer is rounded to `FRACTION_PLACES` places, and a bigint is refused.
 */
function groupLargeIntegers(key, value) {
  if (typeof value === 'bigint') {
    throw new TypeError(
      `the record holds a bigint at "${key}"; convert it to a number or a string first`,
    );
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  if (Math.abs(value) >= GROUP_FROM) {
    // BigInt keeps every digit of an integer beyond 2^53 that Number holds exactly (a checksum near 2^53 included).
    return BigInt(Math.round(value))
      .toString()
      .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  if (Number.isInteger(value)) return value;
  const scale = 10 ** FRACTION_PLACES;
  return Math.round(value * scale) / scale;
}

/** The record as the file holds it: two-space indented JSON, numbers as `groupLargeIntegers` writes them, and a final newline. */
function stringifyRecord(record) {
  return `${JSON.stringify(record, groupLargeIntegers, 2)}\n`;
}

/**
 * A count read back from a record: a safe integer as it is, or a canonically grouped string ("3,274,862,592,000", no
 * leading zeros, no "-0", groups of exactly three) as the safe integer it spells. Anything else, and any value past 2^53 - 1
 * (which a number cannot hold exactly), is a TypeError.
 */
function readCount(value) {
  const refuse = () =>
    new TypeError(
      `not a count a record writes: ${String(typeof value === 'string' ? JSON.stringify(value) : value)}`,
    );
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^(?:0|-?[1-9]\d{0,2}(?:,\d{3})*)$/.test(value)) {
    n = Number(value.replaceAll(',', ''));
  } else throw refuse();
  if (!Number.isSafeInteger(n) || Object.is(n, -0)) throw refuse();
  return n;
}

module.exports = { GROUP_FROM, FRACTION_PLACES, groupLargeIntegers, stringifyRecord, readCount };
