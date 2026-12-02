"""Responses arguments events keep the identity of their announced function call."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

from tokedex.core import Route, create_router, stream_response
from tokedex.core.errors import ProviderError
from tokedex.core.ir import accumulate_model_invocation_stream
from tokedex.providers.openai import openai


@pytest.mark.parametrize(
    "variant",
    ["omitted", "present", "call-id", "wrong-item", "wrong-index", "wrong-name", "wrong-call"],
)
async def test_public_responses_arguments_done_uses_the_announced_function_identity(
    variant: str,
) -> None:
    arguments = '{ "key": "ready" }'
    call = {
        "type": "function_call",
        "id": "fc_fixture",
        "call_id": "call_fixture",
        "name": "lookup",
        "arguments": arguments,
        "status": "completed",
    }
    other = {
        **call,
        "id": "fc_other",
        "call_id": "call_other",
        "name": "other",
        "arguments": '{ "key": "second" }',
    }
    complete = {
        "id": "resp_native",
        "model": "fixture-upstream",
        "status": "completed",
        "output": [call, other],
        "usage": {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3},
    }
    done: dict[str, Any] = {
        "type": "response.function_call_arguments.done",
        "output_index": 0,
        "item_id": "fc_fixture",
        "arguments": arguments,
        **({"name": "lookup"} if variant not in {"omitted", "call-id"} else {}),
    }
    if variant == "call-id":
        done["call_id"] = "call_fixture"
    elif variant == "wrong-item":
        done["item_id"] = "fc_other"
    elif variant == "wrong-index":
        done["output_index"] = 1
    elif variant == "wrong-name":
        done["name"] = "different"
    elif variant == "wrong-call":
        done["call_id"] = "call_other"
    events = [
        {
            "type": "response.created",
            "response": {**complete, "status": "in_progress", "output": []},
        },
        {
            "type": "response.output_item.added",
            "output_index": 0,
            "item": {**call, "arguments": "", "status": "in_progress"},
        },
        {
            "type": "response.output_item.added",
            "output_index": 1,
            "item": {**other, "arguments": "", "status": "in_progress"},
        },
        {
            "type": "response.function_call_arguments.delta",
            "output_index": 1,
            "item_id": "fc_other",
            "delta": other["arguments"],
        },
        {
            "type": "response.function_call_arguments.delta",
            "output_index": 0,
            "item_id": "fc_fixture",
            "delta": arguments,
        },
        {
            "type": "response.function_call_arguments.done",
            "output_index": 1,
            "item_id": "fc_other",
            "name": "other",
            "arguments": other["arguments"],
        },
        done,
        {"type": "response.output_item.done", "output_index": 1, "item": other},
        {"type": "response.output_item.done", "output_index": 0, "item": call},
        {"type": "response.completed", "response": complete},
    ]
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="".join("data: " + json.dumps(event) + "\n\n" for event in events),
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    provider=openai(api_key="obvious-fixture-key", http_client=client),
                    model="fixture-upstream",
                )
            ]
        )
        request = {"model": "caller", "input": "question"}
        if variant not in {"omitted", "present", "call-id"}:
            with pytest.raises(ProviderError) as failure:
                _ = [event async for event in stream_response(router, request)]
            assert failure.value.data.invalid_response is True
        else:
            output = [event async for event in stream_response(router, request)]
            named = [
                event.event
                for event in output
                if event.event.type == "response.function_call_arguments.done"
            ]
            assert [event.name for event in named] == ["other", "lookup"]
            assert [event.value for event in named] == [other["arguments"], arguments]
            result = accumulate_model_invocation_stream(output)
            call = result.responses[0].output[0]
            assert call["type"] == "function_call"
            assert call["name"] == "lookup"
            assert call["arguments"] == arguments
    assert len(sent) == 1
