"""A Chat reasoning echo on a target that takes unsigned reasoning back."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.core.ir import FidelityError
from tokedex.engine.fidelity import prepare_chat_history

Json = dict[str, Any]

ECHO_ITEM: Json = {
    "type": "reasoning",
    "content": [{"type": "reasoning_text", "text": "I will read page 1."}],
    "summary": [],
    "extensions": {"tokedex.chat-public": {"reasoningContentEcho": True}},
}


def _group(omissions: list[str]) -> Json:
    return {
        "clientDialectId": "openai.chat-completions",
        "operations": [
            {
                "providerDialectId": "openai.responses",
                "continuationDomainId": "xai.responses.conversation",
            }
        ],
        "projectionContract": {"requestInputOmissions": omissions},
    }


def _prepare(request: Json, omissions: list[str]) -> bool:
    group = _group(omissions)
    return prepare_chat_history(request, group, group["operations"][0], "strict")


def _request(ingress: Json, *, item: bool) -> Json:
    user = {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Hi."}]}
    echo = {**ECHO_ITEM, "extensions": {**ECHO_ITEM["extensions"]}}
    return {
        "input": [user, echo] if item else [user],
        "extensions": {"tokedex.chat-public": ingress},
    }


def test_an_echo_that_cannot_be_replayed_is_omitted_where_the_contract_reviews_it() -> None:
    # Copilot echoes reasoning_text, which the decoder does not carry as a reasoning item.
    request = _request({"unsignedReasoningEcho": True}, item=False)
    assert _prepare(request, ["chat.unsigned-reasoning-echo"]) is True
    assert all(item["type"] != "reasoning" for item in request["input"])


def test_a_reasoning_content_echo_is_still_replayed() -> None:
    request = _request({"unsignedReasoningEcho": True, "replayable": True}, item=True)
    assert _prepare(request, ["chat.unsigned-reasoning-echo"]) is False
    assert [item["type"] for item in request["input"]] == ["message", "reasoning"]
    assert "extensions" not in request["input"][1]


def test_an_echo_that_cannot_be_replayed_stays_refused_without_the_reviewed_omission() -> None:
    with pytest.raises(FidelityError):
        _prepare(_request({"unsignedReasoningEcho": True}, item=False), [])
