//! Retry policy + backoff — direct port of `core/src/internal/retry.ts`.
//!
//! [`is_retryable`] (the pure predicate) lives in [`crate::errors`] and is
//! re-exported here for convenience; this module owns the [`RetryPolicy`] and
//! the [`backoff_for_attempt`] math. Both are pure and table-tested.
//!
//! The RNG is an injectable seam — a `FnMut() -> f64` yielding a value in
//! `[0, 1)`, mirroring the TS `rng: () => number` determinism hook. Production
//! callers pass [`thread_rng_unit`] (a thin wrapper over `rand::thread_rng`);
//! tests pass a seeded `ChaCha8Rng` (or an exact closure) for reproducibility.

use std::time::{SystemTime, UNIX_EPOCH};

use crate::errors::RouterError;
pub use crate::errors::is_retryable;

/// Retry configuration. Faithful to the TS `RetryPolicy` interface.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RetryPolicy {
    /// Maximum number of attempts within a single route (1 = no retry).
    pub max_attempts: u32,
    /// Backoff before the first retry, in milliseconds.
    pub initial_backoff_ms: u64,
    /// Upper bound on any single backoff, in milliseconds.
    pub max_backoff_ms: u64,
    /// Exponential growth factor per attempt.
    pub backoff_multiplier: f64,
    /// Jitter fraction in `0..=1` — the backoff is perturbed by ±(jitter × base).
    pub jitter: f64,
}

impl RetryPolicy {
    /// The default policy. Faithful to TS `DEFAULT_RETRY_POLICY`
    /// (`maxAttempts: 3, initialBackoffMs: 250, maxBackoffMs: 8_000,
    /// backoffMultiplier: 2, jitter: 0.25`).
    pub const DEFAULT: RetryPolicy = RetryPolicy {
        max_attempts: 3,
        initial_backoff_ms: 250,
        max_backoff_ms: 8_000,
        backoff_multiplier: 2.0,
        jitter: 0.25,
    };
}

impl Default for RetryPolicy {
    fn default() -> Self {
        RetryPolicy::DEFAULT
    }
}

/// Compute the backoff (in milliseconds) before the given zero-based `attempt`.
/// Direct port of TS `backoffForAttempt`.
///
/// If the provider advised a retry delay (`Provider { retry_after_ms: Some, .. }`),
/// that wins — capped at `max_backoff_ms`. Otherwise the backoff is exponential
/// (`initial × multiplier^attempt`, capped at `max_backoff_ms`) with symmetric
/// jitter in `[-jitter×base, +jitter×base]`, clamped to `>= 0` and rounded to the
/// nearest whole millisecond.
///
/// `rng` is the injectable determinism seam: a closure yielding a value in
/// `[0, 1)` (e.g. `|| chacha.gen::<f64>()`).
#[must_use]
pub fn backoff_for_attempt(
    policy: &RetryPolicy,
    attempt: u32,
    error: &RouterError,
    mut rng: impl FnMut() -> f64,
) -> u64 {
    // If the provider told us when to retry, honor that (with cap).
    if let RouterError::Provider {
        retry_after_ms: Some(ms),
        ..
    } = error
    {
        return (*ms).min(policy.max_backoff_ms);
    }
    let base = (policy.initial_backoff_ms as f64 * policy.backoff_multiplier.powi(attempt as i32))
        .min(policy.max_backoff_ms as f64);
    let jitter_range = base * policy.jitter;
    // jitter in [-jitterRange, +jitterRange]
    let jitter = (rng() * 2.0 - 1.0) * jitter_range;
    (base + jitter).round().max(0.0) as u64
}

/// Production RNG seam: a closure yielding `f64` in `[0, 1)` from the thread-local
/// PRNG. Mirrors the TS `Math.random` default. Tests inject a seeded
/// `ChaCha8Rng`-backed closure instead.
pub fn thread_rng_unit() -> impl FnMut() -> f64 {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    move || rng.r#gen::<f64>()
}

/// Parse a `Retry-After` header value into milliseconds. Direct port of
/// `parseRetryAfterMs`, supporting both RFC 7231 forms:
///
/// - **delay-seconds**: unsigned decimal seconds (ASCII digits with an
///   optional fraction) become `round(seconds × 1000)`.
/// - **HTTP-date**: the absolute instant the resource is next available, as
///   IMF-fixdate, RFC 850 or asctime, case-sensitive and in GMT; the delay is
///   `max(0, date − now)` in milliseconds (a date already in the past clamps
///   to `0`, mirroring TS's `Math.max(0, asDate - Date.now())`).
///
/// Blank, signed, exponent or otherwise malformed input yields `None`, never
/// zero, so the caller's backoff applies. The unit (ms) matches
/// [`RouterError::Provider`]'s `retry_after_ms`, which feeds
/// [`backoff_for_attempt`].
///
/// This convenience wrapper reads the wall clock via [`SystemTime::now`]; the
/// date-form delta is delegated to [`parse_retry_after_ms_at`], which takes an
/// explicit `now` so the date branch is deterministically testable.
#[must_use]
pub fn parse_retry_after_ms(value: Option<&str>) -> Option<u64> {
    parse_retry_after_ms_at(value, SystemTime::now())
}

/// [`parse_retry_after_ms`] with an injected `now`, isolating the wall-clock
/// dependency so the HTTP-date branch can be tested against a fixed reference.
#[must_use]
pub fn parse_retry_after_ms_at(value: Option<&str>, now: SystemTime) -> Option<u64> {
    let raw = value?.trim();
    // delay-seconds form (the common case): unsigned decimal seconds only. A
    // sign, an exponent, a bare or trailing point and `inf` are malformed, not
    // a number `f64` would also read, and fall through to the date form, which
    // refuses them as well.
    if is_unsigned_decimal(raw) {
        return decimal_ms(raw, 3);
    }
    // HTTP-date form: delta from `now`, clamped at 0.
    let now_ms = match now.duration_since(UNIX_EPOCH) {
        Ok(since) => i64::try_from(since.as_millis()).ok()?,
        Err(before) => -i64::try_from(before.duration().as_millis()).ok()?,
    };
    let at = http_date_ms(raw.as_bytes(), now_ms)?;
    u64::try_from(at.saturating_sub(now_ms).max(0)).ok()
}

/// Anthropic's `retry-after-ms` hint: unsigned decimal milliseconds, read with
/// the grammar of `Retry-After`'s delay-seconds. Anything else yields `None`.
#[must_use]
pub fn parse_retry_after_milliseconds(value: Option<&str>) -> Option<u64> {
    let raw = value?.trim();
    if is_unsigned_decimal(raw) {
        decimal_ms(raw, 0)
    } else {
        None
    }
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const DAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const LONG_DAYS: [&str; 7] = [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
];
const DAY_MS: i64 = 86_400_000;

/// The instant an HTTP date names, in milliseconds since the epoch, or `None`
/// when it is not one: IMF-fixdate, RFC 850 or asctime, case-sensitive and in
/// GMT, as `parseRetryAfterMs` reads them. The weekday is not checked against
/// the date.
fn http_date_ms(text: &[u8], now_ms: i64) -> Option<i64> {
    if let Some([day, month, year, hour, minute, second]) = imf_fixdate(text) {
        return utc_ms(i64::from(year), month, day, hour, minute, second);
    }
    if let Some([day, month, two_digit_year, hour, minute, second]) = rfc_850(text) {
        let (current, now_month, now_day) = civil_from_days(now_ms.div_euclid(DAY_MS));
        let year = current - current.rem_euclid(100) + i64::from(two_digit_year);
        let at = utc_ms(year, month, day, hour, minute, second)?;
        // A date more than 50 years ahead is in the most recent past year with
        // the same two digits (RFC 9110): the whole instant is compared, not
        // only the year.
        let fifty_years_on =
            days_from_civil(current + 50, now_month, now_day) * DAY_MS + now_ms.rem_euclid(DAY_MS);
        return if at > fifty_years_on {
            utc_ms(year - 100, month, day, hour, minute, second)
        } else {
            Some(at)
        };
    }
    if let Some([month, day, hour, minute, second, year]) = asctime(text) {
        return utc_ms(i64::from(year), month, day, hour, minute, second);
    }
    None
}

/// `Sun, 06 Nov 1994 08:49:37 GMT`: day, month, year, hour, minute, second.
fn imf_fixdate(text: &[u8]) -> Option<[u32; 6]> {
    let mut at = Cursor(text);
    at.one_of(&DAYS)?;
    at.tag(b", ")?;
    let day = at.number(2)?;
    at.tag(b" ")?;
    let month = at.one_of(&MONTHS)?;
    at.tag(b" ")?;
    let year = at.number(4)?;
    at.tag(b" ")?;
    let [hour, minute, second] = at.time()?;
    at.tag(b" GMT")?;
    at.end([day, month, year, hour, minute, second])
}

/// `Sunday, 06-Nov-94 08:49:37 GMT`: day, month, two-digit year, hour, minute, second.
fn rfc_850(text: &[u8]) -> Option<[u32; 6]> {
    let mut at = Cursor(text);
    at.one_of(&LONG_DAYS)?;
    at.tag(b", ")?;
    let day = at.number(2)?;
    at.tag(b"-")?;
    let month = at.one_of(&MONTHS)?;
    at.tag(b"-")?;
    let year = at.number(2)?;
    at.tag(b" ")?;
    let [hour, minute, second] = at.time()?;
    at.tag(b" GMT")?;
    at.end([day, month, year, hour, minute, second])
}

/// `Sun Nov  6 08:49:37 1994`: month, day, hour, minute, second, year.
fn asctime(text: &[u8]) -> Option<[u32; 6]> {
    let mut at = Cursor(text);
    at.one_of(&DAYS)?;
    at.tag(b" ")?;
    let month = at.one_of(&MONTHS)?;
    at.tag(b" ")?;
    // A day below 10 is padded with a space or written with two digits.
    let day = if at.tag(b" ").is_some() {
        at.number(1)?
    } else {
        at.number(2)?
    };
    at.tag(b" ")?;
    let [hour, minute, second] = at.time()?;
    at.tag(b" ")?;
    let year = at.number(4)?;
    at.end([month, day, hour, minute, second, year])
}

/// What is left of an HTTP date to read.
struct Cursor<'a>(&'a [u8]);

impl Cursor<'_> {
    fn tag(&mut self, tag: &[u8]) -> Option<()> {
        self.0 = self.0.strip_prefix(tag)?;
        Some(())
    }

    /// The 1-based position of the name the text starts with.
    fn one_of(&mut self, names: &[&str]) -> Option<u32> {
        let index = names
            .iter()
            .position(|name| self.0.starts_with(name.as_bytes()))?;
        self.0 = &self.0[names[index].len()..];
        u32::try_from(index + 1).ok()
    }

    /// Exactly `width` ASCII digits.
    fn number(&mut self, width: usize) -> Option<u32> {
        let digits = self.0.get(..width)?;
        if !digits.iter().all(u8::is_ascii_digit) {
            return None;
        }
        self.0 = &self.0[width..];
        Some(
            digits
                .iter()
                .fold(0, |value, digit| value * 10 + u32::from(digit - b'0')),
        )
    }

    /// `HH:MM:SS`.
    fn time(&mut self) -> Option<[u32; 3]> {
        let hour = self.number(2)?;
        self.tag(b":")?;
        let minute = self.number(2)?;
        self.tag(b":")?;
        Some([hour, minute, self.number(2)?])
    }

    fn end<T>(&self, value: T) -> Option<T> {
        self.0.is_empty().then_some(value)
    }
}

/// Milliseconds since the epoch of a proleptic Gregorian UTC date and time, or
/// `None` for an impossible day, such as 30 Feb, or time. A leap second (60)
/// is the first second of the next minute.
fn utc_ms(year: i64, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> Option<i64> {
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in_month = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    if day == 0 || day > days_in_month || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let seconds = i64::from(hour * 3600 + minute * 60 + second);
    Some(days_from_civil(year, month, day) * DAY_MS + seconds * 1000)
}

/// Days from 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's
/// `days_from_civil`). A day past its month's end rolls into the next month.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((i64::from(month) + 9) % 12) + 2) / 5 + i64::from(day) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// The year, month and day of a count of days from 1970-01-01 (Howard
/// Hinnant's `civil_from_days`).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let days = days + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    // Both are in range by construction: a month is 1 to 12, a day 1 to 31.
    (
        year,
        u32::try_from(month).unwrap_or(1),
        u32::try_from(day).unwrap_or(1),
    )
}

/// ASCII digits with an optional decimal fraction of at least one digit.
fn is_unsigned_decimal(text: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    match text.split_once('.') {
        Some((whole, fraction)) => digits(whole) && digits(fraction),
        None => digits(text),
    }
}

/// An unsigned decimal times 10^`places`, rounded half up on its digits as
/// written: `0.5005` seconds is 501 ms, where the `f64` product `0.5005 * 1000`
/// (500.4999…) would round down. `None` when it overflows `f64`, as TypeScript
/// reads it; past `u64` it saturates.
fn decimal_ms(text: &str, places: usize) -> Option<u64> {
    let scale = (0..places).fold(1.0_f64, |scale, _| scale * 10.0);
    if !(text.parse::<f64>().ok()? * scale).is_finite() {
        return None;
    }
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    let scaled = fraction.bytes().chain(std::iter::repeat(b'0')).take(places);
    let ms = whole.bytes().chain(scaled).fold(0_u64, |ms, digit| {
        ms.saturating_mul(10)
            .saturating_add(u64::from(digit - b'0'))
    });
    let round_up = fraction
        .as_bytes()
        .get(places)
        .is_some_and(|digit| *digit >= b'5');
    Some(ms.saturating_add(u64::from(round_up)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::errors::{NetworkErrorSubkind, ProviderErrorSubkind};
    use rand::{Rng, SeedableRng};
    use rand_chacha::ChaCha8Rng;

    fn provider_err(retry_after_ms: Option<u64>) -> RouterError {
        RouterError::Provider {
            admitted_fidelity: None,
            credential_fault: false,
            signed_state_rejected: false,
            client_safe_detail: None,
            upstream: None,

            invalid_response: false,
            subkind: ProviderErrorSubkind::RateLimit,
            provider: "p".into(),
            model: "m".into(),
            status_code: Some(429),
            message: "slow down".into(),
            provider_code: None,
            provider_type: None,
            retry_after_ms,
            request_id: None,
            raw: None,
        }
    }

    fn network_err() -> RouterError {
        RouterError::Network {
            admitted_fidelity: None,

            subkind: NetworkErrorSubkind::Other,
            provider: "p".into(),
            model: "m".into(),
            message: "boom".into(),
            source: None,
        }
    }

    // rng() == 0.5 ⇒ jitter factor (0.5*2 - 1) == 0 ⇒ backoff == base exactly.
    // base = 250 * 2^attempt, capped at 8000.
    #[test]
    fn zero_jitter_midpoint_gives_exact_base() {
        let p = RetryPolicy::DEFAULT;
        let err = network_err();
        let cases = [
            (0u32, 250u64),
            (1, 500),
            (2, 1000),
            (3, 2000),
            (4, 4000),
            (5, 8000),
            (6, 8000),
        ];
        for (attempt, expected) in cases {
            let got = backoff_for_attempt(&p, attempt, &err, || 0.5);
            assert_eq!(
                got, expected,
                "attempt {attempt}: base should equal {expected}"
            );
        }
    }

    // rng() == 1.0 ⇒ jitter factor +1 ⇒ base + jitter*base = base*(1+jitter).
    #[test]
    fn max_jitter_adds_full_range() {
        let p = RetryPolicy::DEFAULT;
        let err = network_err();
        // attempt 0: base 250, +0.25*250 = +62.5 → round(312.5) = 313 (half-up).
        assert_eq!(backoff_for_attempt(&p, 0, &err, || 1.0), 313);
        // attempt 2: base 1000, +250 → 1250.
        assert_eq!(backoff_for_attempt(&p, 2, &err, || 1.0), 1250);
    }

    // rng() == 0.0 ⇒ jitter factor -1 ⇒ base - jitter*base = base*(1-jitter).
    #[test]
    fn min_jitter_subtracts_full_range() {
        let p = RetryPolicy::DEFAULT;
        let err = network_err();
        // attempt 0: base 250, -62.5 → round(187.5) = 188 (half-up).
        assert_eq!(backoff_for_attempt(&p, 0, &err, || 0.0), 188);
        // attempt 2: base 1000, -250 → 750.
        assert_eq!(backoff_for_attempt(&p, 2, &err, || 0.0), 750);
    }

    #[test]
    fn backoff_never_negative() {
        // A pathological policy where jitter could push below zero is clamped.
        let p = RetryPolicy {
            jitter: 2.0,
            ..RetryPolicy::DEFAULT
        };
        let err = network_err();
        // base 250, jitter range 500, factor -1 → 250 - 500 = -250 → clamp 0.
        assert_eq!(backoff_for_attempt(&p, 0, &err, || 0.0), 0);
    }

    #[test]
    fn base_is_capped_at_max_backoff_before_jitter() {
        let p = RetryPolicy::DEFAULT;
        let err = network_err();
        // attempt 10: 250*2^10 = 256000, capped at 8000; with rng 0.5 → 8000.
        assert_eq!(backoff_for_attempt(&p, 10, &err, || 0.5), 8000);
    }

    #[test]
    fn provider_retry_after_overrides_and_caps() {
        let p = RetryPolicy::DEFAULT;
        // Under the cap: honored verbatim regardless of attempt/jitter.
        assert_eq!(
            backoff_for_attempt(&p, 5, &provider_err(Some(1500)), || 0.0),
            1500
        );
        // Over the cap: clamped to max_backoff_ms.
        assert_eq!(
            backoff_for_attempt(&p, 0, &provider_err(Some(60_000)), || 0.999),
            8000
        );
    }

    #[test]
    fn no_retry_after_falls_back_to_exponential() {
        let p = RetryPolicy::DEFAULT;
        // Provider error without retry_after_ms → exponential path (base at 0.5).
        assert_eq!(backoff_for_attempt(&p, 1, &provider_err(None), || 0.5), 500);
    }

    // The seam is genuinely deterministic when fed a seeded ChaCha8Rng: same seed
    // → identical sequence of backoffs (mirrors the TS `rng:()=>number` hook).
    #[test]
    fn seeded_chacha_is_reproducible_and_bounded() {
        let p = RetryPolicy::DEFAULT;
        let err = network_err();

        let run = || {
            let mut rng = ChaCha8Rng::seed_from_u64(42);
            (0..5)
                .map(|attempt| backoff_for_attempt(&p, attempt, &err, || rng.r#gen::<f64>()))
                .collect::<Vec<_>>()
        };
        let first = run();
        let second = run();
        assert_eq!(first, second, "same seed → identical backoff sequence");

        // Each backoff stays within [base*(1-jitter), base*(1+jitter)] rounded.
        for (attempt, &got) in first.iter().enumerate() {
            let base = (250.0_f64 * 2f64.powi(attempt as i32)).min(8000.0);
            let lo = (base * (1.0 - 0.25)).round() as u64;
            let hi = (base * (1.0 + 0.25)).round() as u64;
            assert!(
                (lo..=hi).contains(&got),
                "attempt {attempt}: {got} not in {lo}..={hi}"
            );
        }
    }

    #[test]
    fn parses_retry_after_seconds_to_millis() {
        assert_eq!(parse_retry_after_ms(Some("5")), Some(5000));
        assert_eq!(parse_retry_after_ms(Some("0")), Some(0));
        assert_eq!(parse_retry_after_ms(Some("1.5")), Some(1500));
        // A bare negative / non-finite number is not a delay and not a date → None.
        assert_eq!(parse_retry_after_ms(Some("-3")), None);
        assert_eq!(parse_retry_after_ms(None), None);
    }

    #[test]
    fn parses_retry_after_http_date_relative_to_now() {
        use std::time::Duration;

        // A fixed reference instant, the IMF-fixdate below, so the computed
        // delta is deterministic and independent of the wall clock.
        let date = "Wed, 21 Oct 2026 07:28:00 GMT";
        let target = UNIX_EPOCH + Duration::from_secs(1_792_567_680);

        // `now` is 30s before the target → ~30000 ms.
        let now = target - Duration::from_secs(30);
        assert_eq!(parse_retry_after_ms_at(Some(date), now), Some(30_000));

        // `now` exactly at the target → 0.
        assert_eq!(parse_retry_after_ms_at(Some(date), target), Some(0));

        // A date already in the past clamps to 0 (TS `Math.max(0, ...)`).
        let now_after = target + Duration::from_secs(120);
        assert_eq!(parse_retry_after_ms_at(Some(date), now_after), Some(0));

        // The numeric branch is unaffected by the injected `now`.
        assert_eq!(parse_retry_after_ms_at(Some("5"), now), Some(5000));
        assert_eq!(parse_retry_after_ms_at(Some("-3"), now), None);

        // An unparseable date → None.
        assert_eq!(parse_retry_after_ms_at(Some("not-a-date"), now), None);
        assert_eq!(parse_retry_after_ms_at(None, now), None);
    }

    #[test]
    fn parses_retry_after_all_three_http_date_forms() {
        // RFC 9110 lists three HTTP-date productions. They denote the same
        // instant, so each yields the same delta against a shared `now`.
        let imf = "Sun, 06 Nov 1994 08:49:37 GMT"; // IMF-fixdate
        let rfc850 = "Sunday, 06-Nov-94 08:49:37 GMT"; // obsolete RFC 850
        let asctime = "Sun Nov  6 08:49:37 1994"; // ANSI C asctime()
        let target = UNIX_EPOCH + std::time::Duration::from_secs(784_111_777);
        let now = target - std::time::Duration::from_secs(10);
        assert_eq!(parse_retry_after_ms_at(Some(imf), now), Some(10_000));
        assert_eq!(parse_retry_after_ms_at(Some(rfc850), now), Some(10_000));
        assert_eq!(parse_retry_after_ms_at(Some(asctime), now), Some(10_000));
    }

    #[test]
    fn days_and_civil_dates_convert_both_ways() {
        for days in [-719_468, -1, 0, 1, 11_016, 20_763, 2_932_896] {
            let (year, month, day) = civil_from_days(days);
            assert_eq!(days_from_civil(year, month, day), days, "{days}");
        }
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(-719_468), (0, 3, 1));
    }
}
