"""codecs.anthropic.metadata — CLIENT-direction provider-metadata capture.

Ports ``codecs/src/anthropic/metadata.test.ts``. ``narrow_anthropic_response``
never reads ``stop_sequence``, so the matched sequence (and the raw
``stop_reason``) only survive on the verbatim body — this capture reads them off
the verbatim ``raw`` into a ROUTE-BLIND bag keyed under the handed namespace.
"""

from __future__ import annotations

from typing import Any

from tokedex.codecs.anthropic.metadata import extract_provider_metadata

# Verbatim body where a stop SEQUENCE actually triggered.
_STOP_SEQUENCE_RAW = {
    "id": "msg_abc123",
    "type": "message",
    "role": "assistant",
    "model": "claude-haiku-4-5",
    "content": [{"type": "text", "text": "partial answer"}],
    "stop_reason": "stop_sequence",
    "stop_sequence": "END",
    "usage": {"input_tokens": 9, "output_tokens": 3},
}

# Common case: natural end-of-turn; stop_sequence is null.
_END_TURN_RAW = {
    "id": "msg_def456",
    "type": "message",
    "role": "assistant",
    "model": "claude-haiku-4-5",
    "content": [{"type": "text", "text": "full answer"}],
    "stop_reason": "end_turn",
    "stop_sequence": None,
    "usage": {"input_tokens": 9, "output_tokens": 5},
}


def test_route_blind_keys_under_handed_namespace() -> None:
    meta = extract_provider_metadata(_STOP_SEQUENCE_RAW, "some-custom-namespace")
    assert meta is not None
    assert list(meta.keys()) == ["some-custom-namespace"]
    assert meta["some-custom-namespace"]["stop_reason"] == "stop_sequence"
    assert meta["some-custom-namespace"]["stop_sequence"] == "END"


def test_end_turn_carries_reason_omits_null_sequence() -> None:
    meta = extract_provider_metadata(_END_TURN_RAW, "anthropic")
    assert meta == {"anthropic": {"stop_reason": "end_turn"}}


def test_self_gates_when_neither_present() -> None:
    bare: dict[str, Any] = {
        "id": "msg_x",
        "type": "message",
        "role": "assistant",
        "model": "m",
        "content": [],
        "usage": {},
    }
    assert extract_provider_metadata(bare, "anthropic") is None
