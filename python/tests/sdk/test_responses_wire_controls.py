"""Responses controls preserve opaque user JSON and refuse foreign semantics."""

from __future__ import annotations

import hashlib
import json
from typing import Any

import httpx2
import pytest

from tokedex.core import ResponseCallOptions, Route, create_router, respond
from tokedex.core.ir import FidelityError
from tokedex.providers.openai import openai

Json = dict[str, Any]


async def test_responses_native_control_and_history_carriers_preserve_user_json() -> None:
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json={"id": "fixture", "status": "completed", "output": []})

    function = {
        "type": "function",
        "name": "lookup",
        "parameters": {"type": "object"},
        "outputSchema": {"type": "object", "properties": {"callId": {"type": "string"}}},
        "allowedCallers": ["direct"],
        "deferLoading": True,
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[Route(openai(api_key="fixture", http_client=client), "upstream")]
        )
        await respond(
            router,
            {
                "model": "public",
                "promptCache": {"key": "session", "mode": "explicit", "ttl": "30m"},
                "prompt": {"id": "template", "variables": {"callId": {"topP": 1}}},
                "contextManagement": [{"type": "compaction", "compactThreshold": 100}],
                "reasoning": {"mode": "standard", "summary": None},
                "tools": [{"type": "deferred", "config": {"tools": [function]}}],
                "input": [
                    {
                        "type": "context_compaction",
                        "assistantMessageId": "prior",
                        "encryptedContent": "opaque",
                    },
                    {"type": "compaction_trigger", "payload": {"maxOutputLength": 20}},
                    {"type": "additional_tools", "role": "user", "tools": [function]},
                    {
                        "type": "tool_search_call",
                        "assistantMessageId": "search",
                        "callId": "call_search",
                        "execution": "client",
                        "arguments": {"callId": {"topP": 1}},
                    },
                    {
                        "type": "tool_search_output",
                        "callId": "call_search",
                        "execution": "client",
                        "tools": [function],
                    },
                ],
            },
            ResponseCallOptions(prompt_cache_scope="fixture-caller"),
        )
    body = sent[0]
    framed = bytearray()
    for part in ("prompt-cache-affinity.v1", "openai", "upstream", "fixture-caller", "session"):
        encoded = part.encode("utf-16-be")
        framed.extend((len(encoded) // 2).to_bytes(4, "big"))
        framed.extend(encoded)
    assert body["prompt_cache_key"] == hashlib.sha256(framed).hexdigest()
    assert body["prompt_cache_options"] == {"mode": "explicit", "ttl": "30m"}
    assert body["prompt"]["variables"] == {"callId": {"topP": 1}}
    assert body["reasoning"] == {"mode": "standard", "summary": None}
    assert body["context_management"] == [{"type": "compaction", "compactThreshold": 100}]
    assert body["input"][:2] == [
        {"type": "compaction", "encrypted_content": "opaque"},
        {"type": "compaction_trigger", "maxOutputLength": 20},
    ]
    assert body["input"][3]["arguments"] == {"callId": {"topP": 1}}
    native_function = {
        **{
            key: value
            for key, value in function.items()
            if key not in {"outputSchema", "allowedCallers", "deferLoading"}
        },
        "output_schema": function["outputSchema"],
        "allowed_callers": ["direct"],
        "defer_loading": True,
    }
    assert body["tools"] == [{"type": "deferred", "tools": [native_function]}]
    assert body["input"][2]["tools"] == body["input"][4]["tools"] == [native_function]


async def test_responses_foreign_edits_and_reasoning_require_truthful_admission() -> None:
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json={"id": "fixture", "status": "completed", "output": []})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[Route(openai(api_key="fixture", http_client=client), "upstream")]
        )
        controls: list[Json] = [
            {"reasoning": {"budgetTokens": 1024}},
            {"reasoning": {"includeThoughts": False}},
            {"reasoning": {"mode": "manual"}},
            {"providerOptions": {"openai": {"prediction": {"type": "content", "content": "x"}}}},
            {"providerOptions": {"google": {"cachedContent": "fixture"}}},
            {"input": [{"type": "compaction_trigger", "payload": {"type": "message"}}]},
        ]
        for control in controls:
            with pytest.raises(FidelityError):
                await respond(router, {"model": "public", "input": "hello", **control})
        request: Json = {
            "model": "public",
            "input": [
                {"type": "context_compaction", "assistantMessageId": "prior"},
                {"type": "message", "role": "user", "content": "hello"},
            ],
            "contextManagement": [{"type": "clear_thinking_20251015"}],
            "reasoning": {"display": "summarized", "effort": "low"},
        }
        with pytest.raises(FidelityError):
            await respond(router, request, ResponseCallOptions(fidelity="strict"))
        assert not sent
        result = await respond(router, request, ResponseCallOptions(fidelity="best_effort"))
    assert result.fidelity is not None and result.fidelity.fidelity == "lossy_transform"
    assert "context_management" not in sent[0]
    assert sent[0]["reasoning"] == {"effort": "low"}
    assert sent[0]["input"] == [{"type": "message", "role": "user", "content": "hello"}]
    assert {entry.code for entry in result.fidelity.degradations} >= {
        "provider.degradation.openai.context_management_noop",
        "provider.degradation.openai.context_compaction_marker_omitted",
        "provider.degradation.openai.reasoning_display_omitted",
    }
