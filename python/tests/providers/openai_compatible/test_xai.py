"""xAI preset tests (port of ``openai-compatible/src/xai.test.ts``).

Verifies the fixed endpoint + name, the streaming capability, and the credential
resolution matrix transcribed from the TS ``normalizeXaiApiKey`` /
``requireXaiApiKey``: explicit key, explicit empty (eager error), explicit
resolver validation, and the lazy ``XAI_API_KEY`` fallback resolved at first
request (so late env injection is observed).
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import httpx2
import pytest

from tokedex.core import CancelToken, ChatRequest, RequestContext, UserMessage
from tokedex.core.errors import ConfigurationError
from tokedex.providers.openai_compatible import xai

VANILLA: dict[str, Any] = {
    "id": "chatcmpl-xai",
    "object": "chat.completion",
    "model": "grok-4.5",
    "choices": [
        {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}
    ],
    "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
}

Handler = Callable[[httpx2.Request, int], httpx2.Response]


def recording(handler: Handler) -> tuple[httpx2.AsyncClient, list[httpx2.Request]]:
    calls: list[httpx2.Request] = []

    def on_request(request: httpx2.Request) -> httpx2.Response:
        request.read()
        idx = len(calls)
        calls.append(request)
        return handler(request, idx)

    return httpx2.AsyncClient(transport=httpx2.MockTransport(on_request)), calls


def user_request(model: str, text: str) -> ChatRequest:
    return ChatRequest(model=model, messages=[UserMessage(content=text)])


def ctx() -> RequestContext:
    return RequestContext(cancel=CancelToken())


async def test_pins_fixed_endpoint_name_and_streaming() -> None:
    client, calls = recording(lambda _req, _i: httpx2.Response(200, json=VANILLA))
    async with client:
        provider = xai(api_key="xai-key", http_client=client)
        response = await provider.chat(user_request("grok-4.5", "hi"), ctx())
    assert provider.name == "xai"
    assert response.provider == "xai"
    assert "streaming" in provider.capabilities
    assert str(calls[0].url) == "https://api.x.ai/v1/chat/completions"
    assert calls[0].headers["authorization"] == "Bearer xai-key"


def test_explicit_empty_static_key_errors_eagerly() -> None:
    with pytest.raises(ConfigurationError, match="xai\\(\\): apiKey is required"):
        xai(api_key="")


def test_non_string_non_resolver_key_errors_eagerly() -> None:
    with pytest.raises(ConfigurationError, match="apiKey must be a string or resolver"):
        xai(api_key=123)  # type: ignore[arg-type]


async def test_forwards_declarative_capabilities() -> None:
    client, _calls = recording(lambda _req, _i: httpx2.Response(200, json=VANILLA))
    async with client:
        provider = xai(api_key="xai-key", capabilities=["toolCalling"], http_client=client)
        assert "toolCalling" in provider.capabilities


async def test_keyless_construction_succeeds_and_resolves_env_lazily(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("XAI_API_KEY", raising=False)
    client, calls = recording(lambda _req, _i: httpx2.Response(200, json=VANILLA))
    async with client:
        # Keyless construction succeeds (installs a lazy resolver).
        provider = xai(http_client=client)
        # A missing key surfaces at REQUEST time, before any network I/O.
        with pytest.raises(
            ConfigurationError, match="apiKey is required; pass apiKey or set XAI_API_KEY"
        ):
            await provider.chat(user_request("grok-4.5", "hi"), ctx())
        assert calls == []

        # Late env injection is observed by the per-request resolver.
        monkeypatch.setenv("XAI_API_KEY", "late-key")
        await provider.chat(user_request("grok-4.5", "hi"), ctx())
        assert calls[0].headers["authorization"] == "Bearer late-key"


async def test_drops_the_prompt_cache_hint_and_refuses_openais_other_options() -> None:
    import json

    client, calls = recording(lambda _req, _i: httpx2.Response(200, json=VANILLA))
    async with client:
        provider = xai(api_key="xai-key", http_client=client)
        cached = ChatRequest(
            model="grok-4.5",
            messages=[UserMessage(content="hi")],
            provider_options={"openai": {"prompt_cache_key": "k", "user": "u"}},
        )
        await provider.chat(cached, ctx())
        identified = ChatRequest(
            model="grok-4.5",
            messages=[UserMessage(content="hi")],
            provider_options={"openai": {"safety_identifier": "u"}},
        )
        with pytest.raises(ConfigurationError):
            await provider.chat(identified, ctx())
    body = json.loads(calls[0].content)
    assert "prompt_cache_key" not in body
    assert body["user"] == "u"
    assert len(calls) == 1
