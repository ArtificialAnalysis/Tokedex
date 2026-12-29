"""A field that `input_audio` does not define is named, not dropped."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.codecs.public import responses_request

Json = dict[str, Any]


def _request(place: str, **extra: Any) -> Json:
    audio = {"type": "input_audio", "input_audio": {"data": "AAAA", "format": "wav", **extra}}
    message = {"type": "message", "role": "user", "content": [audio]}
    output = {"type": "function_call_output", "call_id": "call_1", "output": [audio]}
    call = {"type": "function_call", "call_id": "call_1", "name": "listen", "arguments": "{}"}
    if place == "$.instructions[0].content[0]":
        return {"model": "fixture", "instructions": [message], "input": "Hi"}
    items = [message] if place == "$.input[0].content[0]" else [call, output]
    return {"model": "fixture", "input": items}


PLACES = ["$.input[0].content[0]", "$.instructions[0].content[0]", "$.input[1].output[0]"]


@pytest.mark.parametrize("place", PLACES)
def test_a_field_input_audio_does_not_define_is_refused_by_name(place: str) -> None:
    with pytest.raises(ValueError) as raised:
        responses_request(_request(place, fixture_field=1))
    assert f"{place}.input_audio.fixture_field" in str(raised.value)


@pytest.mark.parametrize("place", PLACES)
def test_a_null_field_asks_for_nothing(place: str) -> None:
    field = "instructions" if "instructions" in place else "input"
    item = responses_request(_request(place, fixture_field=None))[field][-1]
    assert item.get("content", item.get("output")) == [
        {
            "type": "input_audio",
            "source": {"type": "base64", "data": "AAAA", "mediaType": "audio/wav"},
        }
    ]
