"""Google provider client tests.

Ports the TS Google client suites onto :class:`httpx2.MockTransport`, plus the
**end-to-end vertical slice**: ``create_router([google(...)]) → chat()/stream() →
run_call → provider → MockTransport → decode``. The encoder and decoders are
pinned in ``test_translator.py``.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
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
    RequestContext,
    Route,
    ServerError,
    UserMessage,
    chat,
    create_router,
    stream,
)
from tokedex.providers.google import GoogleOptions, google

# ── scaffolding ──────────────────────────────────────────────────────────────

Handler = Callable[[httpx2.Request, int], httpx2.Response]

OK_BODY: dict[str, Any] = {
    "candidates": [
        {"content": {"role": "model", "parts": [{"text": "ok"}]}, "finishReason": "STOP"}
    ],
    "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1, "totalTokenCount": 2},
}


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


def frame(payload: dict[str, Any]) -> str:
    """Build one Google SSE ``data:`` frame (compact JSON, no terminator event)."""
    return "data: " + json.dumps(payload, separators=(",", ":")) + "\n\n"


def text_frame(txt: str, *, finish: str | None = None, usage: dict[str, Any] | None = None) -> str:
    """A single-text-part Google stream frame, optionally carrying finishReason/usage."""
    candidate: dict[str, Any] = {
        "content": {"role": "model", "parts": [{"text": txt}]},
        "index": 0,
    }
    if finish is not None:
        candidate["finishReason"] = finish
    payload: dict[str, Any] = {"candidates": [candidate]}
    if usage is not None:
        payload["usageMetadata"] = usage
    return frame(payload)


def basic_request(model: str = "gemini-2.0-flash", txt: str = "Hi") -> ChatRequest:
    return ChatRequest(model=model, messages=[UserMessage(content=txt)])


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


# ── client: URL + auth (port of client.test.ts) ──────────────────────────────


async def test_non_stream_hits_generate_content_with_model_in_path_and_api_key_header() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, OK_BODY))
    async with client:
        provider = google(api_key="AIza-test", http_client=client)
        await provider.chat(basic_request(), ctx())
    assert (
        str(calls[0].url)
        == "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent"
    )
    assert calls[0].headers["x-goog-api-key"] == "AIza-test"
    assert calls[0].headers["content-type"] == "application/json"
    # The model lives in the URL — never the body.
    body = json.loads(calls[0].content)
    assert "model" not in body
    assert "messages" not in body
    assert body["contents"] == [{"role": "user", "parts": [{"text": "Hi"}]}]


def test_google_options_cannot_be_mixed_with_keyword_arguments() -> None:
    unchecked_google = cast("Callable[..., object]", google)
    with pytest.raises(TypeError, match="either GoogleOptions or keyword arguments"):
        unchecked_google(GoogleOptions(api_key="k"), base_url="https://proxy.test")


async def test_lazy_api_key_resolver_is_awaited() -> None:
    async def resolver() -> str:
        return "resolved-key"

    client, calls = recording(lambda _req, _i: json_response(200, OK_BODY))
    async with client:
        provider = google(api_key=resolver, http_client=client)
        await provider.chat(basic_request(), ctx())
    assert calls[0].headers["x-goog-api-key"] == "resolved-key"


def test_empty_api_key_string_throws_at_construction() -> None:
    with pytest.raises(ConfigurationError) as exc:
        google(api_key="")
    assert "apiKey is required" in str(exc.value)
    assert exc.value.data.subkind == "InvalidConfig"


async def test_empty_resolver_result_fails_fast_no_http_send() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, OK_BODY))
    async with client:
        provider = google(api_key=lambda: "", http_client=client)
        with pytest.raises(ConfigurationError) as exc:
            await provider.chat(basic_request(), ctx())
    assert "empty string" in str(exc.value)
    assert len(calls) == 0


@pytest.mark.parametrize(
    "material", ['{"identityProviderId":"x"}', ' \t{"identityProviderId":"x"}']
)
async def test_json_resolver_result_is_never_sent_as_a_key(material: str) -> None:
    client, calls = recording(lambda _req, _i: json_response(200, OK_BODY))
    async with client:
        provider = google(api_key=lambda: material, http_client=client)
        with pytest.raises(ConfigurationError) as exc:
            await provider.chat(basic_request(), ctx())
    assert "identityProviderId" not in str(exc.value)
    assert len(calls) == 0


# ── client: streaming URL ─────────────────────────────────────────────────────


# ── client: error classification ──────────────────────────────────────────────


async def _classify(
    status: int, body: dict[str, Any], headers: dict[str, str] | None = None
) -> Any:
    client, _ = recording(lambda _req, _i: json_response(status, body, headers))
    async with client:
        provider = google(api_key="k", http_client=client)
        with pytest.raises(ProviderError) as exc:
            await provider.chat(basic_request(), ctx())
    return exc.value.data


async def test_unauthenticated_401_to_authentication() -> None:
    data = await _classify(
        401, {"error": {"code": 401, "status": "UNAUTHENTICATED", "message": "bad key"}}
    )
    assert data.kind == "Provider"
    assert data.subkind == "Authentication"
    assert data.status_code == 401


async def test_resource_exhausted_429_with_retry_after_to_rate_limit() -> None:
    data = await _classify(
        429,
        {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "quota"}},
        {"Retry-After": "5"},
    )
    assert data.subkind == "RateLimit"
    assert data.status_code == 429
    assert data.retry_after_ms == 5000


async def test_unknown_grpc_status_is_not_promoted_to_authoritative_metadata() -> None:
    sentinel = "AIza-PROVIDER-CONTROLLED-STATUS-DO-NOT-LEAK"
    data = await _classify(
        429,
        {"error": {"code": 429, "status": sentinel, "message": "quota"}},
    )
    assert data.subkind == "RateLimit", "unknown status falls back to HTTP"
    assert data.provider_type is None
    assert data.provider_code is None
    assert data.upstream is not None
    assert sentinel in data.upstream["body"]
    assert sentinel not in data.message


async def test_invalid_argument_400_token_overflow_to_context_window_exceeded() -> None:
    data = await _classify(
        400,
        {
            "error": {
                "code": 400,
                "status": "INVALID_ARGUMENT",
                "message": (
                    "The input token count (9999999) exceeds the maximum number "
                    "of tokens allowed (1048576)."
                ),
            }
        },
    )
    assert data.subkind == "ContextWindowExceeded"


async def test_unavailable_503_to_service_unavailable() -> None:
    data = await _classify(
        503, {"error": {"code": 503, "status": "UNAVAILABLE", "message": "overloaded"}}
    )
    assert data.subkind == "ServiceUnavailable"


async def test_malformed_200_response_is_server_error_without_status() -> None:
    client, _ = recording(lambda _req, _i: json_response(200, {"candidates": "nope"}))
    async with client:
        provider = google(api_key="k", http_client=client)
        with pytest.raises(ServerError) as exc:
            await provider.chat(basic_request(), ctx())
    assert exc.value.data.subkind == "ServerError"
    assert exc.value.data.status_code is None
    assert exc.value.data.invalid_response is True


async def _chat_error(body: Any) -> Any:
    response = (
        httpx2.Response(200, content=body)
        if isinstance(body, bytes)
        else json_response(200, cast("dict[str, Any]", body))
    )
    client, _ = recording(lambda _req, _i: response)
    async with client:
        provider = google(api_key="k", http_client=client)
        with pytest.raises(ProviderError) as exc:
            await provider.chat(basic_request(), ctx())
    return exc.value.data


async def test_malformed_json_in_a_200_is_a_server_error() -> None:
    data = await _chat_error(b'{"candidates": [], "x": NaN}')
    assert data.subkind == "ServerError"
    assert data.invalid_response is True


# A valid 1x1 PNG, so the refusal does not hinge on unreadable bytes.
_PNG = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4"
    "z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
)
_INLINE_PNG = {"inlineData": {"mimeType": "image/png", "data": _PNG}}
_FILE_PNG = {"fileData": {"mimeType": "image/png", "fileUri": "https://example.com/pixel.png"}}


@pytest.mark.parametrize(
    "part", [_INLINE_PNG, _FILE_PNG, {"inlineData": {"mimeType": "image/png"}}]
)
async def test_an_answer_of_only_media_has_no_chat_projection(part: dict[str, Any]) -> None:
    data = await _chat_error(
        {"candidates": [{"content": {"role": "model", "parts": [part]}, "finishReason": "STOP"}]}
    )
    assert (data.subkind, data.status_code) == ("ServerError", None)
    assert data.invalid_response is True


async def test_a_blocked_prompt_is_safety_blocked() -> None:
    data = await _chat_error({"promptFeedback": {"blockReason": "SAFETY"}})
    assert (data.subkind, data.status_code) == ("SafetyBlocked", 400)
    assert data.message == "google: provider blocked the prompt"


async def test_a_request_for_several_candidates_is_refused_before_dispatch() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, OK_BODY))
    async with client:
        provider = google(
            api_key="k",
            http_client=client,
            default_args={"generationConfig": {"candidateCount": 2}},
        )
        with pytest.raises(ConfigurationError) as exc:
            await provider.chat(basic_request(), ctx())
    assert calls == []
    assert "several response candidates on the Chat lane" in exc.value.data.message


# ── stream client semantics (no [DONE]; mid-stream error; malformed) ──────────


async def test_stream_natural_close_is_not_an_error() -> None:
    # Google has no terminator — a clean close after the final frame is success,
    # NOT a premature-close error (the OpenAI [DONE] guard does not apply here).
    body = text_frame("Hello") + text_frame(
        "!",
        finish="STOP",
        usage={"promptTokenCount": 8, "candidatesTokenCount": 2, "totalTokenCount": 10},
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(basic_request(), ctx()))
    assert err is None
    assert "".join(d.text for d in deltas if d.text) == "Hello!"


async def test_stream_mid_stream_error_frame_surfaces_server_error() -> None:
    body = text_frame("partial") + frame(
        {
            "error": {
                "code": 503,
                "status": "UNAVAILABLE",
                "message": "The service is currently unavailable.",
            }
        }
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(basic_request(), ctx()))
    assert [d.text for d in deltas if d.text] == ["partial"]
    assert isinstance(err, ServerError)
    assert err.data.subkind == "ServerError"
    assert err.data.status_code is None
    assert err.data.message == "google stream: upstream sent an error payload"


async def test_stream_without_a_frame_is_a_invalid_response() -> None:
    client, _ = recording(lambda _req, _i: sse_response(": keepalive\n\n"))
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        _deltas, err = await drain_stream(stream_fn(basic_request(), ctx()))
    assert isinstance(err, ServerError)
    assert err.data.invalid_response is True


async def test_stream_closed_before_a_finish_reason_is_a_invalid_response() -> None:
    client, _ = recording(lambda _req, _i: sse_response(text_frame("partial")))
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(basic_request(), ctx()))
    assert [d.text for d in deltas if d.text] == ["partial"]
    assert isinstance(err, ServerError)
    assert err.data.invalid_response is True


async def test_stream_blocked_prompt_is_safety_blocked() -> None:
    body = frame({"promptFeedback": {"blockReason": "SAFETY"}})
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        _deltas, err = await drain_stream(stream_fn(basic_request(), ctx()))
    assert isinstance(err, ProviderError)
    assert (err.data.subkind, err.data.status_code) == ("SafetyBlocked", 400)
    assert err.data.message == "google stream: provider blocked the prompt"


async def test_stream_of_only_media_has_no_chat_projection() -> None:
    body = frame(
        {
            "candidates": [
                {
                    "content": {"role": "model", "parts": [_INLINE_PNG]},
                    "index": 0,
                    "finishReason": "STOP",
                }
            ]
        }
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(basic_request(), ctx()))
    assert deltas == []
    assert isinstance(err, ServerError)
    assert err.data.invalid_response is True


async def test_stream_malformed_json_yields_server_error() -> None:
    body = (
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]}}]}\n\n'
        "data: {malformed\n\n"
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        deltas, err = await drain_stream(stream_fn(basic_request(), ctx()))
    assert any(d.text for d in deltas)
    assert isinstance(err, ServerError)
    assert err.data.subkind == "ServerError"
    assert err.data.status_code is None


async def test_stream_http_error_before_first_byte_is_classified() -> None:
    client, _ = recording(
        lambda _req, _i: json_response(
            429,
            {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "quota"}},
            {"Retry-After": "5"},
        )
    )
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        with pytest.raises(ProviderError) as exc:
            async with aclosing(stream_fn(basic_request(), ctx())) as s:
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
        await asyncio.sleep(10)
        return httpx2.Response(200, json=OK_BODY)  # pragma: no cover

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    async with client:
        provider = google(api_key="k", http_client=client)
        request_ctx = ctx()

        async def abort_when_inflight() -> None:
            await started.wait()
            request_ctx.cancel.abort()

        aborter = asyncio.ensure_future(abort_when_inflight())
        with pytest.raises(NetworkError) as exc:
            await asyncio.wait_for(
                provider.chat(basic_request(), request_ctx), timeout=HANG_LIMIT_SECONDS
            )
        await aborter
    assert exc.value.data.subkind == "Abort"


async def test_stream_cancellation_between_records_classifies_as_network_abort() -> None:
    body = (
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"x"}]}}]}\n\n'
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"y"}]}}]}\n\n'
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        request_ctx = ctx()
        seen: list[Any] = []
        terminal: BaseException | None = None
        try:
            async with aclosing(stream_fn(basic_request(), request_ctx)) as s:
                async for delta in s:
                    seen.append(delta)
                    request_ctx.cancel.abort()
        except NetworkError as exc:
            terminal = exc
    assert len(seen) == 1
    assert isinstance(terminal, NetworkError)
    assert terminal.data.subkind == "Abort"


@pytest.mark.manual
async def test_stream_cancellation_while_blocked_on_slow_chunk() -> None:
    gate = asyncio.Event()

    frame_x = text_frame("x").encode("utf-8")
    frame_y = text_frame("y").encode("utf-8")

    class _SlowStream(httpx2.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield frame_x
            await gate.wait()
            yield frame_y  # pragma: no cover

    def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200, headers={"content-type": "text/event-stream"}, stream=_SlowStream()
        )

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    async with client:
        provider = google(api_key="k", http_client=client)
        stream_fn = getattr(provider, "stream")
        request_ctx = ctx()
        seen: list[Any] = []
        terminal: BaseException | None = None

        async def consume() -> None:
            nonlocal terminal
            try:
                async with aclosing(stream_fn(basic_request(), request_ctx)) as s:
                    async for delta in s:
                        seen.append(delta)
            except NetworkError as exc:
                terminal = exc

        task = asyncio.ensure_future(consume())
        for _ in range(200):
            if seen:
                break
            await asyncio.sleep(0.005)
        request_ctx.cancel.abort()
        await asyncio.wait_for(task, timeout=HANG_LIMIT_SECONDS)

    assert len(seen) == 1
    assert isinstance(terminal, NetworkError)
    assert terminal.data.subkind == "Abort"


# ── end-to-end through the router ─────────────────────────────────────────────


async def test_stream_through_router_e2e() -> None:
    body = text_frame("Hel") + text_frame(
        "lo!",
        finish="STOP",
        usage={"promptTokenCount": 8, "candidatesTokenCount": 2, "totalTokenCount": 10},
    )
    client, _ = recording(lambda _req, _i: sse_response(body))
    async with client:
        provider = google(api_key="k", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="gemini-2.0-flash")])
        deltas, err = await drain_stream(stream(router, "Hi"))
    assert err is None
    assert "".join(d.text for d in deltas if d.text) == "Hello!"


async def test_failover_to_second_route_when_first_fails_non_retryably() -> None:
    bad_client, bad_calls = recording(
        lambda _req, _i: json_response(
            400, {"error": {"code": 400, "status": "INVALID_ARGUMENT", "message": "bad"}}
        )
    )
    good_body = {
        "candidates": [
            {"content": {"role": "model", "parts": [{"text": "Hello!"}]}, "finishReason": "STOP"}
        ],
        "usageMetadata": {"promptTokenCount": 8, "candidatesTokenCount": 3, "totalTokenCount": 11},
        "modelVersion": "gemini-2.0-flash",
    }
    good_client, good_calls = recording(lambda _req, _i: json_response(200, good_body))
    async with bad_client, good_client:
        bad = google(api_key="a", http_client=bad_client)
        good = google(api_key="b", http_client=good_client)
        router = create_router(
            routes=[
                Route(provider=bad, model="gemini-2.0-flash"),
                Route(provider=good, model="gemini-2.5-flash"),
            ]
        )
        response = await chat(router, "Hi")
    assert response.text == "Hello!"
    assert len(bad_calls) == 1
    assert len(good_calls) == 1
    # The second route overlays its OWN model into the URL path before submitting.
    assert good_calls[0].url.path.endswith("/models/gemini-2.5-flash:generateContent")


@pytest.mark.parametrize("entrypoint", ["respond", "stream_response", "chat", "stream"])
@pytest.mark.parametrize(
    ("native_reason", "reason", "status"),
    [
        ("MALFORMED_FUNCTION_CALL", "error", "failed"),
        ("STOP", "tool_calls", "completed"),
        ("SAFETY", "content_filter", "incomplete"),
        ("MAX_TOKENS", "length", "incomplete"),
    ],
)
async def test_tool_output_preserves_google_terminal_reason(
    entrypoint: str, native_reason: str, reason: str, status: str
) -> None:
    from tokedex.core import respond, stream_response
    from tokedex.core.ir import CanonicalResponse

    first: dict[str, Any] = {
        "responseId": "native-tool-response",
        "modelVersion": "fixture-model",
        "candidates": [
            {
                "index": 0,
                "content": {
                    "role": "model",
                    "parts": [
                        {"functionCall": {"id": "native-call", "name": "lookup", "args": {}}}
                    ],
                },
            }
        ],
    }
    terminal: dict[str, Any] = {
        "responseId": "native-tool-response",
        "modelVersion": "fixture-model",
        "candidates": [{"index": 0, "finishReason": native_reason}],
    }
    streamed = entrypoint in {"stream_response", "stream"}

    def upstream(_request: httpx2.Request, _index: int) -> httpx2.Response:
        if streamed:
            return sse_response(frame(first) + frame(terminal))
        body = json.loads(json.dumps(first))
        body["candidates"][0]["finishReason"] = native_reason
        return json_response(200, body)

    client, calls = recording(upstream)
    async with client:
        provider = google(api_key="fixture-key", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="fixture-model")])
        if entrypoint in {"respond", "stream_response"}:
            if entrypoint == "respond":
                invocation = await respond(router, {"model": "caller", "input": "hi"})
                response = invocation.responses[0]
            else:
                events = [
                    event
                    async for event in stream_response(router, {"model": "caller", "input": "hi"})
                ]
                terminals = [
                    event.event.model_dump(by_alias=True, exclude_unset=True)
                    for event in events
                    if event.event.type
                    in {"response.completed", "response.failed", "response.incomplete"}
                ]
                assert len(terminals) == 1
                response = CanonicalResponse.model_validate(terminals[0]["response"])
                assert terminals[0]["type"] == "response." + status
            assert response.status == status
            assert response.termination == {"reason": reason, "nativeReason": native_reason}
            call = response.output[0]
            assert call["type"] == "function_call"
            assert call["name"] == "lookup"
            assert call["arguments"] == "{}"
        elif entrypoint == "chat":
            result = await chat(router, basic_request(model="caller"))
            assert result.finish_reason == reason
            assert result.tool_calls[0].name == "lookup"
        else:
            deltas = [delta async for delta in stream(router, basic_request(model="caller"))]
            assert [delta.finish_reason for delta in deltas if delta.finish_reason] == [reason]
            assert any(delta.tool_call_delta for delta in deltas)
    assert len(calls) == 1
