"""Lifecycle observers: discriminated events + sync fan-out + swallow semantics.

Ports the fan-out + suppression behaviours from `observers.test.ts` and
`internal/runner-shared.ts` (`fanoutObservers`): every observer fires, one
throwing never blocks the others, and a throw is routed through the shared
warn-seam — never propagating into the user's call.
"""

from __future__ import annotations

from tokedex.core.errors import ProviderErrorData
from tokedex.core.observers import (
    CompletionEvent,
    ErrorEvent,
    LifecycleEvent,
    RouterLifecycleEvent,
    RouteSelectEvent,
    fanout_observers,
)
from tokedex.core.provider import RequestContext, define_provider
from tokedex.core.router import Route
from tokedex.core.sinks import set_warn_logger
from tokedex.core.types import ChatRequest, ChatResponse, Usage

_AT = "2026-06-19T00:00:00.000Z"


async def _chat(_req: ChatRequest, _ctx: RequestContext) -> ChatResponse:
    raise AssertionError("unused")


def _response() -> ChatResponse:
    return ChatResponse(
        id="r",
        provider="fake",
        model="m1",
        text="hello",
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )


def _route() -> Route:
    return Route(provider=define_provider(name="fake", capabilities=[], chat=_chat), model="m1")


def _route_select_event() -> RouteSelectEvent:
    return RouteSelectEvent(
        provider_name="fake",
        model="m1",
        attempt=0,
        request_id="req_test_123",
        at=_AT,
        route=_route(),
    )


def _completion_event() -> CompletionEvent:
    return CompletionEvent(
        provider_name="fake",
        model="m1",
        attempt=0,
        request_id="req_test_123",
        at=_AT,
        response=_response(),
        duration_ms=12.0,
    )


def _error_event() -> ErrorEvent:
    return ErrorEvent(
        provider_name="fake",
        model="m1",
        attempt=0,
        request_id="req_test_123",
        at=_AT,
        error=ProviderErrorData(
            subkind="ServerError", provider="fake", model="m1", message="boom", status_code=500
        ),
        duration_ms=3.0,
    )


# ── event payload shape ─────────────────────────────────────────────────────
def test_lifecycle_event_discriminates_on_stage() -> None:
    events: list[LifecycleEvent] = [
        _route_select_event(),
        _completion_event(),
        _error_event(),
    ]
    assert [e.stage for e in events] == ["route-select", "completion", "error"]
    first = events[0]
    if first.stage == "route-select":  # narrows to RouteSelectEvent
        assert first.route.model == "m1"


# ── fan-out semantics ───────────────────────────────────────────────────────
def test_fanout_fires_every_observer_and_one_throw_does_not_block_others() -> None:
    captured: list[int] = []
    restore = set_warn_logger(lambda _m, _e: None)
    try:

        def observer_a(_e: RouterLifecycleEvent) -> None:
            raise RuntimeError("observer A explodes")

        def observer_b(_e: RouterLifecycleEvent) -> None:
            captured.append(1)

        def observer_c(_e: RouterLifecycleEvent) -> None:
            captured.append(2)

        fanout_observers([observer_a, observer_b, observer_c], _completion_event())
    finally:
        restore()
    assert captured == [1, 2]


def test_observer_throw_routed_through_warn_seam_and_never_propagates() -> None:
    warnings: list[tuple[str, object]] = []
    restore = set_warn_logger(lambda message, error: warnings.append((message, error)))
    try:

        def boom(_e: RouterLifecycleEvent) -> None:
            raise RuntimeError("observer kaboom")

        # Must not raise despite the observer throwing.
        fanout_observers([boom], _completion_event())
    finally:
        restore()
    assert len(warnings) == 1
    message, error = warnings[0]
    assert "observer threw — suppressed" in message
    assert isinstance(error, RuntimeError)
    assert "observer kaboom" in str(error)
