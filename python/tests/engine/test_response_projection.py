from __future__ import annotations

import pytest

from tokedex.core.ir import CanonicalResponse, CanonicalStreamEvent, FidelityDecision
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
