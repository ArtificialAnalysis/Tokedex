"""Reasoning a Chat caller sends back, on the provider that made it and on any other.

The router's `reasoning_details` hold the state of one provider and model. Anything else gets the
visible text as an echo, and each target then sends, notes or refuses an echo by its own rule.
"""

from __future__ import annotations

import copy
from typing import Any

import pytest

from tokedex.core.ir import FidelityError
from tokedex.engine.fidelity import gate_carried_reasoning, prepare_chat_history

Json = dict[str, Any]

CHAT_INGRESS = "tokedex.chat-public"
ORIGIN = "tokedex.reasoning-origin"
MADE_BY: Json = {"providerId": "fixture", "upstreamModelId": "model"}
STATES: list[tuple[str, str, Json]] = [
    (
        "anthropic.messages.conversation",
        "reasoning.signed-state",
        {"type": "anthropic.thinking", "signature": "signed"},
    ),
    (
        "openai.responses.conversation",
        "continuation.provider-state",
        {"type": "openai.reasoning", "itemId": "rs_1", "encryptedContent": "sealed"},
    ),
    (
        "bedrock.converse.conversation",
        "reasoning.redacted-state",
        {"type": "bedrock.redacted_reasoning", "data": "c2VhbGVk"},
    ),
]


def _request(domain: str, state: Json) -> Json:
    origin = {"provider": "fixture", "continuationDomain": domain, "model": "model"}
    return {
        "input": [
            {"type": "message", "role": "user", "content": "Hi"},
            {
                "type": "reasoning",
                "id": "rs_1",
                "content": [{"type": "reasoning_text", "text": "why"}],
                "summary": [],
                "providerState": [state],
                "extensions": {ORIGIN: origin},
            },
        ]
    }


@pytest.mark.parametrize(("domain", "capability", "state"), STATES)
def test_the_provider_that_made_the_state_gets_it_back(
    domain: str, capability: str, state: Json
) -> None:
    request = _request(domain, state)
    item = {key: value for key, value in request["input"][1].items() if key != "extensions"}
    gate_carried_reasoning(request, {"continuationDomainId": domain}, {capability}, [MADE_BY])
    assert request["input"][1] == item
    assert "extensions" not in request


@pytest.mark.parametrize(("domain", "capability", "state"), STATES)
@pytest.mark.parametrize(
    "change",
    [
        {"capabilities": set[str]()},
        {"domain": "openai.chat-completions.conversation"},
        {"members": [{**MADE_BY, "upstreamModelId": "other"}]},
        {"members": [MADE_BY, {**MADE_BY, "providerId": "other"}]},
        {"members": list[Json]()},
    ],
    ids=["not-admitted", "other-api", "other-model", "other-member", "no-member"],
)
def test_any_other_target_gets_the_visible_text_as_an_echo(
    domain: str, capability: str, state: Json, change: Json
) -> None:
    request = _request(domain, state)
    gate_carried_reasoning(
        request,
        {"continuationDomainId": change.get("domain", domain)},
        change.get("capabilities", {capability}),
        change.get("members", [MADE_BY]),
    )
    assert request["input"][1] == {
        "type": "reasoning",
        "content": [{"type": "reasoning_text", "text": "why"}],
        "summary": [],
        "extensions": {CHAT_INGRESS: {"reasoningContentEcho": True}},
    }
    assert request["extensions"] == {
        CHAT_INGRESS: {"unsignedReasoningEcho": True, "replayable": True}
    }


CHAT_WIRE: Json = {
    "providerDialectId": "openai.chat-completions",
    "continuationDomainId": "openai.chat-completions.conversation",
}
CHAT_GROUP: Json = {
    "clientDialectId": "openai.chat-completions",
    "operations": [CHAT_WIRE],
    "projectionContract": {},
}


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_a_chat_host_is_left_to_judge_an_echo_itself(policy: Any) -> None:
    domain, _, state = STATES[0]
    request = _request(domain, state)
    gate_carried_reasoning(request, CHAT_WIRE, set(), [MADE_BY])
    items = copy.deepcopy(request["input"])
    assert prepare_chat_history(request, CHAT_GROUP, CHAT_WIRE, policy) is False
    assert request["input"] == items
    assert not request.get("extensions")


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    "ingress",
    [
        {"unrepresentableAssistantFields": True},
        {"unrepresentableAssistantFields": True, "unsignedReasoningEcho": True, "replayable": True},
    ],
    ids=["state", "state-beside-an-echo"],
)
def test_a_chat_host_is_never_sent_an_answer_short_of_its_state(policy: Any, ingress: Json) -> None:
    request: Json = {
        "input": [{"type": "message", "role": "user", "content": "Hi"}],
        "extensions": {CHAT_INGRESS: ingress},
    }
    with pytest.raises(FidelityError):
        prepare_chat_history(request, CHAT_GROUP, CHAT_WIRE, policy)
