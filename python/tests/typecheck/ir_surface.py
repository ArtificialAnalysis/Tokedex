"""Static authoring, narrowing and rejection contracts for canonical dictionaries."""

# pyright: reportUnnecessaryTypeIgnoreComment=true

from typing import assert_type

from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalResponseRequest,
    ContinuationLookupReference,
    InputItem,
    OutputItem,
    ProviderContinuationLease,
    ProviderContinuationTarget,
    ProviderReplayState,
    ResponseCoordinate,
)


def check_input_authoring() -> CanonicalResponseRequest:
    message: InputItem = {
        "type": "message",
        "role": "user",
        "content": [{"type": "input_text", "text": "Hello"}],
    }
    tool_result: InputItem = {
        "type": "function_call_output",
        "callId": "call_fixture",
        "output": "ready",
    }
    return CanonicalResponseRequest(model="fixture", input=[message, tool_result])


def check_output_narrowing(response: CanonicalResponse, item: OutputItem) -> None:
    if item["type"] == "function_call":
        assert_type(item["name"], str)
        assert_type(item["arguments"], str)
        assert_type(item["callId"], str)
    for output in response.output:
        if output["type"] == "message" and isinstance(output["content"], list):
            for part in output["content"]:
                if part["type"] == "output_text":
                    assert_type(part["text"], str)
                elif part["type"] == "refusal":
                    assert_type(part["refusal"], str)


def check_replay_narrowing(state: ProviderReplayState) -> None:
    if state["type"] == "google.thought_signature":
        assert_type(state["signature"], str)
    elif state["type"] == "openai.audio":
        assert_type(state["audioId"], str)


def check_continuation_authoring(target: ProviderContinuationTarget) -> ProviderContinuationLease:
    reference: ContinuationLookupReference = {
        "key": {"type": "tool_call", "callId": "call_fixture"},
        "path": "$.input[1]",
    }
    return {
        "schemaVersion": 1,
        "leaseId": "lease_fixture",
        "ownerKey": "owner_fixture",
        "publicModelGroup": "fixture",
        "target": target,
        "reason": "client_tool_calls",
        "keys": [reference["key"]],
        "createdAt": 0,
        "expiresAt": 1,
    }


# These suppressions must stay necessary: loosening a closed shape to Any makes
# Pyright fail this file instead of silently losing authoring diagnostics.
invalid_input: InputItem = {"type": "message", "role": "user", "content": 42}  # pyright: ignore[reportAssignmentType]
invalid_output: OutputItem = {"type": "function_call", "name": "missing-identities"}  # pyright: ignore[reportAssignmentType]
invalid_state: ProviderReplayState = {
    "type": "google.thought_signature",
    "signature": 42,
    "encoding": "base64",
}  # pyright: ignore[reportAssignmentType]
invalid_coordinate: ResponseCoordinate = {"responseIndex": 0, "inputIndex": 0, "candidate_index": 0}  # pyright: ignore[reportAssignmentType]
