from __future__ import annotations

import copy
import sys
from typing import Any, cast

import pytest

from tokedex.core._ir_usage import USAGE_DISCLOSURE_EXTENSION
from tokedex.core._ir_validation import schema_validator
from tokedex.core.ir import (
    REQUEST_CONTROL_MAX_ITEMS,
    CanonicalResponse,
    CanonicalResponseRequest,
    CanonicalResponseRequestSchema,
    CanonicalResponseSchema,
    CanonicalStreamAccumulator,
    CanonicalStreamEventSchema,
    CanonicalUsageSchema,
    CanonicalValidationError,
    InputItemSchema,
    ModelInvocationResultSchema,
    ProviderUsageAccumulator,
    RequestBoundsError,
    SensitiveReferenceSchema,
    SensitiveValueError,
    accumulate_model_invocation_stream,
    assert_canonical_response_request,
    canonical_json,
    create_invocation_secret_registry,
    normalize_provider_usage,
    output_text,
    request_dict,
)


def test_tagged_items_keep_untagged_alternatives_and_complete_error_paths() -> None:
    from jsonschema import Draft202012Validator

    alternatives = [
        {"properties": {"type": {"const": "image"}}},
        {"properties": {"type": {"enum": ["text", "note"]}}, "required": ["body"]},
        {"properties": {"type": {"const": "text"}}, "required": ["parts"]},
        {"required": ["opaque"]},
    ]
    schema: dict[str, Any] = {"type": "array", "items": {"oneOf": alternatives}}
    expected = Draft202012Validator(schema)
    actual = schema_validator("InputItemSchema").evolve(schema=schema)

    def errors(validator: Any, item: Any) -> list[Any]:
        return [
            (error.validator, list(error.path), [list(c.schema_path) for c in error.context])
            for error in validator.iter_errors([item])
        ]

    cases: list[Any] = [
        {"type": "image"},
        {"type": "text", "body": "ok"},
        {"type": "note", "body": "ok"},
        {"type": "text", "parts": []},
        {"type": "text", "body": "x", "parts": []},
        {"type": "text", "body": "x", "opaque": True},
        {"type": "unknown", "opaque": True},
        {"type": "text"},
        {"type": []},
        {},
        None,
    ]
    for item in cases:
        assert errors(actual, item) == errors(expected, item)


def response(
    *, output: list[dict[str, Any]] | None = None, status: str = "completed"
) -> dict[str, Any]:
    return {
        "id": "resp_fixture",
        "object": "response",
        "provider": "fixture",
        "model": "invented",
        "createdAt": 0,
        "status": status,
        "output": output or [],
    }


def message(part: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "type": "message",
        "id": "msg_fixture",
        "assistantMessageId": "assistant_fixture",
        "role": "assistant",
        "content": [part or {"type": "output_text", "text": "", "annotations": []}],
    }


def event(kind: str, sequence: int, **values: Any) -> dict[str, Any]:
    return {"type": kind, "responseId": "resp_fixture", "sequenceNumber": sequence, **values}


@pytest.mark.parametrize(
    "change",
    cast(
        list[dict[str, Any]],
        [
            {"candidateCount": 1.5},
            {"candidateCount": True},
            {"previousResponseId": "resp_old", "conversation": "conversation_old"},
            {"audio": {"format": "wav", "voice": "alloy"}},
            {"logprobs": {"enabled": False, "topLogprobs": 1}},
            {"toolChoice": {"type": "function", "name": "missing"}},
            {
                "input": [
                    {
                        "type": "message",
                        "role": "user",
                        "content": [
                            {
                                "type": "input_video",
                                "source": {"type": "file_id", "fileId": "file_fixture"},
                                "providerState": [],
                            }
                        ],
                    }
                ]
            },
        ],
    ),
)
def test_request_rejects_semantically_invalid_controls_and_replay(change: dict[str, Any]) -> None:
    with pytest.raises(CanonicalValidationError):
        CanonicalResponseRequestSchema.parse({"model": "invented", "input": "hi", **change})


def test_replay_is_owned_by_its_carrier_and_assistant_groups_stay_contiguous() -> None:
    signed = {
        "type": "function_call",
        "assistantMessageId": "assistant_a",
        "name": "lookup",
        "callId": "call_fixture",
        "callIdSource": "provider",
        "arguments": "{}",
        "providerState": [
            {"type": "google.thought_signature", "signature": "opaque", "encoding": "base64"}
        ],
    }
    assert InputItemSchema.parse(signed) == signed
    wrong = copy.deepcopy(signed)
    wrong["providerState"] = [{"type": "anthropic.thinking", "signature": "opaque"}]
    assert not InputItemSchema.safe_parse(wrong).success
    assert not InputItemSchema.safe_parse(
        {**signed, "providerState": signed["providerState"] * 2}
    ).success
    middle = {"type": "message", "role": "user", "content": "next"}
    with pytest.raises(CanonicalValidationError, match="contiguous"):
        CanonicalResponseRequestSchema.parse(
            {"model": "invented", "input": [signed, middle, signed]}
        )


def test_usage_details_and_response_identity_are_checked_without_narrowing_output() -> None:
    usage = {
        "inputTokens": 4,
        "outputTokens": 3,
        "totalTokens": 7,
        "inputTokensDetails": {"cachedTokens": 2, "cacheWriteTokens": 2},
        "outputTokensDetails": {"reasoningTokens": 2, "answerTokens": 1},
    }
    assert CanonicalUsageSchema.parse(usage) == usage
    with pytest.raises(CanonicalValidationError):
        CanonicalUsageSchema.parse({**usage, "totalTokens": 8})
    with pytest.raises(CanonicalValidationError):
        CanonicalUsageSchema.parse(
            {**usage, "inputTokensDetails": {"cachedTokens": 3, "cacheWriteTokens": 2}}
        )
    with pytest.raises(CanonicalValidationError, match="unique"):
        CanonicalResponseSchema.parse(response(output=[message(), message()]))
    parsed = CanonicalResponseSchema.parse(
        response(output=[message({"type": "refusal", "refusal": "declined"})])
    )
    assert isinstance(parsed, CanonicalResponse)
    message_item = parsed.output[0]
    assert message_item["type"] == "message"
    assert isinstance(message_item["content"], list)
    part = message_item["content"][0]
    assert part["type"] == "refusal"
    assert part["refusal"] == "declined"
    assert output_text(parsed) == ""


def test_invocation_coordinates_and_usage_have_one_unambiguous_owner() -> None:
    first = response()
    second = {**response(), "id": "resp_second"}
    coordinates = [
        {"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0},
        {"responseIndex": 1, "inputIndex": 0, "candidateIndex": 1},
    ]
    base = {
        "invocation": {"id": "invocation_fixture"},
        "responses": [first, second],
        "coordinates": coordinates,
    }
    assert len(ModelInvocationResultSchema.parse(base).responses) == 2
    for changed in (
        {**base, "coordinates": coordinates[:1]},
        {**base, "coordinates": [coordinates[0], {**coordinates[1], "candidateIndex": 0}]},
        {
            **base,
            "responses": [
                {**first, "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}},
                second,
            ],
        },
    ):
        assert not ModelInvocationResultSchema.safe_parse(changed).success


def test_request_bounds_precede_validation_and_preserve_opaque_payloads() -> None:
    with pytest.raises(RequestBoundsError) as error:
        CanonicalResponseRequestSchema.parse(
            {"model": "invented", "input": "hi", "include": ["x"] * (REQUEST_CONTROL_MAX_ITEMS + 1)}
        )
    assert error.value.reason == "items"
    payload = list(range(REQUEST_CONTROL_MAX_ITEMS + 1))
    CanonicalResponseRequestSchema.parse(
        {
            "model": "invented",
            "input": "hi",
            "tools": [{"type": "function", "name": "lookup", "parameters": {"enum": payload}}],
        }
    )
    with pytest.raises(RequestBoundsError) as invalid:
        CanonicalResponseRequestSchema.parse(
            {"model": "invented", "input": {"type": "token_ids", "tokenIds": [True]}}
        )
    assert invalid.value.reason == "token"


@pytest.mark.parametrize("malformation", ["cycle", "depth"])
@pytest.mark.parametrize("representation", ["mapping", "model", "nested_model"])
def test_public_request_validation_rejects_recursive_input_before_normalization(
    malformation: str, representation: str
) -> None:
    payload: dict[str, Any] = {"value": "private-input-sentinel"}
    if malformation == "cycle":
        payload["self"] = payload
    else:
        for _ in range(sys.getrecursionlimit() + 1):
            payload = {"nested": payload}
    untyped = {"model": "invented", "input": "hello", "extensions": {"fixture": payload}}
    request: Any = untyped
    if representation != "mapping":
        typed = CanonicalResponseRequest(
            model="invented", input="hello", extensions={"fixture": {}}
        )
        assert typed.extensions is not None
        typed.extensions["fixture"]["payload"] = payload
        request = (
            typed
            if representation == "model"
            else {
                "model": "invented",
                "input": "hello",
                "extensions": {"fixture": {"child": typed}},
            }
        )

    parsed = CanonicalResponseRequestSchema.safe_parse(request)
    assert not parsed.success
    assert isinstance(parsed.error, CanonicalValidationError)
    assert "private-input-sentinel" not in str(parsed.error)
    if malformation == "depth":
        assert isinstance(parsed.error, RequestBoundsError)
        assert parsed.error.reason == "depth"
    for validate_request in (
        assert_canonical_response_request,
        CanonicalResponseRequestSchema.parse,
    ):
        with pytest.raises(CanonicalValidationError):
            validate_request(request)
    with pytest.raises(CanonicalValidationError):
        CanonicalResponseRequest.model_validate(untyped)


def test_sensitive_references_cannot_be_forged_serialized_rebound_or_used_after_disposal() -> None:
    first = create_invocation_secret_registry(lambda: "same-id")
    second = create_invocation_secret_registry(lambda: "same-id")
    reference = first.store("obvious-fixture-secret")
    other = second.store("another-fixture-secret")
    assert reference.handle == other.handle
    assert SensitiveReferenceSchema.parse(reference) is reference
    with pytest.raises(SensitiveValueError):
        second.resolve(reference)
    with pytest.raises(CanonicalValidationError):
        SensitiveReferenceSchema.parse(dict(reference))
    request = CanonicalResponseRequest(
        model="invented",
        input="hi",
        tools=[{"type": "mcp", "serverLabel": "fixture", "authorization": reference}],
    )
    assert request_dict(request)["tools"][0]["authorization"] is reference
    with pytest.raises(SensitiveValueError):
        canonical_json({"nested": reference})
    first.dispose()
    with pytest.raises(SensitiveValueError):
        first.resolve(reference)


def test_stream_accumulator_preserves_content_and_checks_target_types_and_lifecycle() -> None:
    start = event("response.created", 0, response=response(status="in_progress"))
    added = event("response.output_item.added", 1, outputIndex=0, item=message())
    delta = event(
        "response.output_text.delta",
        2,
        outputIndex=0,
        itemId="msg_fixture",
        contentIndex=0,
        delta="hello",
    )
    accumulator = CanonicalStreamAccumulator()
    for value in (start, added, delta):
        accumulator.apply(value)
    snapshot = accumulator.current()
    assert snapshot is not None
    assert output_text(snapshot) == "hello"
    accumulator.apply(
        event(
            "response.completed",
            3,
            response=response(
                output=[message({"type": "output_text", "text": "hello", "annotations": []})]
            ),
        )
    )
    assert output_text(accumulator.value()) == "hello"
    with pytest.raises(CanonicalValidationError, match="terminal"):
        accumulator.apply(delta)
    malformed = CanonicalStreamAccumulator()
    malformed.apply(start)
    malformed.apply(
        event(
            "response.output_item.added",
            1,
            outputIndex=0,
            item=message({"type": "refusal", "refusal": ""}),
        )
    )
    with pytest.raises(CanonicalValidationError, match="content type"):
        malformed.apply(delta)
    assert not CanonicalStreamEventSchema.safe_parse(
        {key: value for key, value in delta.items() if key != "delta"}
    ).success


def test_invocation_terminal_and_stream_metadata_cannot_mix_or_change_coordinates() -> None:
    terminal: dict[str, Any] = {
        "event": {
            "type": "invocation.completed",
            "sequenceNumber": 0,
            "result": {
                "invocation": {"id": "invocation_fixture"},
                "responses": [],
                "coordinates": [],
                "extensions": {"fixture": {"blocked": True}},
            },
        }
    }
    assert accumulate_model_invocation_stream([terminal]).responses == []
    with pytest.raises(CanonicalValidationError, match="invocation terminal"):
        accumulate_model_invocation_stream([terminal, terminal])


def test_usage_clamps_a_reasoning_count_above_its_output_and_discloses_it() -> None:
    inclusive = {
        "usage": {
            "inputTokens": "cache_inclusive",
            "outputTokens": "reasoning_inclusive",
            "streaming": "cumulative",
        }
    }
    reported = {"inputTokens": 15, "outputTokens": 16, "totalTokens": 31, "reasoningTokens": 18}
    assert normalize_provider_usage(reported, inclusive) == {
        "inputTokens": 15,
        "outputTokens": 16,
        "totalTokens": 31,
        "outputTokensDetails": {"reasoningTokens": 16, "answerTokens": 0},
        "extensions": {USAGE_DISCLOSURE_EXTENSION: {"reportedReasoningTokens": 18}},
    }
    # Billing counts stay strict: a total that disagrees still refuses the response.
    with pytest.raises(CanonicalValidationError):
        normalize_provider_usage({**reported, "totalTokens": 33}, inclusive)
    # With an answer count beside it, reasoning above the output is contradicted, not clamped.
    with pytest.raises(CanonicalValidationError):
        normalize_provider_usage({**reported, "answerTokens": 0}, inclusive)
    # The extensions field keeps its presence and shape: a malformed one is still refused.
    malformed_values: list[object] = [None, []]
    for malformed in malformed_values:
        with pytest.raises(CanonicalValidationError):
            normalize_provider_usage({**reported, "extensions": malformed}, inclusive)
        with pytest.raises(CanonicalValidationError):
            normalize_provider_usage(
                {**reported, "reasoningTokens": 2, "extensions": malformed}, inclusive
            )
    stream = ProviderUsageAccumulator(inclusive)
    clamped = stream.apply({**reported, "reasoningTokens": 17})
    assert clamped["outputTokensDetails"]["reasoningTokens"] == 16
