"""codecs.openai_chat.metadata — CLIENT-direction provider-metadata capture.

Port of ``codecs/src/openai-chat/metadata.test.ts``. The OpenAI-Chat wire is a
superset: compatible upstreams may send extra response fields.
``extract_provider_metadata`` reads them off the VERBATIM body into a bag keyed
under the HANDED namespace — route-blind.
"""

from __future__ import annotations

from typing import Any

from tokedex.codecs.openai_chat.metadata import extract_provider_metadata

# Chat Completions response with extensions.
_RESPONSE_WITH_EXTENSIONS: dict[str, Any] = {
    "id": "gen-abc123",
    "provider": "Anthropic",
    "model": "anthropic/claude-sonnet-4.5",
    "object": "chat.completion",
    "choices": [
        {
            "index": 0,
            "message": {"role": "assistant", "content": "action items extracted"},
            "finish_reason": "stop",
            "native_finish_reason": "end_turn",
        }
    ],
    "usage": {
        "prompt_tokens": 11,
        "completion_tokens": 4,
        "total_tokens": 15,
        "cost": 0.00021,
        "cost_details": {"upstream_inference_cost": 0.0002},
        "is_byok": False,
    },
}

# Plain OpenAI body — none of the superset extras present.
_PLAIN_OPENAI_RAW: dict[str, Any] = {
    "id": "chatcmpl-x",
    "model": "gpt-4o-mini",
    "object": "chat.completion",
    "choices": [
        {
            "index": 0,
            "message": {"role": "assistant", "content": "hi there"},
            "finish_reason": "stop",
        }
    ],
    "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
}


def test_extracts_provider_native_finish_cost_details_is_byok() -> None:
    meta = extract_provider_metadata(_RESPONSE_WITH_EXTENSIONS, "fixture-upstream")
    assert meta == {
        "fixture-upstream": {
            "provider": "Anthropic",
            "native_finish_reason": "end_turn",
            "cost": 0.00021,
            "cost_details": {"upstream_inference_cost": 0.0002},
            "is_byok": False,
        }
    }


def test_is_route_blind_keys_under_handed_namespace() -> None:
    meta = extract_provider_metadata(_RESPONSE_WITH_EXTENSIONS, "some-custom-namespace")
    assert meta is not None
    assert list(meta.keys()) == ["some-custom-namespace"]
    assert meta["some-custom-namespace"]["provider"] == "Anthropic"
    assert meta["some-custom-namespace"]["cost"] == 0.00021


def test_excludes_boolean_cost_from_numeric_lane() -> None:
    # bool is a subclass of int/float in Python; a boolean `cost` must NOT count
    # as the numeric cost (mirrors the TS `typeof === 'number'` guard).
    body = {**_PLAIN_OPENAI_RAW, "usage": {**_PLAIN_OPENAI_RAW["usage"], "cost": True}}
    assert extract_provider_metadata(body, "fixture-upstream") is None


def test_cost_details_present_but_null_is_captured() -> None:
    # TS guard is `!== undefined`, so an explicit null cost_details survives.
    body = {**_PLAIN_OPENAI_RAW, "usage": {**_PLAIN_OPENAI_RAW["usage"], "cost_details": None}}
    assert extract_provider_metadata(body, "fixture-upstream") == {
        "fixture-upstream": {"cost_details": None}
    }
