"""Bedrock's reasoning replay states on the public Responses wire, and refused elsewhere.

The TypeScript reference is ``codecs/src/bedrock-reasoning-state.test.ts``. Converse Groups
serve Responses clients only, so the Responses envelopes carry Bedrock's states to the
client and back; the OpenAI Responses and Gemini encoders refuse them.
"""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import canonical
from tokedex.codecs.public import responses_public_item, responses_request
from tokedex.core.ir import FidelityError

Json = dict[str, Any]

# The provider encoders, reached directly: no compiled deployment serves these states there.
responses_encoder = canonical._responses_request  # pyright: ignore[reportPrivateUsage]
google_encoder = canonical._google_request  # pyright: ignore[reportPrivateUsage]

SIGNED: Json = {"type": "bedrock.reasoning", "signature": "c2lnLWZpeHR1cmU="}
REDACTED: Json = {"type": "bedrock.redacted_reasoning", "data": "cmVkYWN0ZWQ="}


def _reasoning(state: Json) -> Json:
    return {
        "type": "reasoning",
        "id": "rs_tokedex_" + "0" * 32,
        "idSource": "router",
        "assistantMessageId": "msg_fixture",
        "status": "completed",
        "content": [{"type": "reasoning_text", "text": "Think."}] if state is SIGNED else [],
        "summary": [],
        "providerState": [state],
    }


@pytest.mark.parametrize(
    ("state", "wire"),
    [
        (SIGNED, "tokedex.bedrock-reasoning.v1:c2lnLWZpeHR1cmU="),
        (REDACTED, "tokedex.bedrock-redacted-reasoning.v1:cmVkYWN0ZWQ="),
    ],
)
def test_a_bedrock_state_round_trips_through_its_responses_envelope(state: Json, wire: str) -> None:
    item = responses_public_item(_reasoning(state))
    assert item["encrypted_content"] == wire
    request = responses_request(
        {"model": "fixture", "input": [{"role": "user", "content": "hi"}, item]}
    )
    replayed = next(entry for entry in request["input"] if entry["type"] == "reasoning")
    assert replayed["providerState"] == [state]
    assert "encryptedContent" not in replayed


@pytest.mark.parametrize(
    "envelope", ["tokedex.bedrock-reasoning.v1:", "tokedex.bedrock-redacted-reasoning.v1:"]
)
def test_an_empty_bedrock_envelope_is_refused(envelope: str) -> None:
    item: Json = {
        "type": "reasoning",
        "id": "rs_fixture",
        "summary": [],
        "encrypted_content": envelope,
    }
    with pytest.raises(ValueError, match="empty"):
        responses_request({"model": "fixture", "input": [{"role": "user", "content": "hi"}, item]})


def _history(state: Json) -> Json:
    return {
        "model": "fixture",
        "input": [
            {"type": "message", "role": "user", "content": "hi"},
            _reasoning(state),
            {"type": "message", "role": "user", "content": "again"},
        ],
    }


@pytest.mark.parametrize("state", [SIGNED, REDACTED])
def test_openai_responses_refuses_a_bedrock_state(state: Json) -> None:
    with pytest.raises(FidelityError) as raised:
        responses_encoder(_history(state), "openai", load_provider_facts(), "strict", None, None)
    assert [(issue.code, issue.path) for issue in raised.value.issues] == [
        ("provider.fidelity.openai.foreign_reasoning_state", "$.input[1].providerState")
    ]


@pytest.mark.parametrize("state", [SIGNED, REDACTED])
def test_gemini_refuses_a_bedrock_state(state: Json) -> None:
    deployment = {"upstreamModelId": "fixture-gemini", "providerId": "google"}
    with pytest.raises(FidelityError) as raised:
        google_encoder(_history(state), deployment, load_provider_facts(), "strict")
    assert [(issue.code, issue.path) for issue in raised.value.issues] == [
        ("provider.fidelity.google.foreign_reasoning_replay", "$.input[1].providerState")
    ]
