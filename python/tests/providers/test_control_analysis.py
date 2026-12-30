"""Provider-control diagnoses retain their order and policy boundaries."""

from typing import Any

import pytest

from tokedex.codecs.canonical import CHAT, MESSAGES, RESPONSES
from tokedex.core.ir import CanonicalResponseRequest, FidelityPolicy
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    ("dialect", "provider", "controls", "paths"),
    [
        pytest.param(
            CHAT,
            "fixture-compatible",
            {
                "background": True,
                "providerOptions": {
                    "openai": {
                        "moderation": {},
                        "prediction": {"type": "content", "content": "fixture"},
                        "safetyIdentifier": "fixture",
                    }
                },
                "reasoning": {
                    "budgetTokens": 10,
                    "summary": "concise",
                    "context": "all_turns",
                    "includeThoughts": True,
                    "mode": "enabled",
                },
                "streamOptions": {"includeUsage": False, "includeObfuscation": True},
            },
            [
                "$.background",
                "$.reasoning.budgetTokens",
                "$.reasoning.summary",
                "$.reasoning.context",
                "$.reasoning.includeThoughts",
                "$.reasoning.mode",
                "$.streamOptions.includeObfuscation",
                "$.streamOptions.includeUsage",
                "$.providerOptions.openai",
            ],
            id="chat-provider-and-stream-controls",
        ),
        pytest.param(
            RESPONSES,
            "openai",
            {
                "providerOptions": {
                    "openai": {"prediction": {"type": "content", "content": "fixture"}},
                    "anthropic": {"container": "fixture"},
                    "google": {"cachedContent": "fixture"},
                    "other": {"fixture": {"value": True}},
                }
            },
            [
                "$.providerOptions.openai.prediction",
                "$.providerOptions.anthropic",
                "$.providerOptions.google",
                "$.providerOptions.other",
            ],
            id="responses-foreign-provider-controls",
        ),
        pytest.param(
            MESSAGES,
            "anthropic",
            {
                "maxOutputTokens": 100,
                "reasoning": {
                    "summary": "concise",
                    "context": "all_turns",
                    "includeThoughts": True,
                },
                "include": ["message.output_text.logprobs"],
                "streamOptions": {"includeObfuscation": True},
            },
            [
                "$.include",
                "$.reasoning.summary",
                "$.reasoning.context",
                "$.reasoning.includeThoughts",
                "$.streamOptions.includeObfuscation",
            ],
            id="messages-reasoning-include-and-stream-controls",
        ),
    ],
)
def test_unsupported_controls_keep_diagnosis_order_under_both_policies(
    policy: FidelityPolicy, dialect: str, provider: str, controls: Json, paths: list[str]
) -> None:
    analysis = RequestAnalysis(name=provider, dialect=dialect)
    request = CanonicalResponseRequest.model_validate(
        {"model": "invented", "input": "hello", **controls}
    )
    report = analysis.analyze_request(request, policy)
    assert report["decision"] is None
    assert [issue["path"] for issue in report["issues"]] == paths
    assert all(issue["fidelity"] == "unsupported" for issue in report["issues"])


@pytest.mark.parametrize("unsupported_control", [False, True])
def test_reviewed_loss_can_degrade_without_weakening_unsupported_controls(
    unsupported_control: bool,
) -> None:
    analysis = RequestAnalysis(name="fixture-compatible", dialect=CHAT)
    request = CanonicalResponseRequest.model_validate(
        {
            "model": "invented",
            "input": "hello",
            "promptCache": {"key": "fixture"},
            **({"reasoning": {"summary": "concise"}} if unsupported_control else {}),
        }
    )
    strict = analysis.analyze_request(request, "strict")
    expected = ["$.reasoning.summary"] if unsupported_control else []
    assert strict["decision"] is None
    assert [issue["path"] for issue in strict["issues"]] == ["$.promptCache", *expected]
    loss_code = "provider.degradation.openai.prompt_cache_hint_omitted"
    assert strict["issues"][0]["code"] == loss_code

    relaxed = analysis.analyze_request(request, "best_effort")
    assert [issue["path"] for issue in relaxed["issues"]] == expected
    if unsupported_control:
        assert relaxed["decision"] is None
        assert relaxed["issues"][0]["fidelity"] == "unsupported"
    else:
        decision = relaxed["decision"]
        assert decision["policy"] == "best_effort"
        assert decision["fidelity"] == "lossy_transform"
        assert [loss["code"] for loss in decision["degradations"]] == [loss_code]
