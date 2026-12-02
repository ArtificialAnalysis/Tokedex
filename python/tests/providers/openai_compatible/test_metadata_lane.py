"""Outbound provider-metadata lane (port of ``openai-compatible/src/metadata-lane.test.ts``).

Mechanism (A) at the provider boundary: the gateway's ``build_provider`` computes
the metadata namespace and threads it as ``metadata_namespace``; the
``openai_compatible`` client keys the captured superset extras under that EXACT
namespace, sourced from the VERBATIM upstream body (the only place they survive
canonical decode). Capture is **route-blind** and **independent of ``keep_raw``**.
"""

from __future__ import annotations

from typing import Any

import httpx2
from tests.providers.openai_compatible.test_client import ctx

from tokedex.core import ChatRequest, UserMessage
from tokedex.providers.openai_compatible import openai_compatible

# Chat Completions response with extensions.
UPSTREAM_RESPONSE_WITH_EXTENSIONS: dict[str, Any] = {
    "id": "gen-abc123",
    "provider": "Anthropic",
    "model": "anthropic/claude-sonnet-4.5",
    "object": "chat.completion",
    "choices": [
        {
            "index": 0,
            "message": {"role": "assistant", "content": "action items extracted"},
            "finish_reason": "stop",
            "native_finish_reason": "end_turn",
        }
    ],
    "usage": {
        "prompt_tokens": 11,
        "completion_tokens": 4,
        "total_tokens": 15,
        "cost": 0.00021,
        "is_byok": False,
    },
}

# A plain OpenAI body carries none of the superset extras.
PLAIN_OPENAI: dict[str, Any] = {
    "id": "chatcmpl-1",
    "object": "chat.completion",
    "model": "gpt-4o-mini",
    "choices": [
        {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}
    ],
    "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
}


def _client(body: dict[str, Any]) -> httpx2.AsyncClient:
    return httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _req: httpx2.Response(200, json=body))
    )


def _request() -> ChatRequest:
    return ChatRequest(model="example/extended-model", messages=[UserMessage(content="Hi")])


async def test_populates_metadata_under_configured_namespace_from_verbatim_body() -> None:
    async with _client(UPSTREAM_RESPONSE_WITH_EXTENSIONS) as http_client:
        provider = openai_compatible(
            base_url="https://upstream.example/api",
            name="fixture-upstream",
            metadata_namespace="fixture-upstream",
            http_client=http_client,
        )
        response = await provider.chat(_request(), ctx())
    assert response.provider_metadata is not None
    assert response.provider_metadata["fixture-upstream"] == {
        "provider": "Anthropic",
        "native_finish_reason": "end_turn",
        "cost": 0.00021,
        "is_byok": False,
    }


async def test_is_route_blind_keys_under_whatever_namespace_handed() -> None:
    async with _client(UPSTREAM_RESPONSE_WITH_EXTENSIONS) as http_client:
        provider = openai_compatible(
            base_url="https://upstream.example/api",
            metadata_namespace="zzz-custom",
            http_client=http_client,
        )
        response = await provider.chat(_request(), ctx())
    assert response.provider_metadata is not None
    assert next(iter(response.provider_metadata)) == "zzz-custom"
    assert response.provider_metadata["zzz-custom"]["provider"] == "Anthropic"


async def test_captures_metadata_even_when_keep_raw_off() -> None:
    async with _client(UPSTREAM_RESPONSE_WITH_EXTENSIONS) as http_client:
        provider = openai_compatible(
            base_url="https://upstream.example/api",
            metadata_namespace="fixture-upstream",
            keep_raw=False,
            http_client=http_client,
        )
        response = await provider.chat(_request(), ctx())
    assert response.raw is None, "keep_raw off → no verbatim raw"
    assert response.provider_metadata is not None, "but metadata is still captured"


async def test_attaches_verbatim_raw_for_audit_when_keep_raw_on_decoupled() -> None:
    async with _client(UPSTREAM_RESPONSE_WITH_EXTENSIONS) as http_client:
        provider = openai_compatible(
            base_url="https://upstream.example/api",
            metadata_namespace="fixture-upstream",
            keep_raw=True,
            http_client=http_client,
        )
        response = await provider.chat(_request(), ctx())
    # Audit keeps the full verbatim body; the lane carries the structured subset.
    assert response.raw == UPSTREAM_RESPONSE_WITH_EXTENSIONS
    assert response.provider_metadata is not None


async def test_no_namespace_means_no_metadata_lane() -> None:
    async with _client(UPSTREAM_RESPONSE_WITH_EXTENSIONS) as http_client:
        provider = openai_compatible(
            base_url="https://upstream.example/api", http_client=http_client
        )
        response = await provider.chat(_request(), ctx())
    assert response.provider_metadata is None


async def test_plain_openai_body_self_gates_to_no_lane_entry() -> None:
    # Namespace configured, but a plain body carries no superset extras → the
    # lane self-gates and stays empty (matches extractProviderMetadata).
    async with _client(PLAIN_OPENAI) as http_client:
        provider = openai_compatible(
            base_url="https://upstream.example/api",
            metadata_namespace="fixture-upstream",
            http_client=http_client,
        )
        response = await provider.chat(_request(), ctx())
    assert response.provider_metadata is None
