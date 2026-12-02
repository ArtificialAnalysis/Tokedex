"""Namespaced declarations and ordered tool replay use the native Responses carrier."""

from __future__ import annotations

import copy
import json
from typing import Any

import httpx2
import pytest

from tokedex.core import Route, create_router, respond
from tokedex.core.ir import FidelityError, output_text
from tokedex.providers.openai import openai

Json = dict[str, Any]


async def test_native_responses_namespace_function_and_custom_roundtrip() -> None:
    sent: list[Json] = []
    tools: list[Json] = [
        {
            "type": "namespace",
            "config": {
                "name": "fixture_space",
                "description": "Fixture tools.",
                "tools": [
                    {"type": "function", "name": "lookup", "parameters": {"type": "object"}},
                    {"type": "custom", "name": "script"},
                ],
            },
        }
    ]

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        output: list[Json] = (
            [
                {
                    "type": "function_call",
                    "id": "fc_fixture",
                    "call_id": "call_function",
                    "namespace": "fixture_space",
                    "name": "lookup",
                    "arguments": "{}",
                },
                {
                    "type": "custom_tool_call",
                    "id": "ct_fixture",
                    "call_id": "call_custom",
                    "namespace": "fixture_space",
                    "name": "script",
                    "input": "print(1)",
                },
            ]
            if len(sent) == 1
            else [
                {
                    "type": "message",
                    "id": "msg_fixture",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "ready", "annotations": []}],
                }
            ]
        )
        return httpx2.Response(
            200, json={"id": "response_fixture", "status": "completed", "output": output}
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[Route(openai(api_key="fixture", http_client=client), "upstream")]
        )
        first = await respond(router, {"model": "public", "input": "hello", "tools": tools})
        response = first.responses[0]
        namespaces: list[str | None] = []
        for item in response.output:
            assert item["type"] == "function_call" or item["type"] == "custom_tool_call"
            namespaces.append(item.get("namespace"))
        assert namespaces == ["fixture_space"] * 2
        second = await respond(
            router,
            {
                "model": "public",
                "tools": tools,
                "input": [
                    *response.output,
                    {
                        "type": "function_call_output",
                        "callId": "call_function",
                        "name": "lookup",
                        "namespace": "fixture_space",
                        "output": "found",
                    },
                    {"type": "custom_tool_call_output", "callId": "call_custom", "output": "1"},
                ],
            },
        )
        assert output_text(second.responses[0]) == "ready"
        assert sent[0]["tools"] == [{"type": "namespace", **tools[0]["config"]}]
        assert [item["type"] for item in sent[1]["input"]] == [
            "function_call",
            "custom_tool_call",
            "function_call_output",
            "custom_tool_call_output",
        ]
        assert [item["namespace"] for item in sent[1]["input"][:3]] == ["fixture_space"] * 3
        duplicate = copy.deepcopy(tools)
        duplicate[0]["config"]["tools"].append(duplicate[0]["config"]["tools"][0])
        with pytest.raises(FidelityError):
            await respond(router, {"model": "public", "input": "hello", "tools": duplicate})
        assert len(sent) == 2
