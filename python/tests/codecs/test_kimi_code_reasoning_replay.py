"""Kimi Code's replayed reasoning on the way to a Chat Completions host.

The TypeScript reference is ``codecs/src/openai-chat/provider-canonical.hosts.test.ts``
("Kimi Code's replayed reasoning"). Kimi Code sends a reasoning item back whose only summary
part is empty; it has nothing to replay, and the tool turn goes through. A summary that says
something is still refused.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import CHAT, encode_request
from tokedex.codecs.public import responses_request
from tokedex.core.ir import FidelityError

Json = dict[str, Any]

RECORDED: Json = json.loads(
    (
        Path(__file__).resolve().parents[3]
        / "conformance"
        / "fixtures"
        / "kimi_code_chat_second_turn_request.json"
    ).read_text()
)
# The bare codec has no Group admission for the prompt cache key, which hosts drop as a degradation.
BODY: Json = {key: value for key, value in RECORDED.items() if key != "prompt_cache_key"}
REASONING = next(i for i, item in enumerate(BODY["input"]) if item["type"] == "reasoning")
DEPLOYMENT: Json = {
    "providerId": "fixture-host",
    "upstreamModelId": "host-model",
    "operation": {"providerDialectId": CHAT},
}


def _messages(body: Json) -> list[Json]:
    return encode_request(responses_request(body), DEPLOYMENT, load_provider_facts())["messages"]


def test_an_empty_summary_replays_nothing_and_keeps_the_tool_turn() -> None:
    assert BODY["input"][REASONING] == {
        "type": "reasoning",
        "summary": [{"type": "summary_text", "text": ""}],
    }
    messages = _messages(BODY)
    assert [message["role"] for message in messages] == ["developer", "user", "assistant", "tool"]
    assert [call["function"]["name"] for call in messages[2]["tool_calls"]] == ["Write"]
    assert messages[2]["reasoning_content"] == ""
    assert messages[3]["content"].startswith("Wrote 20 bytes to /work/hello.py<system>")


def test_a_summary_that_says_something_is_still_refused() -> None:
    input_items = [
        {**item, "summary": [{"type": "summary_text", "text": "Writing the file."}]}
        if index == REASONING
        else item
        for index, item in enumerate(BODY["input"])
    ]
    with pytest.raises(FidelityError) as raised:
        _messages({**BODY, "input": input_items})
    assert [(issue.path, issue.feature) for issue in raised.value.issues] == [
        (f"$.input[{REASONING}]", "reasoning summary/encrypted content")
    ]


def test_a_summary_repeating_the_router_envelope_replays_its_text() -> None:
    """OpenCode sends the router's plain reasoning envelope back with its text as the summary."""
    import base64

    from tokedex.codecs.canonical import chat_reasoning_replay

    text = "Simple task. Create hello.py, run it."
    envelope = "tokedex.plain-reasoning.v1:" + base64.b64encode(text.encode()).decode()

    def item(summary: str, content: list[str] | None = None) -> Json:
        return {
            "type": "reasoning",
            "id": "rs_1",
            "assistantMessageId": "a1",
            "encryptedContent": envelope,
            "content": [{"type": "reasoning_text", "text": part} for part in content or []],
            "summary": [{"type": "summary_text", "text": summary}],
        }

    assert chat_reasoning_replay(item(text), True) == {"text": text}
    assert chat_reasoning_replay(item("Something else."), True) is None
    assert chat_reasoning_replay(item(text), False) is None
    # Grok Build sends it back with its text as both the summary and the content.
    assert chat_reasoning_replay(item(text, [text]), True) == {"text": text}
    assert chat_reasoning_replay(item(text, ["Something else."]), True) == "mismatch"
    assert chat_reasoning_replay(item("Something else.", [text]), True) is None
