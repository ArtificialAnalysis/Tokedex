from __future__ import annotations

from typing import Any

import pytest

from tokedex.codecs.canonical import CHAT, NativeStream, decode_response, load_provider_facts
from tokedex.engine.runtime import _exact_reasoning_aliases  # pyright: ignore[reportPrivateUsage]

_MESSAGE = {
    "role": "assistant",
    "reasoning": "Think first.",
    "reasoning_content": "Think twice.",
    "content": "answer",
}
_RAW: dict[str, Any] = {
    "id": "chatcmpl_fixture",
    "created": 1,
    "model": "fixture-upstream",
    "choices": [{"index": 0, "message": _MESSAGE, "finish_reason": "stop"}],
    "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5},
}
_DELTA: dict[str, Any] = {
    "id": "chatcmpl_fixture",
    "created": 1,
    "model": "fixture-upstream",
    "choices": [
        {
            "index": 0,
            "delta": {
                "role": "assistant",
                "reasoning": "Think first.",
                "reasoning_content": "Think twice.",
            },
            "finish_reason": None,
        }
    ],
}


def test_chat_reasoning_aliases_refuse_a_conflict_only_on_the_compiled_compatible_lane() -> None:
    # Native Chat takes reasoning over the reasoning_content that disagrees with it.
    native = decode_response(_RAW, CHAT, "fixture-native", "fixture-upstream").model_dump(
        by_alias=True, exclude_unset=True
    )
    assert native["output"][0]["type"] == "reasoning"
    assert native["output"][0]["content"][0]["text"] == "Think first."
    streamed = str(NativeStream(CHAT, "fixture-native", "fixture-upstream").feed(_DELTA))
    assert "Think first." in streamed and "Think twice." not in streamed
    # The compiled OpenAI-compatible lane refuses the same pair, naming no provider text.
    with pytest.raises(ValueError) as refused:
        decode_response(
            _RAW, CHAT, "fixture-compatible", "fixture-upstream", exact_reasoning_aliases=True
        )
    assert "Think" not in str(refused.value)
    with pytest.raises(ValueError) as refused:
        NativeStream(
            CHAT, "fixture-compatible", "fixture-upstream", exact_reasoning_aliases=True
        ).feed(_DELTA)
    assert "Think" not in str(refused.value)
    # Equal aliases are one copy on that lane.
    equal = {
        **_RAW,
        "choices": [
            {**_RAW["choices"][0], "message": {**_MESSAGE, "reasoning_content": "Think first."}}
        ],
    }
    response = decode_response(
        equal, CHAT, "fixture-compatible", "fixture-upstream", exact_reasoning_aliases=True
    ).model_dump(by_alias=True, exclude_unset=True)
    assert [item["type"] for item in response["output"]] == ["reasoning", "message"]


def test_only_custom_and_reviewed_compatible_chat_reads_reasoning_aliases_exactly() -> None:
    host = load_provider_facts()["openAiCompatibleHosts"][0]["providerId"]
    assert _exact_reasoning_aliases({"trustedImplementationId": f"{host}.openai-compatible"})
    assert _exact_reasoning_aliases({"_custom": True})
    assert not _exact_reasoning_aliases({"trustedImplementationId": "openai.direct"})
    assert not _exact_reasoning_aliases({})
