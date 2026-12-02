"""The decision-model router: one fixed question per turn, main rung on any doubt."""

from __future__ import annotations

import asyncio
from typing import Any, cast

import pytest
from pydantic import SecretStr

from tokedex.adaptive.config import load_config
from tokedex.adaptive.jev import apply_decision, jev_state
from tokedex.adaptive.lifecycle import LifecyclePorts, TurnRequest, route_turn
from tokedex.adaptive.ports import (
    ConversationRecord,
    DecisionRequest,
    JsonObject,
    ProviderAttemptEvent,
    ProviderRequest,
    ProviderResult,
    ProviderTransientError,
    ProviderUsage,
    RequestSettlementEvent,
    RouteDecision,
)

_CONFIG = load_config("2tier_astra_mimo_jev")


class _Secrets:
    async def resolve(self, name: str) -> SecretStr:
        return SecretStr(f"secret-for-{name}")


class _Oracle:
    def __init__(self, decision: RouteDecision | Exception) -> None:
        self.decision = decision
        self.requests: list[DecisionRequest] = []

    async def decide(
        self,
        request: DecisionRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> RouteDecision:
        assert secret.get_secret_value() == "secret-for-TYPESAFE_API_KEY"
        assert deadline is not None
        self.requests.append(request)
        if isinstance(self.decision, Exception):
            raise self.decision
        return self.decision


def _messages() -> list[JsonObject]:
    return [
        {"role": "system", "content": "You are an agent."},
        {"role": "user", "content": "Build the quarterly report from the attached CSV."},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "run_command", "arguments": '{"cmd": "ls data"}'},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_1", "content": "q1.csv\nq2.csv"},
    ]


def test_state_keeps_task_framing_and_recent_turns_without_system_prompt() -> None:
    options = _CONFIG.jev
    assert options is not None
    state = jev_state(_messages(), turn_index=1, current_rung="mimo", options=options)
    assert state["turn_index"] == 1
    assert state["current_model"] == "mimo"
    assert state["task"] == "Build the quarterly report from the attached CSV."
    recent = cast(list[dict[str, Any]], state["recent_messages"])
    assert [entry["role"] for entry in recent] == ["user", "assistant", "tool"]
    assert recent[1]["tool_calls"] == ['run_command({"cmd": "ls data"})']
    assert recent[2]["text"] == "q1.csv\nq2.csv"


def test_state_clips_long_text_at_both_ends() -> None:
    options = _CONFIG.jev
    assert options is not None
    long = "A" * 4000 + "B" * 4000
    state = jev_state(
        [{"role": "user", "content": long}], turn_index=0, current_rung=None, options=options
    )
    task = cast(str, state["task"])
    assert len(task) <= options.task_head_chars + 20
    assert task.startswith("A") and task.endswith("B") and "truncated" in task


@pytest.mark.parametrize(
    ("decision", "expected_rung", "reason_prefix"),
    (
        (
            RouteDecision(choice="mimo", probabilities={"mimo": 0.9, "astra": 0.1}),
            "mimo",
            "jev:mimo",
        ),
        (RouteDecision(choice="astra", probabilities={"astra": 0.8}), "astra", "jev:astra"),
        (RouteDecision(choice="mimo", probabilities={"mimo": 0.4}), "astra", "jev->low-confidence"),
        (
            RouteDecision(choice="gpt-4", probabilities={"gpt-4": 0.99}),
            "astra",
            "jev->unknown-option",
        ),
    ),
)
def test_decision_maps_to_rung_with_main_fallback(
    decision: RouteDecision, expected_rung: str, reason_prefix: str
) -> None:
    rung, reason = apply_decision(_CONFIG, decision)
    assert rung == expected_rung
    assert reason.startswith(reason_prefix)


class _Repository:
    def __init__(self) -> None:
        self.records: dict[str, ConversationRecord] = {}

    async def load(self, key: str) -> ConversationRecord | None:
        return self.records.get(key)

    async def read_prefix(self, key: str, rung_id: str) -> str | None:
        record = self.records.get(key)
        if record is None:
            return None
        cache = cast(dict[str, Any], record.state.get("cache") or {})
        prefixes = cast(dict[str, Any], cache.get("prefixes") or {})
        value = prefixes.get(rung_id)
        return value if isinstance(value, str) else None

    async def save(
        self,
        key: str,
        state: JsonObject,
        *,
        expected_revision: str | None,
        public_reply: JsonObject | None = None,
    ) -> ConversationRecord:
        record = ConversationRecord(key=key, revision=str(len(self.records) + 1), state=state)
        self.records[key] = record
        return record


class _Transport:
    def __init__(self) -> None:
        self.requests: list[ProviderRequest] = []

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        self.requests.append(request)
        return ProviderResult(
            attempt_id=request.attempt_id,
            model=request.model,
            message={"role": "assistant", "content": "ok"},
            finish_reason="stop",
            usage=ProviderUsage(input_tokens=100, output_tokens=5),
        )


class _Telemetry:
    def __init__(self) -> None:
        self.settlements: list[RequestSettlementEvent] = []

    async def provider_attempt(self, event: ProviderAttemptEvent) -> None:
        pass

    async def settle_request(self, event: RequestSettlementEvent) -> None:
        self.settlements.append(event)


class _Clock:
    def __init__(self) -> None:
        self.now = 1_800_000_000.0

    def wall_time(self) -> float:
        return self.now

    def monotonic_time(self) -> float:
        return self.now


class _Sleeper:
    async def sleep(self, delay_seconds: float) -> None:
        pass


@pytest.mark.parametrize(
    ("decision", "expected_rung"),
    (
        (RouteDecision(choice="mimo", probabilities={"mimo": 0.95, "astra": 0.05}), "mimo"),
        (RouteDecision(choice="astra", probabilities={"astra": 0.9, "mimo": 0.1}), "astra"),
        (ProviderTransientError("oracle down"), "astra"),
    ),
)
def test_lifecycle_dispatches_to_the_rung_the_oracle_chose(
    decision: RouteDecision | Exception, expected_rung: str
) -> None:
    async def run() -> None:
        oracle = _Oracle(decision)
        transport = _Transport()
        telemetry = _Telemetry()
        ports = LifecyclePorts(
            transport=transport,
            secrets=_Secrets(),
            conversations=_Repository(),
            clock=_Clock(),
            sleeper=_Sleeper(),
            telemetry=telemetry,
            oracle=oracle,
        )
        execution = await route_turn(
            TurnRequest(
                request_id="jev-turn",
                principal_id="p",
                conversation_id="c",
                config_id="2tier_astra_mimo_jev",
                messages=_messages(),
                max_output_tokens=2000,
            ),
            ports,
        )
        assert execution.error is None
        assert execution.result is not None
        assert execution.result.rung_id == expected_rung
        assert len(oracle.requests) == 1
        assert oracle.requests[0].options.keys() == {"astra", "mimo"}
        assert (
            transport.requests[-1].model
            == {
                "astra": "openai/gpt-6-astra",
                "mimo": "openai/mimo-v2.6-pro",
            }[expected_rung]
        )
        assert execution.result.decided_by.startswith("jev")

    asyncio.run(run())
