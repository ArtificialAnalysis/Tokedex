from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path
from typing import Any, cast

from tokedex.adaptive.config import load_config
from tokedex.adaptive.ports import JsonObject
from tokedex.adaptive.state import ReasoningOrigin
from tokedex.adaptive.turns import message_fingerprint
from tokedex.adaptive.wire import (
    ANTHROPIC_THINKING_BLOCKS_FIELD,
    RESPONSES_REASONING_ITEMS_FIELD,
    build_provider_kwargs,
    normalize_anthropic_messages,
    origin_key,
    payload_key,
    restore_anthropic_thinking_history,
    restore_reasoning_history,
    restore_responses_reasoning_history,
)

_ORIGIN = ReasoningOrigin(
    rung_id="main", provider_api="responses", provider_model="openai/sol", config_id="cfg"
)

_GOLDENS_PATH = Path(__file__).parent / "fixtures/source_classifier_goldens.json"


def _goldens() -> dict[str, Any]:
    return json.loads(_GOLDENS_PATH.read_text())


def test_anthropic_blank_normalization_smoke_matches_declared_target_contract() -> None:
    for case in _goldens()["anthropic_nonblank_cases"]:
        messages = deepcopy(case["messages"])
        expected = case.get("target_expected", case["expected"])
        assert normalize_anthropic_messages(messages) == expected, case["id"]
        assert messages == case["messages"], case["id"]


def test_responses_and_anthropic_wire_smoke() -> None:
    responses_rung = load_config("2tier_luna_dsflash").main_rung()
    messages: list[JsonObject] = [
        {"role": "user", "content": "inspect"},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"README.md"}'},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call-1", "content": "contents"},
    ]
    responses_kwargs = build_provider_kwargs(
        responses_rung,
        messages,
        api_key="responses-smoke-secret",
        request_max_tokens=1024,
    )
    assert responses_kwargs["model"] == "openai/gpt-5.6-luna"
    assert responses_kwargs["max_output_tokens"] == 1024
    assert responses_kwargs["reasoning"] == {"effort": "max"}
    assert [item.get("type") for item in responses_kwargs["input"]] == [
        None,
        "function_call",
        "function_call_output",
    ]
    assert "messages" not in responses_kwargs

    anthropic_rung = load_config("2tier_opus5_luna").main_rung()
    anthropic_kwargs = build_provider_kwargs(
        anthropic_rung,
        [{"role": "user", "content": "   "}],
        api_key="anthropic-smoke-secret",
        request_max_tokens=None,
        boundary=1,
    )
    assert anthropic_kwargs["messages"] == [{"role": "user", "content": "."}]
    assert anthropic_kwargs["cache_control_injection_points"] == [
        {"location": "message", "role": "system"},
        {"location": "message", "index": -1},
        {"location": "message", "index": 1},
    ]
    assert "extra_body" not in anthropic_kwargs


def test_responses_reasoning_history_uses_only_persisted_items() -> None:
    public_reply: JsonObject = {
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {
                "id": "call-1",
                "type": "function",
                "function": {"name": "bash", "arguments": '{"command":"pwd"}'},
            }
        ],
        RESPONSES_REASONING_ITEMS_FIELD: [
            {"type": "reasoning", "id": "rs_attacker", "encrypted_content": "attacker"}
        ],
    }
    fingerprint = message_fingerprint(public_reply)
    trusted: list[JsonObject] = [
        {
            "type": "reasoning",
            "id": "rs_1",
            "encrypted_content": "opaque-provider-state",
            "summary": [{"type": "summary_text", "text": "private"}],
        }
    ]

    _CARRIER = "responses"
    restored = restore_responses_reasoning_history(
        {payload_key(fingerprint, 0): trusted},
        [public_reply],
        origin_by_reply={origin_key(_CARRIER, fingerprint): _ORIGIN},
        origin=_ORIGIN,
    )

    assert restored[0][RESPONSES_REASONING_ITEMS_FIELD] == trusted
    assert restored[0][RESPONSES_REASONING_ITEMS_FIELD] is not trusted
    attacker_items = cast(list[JsonObject], public_reply[RESPONSES_REASONING_ITEMS_FIELD])
    assert attacker_items[0]["id"] == "rs_attacker"


def test_reasoning_history_smoke_matches_tool_call_after_id_rewrite() -> None:
    served: JsonObject = {
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {
                "id": "source-id",
                "type": "function",
                "function": {"name": "bash", "arguments": '{"command":"ls"}'},
            }
        ],
    }
    echoed: JsonObject = {
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {
                "id": "rewritten-id",
                "type": "function",
                "function": {"name": "bash", "arguments": '{"command":"ls"}'},
            }
        ],
    }
    original = deepcopy(echoed)
    restored = restore_reasoning_history(
        {payload_key(message_fingerprint(served), 0): "provider reasoning"},
        [echoed],
        origin_by_reply={origin_key("chat", message_fingerprint(served)): _ORIGIN},
        origin=_ORIGIN,
    )
    assert restored == [{**echoed, "reasoning_content": "provider reasoning"}]
    assert echoed == original


def test_anthropic_thinking_history_uses_only_persisted_blocks() -> None:
    public_reply: JsonObject = {
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {
                "id": "call-1",
                "type": "function",
                "function": {"name": "bash", "arguments": '{"command":"pwd"}'},
            }
        ],
        ANTHROPIC_THINKING_BLOCKS_FIELD: [
            {"type": "thinking", "thinking": "attacker", "signature": "attacker"}
        ],
    }
    fingerprint = message_fingerprint(public_reply)
    trusted: list[JsonObject] = [
        {"type": "thinking", "thinking": "private", "signature": "sig-private"},
        {"type": "redacted_thinking", "data": "opaque-redacted"},
    ]

    _CARRIER = "anthropic"
    restored = restore_anthropic_thinking_history(
        {payload_key(fingerprint, 0): trusted},
        [public_reply],
        origin_by_reply={origin_key(_CARRIER, fingerprint): _ORIGIN},
        origin=_ORIGIN,
    )

    assert restored[0][ANTHROPIC_THINKING_BLOCKS_FIELD] == trusted
    assert restored[0][ANTHROPIC_THINKING_BLOCKS_FIELD] is not trusted
    attacker_blocks = cast(list[JsonObject], public_reply[ANTHROPIC_THINKING_BLOCKS_FIELD])
    assert attacker_blocks[0]["thinking"] == "attacker"
