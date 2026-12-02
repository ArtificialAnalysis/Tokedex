"""Pure telemetry reducer: ``enqueue`` / ``should_flush`` / ``drain`` + FNV-1a
sampling.

Ports ``reducer.test.ts`` (data-in / data-out, no fetch / clock / timers), plus
cross-language FNV-1a goldens that pin the exact ``(h >>> 0) % 10000`` bucket
decision against precomputed 32-bit FNV-1a hashes (e.g. ``fnv1a("abc") ==
0x1A47E90B`` → bucket 331).
"""

from __future__ import annotations

import pytest

from tokedex.telemetry.config import TelemetryConfig, TokedexTelemetryOptions, telemetry_config
from tokedex.telemetry.reducer import EMPTY_BUFFER, BufferState, drain, enqueue, should_flush
from tokedex.telemetry.schema import (
    RequestStartTelemetryEvent,
    RequestSummaryWire,
    TelemetryEvent,
)


def _event(request_id: str) -> TelemetryEvent:
    return RequestStartTelemetryEvent(
        request_id=request_id,
        provider="openai",
        model="gpt-4o-mini",
        started_at="2026-01-01T00:00:00.000Z",
        request_summary=RequestSummaryWire(
            message_count=1, has_tools=False, has_images=False, has_reasoning=False
        ),
    )


def _cfg(*, sample_rate: float | None = None, max_batch: int | None = None) -> TelemetryConfig:
    return telemetry_config(
        TokedexTelemetryOptions(endpoint="http://x", sample_rate=sample_rate, max_batch=max_batch)
    )


# ── enqueue ─────────────────────────────────────────────────────────────────
def test_sampling_is_deterministic_per_request_id() -> None:
    c = _cfg(sample_rate=0.5)
    first = len(enqueue(c, EMPTY_BUFFER, _event("stable-id")).events)
    second = len(enqueue(c, EMPTY_BUFFER, _event("stable-id")).events)
    assert first == second


# ── FNV-1a bucket goldens (cross-language) ──────────────────────────────────
@pytest.mark.parametrize(
    ("request_id", "rate", "kept"),
    [
        # fnv1a("abc")=0x1A47E90B → bucket 331 → frac 0.0331
        ("abc", 0.04, True),
        ("abc", 0.03, False),
        # "alpha" → bucket 8667 → frac 0.8667
        ("alpha", 0.87, True),
        ("alpha", 0.86, False),
        # "keep-me" → bucket 2665 → frac 0.2665
        ("keep-me", 0.27, True),
        ("keep-me", 0.26, False),
    ],
)
def test_fnv1a_sampling_bucket_golden(request_id: str, rate: float, kept: bool) -> None:
    c = _cfg(sample_rate=rate)
    s = enqueue(c, EMPTY_BUFFER, _event(request_id))
    assert (len(s.events) == 1) is kept


# ── should_flush ────────────────────────────────────────────────────────────
def test_should_flush_false_below_true_at_or_over_threshold() -> None:
    c = _cfg(max_batch=2)
    s: BufferState = EMPTY_BUFFER
    assert should_flush(c, s) is False
    s = enqueue(c, s, _event("a"))
    assert should_flush(c, s) is False
    s = enqueue(c, s, _event("b"))
    assert should_flush(c, s) is True


# ── drain ───────────────────────────────────────────────────────────────────
def test_drain_returns_all_events_and_resets_to_empty() -> None:
    s: BufferState = EMPTY_BUFFER
    s = enqueue(_cfg(), s, _event("a"))
    s = enqueue(_cfg(), s, _event("b"))
    batch, nxt = drain(s)
    assert len(batch) == 2
    assert len(nxt.events) == 0
    assert nxt is EMPTY_BUFFER
