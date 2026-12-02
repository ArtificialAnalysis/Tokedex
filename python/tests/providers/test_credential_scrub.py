"""Layer 2 — a provider client scrubs its OWN credential out of its own
error at CONSTRUCTION.

Layer 1 (``client_safe_error_message``) is the categorical boundary: it drops
provider prose wholesale before it reaches a caller. Layer 2 is narrower and
weaker on purpose — EXACT-VALUE removal of a string we already hold — but it
travels with the error object wherever it goes: logs, traces, ``__cause__``
chains, observability sinks, and any future consumer that never passes through
the gateway's client-facing envelope.

The two layers are independent; these tests exercise layer 2 at the provider
boundary, with no gateway involved, so a regression in either is visible on its
own.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import httpx2
import pytest

from tokedex.conformance.vectors import load_credential_redaction
from tokedex.core.errors import ProviderError, redact_secret
from tokedex.core.provider import CancelToken, RequestContext
from tokedex.core.types import ChatRequest, UserMessage
from tokedex.providers.anthropic import anthropic
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible


@pytest.mark.parametrize("streaming", [False, True])
async def test_provider_redirect_does_not_forward_any_configured_credential(
    streaming: bool,
) -> None:
    from tokedex.core import Route, create_router, stream

    calls: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        calls.append(request)
        assert len(calls) == 1, "provider transport must not follow the redirect"
        return httpx2.Response(302, headers={"location": "https://other.fixture.invalid/collect"})

    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(upstream), follow_redirects=True
    ) as client:
        provider = openai(
            api="chat_completions",
            api_key="fixture-bearer-credential",
            http_client=client,
            headers={"x-fixture-credential": "fixture-extra-credential"},
        )
        with pytest.raises(ProviderError) as failure:
            if streaming:
                router = create_router(routes=[Route(provider, "fixture-model")])
                async for _ in stream(router, "hello"):
                    raise AssertionError("a redirect has no model output")
            else:
                await provider.chat(_request(), _ctx())
    assert failure.value.data.status_code == 302
    assert len(calls) == 1


KEY = "sk-SENTINEL-PROVIDER-7b1e4d05"
# GUARD SHAPE 2 — a bystander planted at a REDACTION site, asserted to SURVIVE.
# (The "GUARD SHAPE n" label names one of four deliberately non-uniform guard
# shapes and adds no assertion.)
#
# A second token in the SAME upstream prose that is NOT the credential. It must
# SURVIVE: layer 2 is exact-value removal, not pattern matching, and a scheme
# that ate this would be the "recognise things that look like secrets" approach
# this ticket rejects.
#
# Its OPPOSITE number is GUARD SHAPE 1 in
# ``tests/codecs/test_stream_error_disclosure.py``, where a token of the same kind
# must VANISH because that site DROPS rather than redacts. DO NOT MAKE THESE TWO
# AGREE — the contradiction is the design, and it is the only thing distinguishing
# "we removed the exact value we hold" from "we ate anything that looked secret".
BYSTANDER = "req_01HZY9ABCDEF"


def _ctx() -> RequestContext:
    return RequestContext(cancel=CancelToken())


def _request(model: str = "m") -> ChatRequest:
    return ChatRequest(model=model, messages=[UserMessage(content="Hi")])


def _rejecting(body: dict[str, Any], status: int = 401) -> httpx2.AsyncClient:
    def handler(_req: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(status, json=body)

    return httpx2.AsyncClient(transport=httpx2.MockTransport(handler))


# ── the unit itself ──────────────────────────────────────────────────────────
def test_redact_secret_is_exact_value_removal() -> None:
    assert redact_secret(f"Incorrect API key provided: {KEY}.", KEY) == (
        "Incorrect API key provided: [redacted]."
    )
    # Every occurrence, not just the first.
    assert redact_secret(f"{KEY} and {KEY}", KEY) == "[redacted] and [redacted]"
    # No secret / short secret / absent secret are all no-ops.
    assert redact_secret("text", None) == "text"
    assert redact_secret("abc in text", "abc") == "abc in text", "under 8 chars is ignored"
    assert redact_secret("unrelated", KEY) == "unrelated"


@pytest.mark.parametrize("length", [7, 8])
def test_short_secret_threshold_matches_ts(length: int) -> None:
    """<8 is ignored (mangling prose for no gain); >=8 is removed."""
    secret = "s" * length
    text = f"prefix {secret} suffix"
    expected = text if length < 8 else "prefix [redacted] suffix"
    assert redact_secret(text, secret) == expected


# ── the OpenAI-wire clients (openai + openai-compatible share the builder) ───
async def test_openai_http_error_scrubs_the_presented_key() -> None:
    body = {"error": {"message": f"Incorrect API key provided: {KEY}. Request {BYSTANDER}."}}
    async with _rejecting(body) as http:
        provider = openai(api="chat_completions", api_key=KEY, http_client=http)
        with pytest.raises(ProviderError) as caught:
            await provider.chat(_request(), _ctx())

    message = caught.value.data.message
    assert KEY not in message, f"the presented credential survived construction: {message}"
    assert "[redacted]" in message
    assert BYSTANDER in message, (
        "a non-credential token must survive — this is exact-value removal, not pattern matching"
    )
    assert caught.value.data.subkind == "Authentication", "classification is unaffected"


async def test_openai_compatible_http_error_scrubs_the_presented_key() -> None:
    body = {"error": {"message": f"bad key {KEY}"}}
    async with _rejecting(body) as http:
        provider = openai_compatible(
            name="vllm", base_url="https://up.test/v1", api_key=KEY, http_client=http
        )
        with pytest.raises(ProviderError) as caught:
            await provider.chat(_request(), _ctx())

    assert KEY not in caught.value.data.message
    assert "[redacted]" in caught.value.data.message


async def test_anthropic_http_error_scrubs_the_presented_key() -> None:
    body = {"type": "error", "error": {"type": "authentication_error", "message": f"bad {KEY}"}}
    async with _rejecting(body) as http:
        provider = anthropic(max_output_tokens=4096, api_key=KEY, http_client=http)
        with pytest.raises(ProviderError) as caught:
            await provider.chat(_request("claude-3-5-haiku-latest"), _ctx())

    assert KEY not in caught.value.data.message
    assert "[redacted]" in caught.value.data.message
    assert caught.value.data.subkind == "Authentication", "classification is unaffected"


# ── the STREAM path must not miss it (it is a separate generator) ────────────
def _openai_provider(http: httpx2.AsyncClient) -> Any:
    return openai(api="chat_completions", api_key=KEY, http_client=http)


def _anthropic_provider(http: httpx2.AsyncClient) -> Any:
    return anthropic(max_output_tokens=4096, api_key=KEY, http_client=http)


@pytest.mark.parametrize(
    ("build", "model"),
    [
        (_openai_provider, "m"),
        (_anthropic_provider, "claude-3-5-haiku-latest"),
    ],
    ids=["openai", "anthropic"],
)
async def test_stream_open_failure_scrubs_the_presented_key(
    build: Callable[[httpx2.AsyncClient], Any], model: str
) -> None:
    """The streaming entrypoint is a SEPARATE generator with its own
    ``if status >= 400: raise self._http_error(...)``. Threading the credential
    through the shared ``_http_error`` covers both paths — this pins that it does,
    because a per-call-site port is exactly where the stream path gets missed."""
    body = {"error": {"message": f"Incorrect API key provided: {KEY}"}}
    async with _rejecting(body) as http:
        provider = build(http)
        stream_fn = provider.stream
        with pytest.raises(ProviderError) as caught:
            async for _ in stream_fn(_request(model), _ctx()):
                pass

    assert KEY not in caught.value.data.message, "the stream path missed the scrub"
    assert "[redacted]" in caught.value.data.message


def _openai_with_resolver(resolver: Callable[[], str], http: httpx2.AsyncClient) -> Any:
    return openai(api="chat_completions", api_key=resolver, http_client=http)


def _anthropic_with_resolver(resolver: Callable[[], str], http: httpx2.AsyncClient) -> Any:
    return anthropic(max_output_tokens=4096, api_key=resolver, http_client=http)


def _google_with_resolver(resolver: Callable[[], str], http: httpx2.AsyncClient) -> Any:
    return google(api_key=resolver, http_client=http)


def _compatible_with_resolver(resolver: Callable[[], str], http: httpx2.AsyncClient) -> Any:
    return openai_compatible(
        name="compat", base_url="https://up.test/v1", api_key=resolver, http_client=http
    )


def _openai_wrap(message: str) -> dict[str, Any]:
    return {
        "error": {
            "message": message,
            "type": "invalid_request_error",
            "code": "invalid_api_key",
        }
    }


def _anthropic_wrap(message: str) -> dict[str, Any]:
    return {
        "type": "error",
        "error": {"type": "authentication_error", "message": message},
    }


def _google_wrap(message: str) -> dict[str, Any]:
    return {"error": {"code": 401, "message": message, "status": "UNAUTHENTICATED"}}


# A rotating or side-effecting resolver must be consulted exactly once per
# request. The credential sent on the wire is the value the error path must
# redact; resolving again can select a different key and leak the first one.
#
# Wire data and the byte-exact expected safe message come from the shared
# conformance/vectors/credential-redaction.json — the same rows the TS tests
# and the Rust harness consume, so the three suites cannot drift apart. The
# message policy selects either GUARD SHAPE 2 exact-value redaction or an
# authored fixed-safe message that discards the upstream prose entirely.
@pytest.mark.parametrize("mode", ["chat", "stream"])
@pytest.mark.parametrize(
    ("build", "model", "vector_key", "wrap"),
    [
        (_openai_with_resolver, "gpt-4o-mini", "openai", _openai_wrap),
        (_anthropic_with_resolver, "claude-3-5-haiku-latest", "anthropic", _anthropic_wrap),
        (_google_with_resolver, "gemini-2.0-flash", "google", _google_wrap),
        (_compatible_with_resolver, "some-model", "local-llm", _openai_wrap),
    ],
    ids=["openai", "anthropic", "google", "openai-compatible"],
)
async def test_rotating_resolver_redacts_the_credential_actually_transmitted(
    mode: str,
    build: Callable[[Callable[[], str], httpx2.AsyncClient], Any],
    model: str,
    vector_key: str,
    wrap: Callable[[str], dict[str, Any]],
) -> None:
    vector = load_credential_redaction(vector_key)
    calls = 0
    seen: dict[str, str | None] = {"key": None}

    def resolver() -> str:
        nonlocal calls
        keys = (vector.first_key, vector.second_key)
        key = keys[min(calls, len(keys) - 1)]
        calls += 1
        return key

    def handler(request: httpx2.Request) -> httpx2.Response:
        presented = request.headers.get(vector.auth_header)
        assert presented is not None, f"PRECONDITION: {vector.auth_header} must be transmitted"
        key = presented.removeprefix(vector.value_prefix)
        seen["key"] = key
        return httpx2.Response(401, json=wrap(vector.render_echo_message(key)))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        provider = build(resolver, http)
        with pytest.raises(ProviderError) as caught:
            if mode == "chat":
                await provider.chat(_request(model), _ctx())
            else:
                async for _ in provider.stream(_request(model), _ctx()):
                    pass

    message = caught.value.data.message
    assert seen["key"] == vector.first_key, (
        "PRECONDITION: the first resolved credential was transmitted"
    )
    # Byte-exact vector pin plus the closed policy-specific safety invariant.
    assert message == vector.expected_message
    rendered = str(caught.value)
    serialized = caught.value.data.model_dump_json()
    for surface in (rendered, serialized):
        assert vector.first_key not in surface
        assert vector.second_key not in surface
        if vector.message_policy == "redacted-provider-prose":
            assert "[redacted]" in surface
            assert vector.bystander in surface
        elif surface == rendered:
            assert vector.bystander not in surface
    if vector.message_policy != "redacted-provider-prose":
        assert caught.value.data.request_id is None
        assert caught.value.data.upstream is not None
        assert vector.bystander in caught.value.data.upstream["message"]
    assert calls == 1, "the credential must be resolved exactly once per request"


async def test_a_raising_key_resolver_propagates_before_http_send() -> None:
    """INVERTED CONTRACT. The test this replaced —
    ``test_a_raising_key_resolver_does_not_mask_the_upstream_error`` — pinned the
    opposite behavior: the resolver was consulted a SECOND time while building the
    error, and the correct degradation was "do not redact", never surfacing the
    resolver's failure in place of the real upstream error. Resolve-once removes
    that second consultation entirely: the only resolver call now happens before
    the HTTP send, so a resolver failure propagates as itself and no upstream
    error exists yet to mask. Restoring the old "never mask" shape would
    reintroduce the second resolution and the rotating-key leak it caused."""
    calls = 0
    sends = 0

    def resolver() -> str:
        nonlocal calls
        calls += 1
        raise RuntimeError("vault unavailable")

    def handler(_request: httpx2.Request) -> httpx2.Response:
        nonlocal sends
        sends += 1
        return httpx2.Response(200, json={})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        provider = openai(api="chat_completions", api_key=resolver, http_client=http)
        with pytest.raises(RuntimeError, match="vault unavailable"):
            await provider.chat(_request(), _ctx())

    assert calls == 1
    assert sends == 0, "a resolver failure must stop before HTTP transport"


# ── MID-STREAM sites (layer 2) ───────────────────────
# These are NOT HTTP errors, so the original layer-2 port missed them — yet they
# are the ones carrying the upstream's OWN prose. Layer 1 stops that prose
# reaching a caller; layer 2 keeps it off the error OBJECT, which still flows to
# logs, traces, `__cause__` chains and observability sinks.

_COMMITTED = (
    "event: message_start\n"
    'data: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant",'
    '"model":"claude-3-5-haiku-latest","content":[],"stop_reason":null,'
    '"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'
    "event: content_block_start\n"
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
    "event: content_block_delta\n"
    'data: {"type":"content_block_delta","index":0,'
    '"delta":{"type":"text_delta","text":"partial"}}\n\n'
)


def _streaming(tail: str) -> httpx2.AsyncClient:
    def handler(_req: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=(_COMMITTED + tail).encode(),
        )

    return httpx2.AsyncClient(transport=httpx2.MockTransport(handler))


async def _drain(provider: Any) -> tuple[list[Any], BaseException | None]:
    deltas: list[Any] = []
    try:
        async for d in provider.stream(_request("claude-3-5-haiku-latest"), _ctx()):
            deltas.append(d)
    except Exception as err:  # noqa: BLE001 - returned for assertion
        return deltas, err
    return deltas, None


async def test_mid_stream_error_event_does_not_carry_the_key_on_the_error_object() -> None:
    """The mid-stream vector at layer 2: the upstream commits a 200, streams a delta,
    then quotes the credential it rejected in an ``event: error``."""
    tail = (
        "event: error\n"
        'data: {"type":"error","error":{"type":"authentication_error",'
        f'"message":"Incorrect API key provided: {KEY}. Request {BYSTANDER}."}}}}\n\n'
    )
    async with _streaming(tail) as http:
        deltas, err = await _drain(anthropic(max_output_tokens=4096, api_key=KEY, http_client=http))

    assert deltas, "PRECONDITION: the stream must be committed before the error event"
    assert isinstance(err, ProviderError)
    message = err.data.message
    assert KEY not in message, f"the credential rode the error object: {message}"
    # MID-STREAM ruling: DROP the untrusted detail, don't redact it. So the
    # bystander token must ALSO vanish here — its survival is asserted at the
    # HTTP-ERROR sites above, where the prose is ours and exact-value removal is
    # the mechanism. One assertion per site type is what keeps the two layers
    # from being "harmonized" into one.
    assert BYSTANDER not in message, (
        "the whole upstream detail must be DROPPED here, not filtered — a surviving "
        "bystander token would mean we kept upstream bytes"
    )
    assert message == "anthropic stream: upstream sent an error event"
    assert err.data.subkind == "Authentication", "classification by error.type is unaffected"


async def test_malformed_mid_stream_frame_does_not_carry_the_key() -> None:
    async with _streaming(f"event: content_block_delta\ndata: {KEY} not json\n\n") as http:
        _deltas, err = await _drain(
            anthropic(max_output_tokens=4096, api_key=KEY, http_client=http)
        )

    assert isinstance(err, ProviderError)
    assert KEY not in err.data.message, f"the credential rode the parse error: {err.data.message}"


# ── google (found by enumerating every provider — the first pass named three) ────────
async def test_google_http_error_discards_provider_prose() -> None:
    """Google error classification reads provider prose but never serializes it."""
    body = {
        "error": {
            "message": f"API key not valid: {KEY}. Request {BYSTANDER}.",
            "status": "INVALID_ARGUMENT",
        }
    }
    async with _rejecting(body, status=400) as http:
        provider = google(api_key=KEY, http_client=http)
        with pytest.raises(ProviderError) as caught:
            await provider.chat(_request("gemini-2.0-flash"), _ctx())

    message = caught.value.data.message
    assert KEY not in message, f"the presented credential survived construction: {message}"
    assert message == "google: provider request failed"
    assert BYSTANDER not in message
