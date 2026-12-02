"""Caller-routed Chat admits the effective native tool choice before dispatch."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from pydantic import BaseModel

from tokedex.catalogue import load_provider_facts, load_runtime
from tokedex.core import Route, create_router, respond, tool
from tokedex.core.chat import chat
from tokedex.core.errors import ConfigurationError
from tokedex.core.ir import FidelityError
from tokedex.core.stream import stream
from tokedex.core.types import ChatRequest, ReasoningConfig, UserMessage
from tokedex.providers.anthropic import anthropic


class Lookup(BaseModel):
    key: str


def _manual_model() -> str:
    facts = dict(load_provider_facts()["anthropic"]["messagesWire"])
    return next(
        deployment["upstreamModelId"]
        for deployment in load_runtime()["compiled"]["deployments"]
        if deployment["providerId"] == "anthropic"
        and facts.get(deployment["upstreamModelId"], {}).get("thinkingBlock") == "accepted"
        and facts[deployment["upstreamModelId"]]["adaptiveThinking"] == "absent"
        and facts[deployment["upstreamModelId"]]["outputEffort"] == "absent"
    )


@pytest.mark.parametrize("streamed", [False, True], ids=["buffered", "streamed"])
@pytest.mark.parametrize("carrier", ["provider_options", "extra"])
@pytest.mark.parametrize("choice", ["auto", "any", "tool"])
async def test_public_chat_admits_native_tool_choice_before_manual_thinking(
    streamed: bool, carrier: str, choice: str
) -> None:
    model = _manual_model()
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        response: dict[str, Any] = {
            "id": "msg_fixture",
            "type": "message",
            "role": "assistant",
            "model": model,
            "content": [{"type": "text", "text": "ready"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 3, "output_tokens": 2},
        }
        if not streamed:
            return httpx2.Response(200, json=response)
        packets: list[dict[str, Any]] = [
            {"type": "message_start", "message": {**response, "content": []}},
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": ""},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "ready"},
            },
            {"type": "content_block_stop", "index": 0},
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn"},
                "usage": {"output_tokens": 2},
            },
            {"type": "message_stop"},
        ]
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="".join(f"data: {json.dumps(packet)}\n\n" for packet in packets),
        )

    native = {"type": choice, **({"name": "lookup"} if choice == "tool" else {})}
    request = ChatRequest(
        model="caller",
        messages=[UserMessage(content="Reply ready.")],
        reasoning=ReasoningConfig(mode="adaptive", effort="low"),
        max_output_tokens=4096,
        tools=[tool("lookup", "Look up one fixture key.", parameters=Lookup)],
        provider_options=(
            {"anthropic": {"tool_choice": native}} if carrier == "provider_options" else None
        ),
        extra={"anthropic": {"tool_choice": native}} if carrier == "extra" else None,
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(provider=anthropic(api_key="fixture-key", http_client=client), model=model)
            ]
        )

        async def serve() -> str:
            if streamed:
                return "".join([delta.text or "" async for delta in stream(router, request)])
            return (await chat(router, request)).text

        if choice == "auto":
            assert await serve() == "ready"
            assert len(sent) == 1
            assert sent[0]["tool_choice"] == native
            assert sent[0]["thinking"] == {"type": "enabled", "budget_tokens": 1024}
            assert sent[0]["max_tokens"] == 4096
            # Native options remain closed on the canonical public entrypoint.
            with pytest.raises(FidelityError) as canonical:
                await respond(
                    router,
                    {
                        "model": "caller",
                        "input": "ready",
                        "maxOutputTokens": 4096,
                        "providerOptions": {"other": {"anthropic": {"tool_choice": native}}},
                    },
                )
            assert any(issue.path == "$.providerOptions" for issue in canonical.value.issues)
            assert len(sent) == 1
        else:
            with pytest.raises(ConfigurationError) as caught:
                await serve()
            assert caught.value.data.subkind == "UnsupportedRequest"
            error = caught.value.data.cause
            assert isinstance(error, FidelityError)
            assert error.phase == "request"
            assert any(
                issue.path == "$.toolChoice"
                and issue.code == "provider.constraint.anthropic.manual_thinking_forced_tool_choice"
                for issue in error.issues
            )
            assert sent == []
