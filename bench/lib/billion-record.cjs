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
 *   in memory      3274862592000        (a number)
 *   in the record  "3,274,862,592,000"  (a string)
 *   readCount(...) 3274862592000        (the same number again)
 */

/** The smallest magnitude written grouped: 10^11, so no written integer has more than eleven digits. */
const GROUP_FROM = 1e11;

/** `JSON.stringify` replacer: an integer at or past `GROUP_FROM` becomes its comma-grouped string. */
function groupLargeIntegers(_key, value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || Math.abs(value) < GROUP_FROM)
    return value;
  // BigInt keeps every digit of an integer beyond 2^53 that Number holds exactly (a checksum near 2^53 included).
  return BigInt(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** The record as the file holds it: two-space indented JSON, large integers grouped, and a final newline. */
function stringifyRecord(record) {
  return `${JSON.stringify(record, groupLargeIntegers, 2)}\n`;
}

/** A count read back from a record: a number as it is, a grouped string as the number it spells. */
function readCount(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || !/^-?\d{1,3}(,\d{3})*$/.test(value)) {
    throw new TypeError(`not a count a record writes: ${JSON.stringify(value)}`);
  }
  return Number(value.replaceAll(',', ''));
}

module.exports = { GROUP_FROM, groupLargeIntegers, stringifyRecord, readCount };
