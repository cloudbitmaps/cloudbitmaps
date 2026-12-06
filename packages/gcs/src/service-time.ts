/**
 * Strict readers for the two time formats a storage service's answers carry, so a malformed value is refused and never
 * read as an age: a bare `'2099'` or `'1'`, or a date with no zone (which `Date.parse` takes as this machine's local
 * time), would otherwise pass.
 */

const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** The milliseconds of an HTTP date (`Thu, 03 Dec 2026 10:00:07 GMT`, the IMF-fixdate form), or `undefined`. */
export function parseHttpDate(text: unknown): number | undefined {
  if (typeof text !== 'string' || !HTTP_DATE.test(text)) return undefined;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
}

const RFC_3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** The milliseconds of an RFC 3339 time that carries `Z` or an offset (`2026-12-03T10:00:07.123Z`), or `undefined`. */
export function parseRfc3339(text: unknown): number | undefined {
  if (typeof text !== 'string' || !RFC_3339.test(text)) return undefined;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
}
