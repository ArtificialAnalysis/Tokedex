"""A tool may not take a custom tool's name where the custom tool is sent as a function.

The provider's answer names a function either way, so the name is all that tells the two apart.
"""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import load_runtime
from tokedex.core.ir import FidelityError
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]
GEMINI = "google.generate-content"
CHAT = "openai.chat-completions"
STREAMED = pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])


def _function(name: str) -> Json:
    return {"type": "function", "name": name, "parameters": {"type": "object"}}


def _custom(name: str) -> Json:
    return {"type": "custom", "name": name}


def _credential(name: str) -> str | None:
    if name.endswith("_WORKLOAD_IDENTITY"):
        return None
    return "eu-west-3" if name.endswith("_REGION") else "fixture-key"


def _models() -> dict[str, str]:
    """For each API that is sent a custom tool as a function, a Responses model only it serves."""
    models: dict[str, str] = {}
    for group in load_runtime()["compiled"]["deploymentGroups"]:
        if (
            group["enabled"]
            and group["clientDialectId"] == "openai.responses"
            and "tools.custom-roundtrip" in group["capabilities"]
            and len(group["deploymentIds"]) == len(group["operations"]) == 1
            and any(
                rule["when"].get("semanticFeatureId") == "operational.custom-tool"
                for rule in group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
            )
        ):
            models.setdefault(group["operations"][0]["providerDialectId"], group["publicModelId"])
    return models


async def _send(model: str, stream: bool, *tools: Json) -> tuple[list[Json], Any]:
    """What reaches the provider, and the calls or refusal that come back."""
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        calls = [("a", {"city": "Paris"}), ("note", {"input": "Paris"})]
        parts = [
            {"functionCall": {"id": f"call_{name}", "name": name, "args": args}}
            for name, args in calls
        ]
        answer = {
            "responseId": "response",
            "modelVersion": "fixture",
            "candidates": [
                {"index": 0, "content": {"role": "model", "parts": parts}, "finishReason": "STOP"}
            ],
            "usageMetadata": {
                "promptTokenCount": 1,
                "candidatesTokenCount": 1,
                "totalTokenCount": 2,
            },
        }
        if "streamGenerateContent" not in str(request.url):
            return httpx2.Response(200, json=answer)
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=f"data: {json.dumps(answer)}\n\n",
        )

    request: Json = {"model": model, "input": "Hi", "tools": list(tools), "store": False}
    options = CallOptions(fidelity="best_effort")
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials=_credential,
            http_client=client,
        ) as router:
            try:
                if stream:
                    items = [
                        event.item
                        async for event in router.stream(request, options)
                        if event.type == "response.output_item.done"
                    ]
                else:
                    items = list((await router.create(request, options)).output)
            except FidelityError as error:
                return sent, [(issue.path, issue.feature) for issue in error.issues]
    return sent, [item for item in items if item is not None]


@STREAMED
@pytest.mark.parametrize(
    ("tools", "taken"),
    [
        ([_function("a"), _custom("a")], [1]),
        ([_custom("a"), _function("a")], [1]),
        ([_custom("a"), _custom("a"), _function("b"), _function("a")], [1, 3]),
    ],
    ids=["function then custom", "custom then function", "three"],
)
async def test_each_tool_that_repeats_a_custom_tools_name_is_refused_before_a_provider_is_called(
    tools: list[Json], taken: list[int], stream: bool
) -> None:
    models = _models()
    assert {GEMINI, CHAT, "anthropic.messages"} <= models.keys()
    for model in models.values():
        sent, refused = await _send(model, stream, *tools)
        assert refused == [
            (f"$.tools[{index}].name", "tool name declared twice") for index in taken
        ], model
        assert sent == [], model


@STREAMED
@pytest.mark.parametrize("functions", [["a"], ["a", "a"]], ids=["one", "two with one name"])
async def test_gemini_calls_come_back_by_the_tool_they_name(
    functions: list[str], stream: bool
) -> None:
    tools = [*map(_function, functions), _custom("note")]
    sent, items = await _send(_models()[GEMINI], stream, *tools)
    assert len(sent) == 1
    assert [(item["type"], item["name"]) for item in items] == [
        ("function_call", "a"),
        ("custom_tool_call", "note"),
    ]


@STREAMED
async def test_chat_refuses_functions_that_share_a_name_beside_a_custom_tool(stream: bool) -> None:
    tools = [_function("a"), _function("a"), _custom("note")]
    sent, refused = await _send(_models()[CHAT], stream, *tools)
    assert refused == [("$.tools[1].name", "tool name declared twice")]
    assert sent == []
