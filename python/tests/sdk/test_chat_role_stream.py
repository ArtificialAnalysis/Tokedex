"""Repeated role metadata cannot corrupt incremental assistant output."""

from __future__ import annotations

import json
from typing import Any, cast

import httpx2

from tokedex.core import Route, create_router, respond, stream_response
from tokedex.core.ir import accumulate_model_invocation_stream, output_text, reasoning_text
from tokedex.core.provider import CancelToken, RequestContext, StreamFn
from tokedex.core.types import ChatRequest, UserMessage
from tokedex.providers.openai import openai

Json = dict[str, Any]


async def test_public_chat_and_canonical_stream_keep_repeated_role_metadata_and_order() -> None:
    usage = {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}
    deltas: list[Json] = [
        {"role": "assistant", "content": "", "reasoning_content": None},
        {"role": "assistant", "content": None},
        {"role": None, "content": "", "reasoning_content": "Consider "},
        {"role": "assistant", "content": "READY", "reasoning_content": "the request."},
    ]
    packets: list[Json] = [
        {"id": "fixture-response", "choices": [{"index": 0, "delta": delta, "finish_reason": None}]}
        for delta in deltas
    ]
    packets.extend(
        [
            {
                "id": "fixture-response",
                "choices": [{"index": 0, "delta": {"role": None}, "finish_reason": "stop"}],
            },
            {"id": "fixture-response", "choices": [], "usage": usage},
        ]
    )
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        sent.append(body)
        if body.get("stream"):
            text = "".join("data: " + json.dumps(packet) + "\n\n" for packet in packets)
            return httpx2.Response(
                200, text=text + "data: [DONE]\n\n", headers={"content-type": "text/event-stream"}
            )
        return httpx2.Response(
            200,
            json={
                "id": "fixture-response",
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "READY",
                            "reasoning_content": "Consider the request.",
                        },
                        "finish_reason": "stop",
                    }
                ],
                "usage": usage,
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai(api_key="fixture", api="chat_completions", http_client=client)
        request = ChatRequest(model="fixture-model", messages=[UserMessage(content="hello")])
        buffered = await provider.chat(request, RequestContext(cancel=CancelToken()))
        stream = cast(StreamFn, getattr(provider, "stream"))
        projected = [delta async for delta in stream(request, RequestContext(cancel=CancelToken()))]
        assert buffered.text == "READY" and buffered.reasoning == "Consider the request."
        assert "".join(delta.text or "" for delta in projected) == buffered.text
        assert "".join(delta.reasoning or "" for delta in projected) == buffered.reasoning
        assert projected[-1].usage is not None and projected[-1].usage.total_tokens == 5
        router = create_router(routes=[Route(provider, "fixture-model")])
        canonical = await respond(router, {"model": "public", "input": "hello"})
        events = [
            event async for event in stream_response(router, {"model": "public", "input": "hello"})
        ]
        accumulated = accumulate_model_invocation_stream(events)
        for result in [canonical, accumulated]:
            response = result.responses[0]
            assert [item["type"] for item in response.output] == ["reasoning", "message"]
            assert output_text(response) == "READY"
            assert reasoning_text(response) == "Consider the request."
            assert response.usage is not None and response.usage["totalTokens"] == 5
        assert len(sent) == 4 and all(body["model"] == "fixture-model" for body in sent)
