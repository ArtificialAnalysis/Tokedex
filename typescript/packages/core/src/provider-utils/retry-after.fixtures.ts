// The Retry-After values spec/failover.md reads, and what each one reads as.
// The expected values are written by hand, never computed by the parser, and
// exported to conformance/vectors/provider-routing/retry-after.json, so every
// port's parser is held to the same table.

/** The instant every case reads an HTTP date from: Friday 6 November 2026, 08:49:30 GMT. */
export const RETRY_AFTER_NOW = Date.UTC(2026, 10, 6, 8, 49, 30);

/** A header value, and the milliseconds it asks for. */
export interface RetryAfterCase {
  /** The `Retry-After` header value, or null when the response has none. */
  readonly value: string | null;
  /** The wait it asks for, or null when it is no Retry-After and the backoff applies. */
  readonly expectedMs: number | null;
}

/** Unsigned decimal seconds, rounded to the millisecond; surrounding space is trimmed. */
export const RETRY_AFTER_DELAY_CASES: readonly RetryAfterCase[] = [
  { value: '5', expectedMs: 5_000 },
  { value: '0', expectedMs: 0 },
  { value: ' 7 ', expectedMs: 7_000 },
  { value: '1.5', expectedMs: 1_500 },
  { value: '0.5', expectedMs: 500 },
  { value: '0.0004', expectedMs: 0 },
  { value: '86400', expectedMs: 86_400_000 },
  // Half a millisecond rounds up, as JavaScript's Math.round does.
  { value: '0.0005', expectedMs: 1 },
  // Rounded on the digits as written, not on a binary float, where 0.5005 × 1000 is 500.4999…
  { value: '0.5005', expectedMs: 501 },
  { value: '0.00049999999999999999', expectedMs: 0 },
];

/** The three HTTP-date forms, counted from now; a date already past is zero. */
export const RETRY_AFTER_DATE_CASES: readonly RetryAfterCase[] = [
  // The same instant, 7 seconds after now, in IMF-fixdate, RFC 850 and asctime form.
  { value: 'Fri, 06 Nov 2026 08:49:37 GMT', expectedMs: 7_000 },
  { value: 'Friday, 06-Nov-26 08:49:37 GMT', expectedMs: 7_000 },
  { value: 'Fri Nov  6 08:49:37 2026', expectedMs: 7_000 },
  // asctime pads a day below 10 with a space, or writes it with two digits.
  { value: 'Fri Nov 06 08:49:37 2026', expectedMs: 7_000 },
  { value: 'Thu, 05 Nov 2026 08:49:37 GMT', expectedMs: 0 },
  // A two-digit year more than 50 years ahead is the last century's.
  { value: 'Sunday, 06-Nov-94 08:49:37 GMT', expectedMs: 0 },
  // Up to 50 years ahead it is this century's. The whole instant is compared,
  // not only the year: exactly 50 years ahead stays, a second more is 1976.
  { value: 'Thursday, 06-Nov-70 08:49:37 GMT', expectedMs: 1_388_534_407_000 },
  { value: 'Friday, 06-Nov-76 08:49:30 GMT', expectedMs: 1_577_923_200_000 },
  { value: 'Friday, 06-Nov-76 08:49:31 GMT', expectedMs: 0 },
  // A leap second at the end of 9999 is the first instant of 10000.
  { value: 'Fri, 31 Dec 9999 23:59:60 GMT', expectedMs: 251_608_345_830_000 },
  // A year from 0 to 99 is read as written; year 0 is a leap year.
  { value: 'Tue, 29 Feb 0000 00:00:00 GMT', expectedMs: 0 },
  // The weekday is not checked against the date.
  { value: 'Mon, 06 Nov 2026 08:49:37 GMT', expectedMs: 7_000 },
];

/** Values that are no Retry-After: blank, signed, not plain decimal, or almost an HTTP date. */
export const RETRY_AFTER_REFUSED_CASES: readonly RetryAfterCase[] = [
  null, '', '   ', '-1', '-0', '+5', '1e1', '1e3', '0x10', '.5', '5.', '1_0', 'Infinity', 'NaN', '5 s', 'soon', 'foo 1',
  // Dates that are almost HTTP dates: lower case, an impossible day or hour, a T for the space, a missing or other zone, ISO form.
  'fri, 06 Nov 2026 08:49:37 GMT', 'Fri, 30 Feb 2026 08:49:37 GMT', 'Fri, 00 Nov 2026 08:49:37 GMT', 'Fri, 06 Nov 2026 24:00:00 GMT',
  'Friday, 06-Nov-26T08:49:37 GMT',
  'Fri, 06 Nov 2026 08:49:37', 'Fri, 06 Nov 2026 08:49:37 +0000', '06 Nov 2026 08:49:37 GMT', '2026-11-06T08:49:37Z',
].map((value) => ({ value, expectedMs: null }));

/** Anthropic's `retry-after-ms`: the same unsigned decimals, read as milliseconds; anything else is no hint. */
export const RETRY_AFTER_MS_CASES: readonly RetryAfterCase[] = [
  { value: '7', expectedMs: 7 },
  { value: '0', expectedMs: 0 },
  { value: ' 250 ', expectedMs: 250 },
  { value: '1.5', expectedMs: 2 },
  { value: '0.4', expectedMs: 0 },
  { value: '2.5', expectedMs: 3 },
  // As written, not as the nearest binary float, which is 0.5.
  { value: '0.49999999999999999', expectedMs: 0 },
  ...[null, '', '-1', '-0', '+5', '1e1', '5.', '.5', '1_0', '0x10', 'Infinity', 'NaN', '5 ms']
    .map((value) => ({ value, expectedMs: null })),
];
