"""Typed canonical authoring preserves the shared dictionary wire contract."""

from __future__ import annotations

from tokedex.core.ir import (
    CanonicalResponse,
    InputItem,
    InputItemSchema,
    OutputItem,
    output_text,
    refusal_text,
)


def test_typed_input_and_output_preserve_nested_fields_and_wire_spelling() -> None:
    message: InputItem = {
        "type": "message",
        "role": "user",
        "content": [
            {
                "type": "input_image",
                "source": {"type": "file_id", "fileId": "file_fixture", "provider": "fixture"},
                "detail": "original",
            }
        ],
    }
    assert InputItemSchema.parse(message) == message
    item: OutputItem = {
        "type": "function_call",
        "id": "item_fixture",
        "assistantMessageId": "assistant_fixture",
        "callId": "call_fixture",
        "callIdSource": "provider",
        "name": "lookup",
        "arguments": "{}",
        "providerState": [
            {"type": "google.thought_signature", "signature": "opaque", "encoding": "base64"}
        ],
        "extensions": {"fixture.wire": {"opaque_payload": {"retain_me": [None, 1, True]}}},
    }
    response = CanonicalResponse(
        id="response_fixture",
        object="response",
        provider="fixture",
        model="fixture",
        created_at=0,
        status="completed",
        output=[item],
    )
    assert response.model_dump(by_alias=True, exclude_unset=True)["output"] == [item]
    assert CanonicalResponse.model_validate_json(
        response.model_dump_json(by_alias=True, exclude_unset=True)
    ).output == [item]


def test_text_readers_keep_permissive_raw_mapping_inputs() -> None:
    response = {
        "output": [
            {},
            {"type": "message"},
            {"type": "message", "role": "user", "content": "ignore"},
            {"type": "message", "role": "assistant", "content": "ignore"},
            {
                "type": "message",
                "role": "assistant",
                "content": [
                    {"type": "output_text", "text": "hello"},
                    {"type": "refusal", "refusal": "declined"},
                ],
            },
        ]
    }
    assert output_text(response) == "hello"
    assert refusal_text(response) == "declined"
