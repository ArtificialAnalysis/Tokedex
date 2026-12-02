"""Tests for the per-delta stream accumulator + chunk-extractor helpers.

Ports `provider-utils/stream-accumulator.test.ts` (the providerMetadata merge +
`snapshotToChatResponse` no-`.raw` cases) and adds tool-call-fragment
accumulation coverage for `materialize_tool_call`.
"""

from __future__ import annotations

from tokedex.core.provider_utils.chunk_extractor import (
    AccumulatingToolCall,
    materialize_tool_call,
    new_accumulating_tool_call,
)
from tokedex.core.provider_utils.stream_accumulator import (
    new_stream_accumulator,
    snapshot_to_chat_response,
)
from tokedex.core.types import AssistantMessage, ChatDelta, ToolCall, ToolCallDelta, Usage

_META = {"id": "gen-1", "provider": "openai-compatible", "model": "or-auto"}


# ── providerMetadata merge ───────────────────────────────────────────────────


def test_accumulates_provider_metadata_shallow_last_write_wins() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(
        ChatDelta(provider_metadata={"fixture-upstream": {"provider": "Anthropic", "cost": 1}})
    )
    acc.accumulate(ChatDelta(provider_metadata={"fixture-upstream": {"cost": 2, "is_byok": False}}))
    assert acc.snapshot().provider_metadata == {
        "fixture-upstream": {"provider": "Anthropic", "cost": 2, "is_byok": False}
    }


def test_merges_distinct_namespaces_independently() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(provider_metadata={"fixture-upstream": {"provider": "OpenAI"}}))
    acc.accumulate(ChatDelta(provider_metadata={"google": {"finishReason": "STOP"}}))
    assert acc.snapshot().provider_metadata == {
        "fixture-upstream": {"provider": "OpenAI"},
        "google": {"finishReason": "STOP"},
    }


def test_replaces_inner_values_whole() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(provider_metadata={"google": {"safetyRatings": [{"category": "A"}]}}))
    acc.accumulate(ChatDelta(provider_metadata={"google": {"safetyRatings": [{"category": "B"}]}}))
    assert acc.snapshot().provider_metadata == {"google": {"safetyRatings": [{"category": "B"}]}}


# ── snapshot_to_chat_response ────────────────────────────────────────────────


def test_spreads_provider_metadata_onto_response() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(text="action items"))
    acc.accumulate(
        ChatDelta(
            finish_reason="stop", usage=Usage(input_tokens=11, output_tokens=4, total_tokens=15)
        )
    )
    acc.accumulate(
        ChatDelta(
            provider_metadata={"fixture-upstream": {"provider": "Anthropic", "cost": 0.00021}}
        )
    )
    response = snapshot_to_chat_response(acc.snapshot(), **_META)
    assert response.provider_metadata == {
        "fixture-upstream": {"provider": "Anthropic", "cost": 0.00021}
    }
    assert response.text == "action items"
    assert response.finish_reason == "stop"
    assert response.usage.total_tokens == 15


def test_synthesized_response_has_metadata_without_raw() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(provider_metadata={"fixture-upstream": {"cost": 0.5}}))
    response = snapshot_to_chat_response(acc.snapshot(), **_META)
    assert response.raw is None
    assert response.provider_metadata is not None


def test_omits_metadata_reasoning_when_absent() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(text="plain"))
    response = snapshot_to_chat_response(acc.snapshot(), **_META)
    assert response.provider_metadata is None
    assert response.reasoning is None
    dumped = response.model_dump(by_alias=True, exclude_none=True)
    assert "providerMetadata" not in dumped
    assert "reasoning" not in dumped


def test_defaults_finish_reason_and_usage_when_absent() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(text="x"))
    response = snapshot_to_chat_response(acc.snapshot(), **_META)
    assert response.finish_reason == "stop"
    assert response.usage == Usage(input_tokens=0, output_tokens=0, total_tokens=0)


# ── text / reasoning accumulation ────────────────────────────────────────────


def test_accumulates_text_and_reasoning() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(text="Hel"))
    acc.accumulate(ChatDelta(text="lo"))
    acc.accumulate(ChatDelta(reasoning="think", reasoning_signature="sig"))
    snap = acc.snapshot()
    assert snap.text == "Hello"
    assert snap.reasoning == "think"
    assert snap.reasoning_signature == "sig"


def test_preserves_empty_reasoning_when_signature_arrives_without_text() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(reasoning_signature="THOUGHT_SIG=="))
    response = snapshot_to_chat_response(acc.snapshot(), **_META)
    assert response.reasoning == ""
    assert response.reasoning_signature == "THOUGHT_SIG=="


# ── tool-call fragment accumulation ──────────────────────────────────────────


def test_incomplete_tool_call_dropped() -> None:
    acc = new_stream_accumulator()
    # Only an arguments fragment, never an id/name → incomplete → not surfaced.
    acc.accumulate(ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"x":1}')))
    assert acc.snapshot().tool_calls == []


def test_invalid_json_args_fall_back_to_raw_string() -> None:
    call = materialize_tool_call(
        AccumulatingToolCall(id="i", name="n", arguments_buffer="not json")
    )
    assert call == ToolCall(id="i", name="n", arguments="not json")


def test_materialize_returns_none_without_id_or_name() -> None:
    assert materialize_tool_call(new_accumulating_tool_call()) is None
    assert materialize_tool_call(AccumulatingToolCall(id="i")) is None
    assert materialize_tool_call(AccumulatingToolCall(name="n")) is None


# ── completed assistant turn ─────────────────────────────────────────────────


def _completed_turn(text: str) -> AssistantMessage:
    return AssistantMessage(
        content=text,
        replay={"schemaVersion": 1, "assistantMessageId": "a", "items": []},
    )


def test_completed_stream_carries_its_assistant_turn() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(text="Hello."))
    acc.accumulate(ChatDelta(finish_reason="stop", assistant=_completed_turn("Hello.")))
    response = snapshot_to_chat_response(acc.snapshot(), **_META)
    assert response.assistant == _completed_turn("Hello.")


def test_stream_without_a_finish_reason_drops_the_assistant_turn() -> None:
    acc = new_stream_accumulator()
    acc.accumulate(ChatDelta(text="partial", assistant=_completed_turn("partial")))
    response = snapshot_to_chat_response(acc.snapshot(), **_META)
    assert response.assistant is None
