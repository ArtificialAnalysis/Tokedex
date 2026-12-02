// RFC 9110's Retry-After is a delay in seconds or an HTTP date. `Number` and
// `Date.parse` alone accept far more: `Number('')` is 0 and `Date.parse('-1')`
// is a date in 2001, so a blank or negative value read that way asks for an
// immediate retry. Only the forms below are read; anything else is no
// Retry-After at all, and the caller's own backoff applies.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const MONTH = MONTHS.join('|');
// Digits with an optional decimal fraction: a delay in seconds, or Anthropic's
// retry-after-ms in milliseconds, as the Python and Rust ports also read them.
const UNSIGNED_DECIMAL = /^\d+(?:\.\d+)?$/u;
// The three HTTP-date forms: IMF-fixdate, then the obsolete RFC 850 and asctime forms.
const IMF_FIXDATE = new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) (${MONTH}) (\\d{4}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$`, 'u');
const RFC_850 = new RegExp(`^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-(${MONTH})-(\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$`, 'u');
const ASCTIME = new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (${MONTH}) ( \\d|\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) (\\d{4})$`, 'u');

function utc(year: number, month: string, day: string, hour: string, minute: string, second: string): number | undefined {
  const monthIndex = MONTHS.indexOf(month as typeof MONTHS[number]);
  const [d, h, m, s] = [day, hour, minute, second].map((part) => Number(part.trim())) as [number, number, number, number];
  if (h > 23 || m > 59 || s > 60) return undefined;
  // setUTCFullYear, unlike Date.UTC, reads a year from 0 to 99 as written, not as 1900 to 1999.
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, d);
  // An impossible day, such as 30 Feb, rolls into the next month.
  if (date.getUTCDate() !== d) return undefined;
  // A leap second (60) is the first second of the next minute.
  return date.setUTCHours(h, m, s);
}

/** The instant an HTTP date names, in milliseconds since the epoch, or undefined when it is not one. */
function httpDate(text: string, now: number): number | undefined {
  let match = IMF_FIXDATE.exec(text);
  if (match !== null) return utc(Number(match[3]), match[2]!, match[1]!, match[4]!, match[5]!, match[6]!);
  match = RFC_850.exec(text);
  if (match !== null) {
    const current = new Date(now);
    const year = current.getUTCFullYear() - (current.getUTCFullYear() % 100) + Number(match[3]);
    const at = utc(year, match[2]!, match[1]!, match[4]!, match[5]!, match[6]!);
    // A date more than 50 years ahead is in the most recent past year with the
    // same two digits (RFC 9110): the whole instant is compared, not only the year.
    const fiftyYearsOn = new Date(now).setUTCFullYear(current.getUTCFullYear() + 50);
    return at !== undefined && at > fiftyYearsOn ? utc(year - 100, match[2]!, match[1]!, match[4]!, match[5]!, match[6]!) : at;
  }
  match = ASCTIME.exec(text);
  if (match !== null) return utc(Number(match[6]), match[1]!, match[2]!, match[3]!, match[4]!, match[5]!);
  return undefined;
}

/**
 * A provider's `Retry-After` header value in milliseconds, or undefined when
 * the response carries none that parses. A delay in seconds is rounded to the
 * millisecond, and an HTTP date counts from `now`, so a date already past is
 * zero. A blank, negative, signed, hexadecimal, exponent or otherwise
 * malformed value is undefined, never zero: it asks for no particular wait.
 */
export function parseRetryAfterMs(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.trim();
  if (UNSIGNED_DECIMAL.test(text)) return scaledDecimal(text, 3);
  const at = httpDate(text, now);
  return at === undefined ? undefined : Math.max(0, at - now);
}

/**
 * Anthropic's `retry-after-ms` header value, or undefined when it is not one:
 * unsigned decimal milliseconds, the grammar of a Retry-After delay, rounded
 * to the millisecond. A provider that sends it prefers it to Retry-After.
 */
export function parseRetryAfterMilliseconds(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.trim();
  return UNSIGNED_DECIMAL.test(text) ? scaledDecimal(text, 0) : undefined;
}

/**
 * An unsigned decimal times 10^places, rounded half up on its digits as
 * written: 0.5005 seconds is 501 ms, where the binary float 0.5005 × 1000
 * (500.4999…) would round down. Undefined past a number's range.
 */
function scaledDecimal(text: string, places: number): number | undefined {
  const [whole, fraction = ''] = text.split('.');
  const digits = fraction.padEnd(places + 1, '0');
  const value = Number(whole! + digits.slice(0, places)) + (digits[places]! >= '5' ? 1 : 0);
  return Number.isFinite(value) ? value : undefined;
}
