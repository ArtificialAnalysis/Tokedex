"""Private reasoning must reach only the rung that produced it.

Every payload is signed or encrypted by its producing model, so a payload that
crosses rungs is at best rejected upstream and at worst silently corrupting.
Restoration used to match on protocol family, which is shared by both rungs on
the sol-luna (both ``responses``) and kimi-dsflash (both echoing) pairs.
"""

from __future__ import annotations

from tokedex.adaptive.ports import JsonObject
from tokedex.adaptive.state import ReasoningOrigin
from tokedex.adaptive.turns import message_fingerprint
from tokedex.adaptive.wire import (
    ANTHROPIC_THINKING_BLOCKS_FIELD,
    RESPONSES_REASONING_ITEMS_FIELD,
    origin_key,
    payload_key,
    restore_anthropic_thinking_history,
    restore_reasoning_history,
    restore_responses_reasoning_history,
)

MAIN = ReasoningOrigin(
    rung_id="sol", provider_api="responses", provider_model="openai/sol", config_id="cfg"
)
# Same protocol, different model: the exact shape the old family check let through.
CHEAP = ReasoningOrigin(
    rung_id="lunacheap", provider_api="responses", provider_model="openai/luna", config_id="cfg"
)

REPLY: JsonObject = {"role": "assistant", "content": "done"}
FP = message_fingerprint(REPLY)


def test_responses_items_do_not_cross_rungs_on_a_shared_protocol() -> None:
    items: list[JsonObject] = [{"type": "reasoning", "encrypted_content": "sol-only"}]
    restored = restore_responses_reasoning_history(
        {payload_key(FP, 0): items},
        [dict(REPLY)],
        origin_by_reply={origin_key("responses", FP, 0): MAIN},
        origin=CHEAP,
    )
    assert RESPONSES_REASONING_ITEMS_FIELD not in restored[0]

    kept = restore_responses_reasoning_history(
        {payload_key(FP, 0): items},
        [dict(REPLY)],
        origin_by_reply={origin_key("responses", FP, 0): MAIN},
        origin=MAIN,
    )
    assert kept[0][RESPONSES_REASONING_ITEMS_FIELD] == items


def test_anthropic_thinking_does_not_cross_rungs() -> None:
    blocks: list[JsonObject] = [
        {"type": "thinking", "thinking": "private", "signature": "sig-main"}
    ]
    restored = restore_anthropic_thinking_history(
        {payload_key(FP, 0): blocks},
        [dict(REPLY)],
        origin_by_reply={origin_key("anthropic", FP, 0): MAIN},
        origin=CHEAP,
    )
    assert ANTHROPIC_THINKING_BLOCKS_FIELD not in restored[0]


def test_chat_reasoning_content_falls_back_to_empty_for_a_foreign_turn() -> None:
    """Providers that demand the field back accept "", never another model's text."""
    restored = restore_reasoning_history(
        {payload_key(FP, 0): "kimi thought this"},
        [dict(REPLY)],
        origin_by_reply={origin_key("chat", FP, 0): MAIN},
        origin=CHEAP,
    )
    assert restored[0]["reasoning_content"] == ""


def test_one_reply_can_hold_two_carriers_without_orphaning_either() -> None:
    """Two rungs answering "done" share a fingerprint. A single provenance map would
    let the later write orphan the earlier rung's still-valid payload."""
    items: list[JsonObject] = [{"type": "reasoning", "encrypted_content": "cheap-only"}]
    blocks: list[JsonObject] = [{"type": "thinking", "thinking": "main-only", "signature": "s"}]
    origins = {origin_key("responses", FP, 0): CHEAP, origin_key("anthropic", FP, 0): MAIN}

    kept = restore_anthropic_thinking_history(
        {payload_key(FP, 0): blocks}, [dict(REPLY)], origin_by_reply=origins, origin=MAIN
    )
    assert kept[0][ANTHROPIC_THINKING_BLOCKS_FIELD] == blocks

    also_kept = restore_responses_reasoning_history(
        {payload_key(FP, 0): items}, [dict(REPLY)], origin_by_reply=origins, origin=CHEAP
    )
    assert also_kept[0][RESPONSES_REASONING_ITEMS_FIELD] == items


def test_payloads_without_an_origin_are_never_replayed() -> None:
    """Pre-migration state carries no origin; it must fail closed, not be guessed."""
    items: list[JsonObject] = [{"type": "reasoning", "encrypted_content": "legacy"}]
    restored = restore_responses_reasoning_history(
        {payload_key(FP, 0): items}, [dict(REPLY)], origin_by_reply={}, origin=MAIN
    )
    assert RESPONSES_REASONING_ITEMS_FIELD not in restored[0]

    chat = restore_reasoning_history(
        {payload_key(FP, 0): "legacy"},
        [dict(REPLY)],
        origin_by_reply={},
        origin=MAIN,
    )
    assert chat[0]["reasoning_content"] == ""


def test_pre_provenance_cached_prefixes_are_quarantined() -> None:
    """The keepalive replays `cache.prefixes` verbatim, so a prefix written before
    provenance existed would re-send foreign reasoning on every ping. State holding
    payloads but no origins is exactly that shape and must lose its prefixes."""
    from tokedex.adaptive.lifecycle import quarantine_unprovenanced_prefixes
    from tokedex.adaptive.state import CacheEntryState, ConversationState

    state = ConversationState.model_validate(
        {
            "identity": {
                "principal_id": "p",
                "conversation_id": "c",
                "config_id": "2tier_sol_ds_mid",
                "trace_id": "t",
                "routing_key": "r",
            },
            "started_at_epoch_s": 1_800_000_000.0,
            "last_seen_at_epoch_s": 1_800_000_000.0,
            "reasoning_by_reply": {payload_key(FP, 0): "written before the fix"},
            "cache": {
                "prefixes": {"sol": '[{"role": "assistant", "content": "x"}]'},
                "heartbeat": {"sol": CacheEntryState(cached_prefix_tokens=10).model_dump()},
            },
        }
    )
    quarantine_unprovenanced_prefixes(state)
    assert state.cache.prefixes == {}
    assert state.cache.heartbeat == {}


def test_provenanced_state_keeps_its_prefixes() -> None:
    from tokedex.adaptive.lifecycle import quarantine_unprovenanced_prefixes
    from tokedex.adaptive.state import ConversationState

    state = ConversationState.model_validate(
        {
            "identity": {
                "principal_id": "p",
                "conversation_id": "c",
                "config_id": "2tier_sol_ds_mid",
                "trace_id": "t",
                "routing_key": "r",
            },
            "started_at_epoch_s": 1_800_000_000.0,
            "last_seen_at_epoch_s": 1_800_000_000.0,
            "reasoning_by_reply": {payload_key(FP, 0): "written after the fix"},
            "reasoning_origin_by_reply": {origin_key("chat", FP, 0): MAIN.model_dump()},
            "cache": {"prefixes": {"sol": '[{"role": "assistant", "content": "x"}]'}},
        }
    )
    quarantine_unprovenanced_prefixes(state)
    assert state.cache.prefixes != {}


def test_two_rungs_with_the_same_reply_on_one_carrier_do_not_collide() -> None:
    """Both rungs answering "done" on the same carrier is ordinary in an agentic loop.

    Keyed on the fingerprint alone, the later write overwrote the earlier payload AND
    its origin, and restoration then attached the survivor to every matching turn -
    including the one that did not produce it, which is the cross-rung replay this
    module exists to prevent.
    """
    first: list[JsonObject] = [{"type": "reasoning", "encrypted_content": "main-first"}]
    second: list[JsonObject] = [{"type": "reasoning", "encrypted_content": "cheap-second"}]
    transcript: list[JsonObject] = [dict(REPLY), dict(REPLY)]
    origins = {
        origin_key("responses", FP, 0): MAIN,
        origin_key("responses", FP, 1): CHEAP,
    }

    # Both payloads coexist because the store is occurrence-keyed too. Keyed on the
    # fingerprint alone the second write would clobber the first, and the origin check
    # would then hand occurrence 0 the CHEAP rung's payload.
    payloads = {payload_key(FP, 0): first, payload_key(FP, 1): second}

    restored = restore_responses_reasoning_history(
        payloads, transcript, origin_by_reply=origins, origin=MAIN
    )
    assert restored[0][RESPONSES_REASONING_ITEMS_FIELD] == first
    assert RESPONSES_REASONING_ITEMS_FIELD not in restored[1], (
        "the main rung's payload was attached to the cheap rung's turn"
    )

    restored_cheap = restore_responses_reasoning_history(
        payloads, transcript, origin_by_reply=origins, origin=CHEAP
    )
    assert RESPONSES_REASONING_ITEMS_FIELD not in restored_cheap[0]
    assert restored_cheap[1][RESPONSES_REASONING_ITEMS_FIELD] == second, (
        "occurrence 1 must get its own payload, not the survivor of a clobber"
    )


def test_the_keepalive_entry_point_quarantines_legacy_state_too() -> None:
    """route_turn is not the only reader: run_heartbeat loads state independently and
    replays cache.prefixes verbatim, so a scheduled alarm firing before the next
    routed turn would re-send a legacy foreign payload."""
    import inspect

    from tokedex.adaptive import heartbeat_runner

    body = inspect.getsource(heartbeat_runner.run_heartbeat)
    assert "quarantine_unprovenanced_prefixes(state)" in body


def test_the_stored_ordinal_matches_how_restoration_counts() -> None:
    """Storage used to count over router-served replies while restoration counted over
    assistant messages in the transcript. A client-supplied assistant turn — a
    few-shot example — that matches a routed reply shifts the two apart, and the
    payload attaches to the wrong message."""
    import inspect

    from tokedex.adaptive import lifecycle

    body = inspect.getsource(lifecycle.route_turn)
    assert "state.reply_fingerprints.count(reply_fingerprint)" not in body, (
        "ordinal is counted over served replies, not over the transcript"
    )
    assert 'origin_key("served", reply_fingerprint, occurrence)' in body, (
        "every served reply must record an origin so the handoff window can see it"
    )
