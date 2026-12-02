"""Every caller-visible field of a provider error is scrubbed of the values the client sent.

A provider can echo the credential anywhere in its error: the prose, its own code and type
fields, a request-id header, or an in-band stream error event. Each test plants an invented key in
all of them and asserts that no byte of it survives anywhere in the raised error (its message,
every data field, its string forms and its cause chain) or in a raw capture, while a non-secret
code survives untouched.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import httpx2
import pytest

from tokedex.core.errors import RouterError
from tokedex.core.provider import CancelToken, RequestContext
from tokedex.core.types import ChatRequest, UserMessage
from tokedex.providers.anthropic import anthropic
from tokedex.providers.cohere import cohere
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible

KEY = "sk-tokedex-sentinel-000000000000"
SAFE_CODE = "invalid_api_key"


def _openai_chat(http: httpx2.AsyncClient) -> Any:
    return openai(api="chat_completions", api_key=KEY, http_client=http)


def _openai_responses(http: httpx2.AsyncClient) -> Any:
    return openai(api="responses", api_key=KEY, http_client=http)


def _compatible(http: httpx2.AsyncClient) -> Any:
    return openai_compatible(
        name="fixture-host", base_url="https://compatible.test/v1", api_key=KEY, http_client=http
    )


def _anthropic(http: httpx2.AsyncClient) -> Any:
    return anthropic(max_output_tokens=64, api_key=KEY, http_client=http)


def _google(http: httpx2.AsyncClient) -> Any:
    return google(api_key=KEY, http_client=http)


def _cohere(http: httpx2.AsyncClient) -> Any:
    return cohere(api_key=KEY, http_client=http)


CLIENTS: list[tuple[str, Callable[[httpx2.AsyncClient], Any], str]] = [
    ("openai-chat", _openai_chat, "fixture-model"),
    ("openai-responses", _openai_responses, "fixture-model"),
    ("openai-compatible", _compatible, "fixture-model"),
    ("anthropic", _anthropic, "claude-fixture"),
    ("google", _google, "gemini-fixture"),
    ("cohere", _cohere, "command-fixture"),
]


def _echoing_body() -> dict[str, Any]:
    return {
        "type": "error",
        "message": f"top-level {KEY}",
        "error": {
            "message": f"Incorrect API key provided: {KEY}",
            "code": KEY,
            "type": KEY,
            "status": KEY,
            "param": KEY,
            "details": [{"reason": KEY, KEY: "key-as-a-json-object-key"}],
        },
        KEY: {"nested": KEY},
    }


def _echoing_headers() -> dict[str, str]:
    return {"x-request-id": KEY, "request-id": KEY, "retry-after": "1"}


def _dump(value: Any, seen: set[int] | None = None) -> str:
    """Every string reachable from an error: its forms, its data and its cause chain."""
    seen = seen if seen is not None else set()
    if id(value) in seen:
        return ""
    seen.add(id(value))
    parts = [repr(value), str(value)]
    if isinstance(value, BaseException):
        parts.extend(_dump(arg, seen) for arg in value.args)
        data = getattr(value, "data", None)
        if data is not None:
            parts.append(data.model_dump_json())
            parts.append(repr(data))
        parts.extend(repr(item) for item in vars(value).values())
        for linked in (value.__cause__, value.__context__):
            if linked is not None:
                parts.append(_dump(linked, seen))
    return "\n".join(parts)


def _ctx(raw: list[Any]) -> RequestContext:
    return RequestContext(
        cancel=CancelToken(), capture_raw=raw.append, capture_raw_event=raw.append
    )


def _request(model: str) -> ChatRequest:
    return ChatRequest(model=model, messages=[UserMessage(content="Hi")])


def _assert_clean(error: BaseException, raw: list[Any]) -> None:
    dumped = _dump(error)
    assert KEY not in dumped, f"the sent credential survived in the error:\n{dumped}"
    captured = json.dumps(raw, default=repr)
    assert KEY not in captured, f"the sent credential survived in a raw capture: {captured}"


@pytest.mark.parametrize("streaming", [False, True], ids=["buffered", "stream"])
@pytest.mark.parametrize(("name", "build", "model"), CLIENTS, ids=[c[0] for c in CLIENTS])
async def test_http_error_scrubs_the_key_from_every_field(
    name: str, build: Callable[[httpx2.AsyncClient], Any], model: str, streaming: bool
) -> None:
    def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(401, json=_echoing_body(), headers=_echoing_headers())

    raw: list[Any] = []
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        provider = build(http)
        with pytest.raises(RouterError) as caught:
            if streaming:
                async for _ in provider.stream(_request(model), _ctx(raw)):
                    pass
            else:
                await provider.chat(_request(model), _ctx(raw))
    _assert_clean(caught.value, raw)


async def test_http_error_keeps_a_non_secret_code_and_request_id() -> None:
    def handler(_request: httpx2.Request) -> httpx2.Response:
        body = {"error": {"message": f"bad key {KEY}", "code": SAFE_CODE, "type": "auth_error"}}
        return httpx2.Response(401, json=body, headers={"x-request-id": "req-fixture-1"})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        with pytest.raises(RouterError) as caught:
            await _compatible(http).chat(_request("fixture-model"), _ctx([]))
    data: Any = caught.value.data
    assert data.provider_code == SAFE_CODE
    assert data.provider_type == "auth_error"
    assert data.request_id == "req-fixture-1"
    assert KEY not in _dump(caught.value)


def _sse(*frames: tuple[str | None, Any]) -> bytes:
    out = ""
    for event, data in frames:
        if event is not None:
            out += f"event: {event}\n"
        out += f"data: {json.dumps(data)}\n\n"
    return out.encode()


STREAM_ERRORS: list[tuple[str, Callable[[httpx2.AsyncClient], Any], str, bytes]] = [
    (
        "openai-chat",
        _openai_chat,
        "fixture-model",
        _sse((None, {"error": {"message": f"echo {KEY}", "code": KEY, "type": KEY}})),
    ),
    (
        "openai-compatible",
        _compatible,
        "fixture-model",
        _sse((None, {"error": {"message": f"echo {KEY}", "code": KEY, "type": KEY}})),
    ),
    (
        "openai-responses",
        _openai_responses,
        "fixture-model",
        _sse(
            (
                "error",
                {
                    "type": "error",
                    "sequence_number": 0,
                    "code": KEY,
                    "message": f"echo {KEY}",
                    "param": KEY,
                },
            )
        ),
    ),
    (
        "anthropic",
        _anthropic,
        "claude-fixture",
        _sse(
            (
                "message_start",
                {
                    "type": "message_start",
                    "message": {
                        "id": "msg_fixture",
                        "type": "message",
                        "role": "assistant",
                        "model": "claude-fixture",
                        "content": [],
                        "stop_reason": None,
                        "stop_sequence": None,
                        "usage": {"input_tokens": 1, "output_tokens": 0},
                    },
                },
            ),
            ("error", {"type": "error", "error": {"type": KEY, "message": f"echo {KEY}"}}),
        ),
    ),
    (
        "google",
        _google,
        "gemini-fixture",
        _sse((None, {"error": {"code": 500, "message": f"echo {KEY}", "status": KEY}})),
    ),
]


@pytest.mark.parametrize(
    ("name", "build", "model", "body"), STREAM_ERRORS, ids=[c[0] for c in STREAM_ERRORS]
)
async def test_in_band_stream_error_scrubs_the_key_from_every_field(
    name: str, build: Callable[[httpx2.AsyncClient], Any], model: str, body: bytes
) -> None:
    def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200, content=body, headers={"content-type": "text/event-stream", **_echoing_headers()}
        )

    raw: list[Any] = []
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        provider = build(http)
        with pytest.raises(RouterError) as caught:
            async for _ in provider.stream(_request(model), _ctx(raw)):
                pass
    _assert_clean(caught.value, raw)


_RESPONSE: dict[str, Any] = {
    "id": "resp_fixture",
    "object": "response",
    "created_at": 1,
    "status": "in_progress",
    "model": "fixture-model",
    "output": [],
}
_FAILED: dict[str, Any] = {
    **_RESPONSE,
    "status": "failed",
    "id": KEY,
    "error": {"code": KEY, "message": f"echo {KEY}"},
    "incomplete_details": {"reason": KEY},
    # A field outside the contract reaches only the raw capture, with the key as an object key.
    "fixture_vendor_field": {KEY: f"echo {KEY}"},
}


def _responses_router(http: httpx2.AsyncClient) -> Any:
    import tokedex.core as core

    return core.create_router(
        routes=[core.Route(provider=_openai_responses(http), model="fixture-model")],
        retries=core.RetryPolicy(max_attempts=1),
    )


async def test_a_failed_response_is_scrubbed_of_the_key() -> None:
    """A provider's failed response carries its own error code and prose to the caller."""
    import tokedex.core as core

    def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=_FAILED, headers=_echoing_headers())

    raw: list[Any] = []
    options = core.ResponseCallOptions(capture_raw=raw.append, capture_raw_event=raw.append)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        try:
            outcome: Any = await core.respond(
                _responses_router(http), {"model": "caller", "input": "hi"}, options
            )
        except RouterError as error:
            outcome = error
    assert not isinstance(outcome, BaseException), "the failed response decodes"
    response = outcome.responses[0]
    assert response.error == {"code": "[redacted]", "message": "echo [redacted]"}
    assert response.provider_response_id == "[redacted]"
    assert KEY not in repr(outcome), f"the sent credential survived:\n{outcome!r}"
    captured = json.dumps(raw, default=repr)
    assert raw and "[redacted]" in captured and KEY not in captured


async def test_a_streamed_failed_response_is_scrubbed_of_the_key() -> None:
    import tokedex.core as core

    body = _sse_events(
        (
            "response.created",
            {"type": "response.created", "sequence_number": 0, "response": _RESPONSE},
        ),
        ("response.failed", {"type": "response.failed", "sequence_number": 1, "response": _FAILED}),
    )

    def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, content=body, headers={"content-type": "text/event-stream"})

    raw: list[Any] = []
    seen: list[str] = []
    options = core.ResponseCallOptions(capture_raw=raw.append, capture_raw_event=raw.append)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        try:
            async for event in core.stream_response(
                _responses_router(http), {"model": "caller", "input": "hi"}, options
            ):
                seen.append(repr(event))
        except RouterError as error:
            seen.append(_dump(error))
    dumped = "\n".join(seen)
    assert "status='failed'" in dumped, "the failed response is streamed"
    assert KEY not in dumped, f"the sent credential survived in a stream event:\n{dumped}"
    assert KEY not in json.dumps(raw, default=repr)


def _sse_events(*frames: tuple[str, Any]) -> bytes:
    return "".join(
        f"event: {event}\ndata: {json.dumps(data)}\n\n" for event, data in frames
    ).encode()


def test_the_shared_openai_wire_builder_scrubs_every_lifted_field() -> None:
    from tokedex.codecs.shared.errors import HttpErrorParts, provider_error_from_http

    body = json.dumps({"error": {"message": f"echo {KEY}", "code": KEY, "type": KEY}})
    error = provider_error_from_http(
        HttpErrorParts(status=401, body_text=body, request_id=KEY), "openai", "m", KEY
    )
    assert KEY not in _dump(error)
    kept = provider_error_from_http(
        HttpErrorParts(
            status=401,
            body_text=json.dumps({"error": {"code": SAFE_CODE, "type": "auth_error"}}),
            request_id="req-fixture-1",
        ),
        "openai",
        "m",
        KEY,
    )
    assert (kept.data.provider_code, kept.data.provider_type, kept.data.request_id) == (
        SAFE_CODE,
        "auth_error",
        "req-fixture-1",
    )


async def test_an_opaque_stream_event_is_scrubbed_of_the_key() -> None:
    """An event the codec does not know is carried opaquely: its native type and its data are
    the upstream's own, so both (keys and values) are scrubbed of the key."""
    import tokedex.core as core

    completed: dict[str, Any] = {**_RESPONSE, "status": "completed", "output": []}
    body = _sse_events(
        (
            "response.created",
            {"type": "response.created", "sequence_number": 0, "response": _RESPONSE},
        ),
        (
            f"response.{KEY}",
            {"type": f"response.{KEY}", "sequence_number": 1, "detail": KEY, KEY: {KEY: KEY}},
        ),
        (
            "response.completed",
            {"type": "response.completed", "sequence_number": 2, "response": completed},
        ),
    )

    def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, content=body, headers={"content-type": "text/event-stream"})

    raw: list[Any] = []
    seen: list[str] = []
    options = core.ResponseCallOptions(capture_raw_event=raw.append)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        async for event in core.stream_response(
            _responses_router(http), {"model": "caller", "input": "hi"}, options
        ):
            seen.append(repr(event))
    dumped = "\n".join(seen)
    assert "type='opaque'" in dumped, "the opaque event is streamed"
    assert KEY not in dumped, f"the sent credential survived in an opaque event:\n{dumped}"
    assert raw and KEY not in json.dumps(raw, default=repr)


# ── a short credential: whole-value matches have no length minimum ───────────
SHORT_KEY = "abc123"


def _short_key_rejection(_request: httpx2.Request) -> httpx2.Response:
    body = {
        "error": {
            "message": f"key {SHORT_KEY} rejected",
            "code": SHORT_KEY,
            "type": SHORT_KEY,
            "param": SHORT_KEY,
        }
    }
    return httpx2.Response(401, json=body, headers={"x-request-id": SHORT_KEY})


def _assert_no_whole_short_key(error: BaseException, raw: list[Any]) -> None:
    data: Any = getattr(error, "data", None)
    assert data is not None
    for value in (data.provider_code, data.provider_type, data.request_id, data.message):
        assert value != SHORT_KEY
    assert data.provider_code in (None, "[redacted]")
    upstream: Any = data.upstream or {}
    body = json.loads(upstream.get("body", "{}"))
    assert SHORT_KEY not in json.dumps(body["error"]["code"]), body
    assert body["error"]["type"] == "[redacted]" and body["error"]["param"] == "[redacted]"
    dumped = _dump(error)
    assert f"'{SHORT_KEY}'" not in dumped and f'"{SHORT_KEY}"' not in dumped, dumped
    assert f"'{SHORT_KEY}'" not in repr(raw) and f'"{SHORT_KEY}"' not in json.dumps(raw)


@pytest.mark.parametrize("streaming", [False, True], ids=["buffered", "stream"])
async def test_a_short_key_echoed_whole_is_scrubbed_on_the_custom_model_path(
    streaming: bool,
) -> None:
    from tokedex import AsyncRouter, RouterCustomModel

    model = RouterCustomModel(
        "fixture-model", "https://fixture.invalid", upstream_model="wire-model", api_key=SHORT_KEY
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(_short_key_rejection)) as client,
        AsyncRouter(credentials={}, custom_models=[model], http_client=client) as router,
    ):
        with pytest.raises(RouterError) as caught:
            if streaming:
                chunks = await router.chat.completions.create(
                    model=model.model, messages=[{"role": "user", "content": "hi"}], stream=True
                )
                async for _ in chunks:  # pyright: ignore[reportGeneralTypeIssues]
                    pass
            else:
                await router.chat.completions.create(
                    model=model.model, messages=[{"role": "user", "content": "hi"}]
                )
    _assert_no_whole_short_key(caught.value, [])


@pytest.mark.parametrize("streaming", [False, True], ids=["buffered", "stream"])
async def test_a_short_key_echoed_whole_is_scrubbed_by_the_compatible_client(
    streaming: bool,
) -> None:
    raw: list[Any] = []
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(_short_key_rejection)) as http:
        provider: Any = openai_compatible(
            name="fixture-host",
            base_url="https://compatible.test/v1",
            api_key=SHORT_KEY,
            http_client=http,
        )
        with pytest.raises(RouterError) as caught:
            if streaming:
                async for _ in provider.stream(_request("fixture-model"), _ctx(raw)):
                    pass
            else:
                await provider.chat(_request("fixture-model"), _ctx(raw))
    _assert_no_whole_short_key(caught.value, raw)


def test_short_secrets_match_whole_values_numbers_and_keys_only() -> None:
    from tokedex.core.errors import redact_secret, redact_secrets, redact_secrets_in_value

    numeric = "424242"
    value = {
        "count": 424242,
        "nested": [424242, 4242420, True, numeric],
        numeric: "kept",
        "code": "xabc123y",
        "ordinary": "invalid_api_key",
    }
    assert redact_secrets_in_value(value, [numeric, SHORT_KEY]) == {
        "count": "[redacted]",
        "nested": ["[redacted]", 4242420, True, "[redacted]"],
        "[redacted]": "kept",
        "code": "xabc123y",
        "ordinary": "invalid_api_key",
    }
    # A whole value equal to the secret, or to the secret trimmed.
    assert redact_secrets(SHORT_KEY, [SHORT_KEY]) == "[redacted]"
    assert redact_secrets(SHORT_KEY, [f" {SHORT_KEY}\n"]) == "[redacted]"
    assert redact_secret(SHORT_KEY, SHORT_KEY) == "[redacted]"
    # A short secret inside a longer string is not masked: substrings keep their minimum.
    assert redact_secrets("xabc123y", [SHORT_KEY]) == "xabc123y"
    assert redact_secret(f"key {SHORT_KEY} rejected", SHORT_KEY) == f"key {SHORT_KEY} rejected"
    # Empty secrets are ignored, and booleans are never touched.
    assert redact_secrets("", [""]) == ""
    assert redact_secrets_in_value({"flag": True}, ["true", "True"]) == {"flag": True}
    # A number containing a long secret is withheld, as before.
    assert redact_secrets_in_value({"n": 1234567890123}, ["12345678"]) == (
        "[redacted: secret outside a string]"
    )


def test_a_short_secret_never_rewrites_a_typed_schema_key() -> None:
    from tokedex.core.ir import CanonicalResponse
    from tokedex.providers.canonical import scrubbed_response

    response = CanonicalResponse.model_validate(
        {
            "id": "resp_fixture",
            "object": "response",
            "provider": "fixture",
            "model": "fixture-model",
            "createdAt": 1,
            "status": "failed",
            "output": [],
            "error": {"code": "code", "message": "message"},
            "termination": {"reason": "error", "nativeReason": "reason"},
            "extensions": {"fixture.vendor": {"code": "kept"}},
        }
    )
    scrubbed = scrubbed_response(response, ["code", "message", "reason"])
    assert scrubbed.error == {"code": "[redacted]", "message": "[redacted]"}
    assert scrubbed.termination == {"reason": "error", "nativeReason": "[redacted]"}
    # Extension objects are the upstream's own data, so their keys are scrubbed too.
    assert scrubbed.extensions == {"fixture.vendor": {"[redacted]": "kept"}}
