from __future__ import annotations

from typing import Any

import pytest

from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    FidelityDecision,
    FidelityPolicy,
)
from tokedex.engine.response_projection import ResponseProjection


@pytest.mark.parametrize("ciphertext", ["", "fixture-ciphertext"])
def test_buffered_projection_preserves_visible_reasoning_and_native_state(ciphertext: str) -> None:
    admitted = FidelityDecision(policy="strict")
    projection = ResponseProjection(admitted, {"encrypted-reasoning"})
    native = CanonicalResponse.model_validate(
        {
            "id": "fixture-response",
            "object": "response",
            "status": "completed",
            "provider": "fixture",
            "model": "fixture",
            "createdAt": 1,
            "output": [
                {
                    "id": "fixture-item",
                    "assistantMessageId": "fixture-turn",
                    "type": "reasoning",
                    "encryptedContent": ciphertext,
                    "content": [],
                    "summary": [{"type": "summary_text", "text": "Visible summary."}],
                }
            ],
        }
    )
    view = projection.response(native)
    assert view.output == [{k: v for k, v in native.output[0].items() if k != "encryptedContent"}]
    assert native.output[0].get("encryptedContent") == ciphertext
    assert admitted.fidelity == "native"
    assert admitted.degradations == []
    if ciphertext:
        assert projection.report is not None
        assert projection.report.policy == "strict"
        assert projection.report.fidelity == "lossy_transform"
        assert [d.code for d in projection.report.degradations] == [
            "provider.degradation.response.encrypted_reasoning_omitted",
        ]
    else:
        assert projection.report is None


def test_chat_signature_merges_with_echo_without_changing_admission() -> None:
    admitted = FidelityDecision(policy="strict")
    projection = ResponseProjection(
        admitted, {"anthropic-thinking-signature"}, chat_echo_omitted=True
    )
    native = CanonicalResponse.model_validate(
        {
            "id": "fixture-response",
            "object": "response",
            "status": "completed",
            "provider": "fixture",
            "model": "fixture",
            "createdAt": 1,
            "output": [
                {
                    "id": "fixture-item",
                    "assistantMessageId": "fixture-turn",
                    "type": "reasoning",
                    "providerState": [
                        {"type": "anthropic.thinking", "signature": "fixture-signature"}
                    ],
                    "content": [{"type": "reasoning_text", "text": "Visible thought."}],
                    "summary": [],
                }
            ],
        }
    )
    signature = CanonicalStreamEvent.model_validate(
        {
            "type": "response.provider_replay_state.added",
            "sequenceNumber": 1,
            "responseId": native.id,
            "outputIndex": 0,
            "itemId": "fixture-item",
            "state": {"type": "anthropic.thinking", "signature": "fixture-signature"},
        }
    )
    assert projection.event(signature) is None
    public = projection.response(native)
    assert public.output[0] == {k: v for k, v in native.output[0].items() if k != "providerState"}
    report = projection.report
    assert report is not None
    assert [(loss.code, loss.path) for loss in report.degradations] == [
        ("provider.degradation.chat.reasoning_echo_omitted", "$.messages"),
        ("provider.degradation.anthropic.thinking_signature_omitted", "$.reasoning"),
    ]
    assert admitted.fidelity == "native" and admitted.degradations == []


def _redacted_response() -> CanonicalResponse:
    return CanonicalResponse.model_validate(
        {
            "id": "fixture-response",
            "object": "response",
            "status": "completed",
            "provider": "fixture",
            "model": "fixture",
            "createdAt": 1,
            "output": [
                {
                    "id": "fixture-item",
                    "assistantMessageId": "fixture-turn",
                    "type": "reasoning",
                    "content": [],
                    "summary": [],
                    "providerState": [
                        {"type": "anthropic.redacted_thinking", "data": "synthetic-redacted"}
                    ],
                }
            ],
        }
    )


def test_redacted_thinking_omission_is_best_effort_only_and_reported() -> None:
    native = _redacted_response()
    lenient = ResponseProjection(
        FidelityDecision(policy="best_effort"), {"anthropic-redacted-thinking"}
    )
    view = lenient.response(native)
    assert view.output == [{k: v for k, v in native.output[0].items() if k != "providerState"}]
    reasoning = native.output[0]
    assert reasoning["type"] == "reasoning"
    assert reasoning.get("providerState") == [
        {"type": "anthropic.redacted_thinking", "data": "synthetic-redacted"}
    ]
    assert lenient.report is not None
    assert [(d.code, d.path) for d in lenient.report.degradations] == [
        ("provider.degradation.anthropic.redacted_thinking_omitted", "$.reasoning"),
    ]
    # Strict keeps the state so the Chat encoder refuses it; the signature omission grants nothing.
    cases: tuple[tuple[FidelityPolicy, set[str]], ...] = (
        ("strict", {"anthropic-redacted-thinking"}),
        ("best_effort", {"anthropic-thinking-signature"}),
    )
    for policy, omissions in cases:
        projection = ResponseProjection(FidelityDecision(policy=policy), omissions)
        assert projection.response(native).output == native.output
        assert projection.report is None
    event = CanonicalStreamEvent.model_validate(
        {
            "type": "response.provider_replay_state.added",
            "sequenceNumber": 1,
            "responseId": "fixture-response",
            "itemId": "fixture-item",
            "outputIndex": 0,
            "state": {"type": "anthropic.redacted_thinking", "data": "synthetic-redacted"},
        }
    )
    streamed = ResponseProjection(
        FidelityDecision(policy="best_effort"), {"anthropic-redacted-thinking"}
    )
    assert streamed.event(event) is None
    assert streamed.report is not None
    strict = ResponseProjection(FidelityDecision(policy="strict"), {"anthropic-redacted-thinking"})
    assert strict.event(event) is event


def _reply(*items: dict[str, Any]) -> CanonicalResponse:
    return CanonicalResponse.model_validate(
        {
            "id": "fixture-response",
            "object": "response",
            "status": "completed",
            "provider": "fixture",
            "model": "fixture",
            "createdAt": 1,
            "output": [{"assistantMessageId": "fixture-turn", **item} for item in items],
        }
    )


def _text(identity: str) -> dict[str, Any]:
    return {
        "id": identity,
        "type": "message",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": identity, "annotations": []}],
    }


def _thought(identity: str, **state: Any) -> dict[str, Any]:
    content = [{"type": "reasoning_text", "text": identity}]
    return {"id": identity, "type": "reasoning", "content": content, "summary": [], **state}


def _call(identity: str) -> dict[str, Any]:
    return {
        "id": identity,
        "type": "function_call",
        "callId": identity,
        "callIdSource": "provider",
        "name": "lookup",
        "arguments": "{}",
    }


def _ids(response: CanonicalResponse) -> list[str]:
    return [str(item.get("id")) for item in response.output]


_ORDER = "provider.degradation.chat.block_order_changed"
_SIGNATURE = "provider.degradation.anthropic.thinking_signature_omitted"
_SIGNED = {"providerState": [{"type": "anthropic.thinking", "signature": "synthetic-signature"}]}


@pytest.mark.parametrize(
    ("items", "expected", "codes"),
    [
        ([_call("call"), _text("text")], ["text", "call"], [_ORDER]),
        ([_text("a"), _call("call"), _text("b")], ["a", "b", "call"], [_ORDER]),
        (
            [_thought("t"), _call("one"), _thought("u"), _call("two")],
            ["t", "u", "one", "two"],
            [_ORDER],
        ),
        (
            [_text("text"), _thought("late", **_SIGNED), _call("call")],
            ["late", "text", "call"],
            [_SIGNATURE, _ORDER],
        ),
    ],
)
def test_block_order_changes_only_for_a_buffered_best_effort_reply(
    items: list[dict[str, Any]], expected: list[str], codes: list[str]
) -> None:
    omissions = {"chat-block-order", "anthropic-thinking-signature"}
    native = _reply(*items)
    original = _ids(native)
    lenient = ResponseProjection(FidelityDecision(policy="best_effort"), omissions)
    assert _ids(lenient.response(native)) == expected
    assert _ids(native) == original
    assert lenient.report is not None
    assert [loss.code for loss in lenient.report.degradations] == codes
    strict = ResponseProjection(FidelityDecision(policy="strict"), omissions)
    assert _ids(strict.response(native)) == original
    streamed = ResponseProjection(FidelityDecision(policy="best_effort"), omissions)
    event = CanonicalStreamEvent.model_validate(
        {
            "type": "response.completed",
            "sequenceNumber": 1,
            "responseId": native.id,
            "response": native.model_dump(by_alias=True, exclude_unset=True),
        }
    )
    view = streamed.event(event)
    assert view is not None and view.response is not None
    assert _ids(view.response) == original


@pytest.mark.parametrize(
    "items",
    [
        [_thought("t"), _text("a"), _text("b"), _call("c")],
        [_text("text"), _thought("late", encryptedContent="synthetic-ciphertext")],
        [
            _text("text"),
            _thought(
                "late",
                providerState=[{"type": "minimax.thinking", "signature": "synthetic-signature"}],
            ),
        ],
    ],
)
def test_block_order_leaves_ordered_replies_and_state_in_place(items: list[dict[str, Any]]) -> None:
    native = _reply(*items)
    projection = ResponseProjection(FidelityDecision(policy="best_effort"), {"chat-block-order"})
    assert _ids(projection.response(native)) == _ids(native)
    assert projection.report is None
