"""Generated native views preserve constructors and enforce discriminated payloads."""

import json
from importlib.resources import files
from pathlib import Path

import pytest

from tokedex.codecs.gemini import decode_request
from tokedex.sdk.wire import (
    ChatCompletionMessage,
    ChatDelta,
    MessageStreamEvent,
    Response,
    ResponseStreamEvent,
)


def test_packaged_native_wire_schema_matches_shared_schema() -> None:
    root = Path(__file__).parents[3]
    assert json.loads(
        files("tokedex.codecs").joinpath("_native_wire.v1.json").read_text()
    ) == json.loads((root / "conformance/native-wire.v1.json").read_text())


@pytest.mark.parametrize("level", ["xhigh", "XHIGH"])
def test_gemini_decodes_extra_high_thinking_level(level: str) -> None:
    request = decode_request(
        {
            "contents": [{"parts": [{"text": "Hello"}]}],
            "generationConfig": {"thinkingConfig": {"thinkingLevel": level}},
        },
        "fixture-model",
        stream=False,
        v2=True,
    )
    assert request["reasoning"] == {"effort": "xhigh"}


@pytest.mark.parametrize("model", [ChatCompletionMessage, ChatDelta])
def test_chat_citation_offsets_can_slice_the_answer(
    model: type[ChatCompletionMessage] | type[ChatDelta],
) -> None:
    annotation = {
        "type": "url_citation",
        "url_citation": {
            "url": "https://example.org/",
            "title": "Source",
            "start_index": 4,
            "end_index": 10,
        },
    }
    message = model.model_validate(
        {"role": "assistant", "content": "See Source.", "annotations": [annotation]}
    )
    assert message.annotations and message.content
    citation = message.annotations[0].url_citation
    assert message.content[citation.start_index : citation.end_index] == "Source"


def test_response_model_preserves_numeric_control_echoes() -> None:
    response = Response.model_validate(
        {
            "id": "fixture",
            "object": "response",
            "created_at": 0,
            "status": "completed",
            "model": "fixture",
            "output": [],
            "max_output_tokens": 3.5,
            "seed": 17,
            "top_logprobs": 0.5,
        }
    )
    assert response.max_output_tokens == 3.5 and response.top_logprobs == 0.5
    assert type(response.seed) is int


def test_native_event_models_offer_checked_discriminated_views() -> None:
    event = ResponseStreamEvent(
        type="response.output_text.delta",
        sequence_number=1,
        delta="hello",
        item_id="item_fixture",
        output_index=0,
    )
    view = event.typed()
    assert view["type"] == "response.output_text.delta"
    assert view["delta"] == "hello"
    assert event.delta == "hello"
    message = MessageStreamEvent.model_validate(
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "input_json_delta", "partial_json": "{}"},
        }
    )
    assert message.typed()["type"] == "content_block_delta"
    assert message.delta is not None and message.delta.partial_json == "{}"


def test_partial_base_event_remains_constructible_but_is_not_a_valid_typed_variant() -> None:
    event = ResponseStreamEvent(type="response.output_text.delta", sequence_number=0)
    with pytest.raises(ValueError, match="native anyOf"):
        event.typed()
