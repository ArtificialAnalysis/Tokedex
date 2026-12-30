"""OpenAI provider client tests (port of ``client.test.ts`` + the Rust client tests).

Exercises the real request-encode / response-decode / SSE / error / cancellation
paths against an :class:`httpx2.MockTransport`, plus the **end-to-end vertical
slice**: ``create_router([openai(...)]) → chat()/stream() → run_call →
provider → MockTransport → decode``, and **failover** across two routes.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from contextlib import aclosing
from typing import Any

import httpx2
import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.core import (
    CancelToken,
    ChatRequest,
    ConfigurationError,
    NetworkError,
    ProviderError,
    RateLimitError,
    RequestContext,
    Route,
    ServerError,
    UserMessage,
    chat,
    create_router,
    stream,
)
from tokedex.core.retry import RetryPolicy
from tokedex.providers.openai import openai

# ── scaffolding ──────────────────────────────────────────────────────────────

Handler = Callable[[httpx2.Request, int], httpx2.Response]

VANILLA: dict[str, Any] = {
    "id": "chatcmpl-vanilla",
    "object": "chat.completion",
    "model": "gpt-4o-mini-2024-07-18",
    "choices": [
        {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "hello"}}
    ],
    "usage": {"prompt_tokens": 4, "completion_tokens": 1, "total_tokens": 5},
}

STREAM_FULL = "\n".join(
    [
        'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
        "",
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Hello"}}]}',
        "",
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"!"}}]}',
        "",
        'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        "",
        'data: {"id":"c1","choices":[],"usage":'
        '{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}',
        "",
        "data: [DONE]",
        "",
        "",
    ]
)


def recording(handler: Handler) -> tuple[httpx2.AsyncClient, list[httpx2.Request]]:
    calls: list[httpx2.Request] = []

    def on_request(request: httpx2.Request) -> httpx2.Response:
        request.read()
        idx = len(calls)
        calls.append(request)
        return handler(request, idx)

    return httpx2.AsyncClient(transport=httpx2.MockTransport(on_request)), calls


def json_response(status: int, body: Any, headers: dict[str, str] | None = None) -> httpx2.Response:
    return httpx2.Response(status, json=body, headers=headers or {})


def sse_response(body: str) -> httpx2.Response:
    return httpx2.Response(
        200, headers={"content-type": "text/event-stream"}, content=body.encode("utf-8")
    )


def user_request(model: str, text: str) -> ChatRequest:
    return ChatRequest(model=model, messages=[UserMessage(content=text)])


def ctx() -> RequestContext:
    return RequestContext(cancel=CancelToken())


def zero_backoff(max_attempts: int) -> RetryPolicy:
    return RetryPolicy(
        max_attempts=max_attempts,
        initial_backoff_ms=0,
        max_backoff_ms=0,
        backoff_multiplier=1.0,
        jitter=0.0,
    )


async def drain_stream(
    stream_iter: Any,
) -> tuple[list[Any], BaseException | None]:
    deltas: list[Any] = []
    err: BaseException | None = None
    try:
        async with aclosing(stream_iter) as s:
            async for delta in s:
                deltas.append(delta)
    except (NetworkError, ProviderError) as exc:
        err = exc
    return deltas, err


# ── happy path + e2e through the router ──────────────────────────────────────


async def test_posts_translated_body_with_auth_headers_via_router() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="gpt-4o-mini")])
        response = await chat(router, "Hi")

    assert response.text == "hello"
    assert response.usage.input_tokens == 4
    assert response.usage.output_tokens == 1
    assert response.provider == "openai"

    assert len(calls) == 1
    request = calls[0]
    assert request.url.path == "/v1/chat/completions"
    assert request.headers["authorization"] == "Bearer sk-test"
    assert request.headers["content-type"] == "application/json"
    assert json.loads(request.content) == {
        "model": "gpt-4o-mini",
        "messages": [{"role": "user", "content": "Hi"}],
        "stream": False,
    }


def test_empty_static_api_key_is_invalid_config_at_construction() -> None:
    with pytest.raises(ConfigurationError) as exc:
        openai(api="chat_completions", api_key="")
    assert "apiKey is required" in str(exc.value)
    assert exc.value.data.subkind == "InvalidConfig"


# ── error mapping ─────────────────────────────────────────────────────────────


async def test_maps_401_to_authentication_with_status() -> None:
    client, _ = recording(
        lambda _req, _i: json_response(401, {"error": {"message": "Incorrect API key provided"}})
    )
    async with client:
        provider = openai(api="chat_completions", api_key="sk-bad", http_client=client)
        # Calling the provider DIRECTLY surfaces a base ProviderError; the
        # subclass (AuthenticationError) is materialized by the router boundary.
        with pytest.raises(ProviderError) as exc:
            await provider.chat(user_request("gpt-4o-mini", "go"), ctx())
    assert exc.value.data.subkind == "Authentication"
    assert exc.value.data.status_code == 401
    assert "Incorrect API key" in exc.value.data.message


async def test_rate_limit_exhausted_surfaces_classified_error() -> None:
    client, _ = recording(lambda _req, _i: json_response(429, {"error": {"message": "slow down"}}))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        router = create_router(
            routes=[Route(provider=provider, model="gpt-4o-mini")], retries=zero_backoff(2)
        )
        with pytest.raises(RateLimitError) as exc:
            await chat(router, "go")
    assert exc.value.data.subkind == "RateLimit"
    assert exc.value.data.status_code == 429


async def test_malformed_200_response_is_server_error_without_status() -> None:
    client, _ = recording(lambda _req, _i: json_response(200, {"id": "x"}))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        with pytest.raises(ServerError) as exc:
            await provider.chat(user_request("gpt-4o-mini", "go"), ctx())
    assert exc.value.data.subkind == "ServerError"
    assert exc.value.data.status_code is None  # 200 must not be attached


_INVALID_200_SHAPES: list[Any] = [
    [],
    {"id": 7, "model": "upstream", "choices": []},
    {
        "id": "x",
        "model": "upstream",
        "choices": [{"message": {"role": "user", "content": "wrong role"}}],
    },
    {
        "id": "x",
        "model": "upstream",
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [{"id": "c", "type": "computer", "function": {}}],
                }
            }
        ],
    },
]


@pytest.mark.parametrize("body", _INVALID_200_SHAPES)
async def test_invalid_200_shapes_are_terminal_provider_failures(body: Any) -> None:
    client, _ = recording(lambda _req, _i: json_response(200, body))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        with pytest.raises(ServerError) as exc:
            await provider.chat(user_request("gpt-4o-mini", "go"), ctx())
    assert exc.value.data.subkind == "ServerError"
    assert exc.value.data.provider == "openai"
    assert exc.value.data.model == "gpt-4o-mini"
    assert exc.value.data.status_code is None
    assert exc.value.data.invalid_response is True


async def test_malformed_json_in_a_200_is_a_server_error() -> None:
    client, _ = recording(lambda _req, _i: httpx2.Response(200, content=b'{"id": NaN}'))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        with pytest.raises(ServerError) as exc:
            await provider.chat(user_request("gpt-4o-mini", "go"), ctx())
    assert exc.value.data.invalid_response is True


async def test_a_request_for_several_choices_is_refused_before_dispatch() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = openai(
            api="chat_completions", api_key="sk-test", http_client=client, default_args={"n": 2}
        )
        with pytest.raises(ConfigurationError) as exc:
            await provider.chat(user_request("gpt-4o-mini", "go"), ctx())
        stream_fn = getattr(provider, "stream")
        with pytest.raises(ConfigurationError):
            await drain_stream(stream_fn(user_request("gpt-4o-mini", "go"), ctx()))
    assert calls == []
    assert exc.value.data.subkind == "UnsupportedRequest"
    assert "several response candidates on the Chat lane" in exc.value.data.message


# ── lazy apiKey resolver ──────────────────────────────────────────────────────


async def test_empty_resolver_result_fails_fast_as_invalid_config() -> None:
    def resolver() -> str:
        return ""

    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = openai(api="chat_completions", api_key=resolver, http_client=client)
        with pytest.raises(ConfigurationError) as exc:
            await provider.chat(user_request("gpt-4o-mini", "Hi"), ctx())
    assert "empty string" in str(exc.value)
    assert len(calls) == 0  # failed before any HTTP send


# ── defaults + stream_options merges ──────────────────────────────────────────


# ── stream client semantics ([DONE] / premature close / malformed) ────────────


async def test_stream_premature_close_yields_terminal_invalid_response() -> None:
    body = 'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(user_request("gpt-4o-mini", "Hi"), ctx()))
    assert [d.text for d in deltas if d.text] == ["partial"]
    assert isinstance(err, ServerError)
    assert err.data.invalid_response is True


async def test_stream_done_before_a_finish_reason_is_a_invalid_response() -> None:
    body = (
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
        "data: [DONE]\n\n"
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        stream_fn = getattr(provider, "stream")
        _deltas, err = await drain_stream(stream_fn(user_request("gpt-4o-mini", "Hi"), ctx()))
    assert isinstance(err, ServerError)
    assert err.data.invalid_response is True


async def test_stream_in_band_auth_error_is_typed() -> None:
    body = 'data: {"error":{"type":"authentication_error","message":"bad key sk-test"}}\n\n'
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        stream_fn = getattr(provider, "stream")
        _deltas, err = await drain_stream(stream_fn(user_request("gpt-4o-mini", "Hi"), ctx()))
    assert isinstance(err, ProviderError)
    assert err.data.subkind == "Authentication"
    assert err.data.message == (
        "openai stream: upstream returned an authentication or permission error"
    )


async def test_stream_malformed_json_yields_server_error() -> None:
    body = (
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n'
        "data: {malformed\n\ndata: [DONE]\n\n"
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(user_request("gpt-4o-mini", "Hi"), ctx()))
    assert any(d.text for d in deltas)
    assert isinstance(err, ServerError)
    assert err.data.subkind == "ServerError"
    assert err.data.status_code is None


async def test_stream_http_error_before_first_byte_is_classified() -> None:
    client, _ = recording(
        lambda _req, _i: json_response(
            429, {"error": {"message": "Rate limit reached"}}, {"Retry-After": "5"}
        )
    )
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        stream_fn = getattr(provider, "stream")
        # Direct stream() call → base ProviderError (subkind RateLimit).
        with pytest.raises(ProviderError) as exc:
            async with aclosing(stream_fn(user_request("gpt-4o-mini", "Hi"), ctx())) as s:
                async for _ in s:
                    pass
    assert exc.value.data.subkind == "RateLimit"
    assert exc.value.data.status_code == 429
    assert exc.value.data.retry_after_ms == 5000


# ── cancellation → Network{Abort} ─────────────────────────────────────────────


async def test_chat_cancellation_mid_flight_classifies_as_network_abort() -> None:
    started = asyncio.Event()

    async def handler(_request: httpx2.Request) -> httpx2.Response:
        started.set()
        await asyncio.sleep(10)  # never returns before the abort
        return httpx2.Response(200, json=VANILLA)  # pragma: no cover

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        request_ctx = ctx()

        async def abort_when_inflight() -> None:
            await started.wait()
            request_ctx.cancel.abort()

        aborter = asyncio.ensure_future(abort_when_inflight())
        with pytest.raises(NetworkError) as exc:
            await asyncio.wait_for(
                provider.chat(user_request("gpt-4o-mini", "Hi"), request_ctx),
                timeout=HANG_LIMIT_SECONDS,
            )
        await aborter
    assert exc.value.data.subkind == "Abort"


async def test_stream_cancellation_between_records_classifies_as_network_abort() -> None:
    body = (
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"x"}}]}\n\n'
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"y"}}]}\n\n'
        "data: [DONE]\n\n"
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        stream_fn = getattr(provider, "stream")
        request_ctx = ctx()
        seen: list[Any] = []
        terminal: BaseException | None = None
        try:
            async with aclosing(stream_fn(user_request("gpt-4o-mini", "Hi"), request_ctx)) as s:
                async for delta in s:
                    seen.append(delta)
                    request_ctx.cancel.abort()  # abort after the first delta
        except NetworkError as exc:
            terminal = exc
    assert len(seen) == 1
    assert isinstance(terminal, NetworkError)
    assert terminal.data.subkind == "Abort"


@pytest.mark.manual
async def test_stream_cancellation_while_blocked_on_slow_chunk() -> None:
    gate = asyncio.Event()  # never set → the second chunk blocks forever

    class _SlowStream(httpx2.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"x"}}]}\n\n'
            await gate.wait()
            yield b"data: [DONE]\n\n"  # pragma: no cover

    def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200, headers={"content-type": "text/event-stream"}, stream=_SlowStream()
        )

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        stream_fn = getattr(provider, "stream")
        request_ctx = ctx()
        seen: list[Any] = []
        terminal: BaseException | None = None

        async def consume() -> None:
            nonlocal terminal
            try:
                async with aclosing(stream_fn(user_request("gpt-4o-mini", "Hi"), request_ctx)) as s:
                    async for delta in s:
                        seen.append(delta)
            except NetworkError as exc:
                terminal = exc

        task = asyncio.ensure_future(consume())
        for _ in range(200):  # wait until the first delta has been delivered
            if seen:
                break
            await asyncio.sleep(0.005)
        request_ctx.cancel.abort()  # abort while blocked on the stalled second chunk
        await asyncio.wait_for(task, timeout=HANG_LIMIT_SECONDS)

    assert len(seen) == 1
    assert isinstance(terminal, NetworkError)
    assert terminal.data.subkind == "Abort"


# ── end-to-end streaming + failover through the router ────────────────────────


async def test_stream_through_router_e2e() -> None:
    client, _ = recording(lambda _req, _i: sse_response(STREAM_FULL))
    async with client:
        provider = openai(api="chat_completions", api_key="sk-test", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="gpt-4o-mini")])
        deltas, err = await drain_stream(stream(router, "Hi"))
    assert err is None
    assert "".join(d.text for d in deltas if d.text) == "Hello!"


async def test_failover_to_second_route_when_first_fails_non_retryably() -> None:
    bad_client, bad_calls = recording(
        lambda _req, _i: json_response(400, {"error": {"message": "bad request"}})
    )
    good_client, good_calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with bad_client, good_client:
        bad = openai(api="chat_completions", api_key="sk-a", http_client=bad_client)
        good = openai(api="chat_completions", api_key="sk-b", http_client=good_client)
        router = create_router(
            routes=[
                Route(provider=bad, model="gpt-4o-mini"),
                Route(provider=good, model="gpt-4o"),
            ]
        )
        response = await chat(router, "Hi")

    assert response.text == "hello"
    assert len(bad_calls) == 1
    assert len(good_calls) == 1
    # The second route overlays its OWN model before submitting.
    assert json.loads(good_calls[0].content)["model"] == "gpt-4o"
