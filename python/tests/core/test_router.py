"""create_router: validation, the capability backstop, and immutable defaults.

Ports `router.test.ts` (the createRouter backstop + routes:[] rejection) and the
"fully-defaulted, immutable TokedexRouter" contract. `RetryPolicy` is stored opaquely
(the parallel builder-core-utils slice owns it); these tests assert identity
pass-through, never field introspection.
"""

from __future__ import annotations

import pytest

from tokedex.core.capabilities import ProviderCapability
from tokedex.core.errors import ConfigurationError
from tokedex.core.hooks import Hooks
from tokedex.core.observers import RouterLifecycleEvent
from tokedex.core.provider import Provider, RequestContext, define_provider
from tokedex.core.router import Route, create_router
from tokedex.core.sinks import LoggingSink
from tokedex.core.types import ChatRequest, ChatResponse, Usage


async def _chat(_req: ChatRequest, _ctx: RequestContext) -> ChatResponse:
    return ChatResponse(
        id="r",
        provider="p",
        model="m",
        text="hi",
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )


def _good_provider(name: str = "good") -> Provider:
    return define_provider(name=name, capabilities=["toolCalling"], chat=_chat)


def _good_route(name: str = "good", model: str = "m1") -> Route:
    return Route(provider=_good_provider(name), model=model)


class _BrokenStreaming:
    """Declares streaming but omits `stream` — only the runtime backstop catches
    it (the wide structural Provider type permits the omission)."""

    name: str = "broken"
    capabilities: frozenset[ProviderCapability] = frozenset({"streaming"})

    async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
        raise AssertionError("unused")


# ── validation ──────────────────────────────────────────────────────────────
def test_create_router_rejects_empty_routes() -> None:
    with pytest.raises(ConfigurationError) as excinfo:
        create_router(routes=[])
    assert excinfo.value.data.subkind == "InvalidConfig"


def test_create_router_runs_backstop_on_a_broken_provider() -> None:
    with pytest.raises(ConfigurationError) as excinfo:
        create_router(routes=[Route(provider=_BrokenStreaming(), model="m")])
    assert excinfo.value.data.subkind == "InvalidConfig"


def test_create_router_validates_every_route_not_just_the_first() -> None:
    with pytest.raises(ConfigurationError):
        create_router(
            routes=[
                _good_route("good", "m1"),
                Route(provider=_BrokenStreaming(), model="m2"),
            ]
        )


# ── immutable, fully-defaulted shape ────────────────────────────────────────
def test_passed_hooks_sinks_observers_are_stored() -> None:
    hooks = Hooks(on_pre_submit=[lambda req, _ctx: req])
    sink = LoggingSink(log=lambda _line: None)

    def observer(_event: RouterLifecycleEvent) -> None:
        return None

    router = create_router(
        routes=[_good_route()],
        hooks=hooks,
        sinks=[sink],
        observers=[observer],
    )
    assert router.hooks is hooks
    assert list(router.sinks) == [sink]
    assert list(router.observers) == [observer]
