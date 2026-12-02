"""Local-LLM preset tests (port of ``local-llm/src/lm-studio-ollama.test.ts`` +
``index.test.ts``).

Two tiers:

1. **Unit** — ``lm_studio()`` / ``ollama()`` wire the right local defaults (base
   URL, no-auth-by-default, model passthrough, streaming) over the generic
   ``openai_compatible`` factory, and ``local`` re-exports that factory.
2. **DIRECT contract** — runs the full :func:`run_provider_contract` harness
   against the *real presets* (not just transitively through ``openai_compatible``).
   The Rust audit found local-LLM presets were only proven transitively; this
   proves ``lm_studio()`` and ``ollama()`` honour the provider contract DIRECTLY.
"""

from __future__ import annotations

import dataclasses
import json
from collections.abc import Callable
from contextlib import aclosing
from typing import Any

import httpx2
import pytest

from tokedex.conformance import ContractFixtures, run_provider_contract
from tokedex.core import CancelToken, ChatRequest, RequestContext, UserMessage
from tokedex.core.provider import Provider
from tokedex.providers import local
from tokedex.providers.local import lm_studio, ollama
from tokedex.providers.openai_compatible.contract_fixtures import CONTRACT_CAPABILITIES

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

OLLAMA_STREAM = "\n".join(
    [
        'data: {"id":"oc1","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
        "",
        'data: {"id":"oc1","choices":[{"index":0,"delta":{"content":"Hi"}}]}',
        "",
        'data: {"id":"oc1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        "",
        "data: [DONE]",
        "",
        "",
    ]
)

# Ollama compat-mode quirk: closes cleanly without [DONE].
OLLAMA_STREAM_NO_DONE = "\n".join(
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


def json_response(status: int, body: dict[str, Any]) -> httpx2.Response:
    return httpx2.Response(status, json=body)


def sse_response(body: str) -> httpx2.Response:
    return httpx2.Response(
        200, headers={"content-type": "text/event-stream"}, content=body.encode("utf-8")
    )


def user_request(model: str, text: str) -> ChatRequest:
    return ChatRequest(model=model, messages=[UserMessage(content=text)])


def ctx() -> RequestContext:
    return RequestContext(cancel=CancelToken())


# ── lm_studio() preset ────────────────────────────────────────────────────────


async def test_lm_studio_no_authorization_header_by_default() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        await lm_studio(http_client=client).chat(user_request("m", "Hi"), ctx())
    assert "authorization" not in calls[0].headers
    assert calls[0].headers["content-type"] == "application/json"


async def test_lm_studio_sends_authorization_when_api_key_provided() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        await lm_studio(api_key="proxy-token", http_client=client).chat(
            user_request("m", "Hi"), ctx()
        )
    assert calls[0].headers["authorization"] == "Bearer proxy-token"


async def test_lm_studio_respects_base_url_override_and_trims_slashes() -> None:
    client, calls = recording(lambda _req, _i: json_response(200, VANILLA))
    async with client:
        await lm_studio(base_url="http://192.168.1.10:1234///", http_client=client).chat(
            user_request("m", "Hi"), ctx()
        )
    assert str(calls[0].url) == "http://192.168.1.10:1234/v1/chat/completions"


# ── ollama() preset ───────────────────────────────────────────────────────────


async def test_ollama_sends_model_tag_through_unchanged() -> None:
    client, calls = recording(
        lambda _req, _i: json_response(200, {**VANILLA, "model": "qwen2.5:7b"})
    )
    async with client:
        await ollama(http_client=client).chat(user_request("qwen2.5:7b", "Hi"), ctx())
    assert json.loads(calls[0].content)["model"] == "qwen2.5:7b"


async def test_ollama_streams_text_bearing_deltas() -> None:
    client, _ = recording(lambda _req, _i: sse_response(OLLAMA_STREAM))
    async with client:
        provider = ollama(http_client=client)
        stream_fn = getattr(provider, "stream")
        text = ""
        async with aclosing(stream_fn(user_request("llama3.2", "Hi"), ctx())) as s:
            async for d in s:
                if d.text:
                    text += d.text
    assert text == "Hi"


async def test_ollama_tolerates_stream_closing_without_done() -> None:
    client, _ = recording(lambda _req, _i: sse_response(OLLAMA_STREAM_NO_DONE))
    async with client:
        provider = ollama(http_client=client)
        stream_fn = getattr(provider, "stream")
        text = ""
        threw = False
        try:
            async with aclosing(stream_fn(user_request("llama3.2", "Hi"), ctx())) as s:
                async for d in s:
                    if d.text:
                        text += d.text
        except Exception:  # noqa: BLE001 - the point is NOTHING should raise
            threw = True
    assert threw is False, "missing [DONE] must not throw for local-LLM hosts"
    assert text == "done"


# ── re-export surface (port of index.test.ts) ─────────────────────────────────


def test_local_owns_both_presets() -> None:
    assert callable(local.lm_studio)
    assert callable(local.ollama)


# ── DIRECT preset contract (the Rust-audit gap closed) ────────────────────────


def _preset_fixtures(
    make_provider: Callable[[httpx2.AsyncClient], Provider], name: str
) -> ContractFixtures:
    """Build the local-LLM contract bundle, re-pinning the expected response
    ``provider`` to the preset's fixed name (``lm-studio`` / ``ollama``)."""
    bundle = ContractFixtures.from_vectors("local-llm", make_provider)
    new_base = dataclasses.replace(
        bundle.base,
        basic_expected_response={**bundle.base.basic_expected_response, "provider": name},
    )
    # The mid-stream error pin interpolates the configured provider name
    # ("local-test" in the vector); re-render it for the preset's fixed name so
    # the byte-exact pin still holds.
    new_streaming = bundle.streaming
    if new_streaming is not None and new_streaming.mid_stream_error_expected is not None:
        expected = new_streaming.mid_stream_error_expected
        new_streaming = dataclasses.replace(
            new_streaming,
            mid_stream_error_expected={
                **expected,
                "message": expected["message"].replace("local-test", name),
            },
        )
    return dataclasses.replace(
        bundle, make_provider=make_provider, base=new_base, streaming=new_streaming
    )


async def test_lm_studio_preset_honours_provider_contract_directly() -> None:
    def make(client: httpx2.AsyncClient) -> Provider:
        return lm_studio(http_client=client, capabilities=list(CONTRACT_CAPABILITIES))

    await run_provider_contract(_preset_fixtures(make, "lm-studio"))


async def test_ollama_preset_honours_provider_contract_directly() -> None:
    def make(client: httpx2.AsyncClient) -> Provider:
        return ollama(http_client=client, capabilities=list(CONTRACT_CAPABILITIES))

    await run_provider_contract(_preset_fixtures(make, "ollama"))


# ── delegation negative, pinned by BEHAVIOUR rather than by wiring ──────
#
# The layer-2 coverage table records these presets as ``N/A — covered
# transitively``, on the strength of reading that they hand ``api_key`` to
# ``openai_compatible`` and define no error builders of their own. Both halves
# are true today; neither was CHECKED, and the table says "settled".
#
# Asserting the WIRING ("the preset passes api_key through") is a claim about how
# the code is spelled: a refactor can satisfy it and still add an unscrubbed
# error path, leaving the table saying N/A — worse than an unpinned claim,
# because it reads as verified. So assert the BEHAVIOUR instead: drive the preset
# at an upstream that rejects while QUOTING the credential, and require the
# credential to be absent from the resulting error.

_DELEGATION_KEY = "local-proxy-token-SENTINEL-9931"
# A non-secret token in the SAME prose. It must SURVIVE — that is what separates
# exact-value removal from a regex eating anything key-shaped.
_DELEGATION_BYSTANDER = "request-id-abc123"


def _rejecting_upstream() -> httpx2.AsyncClient:
    def on_request(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            401,
            json={
                "error": {
                    "message": (
                        f"Incorrect API key provided: {_DELEGATION_KEY}. "
                        f"Trace {_DELEGATION_BYSTANDER}."
                    ),
                    "type": "invalid_request_error",
                    "code": "invalid_api_key",
                }
            },
        )

    return httpx2.AsyncClient(transport=httpx2.MockTransport(on_request))


@pytest.mark.parametrize("build", [ollama, lm_studio], ids=["ollama", "lm-studio"])
async def test_preset_inherits_the_credential_scrub_from_its_delegate(
    build: Callable[..., Provider],
) -> None:
    provider = build(
        base_url="http://local.invalid",
        api_key=_DELEGATION_KEY,
        http_client=_rejecting_upstream(),
    )
    request = ChatRequest(model="qwen2.5-coder-7b-instruct", messages=[UserMessage(content="Hi")])

    with pytest.raises(Exception) as caught:  # noqa: PT011 - any provider error
        await provider.chat(request, RequestContext(cancel=CancelToken()))

    rendered = f"{caught.value}"
    assert _DELEGATION_KEY not in rendered, (
        "the credential survived into the error — this preset has an error path "
        f"that does not scrub, so its `N/A` row in the layer-2 table is wrong: {rendered}"
    )
    assert _DELEGATION_BYSTANDER in rendered, (
        "bystander text was removed too — that is pattern matching, not "
        f"exact-value removal: {rendered}"
    )
