"""Explicit cleanup for providers and routers."""

from __future__ import annotations

import pytest

from tokedex.core import aclose_provider, aclose_router
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.provider import Provider, RequestContext, define_provider
from tokedex.core.router import Route, create_router
from tokedex.core.types import ChatRequest, ChatResponse, Usage


async def _chat(_request: ChatRequest, _context: RequestContext) -> ChatResponse:
    return ChatResponse(
        id="r",
        provider="test",
        model="m",
        text="ok",
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )


class _ProviderWithoutClose:
    name = "no-close"
    capabilities: frozenset[ProviderCapability] = frozenset()

    async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
        return await _chat(req, ctx)


async def test_aclose_provider_is_noop_when_provider_has_no_close() -> None:
    await aclose_provider(_ProviderWithoutClose())


async def test_aclose_router_closes_each_provider_identity_once() -> None:
    calls = {"first": 0, "second": 0}

    async def close_first() -> None:
        calls["first"] += 1

    async def close_second() -> None:
        calls["second"] += 1

    first = define_provider(name="first", capabilities=[], chat=_chat, close=close_first)
    second = define_provider(name="second", capabilities=[], chat=_chat, close=close_second)
    without_close = _ProviderWithoutClose()
    router = create_router(
        routes=[
            Route(provider=first, model="a"),
            Route(provider=first, model="b"),
            Route(provider=second, model="c"),
            Route(provider=without_close, model="d"),
        ]
    )

    await aclose_router(router)

    assert calls == {"first": 1, "second": 1}


@pytest.mark.parametrize("failure_count", [1, 2])
async def test_aclose_router_attempts_every_provider_before_reporting_failures(
    failure_count: int,
) -> None:
    closed: list[int] = []
    failures = [ValueError("first close failed"), RuntimeError("second close failed")]

    def provider(index: int) -> Provider:
        async def close() -> None:
            closed.append(index)
            if index < failure_count:
                raise failures[index]

        return define_provider(name=f"provider-{index}", capabilities=[], chat=_chat, close=close)

    first, second, third = (provider(index) for index in range(3))
    router = create_router(
        routes=[
            Route(first, "a"),
            Route(first, "b"),
            Route(second, "c"),
            Route(third, "d"),
        ]
    )

    with pytest.raises((ValueError, ExceptionGroup)) as caught:
        await aclose_router(router)

    assert closed == [0, 1, 2]
    if failure_count == 1:
        assert caught.value is failures[0]
    else:
        assert isinstance(caught.value, ExceptionGroup)
        assert caught.value.exceptions == tuple(failures)
