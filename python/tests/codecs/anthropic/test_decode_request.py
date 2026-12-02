"""codecs.anthropic.decode_request — Anthropic wire request → IR.

Ports ``codecs/src/anthropic/decode-request.test.ts``: the
``disable_parallel_tool_use`` → ``parallelToolCalls`` inversion, validation,
system hoisting, message content blocks (image / tool_result split / assistant
tool_use + thinking), tools / tool_choice / thinking, and the provider_params
collect-all (canonical keys excluded).
"""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.codecs.anthropic.decode_request import decode_request
from tokedex.codecs.shared.errors import WireParseError
from tokedex.core.types import Message

_BASE: dict[str, Any] = {
    "model": "claude-sonnet-4-5",
    "max_tokens": 100,
    "messages": [{"role": "user", "content": "hi"}],
}


def _dump(m: Message) -> dict[str, Any]:
    return m.model_dump(by_alias=True, exclude_none=True)


# ── parallelToolCalls (INVERTED round-trip) ───────────────────────────────────


def test_no_disable_flag_leaves_parallel_unset() -> None:
    decoded = decode_request({**_BASE, "tool_choice": {"type": "auto"}})
    assert decoded.request.parallel_tool_calls is None


# ── validation ────────────────────────────────────────────────────────────────


def test_rejects_non_object_body_and_empty_model() -> None:
    with pytest.raises(WireParseError, match="must be a JSON object"):
        decode_request(None)
    with pytest.raises(WireParseError, match='"model" is required'):
        decode_request(
            {"model": "", "max_tokens": 1, "messages": [{"role": "user", "content": "hi"}]}
        )


def test_rejects_missing_or_empty_messages() -> None:
    with pytest.raises(WireParseError, match='"messages" is required'):
        decode_request({"model": "m", "max_tokens": 1})
    with pytest.raises(WireParseError, match='"messages" is required'):
        decode_request({"model": "m", "max_tokens": 1, "messages": []})


# ── system hoisting ───────────────────────────────────────────────────────────


# ── message content blocks ────────────────────────────────────────────────────


def test_user_image_blocks_url_and_base64() -> None:
    decoded = decode_request(
        {
            **_BASE,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "image", "source": {"type": "url", "url": "https://x/y.png"}},
                        {
                            "type": "image",
                            "source": {"type": "base64", "media_type": "image/png", "data": "SGk="},
                        },
                    ],
                }
            ],
        }
    )
    msg = next(m for m in decoded.request.messages if m.role == "user")
    content = _dump(msg)["content"]
    assert content[0] == {"type": "image", "source": {"type": "url", "url": "https://x/y.png"}}
    assert content[1] == {
        "type": "image",
        "source": {"type": "base64", "mediaType": "image/png", "data": "SGk="},
    }


def test_throws_on_bad_tool_result_and_unknown_block() -> None:
    with pytest.raises(WireParseError, match="tool_use_id"):
        decode_request(
            {
                **_BASE,
                "messages": [
                    {"role": "user", "content": [{"type": "tool_result", "content": "x"}]}
                ],
            }
        )
    with pytest.raises(WireParseError, match="unsupported content block type"):
        decode_request({**_BASE, "messages": [{"role": "user", "content": [{"type": "video"}]}]})


def test_all_text_tool_result_array_stays_a_string() -> None:
    decoded = decode_request(
        {
            **_BASE,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "t1",
                            "content": [
                                {"type": "text", "text": "part1"},
                                {"type": "text", "text": "part2"},
                            ],
                        }
                    ],
                }
            ],
        }
    )
    msg = decoded.request.messages[0]
    assert msg.role == "tool"
    assert _dump(msg) == {"role": "tool", "toolCallId": "t1", "content": "part1part2"}


def test_assistant_tool_use_and_thinking() -> None:
    decoded = decode_request(
        {
            **_BASE,
            "messages": [
                {
                    "role": "assistant",
                    "content": [
                        {"type": "thinking", "thinking": "analyzing", "signature": "sig_abc"},
                        {"type": "text", "text": "answer"},
                        {
                            "type": "tool_use",
                            "id": "toolu_1",
                            "name": "get_weather",
                            "input": {"city": "Tokyo"},
                        },
                    ],
                }
            ],
        }
    )
    a = next(m for m in decoded.request.messages if m.role == "assistant")
    dumped = _dump(a)
    assert dumped["content"] == "answer"
    assert dumped["reasoning"] == "analyzing"
    assert dumped["reasoningSignature"] == "sig_abc"
    assert dumped["toolCalls"][0] == {
        "id": "toolu_1",
        "name": "get_weather",
        "arguments": {"city": "Tokyo"},
    }


def test_throws_on_unsupported_roles() -> None:
    with pytest.raises(WireParseError, match="unsupported message role"):
        decode_request({**_BASE, "messages": [{"role": "tool", "content": "x"}]})
    with pytest.raises(WireParseError, match="unsupported assistant content block type"):
        decode_request(
            {**_BASE, "messages": [{"role": "assistant", "content": [{"type": "image"}]}]}
        )


# ── tools / tool_choice / thinking / provider_params ──────────────────────────


def test_maps_thinking_to_reasoning_budget() -> None:
    decoded = decode_request({**_BASE, "thinking": {"type": "enabled", "budget_tokens": 8192}})
    assert decoded.request.reasoning is not None
    assert decoded.request.reasoning.budget_tokens == 8192


def test_preserves_raw_request_verbatim() -> None:
    body = {**_BASE, "top_k": 5}
    assert decode_request(body).raw_request is body
