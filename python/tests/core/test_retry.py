"""Table tests for the pure retry policy (port of `internal/retry.ts` semantics).

`rng` and `now` are injected for determinism (the TS `rng` seam + the Rust
port's HTTP-date / injectable-clock fix).
"""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from tokedex.core.errors import (
    AllRoutesFailedErrorData,
    ConfigurationErrorData,
    NetworkErrorData,
    ProviderErrorData,
    ToolExecutionErrorData,
)
from tokedex.core.retry import (
    DEFAULT_RETRY_POLICY,
    RetryPolicy,
    backoff_for_attempt,
    is_retryable,
    parse_retry_after_ms,
)


def _provider(subkind: str, *, retry_after_ms: int | None = None) -> ProviderErrorData:
    return ProviderErrorData(
        subkind=subkind,  # type: ignore[arg-type]
        provider="openai",
        model="gpt-x",
        message="boom",
        retry_after_ms=retry_after_ms,
    )


def _network(subkind: str = "Timeout") -> NetworkErrorData:
    return NetworkErrorData(subkind=subkind, provider="openai", model="gpt-x", message="boom")  # type: ignore[arg-type]


# ── is_retryable ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize("subkind", ["Timeout", "ConnectionRefused", "DnsFailure", "Other"])
def test_network_errors_always_retryable(subkind: str) -> None:
    assert is_retryable(_network(subkind)) is True


def test_cancellation_invalid_success_and_retained_redirect_do_not_retry() -> None:
    assert not is_retryable(_network("Abort"))
    assert not is_retryable(_provider("ServerError").model_copy(update={"invalid_response": True}))
    assert not is_retryable(_provider("ServerError").model_copy(update={"status_code": 307}))


@pytest.mark.parametrize("subkind", ["RateLimit", "ServerError", "ServiceUnavailable"])
def test_retryable_provider_subkinds(subkind: str) -> None:
    assert is_retryable(_provider(subkind)) is True


@pytest.mark.parametrize(
    "subkind",
    [
        "Authentication",
        "PermissionDenied",
        "ContextWindowExceeded",
        "BadRequest",
        "ContentRisk",
        "SafetyBlocked",
    ],
)
def test_non_retryable_provider_subkinds(subkind: str) -> None:
    assert is_retryable(_provider(subkind)) is False


def test_configuration_error_not_retryable() -> None:
    assert is_retryable(ConfigurationErrorData(subkind="InvalidConfig", message="bad")) is False


def test_tool_execution_error_not_retryable() -> None:
    data = ToolExecutionErrorData(
        subkind="ExecuteFailed", tool_name="t", tool_call_id="c1", message="boom"
    )
    assert is_retryable(data) is False


def test_all_routes_failed_not_retryable() -> None:
    assert is_retryable(AllRoutesFailedErrorData(attempts=[], message="all failed")) is False


# ── backoff_for_attempt ──────────────────────────────────────────────────────


def test_retry_after_honored_and_capped() -> None:
    # retry_after under the cap is returned verbatim, regardless of attempt/jitter.
    assert (
        backoff_for_attempt(DEFAULT_RETRY_POLICY, 0, _provider("RateLimit", retry_after_ms=1000))
        == 1000
    )
    # over the cap → clamped to max_backoff_ms.
    assert (
        backoff_for_attempt(DEFAULT_RETRY_POLICY, 0, _provider("RateLimit", retry_after_ms=99_999))
        == 8_000
    )


def test_retry_after_ignored_for_network_errors() -> None:
    # Only Provider errors carry retry_after_ms; Network falls through to backoff.
    out = backoff_for_attempt(DEFAULT_RETRY_POLICY, 0, _network(), rng=lambda: 0.5)
    assert out == 250


def test_zero_jitter_yields_base() -> None:
    # rng() == 0.5 → (0.5*2 - 1) == 0 → no jitter → exactly the base backoff.
    err = _provider("ServerError")
    assert backoff_for_attempt(DEFAULT_RETRY_POLICY, 0, err, rng=lambda: 0.5) == 250
    assert backoff_for_attempt(DEFAULT_RETRY_POLICY, 1, err, rng=lambda: 0.5) == 500
    assert backoff_for_attempt(DEFAULT_RETRY_POLICY, 3, err, rng=lambda: 0.5) == 2_000


def test_base_capped_at_max_backoff() -> None:
    out = backoff_for_attempt(DEFAULT_RETRY_POLICY, 10, _provider("ServerError"), rng=lambda: 0.5)
    assert out == 8_000


def test_positive_and_negative_jitter_bounds() -> None:
    err = _provider("ServerError")
    # attempt 0: base 250, jitter_range 62.5.
    assert (
        backoff_for_attempt(DEFAULT_RETRY_POLICY, 0, err, rng=lambda: 1.0) == 313
    )  # 312.5 -> 313 (half-up)
    assert (
        backoff_for_attempt(DEFAULT_RETRY_POLICY, 0, err, rng=lambda: 0.0) == 188
    )  # 187.5 -> 188 (half-up)


def test_default_policy_matches_documented_defaults() -> None:
    assert DEFAULT_RETRY_POLICY == RetryPolicy(
        max_attempts=3,
        initial_backoff_ms=250,
        max_backoff_ms=8_000,
        backoff_multiplier=2.0,
        jitter=0.25,
    )


# ── parse_retry_after_ms ─────────────────────────────────────────────────────

_FIXED_NOW = datetime(2015, 10, 21, 7, 28, 0, tzinfo=UTC)


def _now() -> datetime:
    return _FIXED_NOW


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, None),
        ("", None),
        ("   ", None),
        ("5", 5_000),
        ("2.5", 2_500),
        ("0", 0),
        ("-5", None),  # negative seconds → not delta-seconds, not a date → None
        ("abc", None),
    ],
)
def test_parse_retry_after_numeric(value: str | None, expected: int | None) -> None:
    assert parse_retry_after_ms(value, now=_now) == expected


def test_parse_retry_after_rounds_half_up() -> None:
    # 0.0015 s == 1.5 ms → 2 (half-up, not banker's rounding to 2 either, but 1.5→2).
    assert parse_retry_after_ms("0.0015", now=_now) == 2


def test_parse_retry_after_http_date_future() -> None:
    assert parse_retry_after_ms("Wed, 21 Oct 2015 07:28:05 GMT", now=_now) == 5_000


def test_parse_retry_after_http_date_past_is_zero() -> None:
    assert parse_retry_after_ms("Wed, 21 Oct 2015 07:27:55 GMT", now=_now) == 0


def test_parse_retry_after_http_date_now_is_zero() -> None:
    assert parse_retry_after_ms("Wed, 21 Oct 2015 07:28:00 GMT", now=_now) == 0
