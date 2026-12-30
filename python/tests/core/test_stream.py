"""stream() + the stream runner (run_stream_call): deltas, hooks, failover, drop.

Ports `stream.test.ts` (which exercises `internal/run-stream-call.ts` through
`stream()`) against an in-module mock streaming `Provider`. Load-bearing
INVARIANTS kept verbatim:

* the four on_chunk shapes (1→1 / 1→0 drop / 1→N expand) flow through;
* accumulation is POST-on_chunk (redaction is reflected in on_completion);
* failover only BEFORE the first delta yields; post-yield errors propagate;
* cache hit synthesizes tool-call deltas THEN a terminal delta, + on_response(0ms);
* the seed-from-initial regression over a 2-route stream failover;
* **consumer-drop**: `aclose()` runs the on_stream_end trio (finally) but SKIPS
  completion (on_completion + on_response) — matching the TS finally-then-completion.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator, AsyncIterable, Callable, Sequence
from typing import cast

import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.core.capabilities import ProviderCapability
from tokedex.core.errors import (
    AllRoutesFailedError,
    AuthenticationError,
    ProviderErrorData,
    ProviderErrorSubkind,
    RateLimitError,
)
from tokedex.core.hooks import HookCtx, Hooks, StreamState
from tokedex.core.provider import RequestContext
from tokedex.core.router import Route, create_router
from tokedex.core.sinks import (
    ResponseEvent,
    Sink,
    StreamChunkEvent,
    StreamEndEvent,
    StreamStartEvent,
)
from tokedex.core.stream import stream
from tokedex.core.types import (
    ChatDelta,
    ChatRequest,
    ChatResponse,
    SystemMessage,
    ToolCall,
    ToolCallDelta,
    Usage,
)

StreamSpec = Sequence[ChatDelta] | Callable[[ChatRequest, RequestContext], AsyncIterable[ChatDelta]]
_EXPECTED_MAX_PENDING_SINK_CHUNKS = 65


# ── helpers ─────────────────────────────────────────────────────────────────
async def _agen(deltas: Sequence[ChatDelta]) -> AsyncGenerator[ChatDelta, None]:
    for d in deltas:
        yield d


class _StreamProvider:
    """In-process streaming provider. `spec` is either a list of deltas (yielded
    in order) or a `(req, ctx)` callable returning an async iterable (or raising
    synchronously, to model a stream-open failure)."""

    def __init__(self, spec: StreamSpec, name: str = "fake") -> None:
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


async def _collect(aiter: AsyncIterable[ChatDelta]) -> list[ChatDelta]:
    return [delta async for delta in aiter]


def _provider_error(subkind: ProviderErrorSubkind, name: str, model: str) -> ProviderErrorData:
    return ProviderErrorData(subkind=subkind, provider=name, model=model, message=f"err on {name}")


def _raise_auth(name: str) -> Callable[[ChatRequest, RequestContext], AsyncIterable[ChatDelta]]:
    def opener(_req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        raise AuthenticationError(_provider_error("Authentication", name, name))

    return opener


def _hello_cached(text: str = "cached!") -> ChatResponse:
    return ChatResponse(
        id="cached-1",
        provider="cache",
        model="m1",
        text=text,
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=0, output_tokens=1, total_tokens=1),
    )


# ── happy path ──────────────────────────────────────────────────────────────
# ── on_chunk hook (the four shapes) ─────────────────────────────────────────
async def test_on_chunk_drop_yields_zero() -> None:
    def drop(delta: ChatDelta, _state: StreamState, _ctx: HookCtx) -> ChatDelta | None:
        return None if delta.text == "DROP" else delta

    provider = _StreamProvider(
        [ChatDelta(text="keep"), ChatDelta(text="DROP"), ChatDelta(text="also keep")]
    )
    router = create_router(
        routes=[Route(provider=provider, model="m1")], hooks=Hooks(on_chunk=[drop])
    )
    out = await _collect(stream(router, "go"))
    assert [d.text for d in out] == ["keep", "also keep"]


# ── cache lookup ────────────────────────────────────────────────────────────
async def test_cache_hit_with_tool_calls_emits_deltas_before_terminal() -> None:
    cached = ChatResponse(
        id="cached-tools",
        provider="cache",
        model="m1",
        text="",
        tool_calls=[
            ToolCall(id="c1", name="get_weather", arguments={"city": "Tokyo"}),
            ToolCall(id="c2", name="get_news", arguments={"topic": "sports"}),
        ],
        finish_reason="tool_calls",
        usage=Usage(input_tokens=0, output_tokens=0, total_tokens=0),
    )

    def opener(_req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        raise RuntimeError("provider must not be invoked on cache hit")

    async def lookup(_req: ChatRequest, _ctx: HookCtx) -> ChatResponse:
        return cached

    router = create_router(
        routes=[Route(provider=_StreamProvider(opener), model="m1")],
        hooks=Hooks(on_cache_lookup=[lookup]),
    )
    deltas = await _collect(stream(router, "go"))
    assert len(deltas) == 3  # 2 toolCallDeltas + 1 terminal
    tcd0 = deltas[0].tool_call_delta
    tcd1 = deltas[1].tool_call_delta
    assert tcd0 is not None and tcd1 is not None
    assert tcd0.id == "c1"
    assert tcd0.name == "get_weather"
    assert tcd0.arguments_chunk == '{"city":"Tokyo"}'
    assert tcd1.id == "c2"
    assert tcd1.name == "get_news"
    assert deltas[2].finish_reason == "tool_calls"
    # Unsigned replay: no signature rides the synthesized deltas (byte-identical).
    assert tcd0.signature is None
    assert tcd1.signature is None


async def test_cache_hit_with_signed_tool_call_propagates_signature() -> None:
    # A signed Gemini response served from cache via the streaming path must keep
    # its per-call signature (parity with the live stream). Drive the synthesized
    # deltas through the real accumulator and assert the materialized signature.
    from tokedex.core.provider_utils.stream_accumulator import new_stream_accumulator

    cached = ChatResponse(
        id="cached-signed",
        provider="cache",
        model="m1",
        text="",
        tool_calls=[
            ToolCall(
                id="c1",
                name="get_weather",
                arguments={"city": "Tokyo"},
                signature="c2lnLTEyMw==",
            )
        ],
        finish_reason="tool_calls",
        usage=Usage(input_tokens=0, output_tokens=0, total_tokens=0),
    )

    def opener(_req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        raise RuntimeError("provider must not be invoked on cache hit")

    async def lookup(_req: ChatRequest, _ctx: HookCtx) -> ChatResponse:
        return cached

    router = create_router(
        routes=[Route(provider=_StreamProvider(opener), model="m1")],
        hooks=Hooks(on_cache_lookup=[lookup]),
    )
    deltas = await _collect(stream(router, "go"))
    tcd0 = deltas[0].tool_call_delta
    assert tcd0 is not None and tcd0.signature == "c2lnLTEyMw=="

    acc = new_stream_accumulator()
    for delta in deltas:
        acc.accumulate(delta)
    snapshot = acc.snapshot()
    assert len(snapshot.tool_calls) == 1
    assert snapshot.tool_calls[0].signature == "c2lnLTEyMw=="


async def test_cache_hit_emits_on_response_duration_zero() -> None:
    seen: list[ResponseEvent] = []

    class _RespSink:
        def on_response(self, e: ResponseEvent) -> None:
            seen.append(e)

    cached = _hello_cached()

    async def lookup(_req: ChatRequest, _ctx: HookCtx) -> ChatResponse:
        return cached

    def opener(_req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        raise RuntimeError("provider should not be called on cache hit")

    router = create_router(
        routes=[Route(provider=_StreamProvider(opener), model="m1")],
        sinks=[cast(Sink, _RespSink())],
        hooks=Hooks(on_cache_lookup=[lookup]),
    )
    await _collect(stream(router, "go"))
    assert len(seen) == 1
    assert seen[0].duration_ms == 0
    assert seen[0].model == cached.model
    assert seen[0].finish_reason == cached.finish_reason
    assert seen[0].usage == cached.usage


# ── failover semantics ──────────────────────────────────────────────────────
async def test_failover_on_non_retryable_open_failure() -> None:
    a = _StreamProvider(_raise_auth("A"), "A")
    b = _StreamProvider([ChatDelta(text="from-B"), ChatDelta(finish_reason="stop")], "B")
    router = create_router(routes=[Route(provider=a, model="mA"), Route(provider=b, model="mB")])
    out = await _collect(stream(router, "go"))
    assert out[0].text == "from-B"


async def test_all_routes_failed_to_open() -> None:
    a = _StreamProvider(_raise_auth("A"), "A")
    b = _StreamProvider(_raise_auth("B"), "B")
    router = create_router(routes=[Route(provider=a, model="mA"), Route(provider=b, model="mB")])
    with pytest.raises(AllRoutesFailedError):
        await _collect(stream(router, "go"))


async def test_retryable_open_failure_also_failovers() -> None:
    def raise_rate(_req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        raise RateLimitError(_provider_error("RateLimit", "A", "mA"))

    a = _StreamProvider(raise_rate, "A")
    b = _StreamProvider([ChatDelta(text="from-B"), ChatDelta(finish_reason="stop")], "B")
    router = create_router(routes=[Route(provider=a, model="mA"), Route(provider=b, model="mB")])
    out = await _collect(stream(router, "go"))
    assert out[0].text == "from-B"


async def test_post_yield_error_propagates_no_failover() -> None:
    def opener_a(_req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        async def gen() -> AsyncGenerator[ChatDelta, None]:
            yield ChatDelta(text="partial")
            raise RuntimeError("midstream boom")

        return gen()

    a = _StreamProvider(opener_a, "A")
    b = _StreamProvider([ChatDelta(text="should-not-fire")], "B")
    router = create_router(routes=[Route(provider=a, model="mA"), Route(provider=b, model="mB")])
    seen: list[ChatDelta] = []
    with pytest.raises(Exception):  # noqa: B017,PT011 — mid-stream throw propagates
        async for d in stream(router, "go"):
            seen.append(d)  # noqa: PERF401 - retain deltas produced before the error
    assert len(seen) == 1
    assert seen[0].text == "partial"


async def test_route_model_overlay_on_failover() -> None:
    b_saw_model: str | None = None

    def opener_b(req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        nonlocal b_saw_model
        b_saw_model = req.model
        return _agen([ChatDelta(text="from B"), ChatDelta(finish_reason="stop")])

    a = _StreamProvider(_raise_auth("A"), "A")
    b = _StreamProvider(opener_b, "B")
    router = create_router(
        routes=[Route(provider=a, model="a-model"), Route(provider=b, model="b-model")]
    )
    out = await _collect(stream(router, {"messages": [{"role": "user", "content": "go"}]}))
    assert out[0].text == "from B"
    assert b_saw_model == "b-model"


async def test_mutating_pre_submit_once_per_route_over_stream_failover() -> None:
    seen_by_a: list[ChatRequest] = []
    seen_by_b: list[ChatRequest] = []

    def opener_a(req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        seen_by_a.append(req)
        raise AuthenticationError(_provider_error("Authentication", "A", "mA"))

    def opener_b(req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        seen_by_b.append(req)
        return _agen([ChatDelta(text="from-B"), ChatDelta(finish_reason="stop")])

    async def prepend(req: ChatRequest, _ctx: HookCtx) -> ChatRequest:
        return req.model_copy(
            update={"messages": [SystemMessage(content="INJECTED"), *req.messages]}
        )

    a = _StreamProvider(opener_a, "A")
    b = _StreamProvider(opener_b, "B")
    router = create_router(
        routes=[Route(provider=a, model="mA"), Route(provider=b, model="mB")],
        hooks=Hooks(on_pre_submit=[prepend]),
    )
    await _collect(stream(router, "go"))

    def count_injected(req: ChatRequest) -> int:
        return sum(1 for m in req.messages if m.role == "system" and m.content == "INJECTED")

    assert len(seen_by_a) == 1
    assert len(seen_by_b) == 1
    assert count_injected(seen_by_a[0]) == 1
    assert count_injected(seen_by_b[0]) == 1


# ── accumulator + completion ────────────────────────────────────────────────
async def test_on_completion_fires_with_assembled_response() -> None:
    assembled: list[ChatResponse] = []

    async def capture(res: ChatResponse, _ctx: HookCtx) -> ChatResponse:
        assembled.append(res)
        return res

    provider = _StreamProvider(
        [
            ChatDelta(text="Hello"),
            ChatDelta(text=" world"),
            ChatDelta(finish_reason="stop"),
            ChatDelta(usage=Usage(input_tokens=5, output_tokens=2, total_tokens=7)),
        ]
    )
    router = create_router(
        routes=[Route(provider=provider, model="m1")], hooks=Hooks(on_completion=[capture])
    )
    await _collect(stream(router, "go"))
    assert len(assembled) == 1
    assert assembled[0].text == "Hello world"
    assert assembled[0].finish_reason == "stop"
    assert assembled[0].usage.input_tokens == 5
    assert assembled[0].usage.output_tokens == 2


async def test_metadata_only_stream_sink_events() -> None:
    provider = _StreamProvider(
        [
            ChatDelta(text="Hi"),
            ChatDelta(reasoning="think"),
            ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"city":"Paris"}')),
            ChatDelta(finish_reason="tool_calls"),
            ChatDelta(usage=Usage(input_tokens=3, output_tokens=2, total_tokens=5)),
        ]
    )
    events: list[tuple[str, object]] = []

    class _StreamSink:
        def on_stream_start(self, e: StreamStartEvent) -> None:
            events.append(("stream_start", e))

        def on_stream_chunk(self, e: StreamChunkEvent) -> None:
            events.append(("stream_chunk", e))

        def on_stream_end(self, e: StreamEndEvent) -> None:
            events.append(("stream_end", e))

    router = create_router(
        routes=[Route(provider=provider, model="m1")], sinks=[cast(Sink, _StreamSink())]
    )
    await _collect(stream(router, "go"))

    # Chunk delivery is ordered, and stream_end drains the bounded worker first.
    assert [t for t, _ in events] == [
        "stream_start",
        "stream_chunk",
        "stream_chunk",
        "stream_chunk",
        "stream_chunk",
        "stream_chunk",
        "stream_end",
    ]
    chunks = [cast(StreamChunkEvent, e) for t, e in events if t == "stream_chunk"]
    assert [c.chunk_index for c in chunks] == [0, 1, 2, 3, 4]
    assert [c.text_delta_chars for c in chunks] == [2, 0, 0, 0, 0]
    assert [c.reasoning_delta_chars for c in chunks] == [0, 5, 0, 0, 0]
    assert [c.tool_argument_delta_chars for c in chunks] == [0, 0, 16, 0, 0]
    assert chunks[3].has_finish_reason is True
    assert chunks[4].has_usage is True

    end = cast(StreamEndEvent, events[6][1])
    assert end.chunk_count == 5
    assert end.text_chars == 2
    assert end.reasoning_chars == 5
    assert end.tool_argument_chars == 16
    assert isinstance(end.duration_ms, float)
    assert isinstance(end.time_to_first_chunk_ms, float)
    assert isinstance(end.time_to_first_token_ms, float)


async def test_slow_chunk_sink_uses_a_bounded_ordered_buffer() -> None:
    total_chunks = 200
    release = asyncio.Event()
    sink_started = asyncio.Event()
    seen: list[str] = []
    delivered: list[int] = []
    end_delivery_counts: list[int] = []

    class _SlowSink:
        async def on_stream_chunk(self, event: StreamChunkEvent) -> None:
            sink_started.set()
            await release.wait()
            delivered.append(event.chunk_index)

        def on_stream_end(self, _event: StreamEndEvent) -> None:
            end_delivery_counts.append(len(delivered))

    provider = _StreamProvider([ChatDelta(text="x") for _ in range(total_chunks)])
    router = create_router(
        routes=[Route(provider=provider, model="m1")], sinks=[cast(Sink, _SlowSink())]
    )

    async def consume() -> None:
        async for delta in stream(router, "go"):
            assert delta.text is not None
            seen.append(delta.text)

    consumer = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(sink_started.wait(), timeout=HANG_LIMIT_SECONDS)
        await asyncio.sleep(0)
        assert 0 < len(seen) <= _EXPECTED_MAX_PENDING_SINK_CHUNKS
        assert len(seen) < total_chunks
        assert not consumer.done()
    finally:
        release.set()
        await asyncio.wait_for(consumer, timeout=HANG_LIMIT_SECONDS)

    assert len(seen) == total_chunks
    assert delivered == list(range(total_chunks))
    assert end_delivery_counts == [total_chunks]


async def test_consumer_drop_drains_chunk_sink_worker_before_stream_end() -> None:
    release = asyncio.Event()
    sink_started = asyncio.Event()
    timeline: list[str] = []

    class _SlowSink:
        async def on_stream_chunk(self, event: StreamChunkEvent) -> None:
            sink_started.set()
            await release.wait()
            timeline.append(f"chunk:{event.chunk_index}")

        def on_stream_end(self, _event: StreamEndEvent) -> None:
            timeline.append("end")

    provider = _StreamProvider([ChatDelta(text="a"), ChatDelta(text="b")])
    router = create_router(
        routes=[Route(provider=provider, model="m1")], sinks=[cast(Sink, _SlowSink())]
    )
    result = cast("AsyncGenerator[ChatDelta, None]", stream(router, "go"))
    assert (await anext(result)).text == "a"

    close_task = asyncio.create_task(result.aclose())
    try:
        await asyncio.wait_for(sink_started.wait(), timeout=HANG_LIMIT_SECONDS)
        assert not close_task.done()
    finally:
        release.set()
        await asyncio.wait_for(close_task, timeout=HANG_LIMIT_SECONDS)

    assert timeline == ["chunk:0", "end"]


async def test_assembles_tool_calls_from_fragments() -> None:
    assembled: list[ChatResponse] = []

    async def capture(res: ChatResponse, _ctx: HookCtx) -> ChatResponse:
        assembled.append(res)
        return res

    provider = _StreamProvider(
        [
            ChatDelta(tool_call_delta=ToolCallDelta(index=0, id="call_1", name="get_weather")),
            ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"city":"')),
            ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='Paris"}')),
            ChatDelta(finish_reason="tool_calls"),
        ]
    )
    router = create_router(
        routes=[Route(provider=provider, model="m1")], hooks=Hooks(on_completion=[capture])
    )
    await _collect(stream(router, "go"))
    assert len(assembled) == 1
    tcs = assembled[0].tool_calls
    assert len(tcs) == 1
    assert tcs[0].id == "call_1"
    assert tcs[0].name == "get_weather"
    assert tcs[0].arguments == {"city": "Paris"}


async def test_accumulator_runs_post_on_chunk() -> None:
    seen_responses: list[ChatResponse] = []

    def redact(delta: ChatDelta, _state: StreamState, _ctx: HookCtx) -> ChatDelta:
        return delta.model_copy(update={"text": "[REDACTED]"}) if delta.text is not None else delta

    async def capture(res: ChatResponse, _ctx: HookCtx) -> ChatResponse:
        seen_responses.append(res)
        return res

    provider = _StreamProvider(
        [
            ChatDelta(text="SECRET"),
            ChatDelta(finish_reason="stop"),
            ChatDelta(usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2)),
        ]
    )
    router = create_router(
        routes=[Route(provider=provider, model="m1")],
        hooks=Hooks(on_chunk=[redact], on_completion=[capture]),
    )
    out = await _collect(stream(router, "go"))
    assert [d.text for d in out if d.text is not None] == ["[REDACTED]"]
    assert len(seen_responses) == 1
    assert seen_responses[0].text == "[REDACTED]"


# ── consumer-drop invariant ─────────────────────────────────────────────────
async def test_drop_runs_stream_end_trio_but_skips_completion() -> None:
    completion_fired: list[ChatResponse] = []
    stream_end_fired: list[bool] = []

    async def on_completion(res: ChatResponse, _ctx: HookCtx) -> ChatResponse:
        completion_fired.append(res)
        return res

    async def on_stream_end(_state: StreamState, _ctx: HookCtx) -> None:
        stream_end_fired.append(True)

    provider = _StreamProvider(
        [ChatDelta(text="a"), ChatDelta(text="b"), ChatDelta(finish_reason="stop")]
    )
    router = create_router(
        routes=[Route(provider=provider, model="m1")],
        hooks=Hooks(on_completion=[on_completion], on_stream_end=[on_stream_end]),
    )
    gen = cast("AsyncGenerator[ChatDelta, None]", stream(router, "go"))
    first = await anext(gen)
    assert first.text == "a"
    await gen.aclose()  # consumer drop — inject GeneratorExit at the suspended yield.
    # The finally-resident on_stream_end trio runs; completion (after the loop)
    # is skipped because GeneratorExit propagates past it.
    assert stream_end_fired == [True]
    assert completion_fired == []


async def test_drop_closes_transform_and_provider_streams_in_reverse_order() -> None:
    closed: list[str] = []

    def opener(_req: ChatRequest, _ctx: RequestContext) -> AsyncIterable[ChatDelta]:
        async def upstream() -> AsyncGenerator[ChatDelta, None]:
            try:
                yield ChatDelta(text="a")
                yield ChatDelta(text="b")
            finally:
                closed.append("provider")

        return upstream()

    def transform(
        source: AsyncIterable[ChatDelta], _state: StreamState, _ctx: HookCtx
    ) -> AsyncIterable[ChatDelta]:
        async def transformed() -> AsyncGenerator[ChatDelta, None]:
            try:
                async for delta in source:
                    yield delta
            finally:
                closed.append("transform")

        return transformed()

    router = create_router(
        routes=[Route(provider=_StreamProvider(opener), model="m1")],
        hooks=Hooks(on_stream_transform=[transform]),
    )
    result = cast("AsyncGenerator[ChatDelta, None]", stream(router, "go"))
    assert (await anext(result)).text == "a"

    await result.aclose()

    assert closed == ["transform", "provider"]
