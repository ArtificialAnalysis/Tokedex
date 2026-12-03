"""The no-replay-state marker on the public Responses wire.

The TypeScript reference is ``codecs/src/responses/public-canonical.test.ts`` ("the
no-replay-state marker"). A router-issued reasoning item with no replay state of its own
(a Gemini thought, a Cohere thinking block) carries this exact, empty marker to a client
that asked for encrypted reasoning, so a stateless client can pass the item back; the
marker is dropped on the way in and never reaches a provider.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import canonical, cohere
from tokedex.codecs.public import responses_public_item, responses_request
from tokedex.core.ir import FidelityError

Json = dict[str, Any]

google_encoder = canonical._google_request  # pyright: ignore[reportPrivateUsage]

MARKER = "tokedex.no-replay-state.v1:"
ROUTER_ID = "rs_tokedex_" + "a" * 32
THOUGHT = "Plan: answer briefly."


def _thought(item_id: str = ROUTER_ID, **extra: Any) -> Json:
    return {
        "type": "reasoning",
        "id": item_id,
        "idSource": "router",
        "assistantMessageId": "msg_fixture",
        "status": "completed",
        "content": [{"type": "reasoning_text", "text": THOUGHT}],
        "summary": [],
        **extra,
    }


def _replayed(item: Json) -> tuple[Json, Json]:
    request = responses_request(
        {
            "model": "fixture",
            "store": False,
            "include": ["reasoning.encrypted_content"],
            "input": [
                {"role": "user", "content": "hi"},
                item,
                {"role": "user", "content": "again"},
            ],
        }
    )
    return request, next(entry for entry in request["input"] if entry["type"] == "reasoning")


def test_a_stateless_router_thought_is_marked_only_when_encrypted_reasoning_was_asked() -> None:
    asked = responses_public_item(_thought(), encrypted_reasoning_requested=True)
    assert asked["encrypted_content"] == MARKER
    assert asked["content"] == [{"type": "reasoning_text", "text": THOUGHT}]
    assert "encrypted_content" not in responses_public_item(_thought())
    provider_id = responses_public_item(_thought("rs_provider"), encrypted_reasoning_requested=True)
    assert "encrypted_content" not in provider_id


def test_real_replay_state_is_never_replaced_by_the_marker() -> None:
    signed = _thought(providerState=[{"type": "anthropic.thinking", "signature": "sig"}])
    item = responses_public_item(signed, encrypted_reasoning_requested=True)
    assert item["encrypted_content"] == "tokedex.anthropic-thinking.v1:sig"


def test_the_marker_is_dropped_on_the_way_back() -> None:
    _, replayed = _replayed(responses_public_item(_thought(), encrypted_reasoning_requested=True))
    assert "encryptedContent" not in replayed
    assert "providerState" not in replayed
    assert replayed["content"] == [{"type": "reasoning_text", "text": THOUGHT}]


@pytest.mark.parametrize(
    ("item_id", "carried", "message"),
    [
        (ROUTER_ID, MARKER + "payload", "malformed no-replay-state marker"),
        (ROUTER_ID, "tokedex.no-replay-state.v2:", "malformed no-replay-state marker"),
        ("rs_provider", MARKER, "the router did not issue"),
    ],
)
def test_a_malformed_or_foreign_marker_is_refused(item_id: str, carried: str, message: str) -> None:
    item: Json = {"type": "reasoning", "id": item_id, "summary": [], "encrypted_content": carried}
    with pytest.raises(ValueError, match=message):
        _replayed(item)


def test_a_gemini_thought_replays_without_the_marker() -> None:
    request, _ = _replayed(responses_public_item(_thought(), encrypted_reasoning_requested=True))
    deployment = {"upstreamModelId": "fixture-gemini", "providerId": "google"}
    try:
        body = google_encoder(request, deployment, load_provider_facts(), "best_effort")
    except FidelityError as error:  # pragma: no cover - the failure message names the issue
        raise AssertionError(error.issues) from error
    sent = json.dumps(body)
    assert "no-replay-state" not in sent
    assert THOUGHT in sent


def test_a_cohere_thought_replays_without_the_marker() -> None:
    decoded = cohere.decode_response(
        {
            "id": "r",
            "finish_reason": "COMPLETE",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": THOUGHT},
                    {"type": "text", "text": "Hello."},
                ],
            },
        },
        "cohere",
        "fixture-reasoner",
    )
    output = decoded.model_dump(by_alias=True, exclude_unset=True)["output"]
    reasoning = next(item for item in output if item["type"] == "reasoning")
    item = responses_public_item(reasoning, encrypted_reasoning_requested=True)
    assert item["encrypted_content"] == MARKER
    request, _ = _replayed(item)
    sent = json.dumps(cohere.encode({**request, "model": "fixture-reasoner"}, stream=False))
    assert "no-replay-state" not in sent
    assert THOUGHT in sent


@pytest.mark.parametrize("item_id", ["rs_provider_fixture", ROUTER_ID])
@pytest.mark.parametrize("carried", [MARKER, "tokedex.bedrock-reasoning.v1:provider-bytes"])
def test_provider_bytes_that_look_like_a_router_envelope_round_trip_exactly(
    item_id: str, carried: str
) -> None:
    owned = {
        "type": "reasoning",
        "id": item_id,
        "idSource": "provider",
        "assistantMessageId": "msg_fixture",
        "status": "completed",
        "content": [],
        "summary": [],
        "encryptedContent": carried,
        "providerState": [
            {"type": "openai.reasoning", "itemId": item_id, "encryptedContent": carried}
        ],
    }
    item = responses_public_item(owned, encrypted_reasoning_requested=True)
    assert item["encrypted_content"] == (
        "tokedex.opaque-encrypted-content.v1:" + json.dumps(carried, separators=(",", ":"))
    )
    _, replayed = _replayed(item)
    assert replayed["id"] == item_id
    assert replayed["encryptedContent"] == carried
    assert replayed["providerState"] == [
        {"type": "openai.reasoning", "itemId": item_id, "encryptedContent": carried}
    ]


def test_a_malformed_opaque_escape_is_refused() -> None:
    for carried in [
        "tokedex.opaque-encrypted-content.v1:",
        'tokedex.opaque-encrypted-content.v1:""',
    ]:
        item: Json = {
            "type": "reasoning",
            "id": "rs_provider",
            "summary": [],
            "encrypted_content": carried,
        }
        with pytest.raises(ValueError, match="invalid opaque encrypted content envelope"):
            _replayed(item)
