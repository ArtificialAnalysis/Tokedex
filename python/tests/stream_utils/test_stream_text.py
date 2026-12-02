"""``stream_text()``: the text-only projection of core's ``stream()``.

Ports ``stream-text.test.ts`` (driven through ``core.stream`` with an in-process
streaming provider, mirroring the TS ``createRouter`` fixture), plus an early-exit
cleanup test proving the wrapper closes the underlying core stream — the
``on_stream_end`` trio runs deterministically on an early ``break`` when the
helper is itself closed via ``aclosing``.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterable, Callable, Sequence
from contextlib import aclosing
from typing import cast

import pytest

from tokedex.core import (
    ChatDelta,
    ChatRequest,
    ChatResponse,
    ToolCallDelta,
    Usage,
)
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.hooks import HookCtx, Hooks, StreamState
from tokedex.core.provider import RequestContext
from tokedex.core.router import Route, create_router
from tokedex.stream_utils import stream_text

_StreamSpec = (
    Sequence[ChatDelta] | Callable[[ChatRequest, RequestContext], AsyncIterable[ChatDelta]]
)


async def _agen(deltas: Sequence[ChatDelta]) -> AsyncGenerator[ChatDelta, None]:
    for d in deltas:
        yield d


class _StreamProvider:
    """In-process streaming provider (mirrors core's stream test fixture). ``spec``
    is either a list of deltas or a ``(req, ctx)`` opener returning an async
    iterable (which may raise after yielding, to model a mid-stream throw)."""

    def __init__(self, spec: _StreamSpec, name: str = "fake") -> None:
        self.name = name
        self.capabilities: frozenset[ProviderCapability] = frozenset({"streaming"})
        self._spec = spec

    async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
        raise RuntimeError("chat not used in stream tests")

    def stream(self, req: ChatRequest, ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        spec = self._spec
        if callable(spec):
            return spec(req, ctx)
        return _agen(spec)


async def test_yields_only_text_in_order_dropping_non_text() -> None:
    provider = _StreamProvider(
        [
            ChatDelta(text="Hello"),
            ChatDelta(reasoning="thinking…"),
            ChatDelta(text=", "),
            ChatDelta(
                tool_call_delta=ToolCallDelta(
                    index=0, id="call_x", name="noop", arguments_chunk="{}"
                )
            ),
            ChatDelta(text="world!"),
            ChatDelta(finish_reason="stop"),
            ChatDelta(usage=Usage(input_tokens=1, output_tokens=3, total_tokens=4)),
        ]
    )
    router = create_router(routes=[Route(provider=provider, model="m1")])
    chunks = [c async for c in stream_text(router, "go")]
    assert chunks == ["Hello", ", ", "world!"]


async def test_propagates_mid_stream_error_after_surfacing_partial_text() -> None:
    def opener(_req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        async def gen() -> AsyncGenerator[ChatDelta, None]:
            yield ChatDelta(text="partial")
            raise RuntimeError("source stream exploded")

        return gen()

    provider = _StreamProvider(opener)
    router = create_router(routes=[Route(provider=provider, model="m1")])
    chunks: list[str] = []
    # Core classifies a post-yield throw into a typed RouterError whose message
    # embeds the original — `match` finds it via `re.search`.
    with pytest.raises(Exception, match="source stream exploded"):
        async for c in stream_text(router, "go"):
            chunks.append(c)
    # The pre-throw text must have surfaced before the error propagated.
    assert chunks == ["partial"]


async def test_early_break_closes_core_stream_running_stream_end_trio() -> None:
    # Closing `stream_text` early must propagate the close into `core.stream` so
    # the runner's `on_stream_end` trio fires inline (NOT deferred to GC). Without
    # the helper's internal `aclosing`, the core stream would only close on GC and
    # this would be empty at assert time.
    stream_end_fired: list[bool] = []

    async def on_stream_end(_state: StreamState, _ctx: HookCtx) -> None:
        stream_end_fired.append(True)

    provider = _StreamProvider([ChatDelta(text="a"), ChatDelta(text="b"), ChatDelta(text="c")])
    router = create_router(
        routes=[Route(provider=provider, model="m1")],
        hooks=Hooks(on_stream_end=[on_stream_end]),
    )
    out: list[str] = []
    async with aclosing(cast("AsyncGenerator[str, None]", stream_text(router, "go"))) as st:
        async for chunk in st:
            out.append(chunk)
            break  # early exit after the first text fragment
    assert out == ["a"]
    assert stream_end_fired == [True]
