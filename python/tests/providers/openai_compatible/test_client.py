"""``openai_compatible`` client tests (port of ``openai-compatible/src/client.test.ts``).

Exercises the generic OpenAI-wire client against an :class:`httpx2.MockTransport`:
configurable name / base-url / path-prefix, optional auth (no header by default),
declarative-capability shaping, error classification, and the **lenient
``[DONE]``** stream semantics: a stream that reached its finish reason may close
without the terminator. A stream that closes before a finish reason is an
invalid response and cannot be retried after exposing content.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from contextlib import aclosing
from typing import Any, cast

import httpx2
import pytest

from tokedex.core import (
    CancelToken,
    ChatRequest,
    ConfigurationError,
    NetworkError,
    ProviderError,
    RequestContext,
    ServerError,
    UserMessage,
)
from tokedex.providers.openai_compatible import (
    OpenAiCompatibleOptions,
    openai_compatible,
)

# ── scaffolding ──────────────────────────────────────────────────────────────

Handler = Callable[[httpx2.Request, int], httpx2.Response]

VANILLA: dict[str, Any] = {
    "id": "chatcmpl-local-vanilla",
    "object": "chat.completion",
    "model": "qwen2.5-coder-7b-instruct",
    "choices": [
        {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "hello"}}
    ],
    "usage": {"prompt_tokens": 6, "completion_tokens": 1, "total_tokens": 7},
}

# Canonical SSE body — OpenAI-shaped, terminated with [DONE].
STREAM_DONE = "\n".join(
    [
        'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
        "",
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Hi"}}]}',
        "",
        'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        "",
        "data: [DONE]",
        "",
        "",
    ]
)

# Ollama-quirk SSE body — closes cleanly WITHOUT a [DONE] terminator.
STREAM_NO_DONE = "\n".join(
    [
        'data: {"id":"oc2","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
        "",
        'data: {"id":"oc2","choices":[{"index":0,"delta":{"content":"done"}}]}',
        "",
        'data: {"id":"oc2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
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


async def drain_stream(stream_iter: Any) -> tuple[list[Any], BaseException | None]:
    deltas: list[Any] = []
    err: BaseException | None = None
    try:
        async with aclosing(stream_iter) as s:
            async for delta in s:
                deltas.append(delta)
    except (NetworkError, ProviderError) as exc:
        err = exc
    return deltas, err


# ── construction + URL shaping ───────────────────────────────────────────────


def test_openai_compatible_options_cannot_be_mixed_with_keyword_arguments() -> None:
    unchecked_factory = cast("Callable[..., object]", openai_compatible)
    with pytest.raises(TypeError, match="either OpenAiCompatibleOptions or keyword arguments"):
        unchecked_factory(
            OpenAiCompatibleOptions(base_url="http://host.example"),
            name="mixed",
        )


# ── capability shaping ────────────────────────────────────────────────────────


# ── auth (optional; off by default) ───────────────────────────────────────────


async def test_no_authorization_header_by_default() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = openai_compatible(base_url="http://localhost:9999", http_client=client)
        await provider.chat(user_request("m", "Hi"), ctx())
    assert "authorization" not in calls[0].headers
    assert calls[0].headers["content-type"] == "application/json"


async def test_authorization_header_when_api_key_provided() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = openai_compatible(
            base_url="http://localhost:9999", api_key="proxy-token", http_client=client
        )
        await provider.chat(user_request("m", "Hi"), ctx())
    assert calls[0].headers["authorization"] == "Bearer proxy-token"


async def test_empty_resolver_result_fails_fast_as_invalid_config() -> None:
    async def resolver() -> str:
        return ""

    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = openai_compatible(
            base_url="http://localhost:9999", api_key=resolver, http_client=client
        )
        with pytest.raises(ConfigurationError) as exc:
            await provider.chat(user_request("m", "Hi"), ctx())
    assert "empty string" in str(exc.value)
    assert len(calls) == 0  # failed before any HTTP send


# ── extra headers + default args ──────────────────────────────────────────────


async def test_extra_headers_attached() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = openai_compatible(
            base_url="http://x", headers={"X-Title": "aa"}, http_client=client
        )
        await provider.chat(user_request("m", "Hi"), ctx())
    assert calls[0].headers["x-title"] == "aa"


# ── error classification (reuses shared codec) ────────────────────────────────


async def test_maps_401_to_authentication_with_status() -> None:
    client, _ = recording(
        lambda _req, _i: json_response(401, {"error": {"message": "Unauthorized"}})
    )
    async with client:
        provider = openai_compatible(base_url="http://x", name="proxy", http_client=client)
        with pytest.raises(ProviderError) as exc:
            await provider.chat(user_request("m", "Hi"), ctx())
    assert exc.value.data.subkind == "Authentication"
    assert exc.value.data.status_code == 401
    assert "Unauthorized" in exc.value.data.message


async def test_malformed_200_response_is_server_error_without_status() -> None:
    client, _ = recording(lambda _req, _i: json_response(200, {"id": "x"}))
    async with client:
        provider = openai_compatible(base_url="http://x", http_client=client)
        with pytest.raises(ServerError) as exc:
            await provider.chat(user_request("m", "Hi"), ctx())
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
        provider = openai_compatible(base_url="http://x", http_client=client)
        with pytest.raises(ServerError) as exc:
            await provider.chat(user_request("m", "Hi"), ctx())
    assert exc.value.data.subkind == "ServerError"
    assert exc.value.data.provider == "openai-compatible"
    assert exc.value.data.model == "m"
    assert exc.value.data.status_code is None
    assert exc.value.data.invalid_response is True


# ── request encoding ─────────────────────────────────────────────────────────


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("defaults", [None, {"temperature": 0.3}])
async def test_chat_serializes_model_before_schema(
    streaming: bool, defaults: dict[str, Any] | None
) -> None:
    client, calls = recording(
        lambda _req, _i: sse_response(STREAM_DONE) if streaming else json_response(200, VANILLA)
    )
    schema: dict[str, Any] = {"type": "object", "properties": {}, "additionalProperties": False}
    request = ChatRequest.model_validate(
        {
            "model": "m",
            "messages": [{"role": "user", "content": "Hi"}],
            "responseFormat": {"jsonSchema": schema, "name": "answer", "strict": True},
        }
    )
    async with client:
        provider = openai_compatible(base_url="http://x", http_client=client, default_args=defaults)
        if streaming:
            stream_fn = getattr(provider, "stream")
            deltas, err = await drain_stream(stream_fn(request, ctx()))
            assert err is None
            assert deltas
        else:
            await provider.chat(request, ctx())
    (sent,) = calls
    assert sent.content.startswith(b'{"model":"m",')
    body = json.loads(sent.content)
    assert body["stream"] is streaming
    assert body["response_format"] == {
        "type": "json_schema",
        "json_schema": {"name": "answer", "schema": schema, "strict": True},
    }
    if defaults:
        assert body["temperature"] == 0.3


async def test_strict_admission_refuses_unavailable_options_before_dispatch() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = openai_compatible(base_url="http://x", http_client=client)
        for options in ({"prompt_cache_key": "k"}, {"safety_identifier": "u"}, {"n": 2}):
            request = ChatRequest(
                model="m",
                messages=[UserMessage(content="Hi")],
                provider_options={"openai": options},
            )
            with pytest.raises(ConfigurationError) as exc:
                await provider.chat(
                    request, RequestContext(cancel=CancelToken(), fidelity="strict")
                )
            assert exc.value.data.subkind == "UnsupportedRequest"
    assert calls == []


async def test_owned_provider_options_win_over_openai_fallback() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = openai_compatible(
            base_url="http://x", name="fixture-upstream", http_client=client
        )
        request = ChatRequest(
            model="m",
            messages=[UserMessage(content="Hi")],
            provider_options={
                "openai": {"user": "u1"},
                "fixture-upstream": {"provider": {"order": ["a"]}},
            },
        )
        await provider.chat(request, ctx())
    body = json.loads(calls[0].content)
    assert "user" not in body
    assert body["provider"] == {"order": ["a"]}


# ── streaming (lenient [DONE]) ────────────────────────────────────────────────


async def test_stream_sets_stream_true_and_default_include_usage() -> None:
    client, calls = recording(lambda _req, _i: sse_response(STREAM_DONE))
    async with client:
        provider = openai_compatible(base_url="http://x", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(user_request("m", "Hi"), ctx()))
    assert err is None
    assert "".join(d.text for d in deltas if d.text) == "Hi"
    body = json.loads(calls[0].content)
    assert body["stream"] is True
    assert body["stream_options"] == {"include_usage": True}


async def test_stream_reads_usage_from_a_final_chunk_that_keeps_an_empty_choice() -> None:
    # Public AI's include_usage chunk keeps one choice with an empty delta,
    # where most hosts send `choices: []`.
    body = "\n".join(
        [
            'data: {"id":"pa","choices":[{"index":0,'
            '"delta":{"role":"assistant","content":"READY"}}]}',
            "",
            'data: {"id":"pa","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
            "",
            'data: {"id":"pa","choices":[{"index":0,"delta":{}}],'
            '"usage":{"prompt_tokens":66,"completion_tokens":3,"total_tokens":69}}',
            "",
            "data: [DONE]",
            "",
            "",
        ]
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = openai_compatible(base_url="http://x", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(user_request("m", "Hi"), ctx()))
    assert err is None
    assert "".join(d.text for d in deltas if d.text) == "READY"
    usages = [d.usage for d in deltas if getattr(d, "usage", None) is not None]
    assert len(usages) == 1
    assert (usages[0].input_tokens, usages[0].output_tokens) == (66, 3)


async def test_stream_tolerates_missing_done_terminator() -> None:
    # Ollama-quirk: stream closes cleanly without `data: [DONE]` after its
    # finish reason — a natural end-of-stream.
    client, _ = recording(lambda _req, _i: sse_response(STREAM_NO_DONE))
    async with client:
        provider = openai_compatible(base_url="http://x", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(user_request("m", "Hi"), ctx()))
    assert err is None, "missing [DONE] after a finish reason must not raise"
    assert "".join(d.text for d in deltas if d.text) == "done"


async def test_stream_closed_before_a_finish_reason_is_a_invalid_response() -> None:
    body = 'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = openai_compatible(base_url="http://x", name="ollama", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(user_request("m", "Hi"), ctx()))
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
        provider = openai_compatible(base_url="http://x", name="ollama", http_client=client)
        stream_fn = getattr(provider, "stream")
        _deltas, err = await drain_stream(stream_fn(user_request("m", "Hi"), ctx()))
    assert isinstance(err, ServerError)
    assert err.data.invalid_response is True


async def test_stream_malformed_json_yields_server_error() -> None:
    body = (
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n'
        "data: {malformed\n\ndata: [DONE]\n\n"
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = openai_compatible(base_url="http://x", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(user_request("m", "Hi"), ctx()))
    assert any(d.text for d in deltas)
    assert isinstance(err, ServerError)
    assert err.data.subkind == "ServerError"
    assert err.data.status_code is None


async def test_stream_http_error_before_first_byte_is_classified() -> None:
    client, _ = recording(
        lambda _req, _i: json_response(
            429, {"error": {"message": "Too Many Requests"}}, {"Retry-After": "5"}
        )
    )
    async with client:
        provider = openai_compatible(base_url="http://x", http_client=client)
        stream_fn = getattr(provider, "stream")
        with pytest.raises(ProviderError) as exc:
            async with aclosing(stream_fn(user_request("m", "Hi"), ctx())) as s:
                async for _ in s:
                    pass
    assert exc.value.data.subkind == "RateLimit"
    assert exc.value.data.status_code == 429
    assert exc.value.data.retry_after_ms == 5000
