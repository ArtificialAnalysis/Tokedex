"""Pure buffer reducer — the functional core of the telemetry sink (port of
``reducer.ts``).

No IO, no time, no timers: every function is a deterministic transform over an
immutable ``BufferState``, so the batching / sampling / drain logic (the parts
most likely to harbour bugs) is unit-testable in isolation with zero mocks. The
single mutable cell holding the live state lives in the driver (``sink.py``), not
here.
"""

from __future__ import annotations

from dataclasses import dataclass

from tokedex.telemetry.config import TelemetryConfig
from tokedex.telemetry.schema import TelemetryEvent

__all__ = ["EMPTY_BUFFER", "BufferState", "drain", "enqueue", "should_flush"]


@dataclass(frozen=True)
class BufferState:
    events: tuple[TelemetryEvent, ...] = ()


EMPTY_BUFFER = BufferState()


def enqueue(config: TelemetryConfig, state: BufferState, event: TelemetryEvent) -> BufferState:
    """Append ``event`` to the buffer, applying per-request sampling. Returns a
    new state; drops the event (returning the SAME state, identity preserved)
    when it samples out — matching the TS ``return state``."""
    if not _sampled_in(event.request_id, config.sample_rate):
        return state
    return BufferState(events=(*state.events, event))


def should_flush(config: TelemetryConfig, state: BufferState) -> bool:
    """True once the buffer has reached the size threshold and should ship."""
    return len(state.events) >= config.max_batch


def drain(state: BufferState) -> tuple[tuple[TelemetryEvent, ...], BufferState]:
    """Split the buffer into a batch to ship + the remaining (empty) state."""
    return state.events, EMPTY_BUFFER


def _sampled_in(request_id: str, rate: float) -> bool:
    """Deterministic per-requestId sampling (FNV-1a 32-bit) so all events for one
    request are kept or dropped together, without tracking per-request state.

    Byte-faithful port of the TS ``sampledIn``: the ``Math.imul``-based FNV-1a
    hash maintained as a 32-bit unsigned value (low-32-bit multiply ≡ ``Math.imul``),
    then ``(h >>> 0) % 10000 / 10000 < rate``. RequestIds are ASCII (``req_…`` /
    ``chatcmpl-…`` / UUID hex), so ``ord`` ≡ ``charCodeAt``."""
    if rate >= 1:
        return True
    if rate <= 0:
        return False
    h = 2166136261
    for ch in request_id:
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return (h % 10000) / 10000 < rate
