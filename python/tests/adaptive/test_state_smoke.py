from __future__ import annotations

from tokedex.adaptive.state import (
    CacheEntryState,
    ConversationCacheState,
    ConversationIdentity,
    ConversationState,
    RepetitionState,
)


def test_conversation_state_round_trip_resumes_without_shared_mutables() -> None:
    original = ConversationState(
        revision=7,
        identity=ConversationIdentity(
            principal_id="principal-1",
            conversation_id="conversation-1",
            config_id="2tier_sol_ds_mid",
            trace_id="routing-key#0",
            routing_key="routing-key",
        ),
        started_at_epoch_s=1_800_000_000.0,
        last_seen_at_epoch_s=1_800_000_012.0,
        turn_index=3,
        current_rung="dscheap",
        transcript_fingerprints=["user:a", "assistant:b", "tool:c"],
        reply_fingerprints=["assistant:b"],
        last_served_request_fingerprint="request-fingerprint",
        last_served_result={
            "message": {"role": "assistant", "content": "prior reply"},
            "finish_reason": "stop",
            "rung_id": "dscheap",
            "rung_role": "cheap",
            "provider_api": "chat",
            "provider_model": "openai/deepseek-v4-pro",
            "task_class": "simple_edit",
            "decided_by": "size:other",
            "usage": {},
            "billed_usage": {},
            "provider_attempt_count": 1,
        },
        reasoning_by_reply={"assistant:b": "prior reasoning"},
        anthropic_thinking_by_reply={
            "assistant:b": [
                {"type": "thinking", "thinking": "private", "signature": "sig-private"},
                {"type": "redacted_thinking", "data": "opaque-redacted"},
            ]
        },
        responses_reasoning_by_reply={
            "assistant:b": [
                {
                    "type": "reasoning",
                    "id": "rs_1",
                    "encrypted_content": "opaque-responses-state",
                }
            ]
        },
        cache=ConversationCacheState(
            route={
                "dscheap": CacheEntryState(
                    cached_prefix_tokens=2_400,
                    last_used_at_epoch_s=1_800_000_011.0,
                )
            },
            heartbeat={
                "dscheap": CacheEntryState(
                    cached_prefix_tokens=2_520,
                    last_used_at_epoch_s=1_800_000_011.5,
                )
            },
            prefixes={"dscheap": '[{"role": "user", "content": "keep this warm"}]'},
            prefix_lengths={"dscheap": 1},
            tool_specs={"dscheap": [{"type": "function", "name": "run_command"}]},
        ),
        repetition=RepetitionState(last_fingerprint="run_command|pytest", repeats=1),
        consecutive_cheap=2,
        size_gate_regens=1,
        regeneration_count=1,
        escalation_count=2,
    )

    resumed = ConversationState.from_json(original.to_json())

    assert resumed.schema_version == 1
    assert resumed.revision == 7
    assert resumed.turn_index == 3
    assert resumed.current_rung == "dscheap"
    assert resumed.last_served_request_fingerprint == "request-fingerprint"
    assert resumed.last_served_result is not None
    assert resumed.last_served_result["finish_reason"] == "stop"
    assert resumed.consecutive_cheap == 2
    assert resumed.escalation_count == 2
    assert resumed.cache.route["dscheap"].cached_prefix_tokens == 2_400
    assert resumed.cache.heartbeat["dscheap"].cached_prefix_tokens == 2_520
    assert resumed.anthropic_thinking_by_reply["assistant:b"][0]["signature"] == "sig-private"
    assert resumed.responses_reasoning_by_reply["assistant:b"][0]["id"] == "rs_1"

    resumed.turn_index += 1
    resumed.cache.route["dscheap"].cached_prefix_tokens = 2_900
    # Prefixes are opaque immutable strings now; reassignment is the only
    # mutation, and it must not leak back into the original.
    resumed.cache.prefixes["dscheap"] = '[{"role": "tool", "content": "new"}]'
    resumed.cache.prefix_lengths["dscheap"] = 1
    resumed.reasoning_by_reply["assistant:new"] = "new reasoning"
    assert resumed.last_served_result is not None
    resumed.last_served_result["finish_reason"] = "length"
    resumed.anthropic_thinking_by_reply["assistant:b"][0]["signature"] = "sig-mutated"
    resumed.responses_reasoning_by_reply["assistant:b"][0]["id"] = "rs_mutated"

    assert original.turn_index == 3
    assert original.cache.route["dscheap"].cached_prefix_tokens == 2_400
    assert original.cache.prefixes["dscheap"] == '[{"role": "user", "content": "keep this warm"}]'
    assert "assistant:new" not in original.reasoning_by_reply
    assert original.last_served_result is not None
    assert original.last_served_result["finish_reason"] == "stop"
    assert original.anthropic_thinking_by_reply["assistant:b"][0]["signature"] == "sig-private"
    assert original.responses_reasoning_by_reply["assistant:b"][0]["id"] == "rs_1"
