"""Anthropic provider client tests.

Ports of ``client.test.ts`` (structured-output unwrap), ``client.metadata.test.ts``
(non-stream metadata lane), and ``client.stream.metadata.test.ts`` (stream-path
metadata re-key), plus the client-direction transport semantics the OpenAI client
test pins for its dialect: auth/headers/version/beta, error classification
(respecting Anthropic's ``error.type``), the event-named SSE loop, mid-stream
``error`` event → terminal ``ServerError``, premature close → terminal invalid-response error,
malformed SSE JSON → ``ServerError``, cancellation → ``Network{Abort}``, and the
**end-to-end vertical slice** through ``create_router`` → ``chat()``/``stream()``.

Network is mocked via :class:`httpx2.MockTransport`, so the real request-encode /
SSE-decode paths run against recorded native bytes.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from contextlib import aclosing
from typing import Any, cast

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
from tokedex.core.ir import CanonicalResponseRequest, FidelityError, FidelityPolicy
from tokedex.core.retry import RetryPolicy
from tokedex.providers.anthropic import AnthropicOptions, anthropic

# ── scaffolding ──────────────────────────────────────────────────────────────

Handler = Callable[[httpx2.Request, int], httpx2.Response]

VANILLA: dict[str, Any] = {
    "id": "msg_vanilla",
    "type": "message",
    "role": "assistant",
    "model": "claude-3-5-haiku-20241022",
    "content": [{"type": "text", "text": "hello"}],
    "stop_reason": "end_turn",
    "stop_sequence": None,
    "usage": {"input_tokens": 8, "output_tokens": 3},
}


def _records(*lines: str) -> str:
    return "\n".join([*lines, "", ""])


STREAM_FULL = _records(
    "event: message_start",
    'data: {"type":"message_start","message":{"id":"msg_stream_1","type":"message",'
    '"role":"assistant","model":"claude-3-5-haiku-20241022","content":[],'
    '"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0}}}',
    "",
    "event: content_block_start",
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"!"}}',
    "",
    "event: content_block_stop",
    'data: {"type":"content_block_stop","index":0}',
    "",
    "event: message_delta",
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},'
    '"usage":{"output_tokens":2}}',
    "",
    "event: message_stop",
    'data: {"type":"message_stop"}',
)

# A valid text stream followed by an in-band provider error.
_TEXT_STREAM_PREFIX = STREAM_FULL.split("event: content_block_delta", 1)[0]
MID_STREAM_ERROR = _TEXT_STREAM_PREFIX + _records(
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}',
    "",
    "event: error",
    'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
)

# A text delta, then a record whose `data:` is not valid JSON.
MALFORMED_JSON = _TEXT_STREAM_PREFIX + _records(
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
    "",
    "event: content_block_delta",
    "data: {malformed",
    "",
    "event: message_stop",
    'data: {"type":"message_stop"}',
)

# A stream that ends before `message_stop` ever arrives (premature close).
PREMATURE_CLOSE = _TEXT_STREAM_PREFIX + _records(
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}',
)

TOOL_STREAM = _records(
    "event: message_start",
    'data: {"type":"message_start","message":{"id":"msg_stream_tool","type":"message",'
    '"role":"assistant","model":"claude-3-5-haiku-20241022","content":[],'
    '"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":12,"output_tokens":0}}}',
    "",
    "event: content_block_start",
    'data: {"type":"content_block_start","index":0,'
    '"content_block":{"type":"tool_use","id":"toolu_a1","name":"get_weather","input":{}}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,'
    '"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\""}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,'
    '"delta":{"type":"input_json_delta","partial_json":"Tokyo\\"}"}}',
    "",
    "event: content_block_stop",
    'data: {"type":"content_block_stop","index":0}',
    "",
    "event: message_delta",
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},'
    '"usage":{"output_tokens":14}}',
    "",
    "event: message_stop",
    'data: {"type":"message_stop"}',
)


# A stream terminating via a stop SEQUENCE: the message_delta carries the real
# `stop_sequence` ('END') + the raw `stop_reason` ('stop_sequence').
def recording(handler: Handler) -> tuple[httpx2.AsyncClient, list[httpx2.Request]]:
    calls: list[httpx2.Request] = []

    def on_request(request: httpx2.Request) -> httpx2.Response:
        request.read()
        idx = len(calls)
        calls.append(request)
        return handler(request, idx)

    return httpx2.AsyncClient(transport=httpx2.MockTransport(on_request)), calls


def json_response(
    status: int, body: dict[str, Any], headers: dict[str, str] | None = None
) -> httpx2.Response:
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


async def drain_stream(stream_iter: Any) -> tuple[list[Any], BaseException | None]:
    deltas: list[Any] = []
    err: BaseException | None = None
    try:
        async with aclosing(stream_iter) as s:
            async for delta in s:
                deltas.append(delta)
    except (NetworkError, ServerError, ProviderError) as exc:
        err = exc
    return deltas, err


def open_stream(provider: Any, request: ChatRequest, request_ctx: RequestContext) -> Any:
    """Reach the optional ``stream`` method via ``getattr`` (the ``provider.stream
    !== undefined`` analog) — it is intentionally absent from the ``Provider``
    protocol, so a direct attribute access would not type-check."""
    stream_fn = getattr(provider, "stream")
    return stream_fn(request, request_ctx)


# ── happy path + e2e through the router ──────────────────────────────────────


async def test_posts_translated_body_with_auth_headers_via_router() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="claude-3-5-haiku-latest")])
        response = await chat(router, "Hi")

    assert response.text == "hello"
    assert response.provider == "anthropic"
    assert response.usage.input_tokens == 8
    assert response.usage.output_tokens == 3
    assert response.usage.total_tokens == 11

    assert len(calls) == 1
    request = calls[0]
    assert request.url.path == "/v1/messages"
    assert request.headers["x-api-key"] == "sk-ant-test"
    assert request.headers["anthropic-version"] == "2023-06-01"
    assert request.headers["content-type"] == "application/json"
    body = json.loads(request.content)
    assert body["model"] == "claude-3-5-haiku-latest"
    assert body["messages"] == [{"role": "user", "content": "Hi"}]
    assert body["max_tokens"] == 4096  # translator default
    assert body["stream"] is False


@pytest.mark.parametrize("streaming", [False, True])
async def test_a_turn_that_failed_its_schema_is_refused_without_another_attempt(
    streaming: bool,
) -> None:
    failed = {**VANILLA, "stop_reason": "schema_enforcement_failed"}
    packets: list[dict[str, Any]] = [
        {"type": "message_start", "message": {**failed, "content": [], "stop_reason": None}},
        {
            "type": "message_delta",
            "delta": {"stop_reason": failed["stop_reason"]},
            "usage": {"output_tokens": 3},
        },
        {"type": "message_stop"},
    ]
    sse = "".join(f"event: {item['type']}\ndata: {json.dumps(item)}\n\n" for item in packets)

    def upstream(_request: httpx2.Request, _index: int) -> httpx2.Response:
        if streaming:
            headers = {"content-type": "text/event-stream"}
            return httpx2.Response(200, text=sse, headers=headers)
        return json_response(200, failed)

    client, calls = recording(upstream)
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        router = create_router(
            routes=[
                Route(provider=provider, model=model) for model in ("invented-a", "invented-b")
            ],
            retries=RetryPolicy(max_attempts=3, initial_backoff_ms=0),
        )
        with pytest.raises(ServerError, match="schema_enforcement_failed and must be discarded"):
            if streaming:
                async for delta in stream(router, "Hi"):
                    assert delta.finish_reason is None
            else:
                await chat(router, "Hi")
    assert len(calls) == 1


def test_anthropic_options_cannot_be_mixed_with_keyword_arguments() -> None:
    unchecked_anthropic = cast("Callable[..., object]", anthropic)
    with pytest.raises(TypeError, match="either AnthropicOptions or keyword arguments"):
        unchecked_anthropic(
            AnthropicOptions(max_output_tokens=4096, api_key="k"), base_url="https://host.example"
        )


def test_empty_static_api_key_is_invalid_config_at_construction() -> None:
    with pytest.raises(ConfigurationError) as exc:
        anthropic(max_output_tokens=4096, api_key="")
    assert "apiKey is required" in str(exc.value)
    assert exc.value.data.subkind == "InvalidConfig"


# ── error mapping (respects Anthropic error.type) ────────────────────────────


async def test_maps_401_authentication_error_with_status() -> None:
    body = {
        "type": "error",
        "error": {"type": "authentication_error", "message": "invalid x-api-key"},
    }
    client, _ = recording(lambda _req, _i: json_response(401, body))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-bad", http_client=client)
        with pytest.raises(ProviderError) as exc:
            await provider.chat(user_request("claude-3-5-haiku-latest", "go"), ctx())
    assert exc.value.data.subkind == "Authentication"
    assert exc.value.data.status_code == 401
    assert "invalid x-api-key" in exc.value.data.message


async def test_maps_429_rate_limit_with_retry_after_ms_through_router() -> None:
    body = {
        "type": "error",
        "error": {"type": "rate_limit_error", "message": "rate limit exceeded"},
    }
    client, _ = recording(lambda _req, _i: json_response(429, body, {"Retry-After": "5"}))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        router = create_router(
            routes=[Route(provider=provider, model="claude-3-5-haiku-latest")],
            retries=zero_backoff(1),
        )
        with pytest.raises(RateLimitError) as exc:
            await chat(router, "go")
    assert exc.value.data.subkind == "RateLimit"
    assert exc.value.data.status_code == 429
    assert exc.value.data.retry_after_ms == 5000


async def test_overloaded_error_type_maps_to_service_unavailable() -> None:
    body = {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}
    client, _ = recording(lambda _req, _i: json_response(529, body))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        with pytest.raises(ProviderError) as exc:
            await provider.chat(user_request("claude-3-5-haiku-latest", "go"), ctx())
    assert exc.value.data.subkind == "ServiceUnavailable"
    assert exc.value.data.status_code == 529


async def test_malformed_200_response_shape_is_server_error_without_status() -> None:
    client, _ = recording(lambda _req, _i: json_response(200, {"id": "x", "type": "message"}))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        with pytest.raises(ServerError) as exc:
            await provider.chat(user_request("claude-3-5-haiku-latest", "go"), ctx())
    assert exc.value.data.subkind == "ServerError"
    assert exc.value.data.status_code is None


# ── lazy apiKey resolver ──────────────────────────────────────────────────────


async def test_empty_resolver_result_fails_fast_as_invalid_config() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key=lambda: "", http_client=client)
        with pytest.raises(ConfigurationError) as exc:
            await provider.chat(user_request("claude-3-5-haiku-latest", "Hi"), ctx())
    assert "empty string" in str(exc.value)
    assert len(calls) == 0  # failed before any HTTP send


# ── default_args overlay ──────────────────────────────────────────────────────


# ── structured output (tool-use under the hood) — port of client.test.ts ──────


def _structured_request() -> ChatRequest:
    return ChatRequest.model_validate(
        {
            "model": "claude-3-5-haiku-latest",
            "messages": [{"role": "user", "content": "Extract: name=Alice, age=30"}],
            "responseFormat": {
                "jsonSchema": {
                    "type": "object",
                    "properties": {"name": {"type": "string"}, "age": {"type": "number"}},
                    "required": ["name", "age"],
                }
            },
        }
    )


async def test_structured_output_synthesizes_tool_forces_choice_and_unwraps() -> None:
    response_body = {
        "id": "msg_struct_1",
        "type": "message",
        "role": "assistant",
        "model": "claude-3-5-haiku-20241022",
        "content": [
            {
                "type": "tool_use",
                "id": "toolu_struct",
                "name": "extract_structured_output",
                "input": {"name": "Alice", "age": 30},
            }
        ],
        "stop_reason": "tool_use",
        "stop_sequence": None,
        "usage": {"input_tokens": 10, "output_tokens": 6},
    }
    client, calls = recording(lambda _req, _i: json_response(200, response_body))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        res = await provider.chat(_structured_request(), ctx())

    body = json.loads(calls[0].content)
    assert isinstance(body["tools"], list)
    assert len(body["tools"]) == 1
    assert body["tools"][0]["name"] == "extract_structured_output"
    assert body["tool_choice"] == {
        "type": "tool",
        "name": "extract_structured_output",
        "disable_parallel_tool_use": True,
    }

    # tool_use.input becomes compact JSON-in-text; toolCalls clears; stop.
    assert res.text == '{"name":"Alice","age":30}'
    assert len(res.tool_calls) == 0
    assert res.finish_reason == "stop"
    assert json.loads(res.text) == {"name": "Alice", "age": 30}


@pytest.mark.parametrize("strict", [True, False, None])
async def test_the_structured_output_tool_says_what_the_format_said_about_strict(
    strict: bool | None,
) -> None:
    call: dict[str, Any] = {"type": "tool_use", "id": "toolu_struct", "name": "answer", "input": {}}
    client, calls = recording(
        lambda _req, _i: json_response(
            200,
            {
                "id": "msg_struct_1",
                "type": "message",
                "role": "assistant",
                "model": "fixture",
                "content": [call],
                "stop_reason": "tool_use",
                "stop_sequence": None,
                "usage": {"input_tokens": 10, "output_tokens": 6},
            },
        )
    )
    request = ChatRequest.model_validate(
        {
            "model": "fixture",
            "messages": [{"role": "user", "content": "Extract it."}],
            "responseFormat": {
                "name": "answer",
                "jsonSchema": {"type": "object", "additionalProperties": False},
                **({} if strict is None else {"strict": strict}),
            },
        }
    )
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        await provider.chat(request, ctx())
    (tool,) = json.loads(calls[0].content)["tools"]
    assert tool.get("strict") is strict


async def test_structured_output_missing_tool_is_server_error() -> None:
    response_body = {
        "id": "msg_no_tool",
        "type": "message",
        "role": "assistant",
        "model": "claude-3-5-haiku-20241022",
        "content": [{"type": "text", "text": "sorry, no"}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {"input_tokens": 10, "output_tokens": 3},
    }
    client, _ = recording(lambda _req, _i: json_response(200, response_body))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        with pytest.raises(ProviderError) as exc:
            await provider.chat(_structured_request(), ctx())
    assert exc.value.data.subkind == "ServerError"
    assert exc.value.data.invalid_response is True


# ── non-stream metadata lane — port of client.metadata.test.ts ────────────────

REQUEST_META = ChatRequest(model="claude-haiku-4-5", messages=[UserMessage(content="hi")])

STOP_SEQUENCE_BODY: dict[str, Any] = {
    "id": "msg_seq",
    "type": "message",
    "role": "assistant",
    "model": "claude-haiku-4-5",
    "content": [{"type": "text", "text": "partial"}],
    "stop_reason": "stop_sequence",
    "stop_sequence": "END",
    "usage": {"input_tokens": 8, "output_tokens": 2},
}

END_TURN_BODY: dict[str, Any] = {
    "id": "msg_turn",
    "type": "message",
    "role": "assistant",
    "model": "claude-haiku-4-5",
    "content": [{"type": "text", "text": "done"}],
    "stop_reason": "end_turn",
    "stop_sequence": None,
    "usage": {"input_tokens": 8, "output_tokens": 2},
}


async def test_metadata_lane_populates_raw_stop_reason_and_real_stop_sequence() -> None:
    client, _ = recording(lambda _req, _i: json_response(200, STOP_SEQUENCE_BODY))
    async with client:
        provider = anthropic(
            max_output_tokens=4096,
            api_key="sk-ant-test",
            http_client=client,
            metadata_namespace="anthropic",
        )
        res = await provider.chat(REQUEST_META, ctx())
    assert res.text == "partial"
    assert res.finish_reason == "stop"
    assert res.provider_metadata is not None
    assert res.provider_metadata["anthropic"] == {
        "stop_reason": "stop_sequence",
        "stop_sequence": "END",
    }


@pytest.mark.parametrize("keep_raw", [False, True])
async def test_raw_response_presence_respects_capture_without_losing_metadata(
    keep_raw: bool,
) -> None:
    original = json.dumps(STOP_SEQUENCE_BODY)
    client, requests = recording(lambda _req, _i: json_response(200, STOP_SEQUENCE_BODY))
    async with client:
        provider = anthropic(
            max_output_tokens=4096,
            api_key="fixture-key",
            http_client=client,
            metadata_namespace="fixture-upstream",
            keep_raw=keep_raw,
        )
        response = await provider.chat(REQUEST_META, ctx())
    assert len(requests) == 1
    serialized = response.model_dump(by_alias=True, exclude_unset=True)
    if keep_raw:
        assert serialized["raw"] == STOP_SEQUENCE_BODY
    else:
        assert "raw" not in serialized
        assert response.raw is None
    assert response.provider_metadata == {
        "fixture-upstream": {"stop_reason": "stop_sequence", "stop_sequence": "END"}
    }
    assert json.dumps(STOP_SEQUENCE_BODY) == original


async def test_metadata_lane_end_turn_omits_null_stop_sequence() -> None:
    client, _ = recording(lambda _req, _i: json_response(200, END_TURN_BODY))
    async with client:
        provider = anthropic(
            max_output_tokens=4096,
            api_key="sk-ant-test",
            http_client=client,
            metadata_namespace="anthropic",
        )
        res = await provider.chat(REQUEST_META, ctx())
    assert res.provider_metadata is not None
    assert res.provider_metadata["anthropic"] == {"stop_reason": "end_turn"}


async def test_metadata_lane_is_keyed_by_configured_namespace() -> None:
    client, _ = recording(lambda _req, _i: json_response(200, STOP_SEQUENCE_BODY))
    async with client:
        provider = anthropic(
            max_output_tokens=4096,
            api_key="sk-ant-test",
            http_client=client,
            metadata_namespace="fixture-upstream",
        )
        res = await provider.chat(REQUEST_META, ctx())
    assert res.provider_metadata is not None
    assert list(res.provider_metadata.keys()) == ["fixture-upstream"]
    assert res.provider_metadata["fixture-upstream"]["stop_sequence"] == "END"


# ── stream metadata re-key — port of client.stream.metadata.test.ts ───────────


# ── stream client semantics ──────────────────────────────────────────────────


async def test_stream_mid_stream_error_event_is_terminal_server_error() -> None:
    client, _ = recording(lambda _req, _i: sse_response(MID_STREAM_ERROR))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        deltas, err = await drain_stream(
            open_stream(provider, user_request("claude-3-5-haiku-latest", "Hi"), ctx())
        )
    assert [d.text for d in deltas if d.text] == ["partial"]  # ≥1 delta first
    assert isinstance(err, ServerError)
    assert err.data.subkind == "ServiceUnavailable", "classified by error.type, as the HTTP path is"
    assert err.data.provider_type == "overloaded_error"
    assert err.data.status_code is None
    # The upstream's own text is DROPPED, not carried. (This assertion
    # used to read `assert "Overloaded" in err.data.message` — i.e. it pinned the
    # upstream prose riding our error object, which is the disclosure shape this
    # wave removed. The structured classification below is what survives.)
    assert "Overloaded" not in err.data.message
    assert err.data.message == "anthropic stream: upstream sent an error event"


async def test_stream_premature_close_yields_terminal_invalid_response() -> None:
    client, _ = recording(lambda _req, _i: sse_response(PREMATURE_CLOSE))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        deltas, err = await drain_stream(
            open_stream(provider, user_request("claude-3-5-haiku-latest", "Hi"), ctx())
        )
    assert [d.text for d in deltas if d.text] == ["partial"]
    assert isinstance(err, ServerError)
    assert err.data.invalid_response is True


async def test_stream_malformed_sse_json_yields_server_error() -> None:
    client, _ = recording(lambda _req, _i: sse_response(MALFORMED_JSON))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        deltas, err = await drain_stream(
            open_stream(provider, user_request("claude-3-5-haiku-latest", "Hi"), ctx())
        )
    assert any(d.text for d in deltas)
    assert isinstance(err, ServerError)
    assert err.data.subkind == "ServerError"
    assert err.data.status_code is None


async def test_stream_http_error_before_first_byte_is_classified() -> None:
    body = {"type": "error", "error": {"type": "rate_limit_error", "message": "slow down"}}
    client, _ = recording(lambda _req, _i: json_response(429, body, {"Retry-After": "5"}))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        with pytest.raises(ProviderError) as exc:
            async with aclosing(
                open_stream(provider, user_request("claude-3-5-haiku-latest", "Hi"), ctx())
            ) as s:
                async for _ in s:
                    pass
    assert exc.value.data.subkind == "RateLimit"
    assert exc.value.data.status_code == 429
    assert exc.value.data.retry_after_ms == 5000


async def test_stream_tool_call_fragments_accumulate_to_valid_json() -> None:
    client, _ = recording(lambda _req, _i: sse_response(TOOL_STREAM))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        deltas, err = await drain_stream(
            open_stream(provider, user_request("claude-3-5-haiku-latest", "Hi"), ctx())
        )
    assert err is None
    tool_deltas = [d.tool_call_delta for d in deltas if d.tool_call_delta is not None]
    assert len(tool_deltas) >= 2
    assert tool_deltas[0].id == "toolu_a1"
    assert tool_deltas[0].name == "get_weather"
    assembled = "".join(frag.arguments_chunk or "" for frag in tool_deltas)
    assert json.loads(assembled) == {"city": "Tokyo"}


# ── cancellation → Network{Abort} ─────────────────────────────────────────────


async def test_chat_cancellation_mid_flight_classifies_as_network_abort() -> None:
    started = asyncio.Event()

    async def handler(_request: httpx2.Request) -> httpx2.Response:
        started.set()
        await asyncio.sleep(10)  # never returns before the abort
        return httpx2.Response(200, json=VANILLA)  # pragma: no cover

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        request_ctx = ctx()

        async def abort_when_inflight() -> None:
            await started.wait()
            request_ctx.cancel.abort()

        aborter = asyncio.ensure_future(abort_when_inflight())
        with pytest.raises(NetworkError) as exc:
            await asyncio.wait_for(
                provider.chat(user_request("claude-3-5-haiku-latest", "Hi"), request_ctx),
                timeout=HANG_LIMIT_SECONDS,
            )
        await aborter
    assert exc.value.data.subkind == "Abort"


async def test_stream_cancellation_between_records_classifies_as_network_abort() -> None:
    client, _ = recording(lambda _req, _i: sse_response(STREAM_FULL))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        request_ctx = ctx()
        seen: list[Any] = []
        terminal: BaseException | None = None
        try:
            async with aclosing(
                open_stream(provider, user_request("claude-3-5-haiku-latest", "Hi"), request_ctx)
            ) as s:
                async for delta in s:
                    if delta.text:
                        seen.append(delta)
                        request_ctx.cancel.abort()  # abort after the first text delta
        except NetworkError as exc:
            terminal = exc
    assert len(seen) == 1
    assert isinstance(terminal, NetworkError)
    assert terminal.data.subkind == "Abort"


# ── end-to-end streaming through the router ───────────────────────────────────


async def test_stream_through_router_e2e() -> None:
    client, _ = recording(lambda _req, _i: sse_response(STREAM_FULL))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="claude-3-5-haiku-latest")])
        deltas, err = await drain_stream(stream(router, "Hi"))
    assert err is None
    assert "".join(d.text for d in deltas if d.text) == "Hello!"


async def test_failover_to_second_route_when_first_fails_non_retryably() -> None:
    bad_body = {
        "type": "error",
        "error": {"type": "invalid_request_error", "message": "bad request"},
    }
    bad_client, bad_calls = recording(lambda _req, _i: json_response(400, bad_body))
    good_client, good_calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with bad_client, good_client:
        bad = anthropic(max_output_tokens=4096, api_key="sk-ant-a", http_client=bad_client)
        good = anthropic(max_output_tokens=4096, api_key="sk-ant-b", http_client=good_client)
        router = create_router(
            routes=[
                Route(provider=bad, model="claude-3-5-haiku-latest"),
                Route(provider=good, model="claude-3-5-sonnet-latest"),
            ]
        )
        response = await chat(router, "Hi")

    assert response.text == "hello"
    assert len(bad_calls) == 1
    assert len(good_calls) == 1
    assert json.loads(good_calls[0].content)["model"] == "claude-3-5-sonnet-latest"


@pytest.mark.parametrize("error_type", ["request_too_large", "billing_error"])
async def test_stream_error_event_of_a_caller_fault_type_is_terminal(error_type: str) -> None:
    """The type table serves 413/400 for these, so the stream must not classify
    them as a retryable ServerError."""
    records = _TEXT_STREAM_PREFIX + _records(
        "event: content_block_delta",
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"p"}}',
        "",
        "event: error",
        f'data: {{"type":"error","error":{{"type":"{error_type}","message":"nope"}}}}',
    )
    client, _ = recording(lambda _req, _i: sse_response(records))
    async with client:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        _, err = await drain_stream(
            open_stream(provider, user_request("claude-3-5-haiku-latest", "Hi"), ctx())
        )
    assert isinstance(err, ProviderError)
    assert err.data.subkind == "BadRequest"
    assert err.data.provider_type == error_type


@pytest.mark.parametrize("streamed", [False, True], ids=["buffered", "streamed"])
@pytest.mark.parametrize("policy", ["strict", "best_effort"])
async def test_two_functions_with_one_name_are_refused_before_any_request(
    policy: FidelityPolicy, streamed: bool
) -> None:
    client, calls = recording(
        lambda _req, _i: sse_response(STREAM_FULL) if streamed else json_response(200, VANILLA)
    )

    async def send(*names: str) -> None:
        request = CanonicalResponseRequest.model_validate(
            {
                "model": "claude-3-5-haiku-latest",
                "input": "Hi",
                "fidelity": policy,
                "tools": [
                    {"type": "function", "name": name, "parameters": {"type": "object"}}
                    for name in names
                ],
            }
        )
        if streamed:
            async for _ in provider.stream_events(request, ctx()):
                pass
        else:
            await provider.invoke(request, ctx())

    async with client:
        # Provider does not type the canonical invoke and stream_events.
        provider: Any = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=client)
        with pytest.raises(FidelityError) as refused:
            await send("a", "a")
        assert [(issue.path, issue.feature) for issue in refused.value.issues] == [
            ("$.tools[1].name", "tool name declared twice")
        ]
        assert calls == []
        await send("a", "b")
    assert [tool["name"] for tool in json.loads(calls[0].content)["tools"]] == ["a", "b"]
