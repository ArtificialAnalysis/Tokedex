"""Reviewed operational forwarding remains a closed exception to replay protection."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import httpx2
import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.core import Route, create_router, respond
from tokedex.core.ir import (
    FidelityError,
    FidelityIssue,
    apply_provider_degradations,
    assert_supported,
    output_text,
    validate_provider_degradations,
    validate_provider_profile,
)
from tokedex.providers.anthropic import anthropic

Json = dict[str, Any]


def forwarding_rule() -> Json:
    return {
        "code": "provider.degradation.tools.parallel_false_unhonoured",
        "when": {"all": ["fixture.control"]},
        "path": "$.parallelToolCalls",
        "semantic": "operational",
        "action": "forward_unhonoured",
        "feature": "disabled parallel tool use",
        "source": "fixture control binding",
        "reason": "The wire accepts this control but the selected model does not honor it.",
    }


def test_installed_profiles_keep_strict_refusal_and_disclose_only_reviewed_forwarding() -> None:
    profiles = load_provider_facts()["protocolProfiles"]
    forwarded: list[tuple[Json, Json]] = []
    for profile in profiles.values():
        validate_provider_profile(profile)
        forwarded.extend(
            (profile, rule)
            for rule in profile.get("degradations", [])
            if rule["action"] == "forward_unhonoured"
        )
    assert forwarded, "the installed native profiles exercise operational forwarding"
    for original, rule in forwarded:
        profile = {**original, "degradations": [rule]}
        features = set(rule["when"].get("all", [])) | set(rule["when"].get("any", []))
        issue = FidelityIssue(
            code=rule["code"], path=rule["path"], feature=rule["feature"], fidelity="unsupported"
        )
        with pytest.raises(FidelityError):
            assert_supported(apply_provider_degradations(profile, features, [issue], "strict"))
        report = apply_provider_degradations(profile, features, [issue], "best_effort")
        assert_supported(report)
        assert report["fidelity"] == "lossy_transform"
        assert len(report["degradations"]) == 1
        assert report["degradations"][0].action == "forward_unhonoured"
        assert report["degradations"][0].path == rule["path"]
        assert report["degradations"][0].provider_profile_id == original["id"]


@pytest.mark.parametrize(
    "mutation",
    [
        {"code": "provider.degradation.fixture.unreviewed"},
        {"code": "provider.degradation.fixture.unreviewed", "path": None},
        {"path": "$.stop"},
        {"path": "$.input[0].providerState"},
        {"semantic": "advisory"},
        {"relatedPaths": []},
        {"relatedPaths": None},
        {"relatedPaths": ["$.metadata"]},
        {"action": "drop"},
        {"feature": ""},
    ],
)
def test_forwarding_cannot_approve_foreign_controls_or_extra_paths(mutation: Json) -> None:
    rule = {**forwarding_rule(), **mutation}
    with pytest.raises(TypeError):
        validate_provider_degradations({"id": "fixture-profile", "degradations": [rule]})


@pytest.mark.parametrize(
    "code",
    [
        "provider.degradation.tools.named_choice_unhonoured",
        "provider.degradation.tools.required_choice_unhonoured",
    ],
)
def test_a_forced_tool_choice_is_never_forwarded_unhonoured(code: str) -> None:
    rule = {**forwarding_rule(), "code": code, "path": "$.toolChoice"}
    with pytest.raises(TypeError):
        validate_provider_degradations({"id": "fixture-profile", "degradations": [rule]})


def test_ordinary_losses_still_reject_mandatory_replay_and_duplicate_codes() -> None:
    for action in ["omit", "approximate", "provider_default", "serialize"]:
        rule = {**forwarding_rule(), "action": action, "path": "$.input[0].providerState"}
        with pytest.raises(TypeError, match="mandatory"):
            validate_provider_degradations({"id": "fixture-profile", "degradations": [rule]})
    rule = forwarding_rule()
    with pytest.raises(TypeError, match="unique"):
        validate_provider_degradations(
            {"id": "fixture-profile", "degradations": [rule, deepcopy(rule)]}
        )


async def test_public_anthropic_factory_executes_after_reviewed_profile_admission() -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            json={
                "id": "fixture-native",
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(api_key="fixture-key", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        result = await respond(
            router,
            {"model": "fixture-public", "input": "question", "maxOutputTokens": 128},
        )
    assert output_text(result.responses[0]) == "ready"
    assert len(sent) == 1
    assert sent[0].url.path == "/v1/messages"
