"""Pure retry policy: is_retryable / backoff_for_attempt / parse_retry_after_ms.

Direct port of ``internal/retry.ts`` (the pure ``isRetryable`` / ``backoffForAttempt``
predicates) plus the providers' ``parseRetryAfterMs`` (which lives per-provider in
TS). Everything here is a pure function over ``RouterErrorData`` + plain
arguments, so it is deterministic and trivially table-tested:

* ``rng`` is injectable (default ``random.random``) — the TS ``rng`` determinism
  seam, seeded in tests.
* ``parse_retry_after_ms`` parses BOTH unsigned decimal seconds AND RFC 9110
  HTTP-date forms with an injectable ``now`` clock for deterministic tests: a
  past date yields ``0``, a malformed value yields ``None``.

JS ``Math.round`` rounds half toward +infinity; Python's built-in ``round`` is
banker's rounding. We use :func:`_round_half_up` (``floor(x + 0.5)``) so the
millisecond arithmetic is byte-faithful to the TS reference across half-values.
"""

from __future__ import annotations

import math
import random
import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from tokedex.core.errors import (
    DocumentInputErrorData,
    NetworkErrorData,
    ProviderErrorData,
    RouterErrorData,
)


@dataclass(frozen=True)
class RetryPolicy:
    """Retry budget + jittered exponential-backoff knobs.

    ``max_attempts`` is the attempt budget, including the first attempt. A chat call shares it
    across its routes: retries on any route draw on it, and failing over after a non-retryable error
    does not, so a call can make more provider requests than this. A Responses call allows that many
    attempts on each route instead, and streaming calls never retry.

    Mirrors the TS ``RetryPolicy`` interface; ``jitter`` is the fraction (0..1)
    of the computed backoff added/subtracted randomly. Defaults match the TS
    ``DEFAULT_RETRY_POLICY`` so ``RetryPolicy()`` is the default policy.
    """

    max_attempts: int = 3
    initial_backoff_ms: int = 250
    max_backoff_ms: int = 8_000
    backoff_multiplier: float = 2.0
    jitter: float = 0.25


#: The default within-route retry policy (TS ``DEFAULT_RETRY_POLICY``).
DEFAULT_RETRY_POLICY = RetryPolicy()


def is_retryable(error: RouterErrorData) -> bool:
    """Retry availability failures, preserving terminal cancellation and fidelity."""
    if is_terminal_failure(error):
        return False
    if isinstance(error, NetworkErrorData):
        return True
    if isinstance(error, ProviderErrorData):
        if error.status_code is not None and 300 <= error.status_code < 400:
            return False
        return error.subkind in ("RateLimit", "ServerError", "ServiceUnavailable")
    return False


def is_terminal_failure(error: RouterErrorData) -> bool:
    """Return True for failures that end the call without a retry or failover to another route: an
    abort, an invalid provider response, or a document input error.
    """
    return (
        isinstance(error, NetworkErrorData)
        and error.subkind == "Abort"
        or isinstance(error, ProviderErrorData)
        and error.invalid_response is True
        or isinstance(error, DocumentInputErrorData)
    )


def backoff_for_attempt(
    policy: RetryPolicy,
    attempt: int,
    error: RouterErrorData,
    rng: Callable[[], float] = random.random,
) -> int:
    """Backoff (ms) before the given retry ``attempt`` (0-based).

    If the provider told us when to retry (``retry_after_ms``) we honour that,
    capped at ``max_backoff_ms``. Otherwise exponential backoff
    (``initial * multiplier**attempt``, capped) plus symmetric jitter in
    ``[-range, +range]`` where ``range = base * jitter``, clamped to ``>= 0``.
    ``rng`` is injectable for deterministic tests.
    """
    if isinstance(error, ProviderErrorData) and error.retry_after_ms is not None:
        return min(error.retry_after_ms, policy.max_backoff_ms)
    base = min(
        policy.initial_backoff_ms * policy.backoff_multiplier**attempt, policy.max_backoff_ms
    )
    jitter_range = base * policy.jitter
    jitter = (rng() * 2 - 1) * jitter_range
    return max(0, _round_half_up(base + jitter))


def parse_retry_after_ms(
    value: str | None,
    *,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> int | None:
    """Parse a ``Retry-After`` header value into milliseconds, or ``None``.

    Reads the two forms RFC 9110 allows, as the TypeScript and Rust parsers do
    (``conformance/vectors/provider-routing/retry-after.json``):

    * **delay-seconds**: unsigned decimal seconds, digits with an optional
      fraction (``"5"``, ``"2.5"``), rounded to the millisecond.
    * **HTTP-date**: IMF-fixdate, RFC 850 or asctime, case-sensitive and in
      GMT (``"Wed, 21 Oct 2015 07:28:00 GMT"``), counted from ``now``; a date
      already past is ``0``.

    A missing, blank, signed, exponent or otherwise malformed value is
    ``None``, never zero: it asks for no particular wait, so the backoff
    applies. ``now`` is an injectable clock (default UTC wall-clock) so the
    HTTP-date branch is deterministic in tests.
    """
    if value is None:
        return None
    text = value.strip()
    if _DELAY_SECONDS.fullmatch(text):
        return _decimal_ms(text, 3)
    current = now().astimezone(UTC)
    now_ms = (current - _EPOCH) / timedelta(milliseconds=1)
    at = _http_date(text, current)
    if at is None:
        return None
    return max(0, _round_half_up(at - now_ms))


def parse_retry_after_milliseconds(value: str | None) -> int | None:
    """Anthropic's ``retry-after-ms`` hint: unsigned decimal milliseconds, or ``None``.

    The same grammar as ``Retry-After``'s delay-seconds, read as milliseconds.
    """
    if value is None:
        return None
    text = value.strip()
    return _decimal_ms(text, 0) if _DELAY_SECONDS.fullmatch(text) else None


_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
_MONTH = "|".join(_MONTHS)
# Digits with an optional decimal fraction; ASCII only, so no sign, exponent,
# underscore or other script's digits that ``float`` would accept.
_DELAY_SECONDS = re.compile(r"[0-9]+(?:\.[0-9]+)?", re.ASCII)
# The three HTTP-date forms: IMF-fixdate, then the obsolete RFC 850 and asctime forms.
_IMF_FIXDATE = re.compile(
    rf"(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), ([0-9]{{2}}) ({_MONTH}) ([0-9]{{4}}) "
    r"([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT"
)
_RFC_850 = re.compile(
    rf"(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), ([0-9]{{2}})-({_MONTH})-"
    r"([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT"
)
_ASCTIME = re.compile(
    rf"(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ({_MONTH}) ( [0-9]|[0-9]{{2}}) "
    r"([0-9]{2}):([0-9]{2}):([0-9]{2}) ([0-9]{4})"
)


def _decimal_ms(text: str, places: int) -> int | None:
    """An unsigned decimal times ``10**places``, rounded half up on its digits as written.

    ``0.5005`` seconds is 501 ms, where the float ``0.5005 * 1000`` (500.4999…)
    would round down. ``None`` past a float's range, as TypeScript reads it.
    """
    if not math.isfinite(float(text) * 10**places):
        return None
    whole, _, fraction = text.partition(".")
    digits = fraction.ljust(places + 1, "0")
    return int((whole + digits[:places]).lstrip("0") or "0") + (1 if digits[places] >= "5" else 0)


def _http_date(text: str, now: datetime) -> int | None:
    """The instant an HTTP date names, in milliseconds since the epoch, or ``None``."""
    if match := _IMF_FIXDATE.fullmatch(text):
        day, month, year, hour, minute, second = match.groups()
        return _utc(int(year), month, day, hour, minute, second)
    if match := _RFC_850.fullmatch(text):
        day, month, two_digit_year, hour, minute, second = match.groups()
        year = now.year - now.year % 100 + int(two_digit_year)
        at = _utc(year, month, day, hour, minute, second)
        # A date more than 50 years ahead is in the most recent past year with
        # the same two digits (RFC 9110): the whole instant is compared, not
        # only the year.
        fifty_years_on = (
            _epoch_ms(now.year + 50, now.month, now.day, now.hour, now.minute, now.second)
            + now.microsecond / 1000
        )
        if at is not None and at > fifty_years_on:
            return _utc(year - 100, month, day, hour, minute, second)
        return at
    if match := _ASCTIME.fullmatch(text):
        month, day, hour, minute, second, year = match.groups()
        return _utc(int(year), month, day, hour, minute, second)
    return None


def _utc(year: int, month: str, day: str, hour: str, minute: str, second: str) -> int | None:
    m, d, h, mi, s = _MONTHS.index(month) + 1, int(day), int(hour), int(minute), int(second)
    # An impossible day, such as 30 Feb, or time is no date. A leap second (60)
    # counts as the first second of the next minute.
    if not 1 <= d <= _days_in_month(year, m) or h > 23 or mi > 59 or s > 60:
        return None
    return _epoch_ms(year, m, d, h, mi, s)


def _days_in_month(year: int, month: int) -> int:
    if month == 2:
        return 29 if year % 4 == 0 and (year % 100 != 0 or year % 400 == 0) else 28
    return 30 if month in (4, 6, 9, 11) else 31


def _epoch_ms(year: int, month: int, day: int, hour: int, minute: int, second: int) -> int:
    """Milliseconds since the epoch of a proleptic Gregorian UTC time, by
    arithmetic rather than ``datetime``, which stops at year 9999 and cannot
    hold a leap second. A day past its month's end rolls into the next month,
    as JavaScript's ``Date`` does. Days come from Howard Hinnant's
    ``days_from_civil``."""
    shifted = year - (month <= 2)
    era = shifted // 400
    year_of_era = shifted - era * 400
    day_of_year = (153 * ((month + 9) % 12) + 2) // 5 + day - 1
    day_of_era = year_of_era * 365 + year_of_era // 4 - year_of_era // 100 + day_of_year
    days = era * 146097 + day_of_era - 719468
    return ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000


def _round_half_up(value: float) -> int:
    """Round half toward +infinity (JS ``Math.round`` semantics), not Python's
    banker's rounding, so the millisecond arithmetic matches the TS reference."""
    return math.floor(value + 0.5)
