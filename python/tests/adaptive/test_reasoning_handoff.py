"""Carrying a foreign turn's reasoning forward as text, when text exists.

The provenance fix stops a signed or encrypted payload reaching a model it was
not minted for. That is correct but lossy: the receiving rung loses whatever the
previous model worked out. This carries the recoverable TEXT across instead,
provider-side only, so the client transcript and conversation identity are
untouched. Opaque payloads yield nothing and stay dropped - the point is to
carry what the model actually said to itself, never to invent a substitute.
"""

from __future__ import annotations

from typing import Any, cast

import pytest

from tokedex.adaptive.lifecycle import LifecyclePorts, TurnRequest, route_turn
from tokedex.adaptive.ports import JsonObject
from tokedex.adaptive.state import ReasoningOrigin
from tokedex.adaptive.turns import message_fingerprint
from tokedex.adaptive.wire import (
    HANDOFF_PREFIX,
    inject_reasoning_handoff,
    origin_key,
    payload_key,
)

MAIN = ReasoningOrigin(
    rung_id="sol", provider_api="responses", provider_model="openai/sol", config_id="cfg"
)
CHEAP = ReasoningOrigin(
    rung_id="dscheap", provider_api="chat", provider_model="openai/deepseek", config_id="cfg"
)

REPLY: JsonObject = {"role": "assistant", "content": "I checked the config."}
FP = message_fingerprint(REPLY)
# Payload stores must be built exactly as `route_turn` writes them - fingerprint AND
# occurrence. Keying a fixture by fingerprint alone lets a fingerprint-only reader
# pass, which is how the handoff shipped inert.
KEY = payload_key(FP, 0)


def _origins(*carriers: str) -> dict[str, ReasoningOrigin]:
    return {origin_key(carrier, FP, 0): MAIN for carrier in carriers}


def _inject(
    origin: ReasoningOrigin, *, carriers: tuple[str, ...] = ("chat",), **stores: object
) -> list[JsonObject]:
    return inject_reasoning_handoff(
        [dict(REPLY)],
        origin_by_reply=_origins(*carriers),
        origin=origin,
        chat_reasoning=stores.get("chat", {}),  # type: ignore[arg-type]
        responses_items=stores.get("responses", {}),  # type: ignore[arg-type]
        anthropic_blocks=stores.get("anthropic", {}),  # type: ignore[arg-type]
    )


def test_a_foreign_turns_chat_reasoning_is_carried_across() -> None:
    output = _inject(CHEAP, chat={KEY: "the config pins writes to main"})
    assert len(output) == 2
    assert output[1]["role"] == "user", "system authority would privilege model-written text"
    assert HANDOFF_PREFIX in str(output[1]["content"])
    assert "pins writes to main" in str(output[1]["content"])


def test_a_rungs_own_turn_is_left_alone() -> None:
    """Its own reasoning replays natively; injecting would duplicate it."""
    assert _inject(MAIN, chat={KEY: "mine"}) == [dict(REPLY)]


def test_an_encrypted_responses_item_contributes_only_its_summary() -> None:
    items: dict[str, list[JsonObject]] = {
        KEY: [
            {
                "type": "reasoning",
                "encrypted_content": "OPAQUE-DO-NOT-REPLAY",
                "summary": [{"type": "summary_text", "text": "read the config first"}],
            }
        ]
    }
    output = _inject(CHEAP, carriers=("responses",), responses=items)
    assert len(output) == 2
    body = str(output[1]["content"])
    assert "read the config first" in body
    assert "OPAQUE-DO-NOT-REPLAY" not in body


def test_redacted_thinking_yields_nothing() -> None:
    blocks: dict[str, list[JsonObject]] = {KEY: [{"type": "redacted_thinking", "data": "opaque"}]}
    assert _inject(CHEAP, carriers=("anthropic",), anthropic=blocks) == [dict(REPLY)]


def test_the_handoff_never_splits_a_tool_call_from_its_result() -> None:
    """A turn between `tool_calls` and its `tool` reply breaks the continuation for
    strict providers, and responses_input() would put it between function_call and
    function_call_output."""
    call: JsonObject = {
        "role": "assistant",
        "content": "",
        "tool_calls": [{"id": "t1", "function": {"name": "run", "arguments": "{}"}}],
    }
    from tokedex.adaptive.turns import message_fingerprint as fp

    messages: list[JsonObject] = [
        call,
        {"role": "tool", "tool_call_id": "t1", "content": "output"},
        {"role": "user", "content": "next"},
    ]
    output = inject_reasoning_handoff(
        messages,
        origin_by_reply={origin_key("chat", fp(call), 0): MAIN},
        origin=CHEAP,
        chat_reasoning={payload_key(fp(call), 0): "I ran the command"},
        responses_items={},
        anthropic_blocks={},
    )
    roles = [message["role"] for message in output]
    assert roles == ["assistant", "tool", "user", "user"], roles
    assert HANDOFF_PREFIX in str(output[2]["content"])


def test_an_unprovenanced_turn_is_never_injected() -> None:
    """Pre-migration state has no origin, so it fails closed here too."""
    output = inject_reasoning_handoff(
        [dict(REPLY)],
        origin_by_reply={},
        origin=CHEAP,
        chat_reasoning={KEY: "legacy"},
        responses_items={},
        anthropic_blocks={},
    )
    assert output == [dict(REPLY)]


def test_injection_does_not_touch_conversation_identity() -> None:
    """The synthetic turn is provider-bound; identity comes from incoming messages."""
    before = message_fingerprint(REPLY)
    _inject(CHEAP, chat={KEY: "something"})
    assert message_fingerprint(REPLY) == before


def test_a_fingerprint_only_store_is_not_enough() -> None:
    """Regression guard for the defect that shipped this feature inert.

    `route_turn` writes payloads under `payload_key(fingerprint, occurrence)`. A reader
    that looks them up by fingerprint alone finds nothing, so provenance passes, the
    payload comes back empty and the handoff injects nothing while appearing to work.
    Every fixture above uses the production key shape; this asserts the distinction is
    real, so a future reader cannot quietly regress to the bare fingerprint.
    """
    assert payload_key(FP, 0) != FP
    legacy: dict[str, str] = {FP: "written the old way"}
    assert inject_reasoning_handoff(
        [dict(REPLY)],
        origin_by_reply=_origins("chat"),
        origin=CHEAP,
        chat_reasoning=legacy,
        responses_items={},
        anthropic_blocks={},
    ) == [dict(REPLY)]


@pytest.mark.asyncio
async def test_a_real_switch_carries_reasoning_through_route_turn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """End to end, because unit-testing `inject_reasoning_handoff` in isolation is what
    let this ship inert.

    Every other test here hands the injector a store it built itself, so a reader that
    disagrees with how `route_turn` WRITES the store still passes. This drives a real
    two-turn conversation: turn one lands on the main rung and persists its reasoning,
    turn two is classified to the cheap rung, and the assertion is that the reasoning
    reaches the provider payload the cheap rung is actually sent.
    """
    import tests.adaptive.test_lifecycle_smoke as smoke

    class _ReasoningTransport(smoke._Transport):  # pyright: ignore[reportPrivateUsage]
        """The smoke transport replies with bare text, so nothing is ever stored to
        carry. A rung that emits `reasoning_content` is the whole precondition."""

        async def call(self, *args: Any, **kwargs: Any) -> Any:
            result = await super().call(*args, **kwargs)
            result.message["reasoning_content"] = "the main rung worked out the plan"
            return result

    # The flag is opt-in on this branch, so the shipped config would leave the injector
    # unreached and the test would pass by never exercising anything.
    import tokedex.adaptive.lifecycle as lifecycle

    base = lifecycle.load_config("2tier_kimik3_dsflash")
    enabled = base.model_copy(update={"reasoning_handoff": "inject_text"})
    monkeypatch.setattr(lifecycle, "load_config", lambda _name: enabled)  # pyright: ignore[reportUnknownLambdaType, reportUnknownArgumentType]

    corpus = smoke._corpus()  # pyright: ignore[reportPrivateUsage]
    repository = smoke._Repository()  # pyright: ignore[reportPrivateUsage]
    clock = smoke._Clock(1_800_000_000.0)  # pyright: ignore[reportPrivateUsage]
    messages: list[JsonObject] = [{"role": "system", "content": corpus["system"]}]
    sent: list[list[JsonObject]] = []

    for index, step in enumerate(corpus["steps"][:2]):
        transport = _ReasoningTransport([step["provider_content"]])
        ports = LifecyclePorts(
            transport=cast(Any, transport),
            secrets=smoke._Secrets(),  # pyright: ignore[reportPrivateUsage]
            conversations=repository,
            clock=clock,
            sleeper=smoke._Sleeper(),  # pyright: ignore[reportPrivateUsage]
            telemetry=smoke._Telemetry(),  # pyright: ignore[reportPrivateUsage]
        )
        messages.append({"role": "user", "content": step["user_content"]})
        execution = await route_turn(
            TurnRequest(
                request_id=f"handoff-{index}",
                principal_id="p",
                conversation_id="handoff-conversation",
                config_id="2tier_kimik3_dsflash",
                messages=list(messages),
                max_output_tokens=2_048,
                received_at_monotonic=5.0 + index,
            ),
            ports,
        )
        assert execution.error is None
        assert execution.result is not None
        messages.append(execution.result.message)
        sent.append(
            cast("list[JsonObject]", transport.requests[-1].request_kwargs.get("messages") or [])
        )
        clock.wall += 5.0

    roles = [result for result in sent[1] if result.get("role") == "user"]
    carried = [str(m.get("content", "")) for m in roles if HANDOFF_PREFIX in str(m.get("content"))]
    assert carried, "the cheap rung was sent no handoff turn on a real switch"


def test_the_same_notes_are_not_injected_twice() -> None:
    """A Responses or Anthropic rung reports its reasoning through two carriers: the
    transport normalises the summary into `reasoning_content`, and route_turn persists
    that chat copy alongside the native one. Appending both doubled every handoff."""
    both = _inject(
        CHEAP,
        carriers=("chat", "responses"),
        chat={KEY: "read the config first"},
        responses={
            KEY: [
                {
                    "type": "reasoning",
                    "encrypted_content": "OPAQUE",
                    "summary": [{"type": "summary_text", "text": "read the config first"}],
                }
            ]
        },
    )
    assert len(both) == 2
    assert str(both[1]["content"]).count("read the config first") == 1


def test_a_concatenated_chat_copy_does_not_slip_past_the_native_carrier() -> None:
    """The transport concatenates several summary entries into one `reasoning_content`,
    so the chat copy is `AB` while the native carrier holds `A` and `B`. Matching on
    exact strings reconciles neither and injects the reasoning twice; preferring the
    native carrier is what actually resolves it."""
    injected = _inject(
        CHEAP,
        carriers=("chat", "responses"),
        chat={KEY: "AB"},
        responses={
            KEY: [
                {
                    "type": "reasoning",
                    "summary": [
                        {"type": "summary_text", "text": "A"},
                        {"type": "summary_text", "text": "B"},
                    ],
                }
            ]
        },
    )
    body = str(injected[1]["content"])
    assert "A" in body and "B" in body
    assert "AB" not in body, "the derived chat copy was injected alongside its own parts"


def test_repeated_native_entries_are_not_collapsed() -> None:
    """A model may genuinely repeat itself. Deduplicating flattened strings would eat
    the second entry; preferring the native carrier leaves it intact."""
    injected = _inject(
        CHEAP,
        carriers=("anthropic",),
        anthropic={
            KEY: [
                {"type": "thinking", "thinking": "check the config"},
                {"type": "thinking", "thinking": "check the config"},
            ]
        },
    )
    assert str(injected[1]["content"]).count("check the config") == 2


def test_only_the_turns_since_this_rung_last_spoke_are_carried() -> None:
    """Without a window, every past switch re-injects its reasoning on every later
    turn - thousands of tokens each at xhigh effort, resent for the rest of the
    conversation. Anything before this rung's own last turn is already reflected in
    the visible transcript it has seen."""
    from tokedex.adaptive.turns import message_fingerprint as fp

    old_foreign: JsonObject = {"role": "assistant", "content": "early main turn"}
    mine: JsonObject = {"role": "assistant", "content": "my own turn"}
    new_foreign: JsonObject = {"role": "assistant", "content": "recent main turn"}
    messages: list[JsonObject] = [old_foreign, mine, new_foreign]

    output = inject_reasoning_handoff(
        messages,
        origin_by_reply={
            origin_key("chat", fp(old_foreign), 0): MAIN,
            origin_key("chat", fp(new_foreign), 0): MAIN,
            # "served" is recorded for every reply, payload or not, and is what the
            # window scans for - so a rung that persists no carrier is still found.
            origin_key("served", fp(old_foreign), 0): MAIN,
            origin_key("served", fp(mine), 0): CHEAP,
            origin_key("served", fp(new_foreign), 0): MAIN,
        },
        origin=CHEAP,
        chat_reasoning={
            payload_key(fp(old_foreign), 0): (
                "stale thinking the cheap rung already saw the result of"
            ),
            payload_key(fp(new_foreign), 0): "what happened while the cheap rung was away",
        },
        responses_items={},
        anthropic_blocks={},
    )

    injected = [str(m["content"]) for m in output if m.get("role") == "user"]
    assert len(injected) == 1, f"expected one handoff, got {len(injected)}"
    assert "while the cheap rung was away" in injected[0]
    assert "stale thinking" not in injected[0]
