"""A Gemini client's answer says all of what the provider answered, or is refused by name."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.codecs.gemini import encode_response, stream_projector
from tokedex.core.ir import CanonicalResponse, CanonicalStreamEvent, FidelityError

Json = dict[str, Any]
CALL: Json = {
    "type": "function_call",
    "id": "fc",
    "idSource": "provider",
    "assistantMessageId": "m",
    "callId": "c",
    "callIdSource": "router",
    "name": "lookup",
    "arguments": "{}",
}


def _answer(item: Json) -> CanonicalResponse:
    return CanonicalResponse.model_validate(
        {
            "id": "r",
            "object": "response",
            "provider": "openai",
            "model": "m",
            "createdAt": 1,
            "status": "completed",
            "output": [item],
            "termination": {"reason": "tool_calls"},
        }
    )


def _added(item: Json) -> CanonicalStreamEvent:
    return CanonicalStreamEvent.model_validate(
        {
            "type": "response.output_item.added",
            "sequenceNumber": 1,
            "responseId": "r",
            "outputIndex": 0,
            "item": item,
        }
    )


def test_a_call_the_model_made_itself_is_served() -> None:
    item = {**CALL, "caller": {"type": "direct"}}
    candidate = encode_response(_answer(item), "m")["candidates"][0]
    assert candidate["content"]["parts"] == [{"functionCall": {"name": "lookup", "args": {}}}]
    assert stream_projector("m")(_added(item)) == []


@pytest.mark.parametrize(
    ("item", "feature"),
    [
        ({**CALL, "caller": {"type": "program", "caller_id": "p"}}, "function-call metadata"),
        ({**CALL, "namespace": "crm"}, "function-call metadata"),
        (
            {
                "type": "custom_tool_call",
                "id": "ct",
                "idSource": "provider",
                "assistantMessageId": "m",
                "callId": "c",
                "callIdSource": "router",
                "name": "run",
                "input": "x",
            },
            "custom_tool_call output",
        ),
    ],
)
def test_an_item_no_gemini_part_can_say_is_refused(item: Json, feature: str) -> None:
    with pytest.raises(FidelityError, match=feature):
        encode_response(_answer(item), "m")
    with pytest.raises(FidelityError, match=feature):
        stream_projector("m")(_added(item))
