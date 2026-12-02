"""Read-only lifecycle observers + LifecycleEvent union.

Port of `observers.ts` plus `fanoutObservers` from `internal/runner-shared.ts`.

Observers are pure read-only listeners that see the FULL post-hook value at each
lifecycle stage (requests, responses, deltas, errors). They are **sync** — the
runner never `await`s them — and their errors are caught + routed through the
shared warn-seam (`tokedex.core.sinks.sink_warn`); they never propagate into
the user's call.

PRIVACY: observers see prompts, tool arguments, response text — everything the
runner sees. Keep them in-process; `Sink` (see `sinks.py`) is the
privacy-bounded counterpart for cross-boundary shipping.

The events are pre-flattened (base fields on every variant, no nested `base`),
discriminated on `stage`. They are frozen dataclasses with `kw_only=True` so the
base's defaulted `route_tags`/`tags` can precede each variant's required fields.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

from tokedex.core.errors import RouterErrorData
from tokedex.core.ir import CanonicalResponseRequest, ModelInvocationResult, ModelStreamEvent
from tokedex.core.sinks import sink_warn
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse

if TYPE_CHECKING:
    from tokedex.core.router import Route

__all__ = [
    "CacheLookupEvent",
    "CanonicalLifecycleEvent",
    "ChunkEvent",
    "CompletionEvent",
    "ErrorEvent",
    "LifecycleEvent",
    "LifecycleEventBase",
    "LifecycleObserver",
    "LifecycleStage",
    "RouterLifecycleEvent",
    "Observer",
    "PreSubmitEvent",
    "RetryAttemptEvent",
    "RouteSelectEvent",
    "StreamEndEvent",
    "StreamStartEvent",
    "fanout_observers",
]

LifecycleStage = Literal[
    "route-select",
    "cache-lookup",
    "pre-submit",
    "stream-start",
    "chunk",
    "stream-end",
    "completion",
    "error",
    "retry-attempt",
]


@dataclass(frozen=True, kw_only=True)
class LifecycleEventBase:
    """Fields present on EVERY `LifecycleEvent`, pre-flattened so observers can
    destructure without re-walking a `base`."""

    provider_name: str
    model: str
    attempt: int
    request_id: str
    at: str
    route_index: int = 0
    route_tags: Sequence[str] | None = None
    tags: Sequence[str] | None = None


@dataclass(frozen=True, kw_only=True)
class RouteSelectEvent(LifecycleEventBase):
    """Emitted when a route is picked for an attempt; `route` is the selected provider and model."""

    route: Route
    stage: Literal["route-select"] = "route-select"


@dataclass(frozen=True, kw_only=True)
class CacheLookupEvent(LifecycleEventBase):
    """Emitted when a cache hook supplies a response, so the attempt makes no provider call."""

    response: ChatResponse
    stage: Literal["cache-lookup"] = "cache-lookup"


@dataclass(frozen=True, kw_only=True)
class PreSubmitEvent(LifecycleEventBase):
    """Emitted after the pre-submit hooks have run; `request` is the hooked request. A cache hit
    can still skip the provider call.
    """

    request: ChatRequest
    stage: Literal["pre-submit"] = "pre-submit"


@dataclass(frozen=True, kw_only=True)
class StreamStartEvent(LifecycleEventBase):
    """Emitted when a streaming attempt begins."""

    stage: Literal["stream-start"] = "stream-start"


@dataclass(frozen=True, kw_only=True)
class ChunkEvent(LifecycleEventBase):
    """Emitted for each delta handed to the consumer, after the chunk hooks; `delta` is that
    delta, so one provider chunk can yield zero or several events.
    """

    delta: ChatDelta
    stage: Literal["chunk"] = "chunk"


@dataclass(frozen=True, kw_only=True)
class StreamEndEvent(LifecycleEventBase):
    """Emitted when a streaming attempt finishes."""

    stage: Literal["stream-end"] = "stream-end"


@dataclass(frozen=True, kw_only=True)
class CompletionEvent(LifecycleEventBase):
    """Emitted when an attempt produces its final response, with the response and the attempt's
    duration in milliseconds.
    """

    response: ChatResponse
    duration_ms: float
    stage: Literal["completion"] = "completion"


@dataclass(frozen=True, kw_only=True)
class ErrorEvent(LifecycleEventBase):
    """Emitted when an attempt fails, with the error data and the attempt's duration in
    milliseconds.
    """

    error: RouterErrorData
    duration_ms: float
    stage: Literal["error"] = "error"


@dataclass(frozen=True, kw_only=True)
class RetryAttemptEvent(LifecycleEventBase):
    """Emitted when the router retries a failed attempt on its own, with the error and the backoff
    in milliseconds. `attempt` is the number of the attempt about to run. A retry requested by an
    `on_error` hook emits no event.
    """

    error: RouterErrorData
    backoff_ms: float
    stage: Literal["retry-attempt"] = "retry-attempt"


LifecycleEvent = (
    RouteSelectEvent
    | CacheLookupEvent
    | PreSubmitEvent
    | StreamStartEvent
    | ChunkEvent
    | StreamEndEvent
    | CompletionEvent
    | ErrorEvent
    | RetryAttemptEvent
)


@dataclass(frozen=True, kw_only=True)
class CanonicalLifecycleEvent(LifecycleEventBase):
    """Lifecycle event for the canonical Responses pipeline; which optional fields are set depends
    on `stage`.
    """

    stage: LifecycleStage
    protocol: Literal["responses"] = "responses"
    route: Route | None = None
    request: CanonicalResponseRequest | None = None
    result: ModelInvocationResult | None = None
    event: ModelStreamEvent | None = None
    error: RouterErrorData | None = None
    duration_ms: float | None = None
    backoff_ms: float | None = None


RouterLifecycleEvent = LifecycleEvent | CanonicalLifecycleEvent
Observer = Callable[[RouterLifecycleEvent], None]
LifecycleObserver = Observer


def fanout_observers(observers: Sequence[Observer], event: RouterLifecycleEvent) -> None:
    """Sync fan-out to every observer. Each is wrapped so one throwing does not
    block the others; the suppressed error is routed through the shared
    warn-seam (the same shape as sink-throw suppression). The runner never
    awaits an observer — async observers own their own scheduling + error
    absorption."""
    for observer in observers:
        try:
            observer(event)
        except Exception as exc:  # observers must never propagate into the call
            sink_warn("[tokedex] observer threw — suppressed:", exc)
