"""Public admission refuses controls without an exact or reviewed wire carrier."""

from __future__ import annotations

import json
from typing import Any, Literal

import httpx2
import pytest

from tokedex.core import ResponseCallOptions, Route, create_router, respond
from tokedex.core.ir import FidelityError, FidelityPolicy
from tokedex.core.provider import Provider
from tokedex.providers.anthropic import anthropic
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import xai

Json = dict[str, Any]
Dialect = Literal["chat", "messages", "google", "responses", "xai"]


def _provider(dialect: Dialect, client: httpx2.AsyncClient) -> Provider:
    if dialect == "chat":
        return openai(api_key="fixture", api="chat_completions", http_client=client)
    if dialect == "messages":
        return anthropic(api_key="fixture", http_client=client)
    if dialect == "google":
        return google(api_key="fixture", http_client=client)
    if dialect == "xai":
        return xai(api_key="fixture", api="responses", http_client=client)
    return openai(api_key="fixture", http_client=client)


def _response(dialect: Dialect) -> Json:
    if dialect == "chat":
        return {"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
    if dialect == "messages":
        return {
            "id": "native_fixture",
            "type": "message",
            "role": "assistant",
            "model": "fixture-upstream",
            "content": [{"type": "text", "text": "ready"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 1, "output_tokens": 1},
        }
    if dialect == "google":
        return {
            "candidates": [
                {"content": {"role": "model", "parts": [{"text": "ready"}]}, "finishReason": "STOP"}
            ]
        }
    return {"id": "native_fixture", "status": "completed", "output": []}


@pytest.mark.parametrize("syntax", ["regex", "lark"])
async def test_xai_grammar_custom_tools_refuse_before_dispatch(syntax: str) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=_response("xai"))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[Route(provider=_provider("xai", client), model="fixture-upstream")]
        )
        with pytest.raises(FidelityError) as caught:
            await respond(
                router,
                {
                    "model": "fixture-public",
                    "input": "Call the constrained tool",
                    "tools": [
                        {
                            "type": "custom",
                            "name": "constrained",
                            "format": {"type": "grammar", "syntax": syntax, "definition": "x"},
                        }
                    ],
                },
                ResponseCallOptions(fidelity="strict"),
            )
    assert caught.value.phase == "request"
    assert any(issue.path == "$.tools[0].format" for issue in caught.value.issues)
    assert sent == []


@pytest.mark.parametrize("syntax", ["regex", "lark"])
async def test_xai_grammar_custom_tools_tell_the_model_their_grammar(syntax: str) -> None:
    # At best effort, as on Chat: the string function carries the grammar in its description.
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=_response("xai"))

    grammar = {
        "type": "grammar",
        "syntax": syntax,
        "definition": "[a-z]+" if syntax == "regex" else "start: /[a-z]+/",
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[Route(provider=_provider("xai", client), model="fixture-upstream")]
        )
        await respond(
            router,
            {
                "model": "fixture-public",
                "input": "Call the constrained tool",
                "tools": [{"type": "custom", "name": "constrained", "format": grammar}],
            },
            ResponseCallOptions(fidelity="best_effort"),
        )
    [tool] = json.loads(sent[0].content)["tools"]
    assert tool["type"] == "function"
    assert tool["parameters"]["properties"]["input"] == {
        "type": "string",
        "description": "Input constrained by the caller's custom format: "
        + json.dumps(grammar, separators=(",", ":")),
    }


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("budgetTokens", 128),
        ("budgetTokens", None),
        ("includeThoughts", True),
        ("includeThoughts", False),
    ],
)
async def test_xai_foreign_reasoning_controls_refuse_before_dispatch(
    policy: FidelityPolicy, field: str, value: Any
) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=_response("xai"))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[Route(provider=_provider("xai", client), model="fixture-upstream")]
        )
        with pytest.raises(FidelityError) as caught:
            await respond(
                router,
                {"model": "fixture-public", "input": "hello", "reasoning": {field: value}},
                ResponseCallOptions(fidelity=policy),
            )
    assert caught.value.phase == "request"
    assert any(issue.path == "$.reasoning." + field for issue in caught.value.issues)
    assert sent == []


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("background", [True, False])
@pytest.mark.parametrize("dialect", ["chat", "messages", "google"])
async def test_non_responses_background_control_refuses_before_dispatch(
    policy: FidelityPolicy, background: bool, dialect: Dialect
) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=_response(dialect))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[Route(provider=_provider(dialect, client), model="fixture-upstream")]
        )
        with pytest.raises(FidelityError) as caught:
            await respond(
                router,
                {
                    "model": "fixture-public",
                    "input": "hello",
                    "maxOutputTokens": 32,
                    "background": background,
                },
                ResponseCallOptions(fidelity=policy),
            )
    assert caught.value.phase == "request"
    assert any(issue.path == "$.background" for issue in caught.value.issues)
    assert sent == []


@pytest.mark.parametrize("dialect", ["responses", "xai"])
async def test_exact_native_grammar_and_unconstrained_string_tool_carriers_still_dispatch(
    dialect: Dialect,
) -> None:
    tool: Json = {"type": "custom", "name": "edit"}
    if dialect == "responses":
        tool["format"] = {"type": "grammar", "syntax": "regex", "definition": "[a-z]+"}
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json=_response(dialect))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[Route(provider=_provider(dialect, client), model="fixture-upstream")]
        )
        await respond(router, {"model": "fixture-public", "input": "hello", "tools": [tool]})
    assert len(sent) == 1
    if dialect == "responses":
        assert sent[0]["tools"][0] == tool
    else:
        carried = sent[0]["tools"][0]
        assert carried["type"] == "function" and carried["name"] == "edit"
        assert carried["parameters"]["properties"] == {"input": {"type": "string"}}
