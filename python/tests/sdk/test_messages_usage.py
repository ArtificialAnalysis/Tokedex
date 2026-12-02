"""Messages reasoning usage preserves known zero and leaves unknown counts absent."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

from tokedex.core import Route, create_router, respond, stream_response
from tokedex.core.chat import chat
from tokedex.core.stream import stream
from tokedex.providers.anthropic import anthropic


@pytest.mark.parametrize("thinking_tokens", [None, 0, 3], ids=["unknown", "zero", "positive"])
@pytest.mark.parametrize("streamed", [False, True], ids=["buffered", "streamed"])
async def test_public_messages_usage_preserves_reasoning_counter_presence(
    thinking_tokens: int | None, streamed: bool
) -> None:
    sent: list[dict[str, Any]] = []
    usage: dict[str, Any] = {
        "input_tokens": 2,
        "output_tokens": 5,
        "cache_read_input_tokens": 3,
        "cache_creation_input_tokens": 4,
    }
    if thinking_tokens is not None:
        usage["output_tokens_details"] = {"thinking_tokens": thinking_tokens}

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        native = {
            "id": "msg_usage_fixture",
            "type": "message",
            "role": "assistant",
            "model": "usage-fixture",
            "content": [{"type": "text", "text": "ready"}],
            "stop_reason": "end_turn",
            "usage": usage,
        }
        if not streamed:
            return httpx2.Response(200, json=native)
        events = [
            {
                "type": "message_start",
                "message": {
                    **native,
                    "content": [],
                    "usage": {"input_tokens": 2, "output_tokens": 0},
                },
            },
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
            {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": usage},
            {"type": "message_stop"},
        ]
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="".join(f"data: {json.dumps(event)}\n\n" for event in events),
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    provider=anthropic(api_key="obvious-fixture-key", http_client=client),
                    model="usage-fixture",
                )
            ]
        )
        canonical_request = {"model": "caller", "input": "question", "maxOutputTokens": 8}
        flat_request = {
            "model": "caller",
            "messages": [{"role": "user", "content": "question"}],
            "maxOutputTokens": 8,
        }
        if streamed:
            events = [
                event.model_dump(by_alias=True, exclude_none=True)
                async for event in stream_response(router, canonical_request)
            ]
            canonical_usage = next(
                event["event"]["response"]["usage"]
                for event in events
                if event["event"]["type"] == "response.completed"
            )
            deltas = [delta async for delta in stream(router, flat_request)]
            flat_usage = deltas[-1].usage
        else:
            canonical = await respond(router, canonical_request)
            canonical_usage = canonical.responses[0].usage
            flat_usage = (await chat(router, flat_request)).usage

    assert len(sent) == 2
    assert canonical_usage is not None
    assert flat_usage is not None
    assert flat_usage.input_tokens == 9
    assert flat_usage.output_tokens == 5
    assert flat_usage.total_tokens == 14
    assert flat_usage.cached_input_tokens == 3
    assert flat_usage.cache_creation_input_tokens == 4
    assert flat_usage.reasoning_output_tokens == thinking_tokens
    assert canonical_usage["inputTokens"] == 9
    assert canonical_usage["outputTokens"] == 5
    assert canonical_usage["totalTokens"] == 14
    assert canonical_usage["inputTokensDetails"] == {"cachedTokens": 3, "cacheWriteTokens": 4}
    details = canonical_usage.get("outputTokensDetails", {})
    if thinking_tokens is None:
        assert "reasoningTokens" not in details
    else:
        assert details["reasoningTokens"] == thinking_tokens
        assert details["answerTokens"] == 5 - thinking_tokens


def test_message_start_reports_no_output_and_message_delta_the_final_count() -> None:
    from tokedex.codecs.public import MessagesProjector
    from tokedex.core.ir import CanonicalStreamEvent

    # A buffered upstream, such as Responses, can know its final usage at response.created.
    usage = {
        "inputTokens": 10,
        "outputTokens": 7,
        "totalTokens": 17,
        "inputTokensDetails": {"cachedTokens": 4},
        "outputTokensDetails": {"reasoningTokens": 2},
    }

    def event(kind: str, status: str, **response: Any) -> CanonicalStreamEvent:
        return CanonicalStreamEvent.model_validate(
            {
                "type": kind,
                "sequenceNumber": 0,
                "responseId": "response-fixture",
                "response": {
                    "id": "response-fixture",
                    "object": "response",
                    "provider": "invented-provider",
                    "model": "invented-upstream",
                    "createdAt": 1,
                    "status": status,
                    "output": [],
                    "usage": usage,
                    **response,
                },
            }
        )

    projector = MessagesProjector("public-fixture")
    [start] = projector(event("response.created", "in_progress"))
    assert start["message"]["usage"] == {
        "input_tokens": 6,
        "output_tokens": 0,
        "cache_read_input_tokens": 4,
    }
    delta, _stop = projector(
        event("response.completed", "completed", termination={"reason": "stop"})
    )
    assert delta["usage"] == {
        "input_tokens": 6,
        "output_tokens": 7,
        "cache_read_input_tokens": 4,
        "output_tokens_details": {"thinking_tokens": 2},
    }
