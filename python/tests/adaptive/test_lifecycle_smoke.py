from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from pathlib import Path
from typing import Any, cast

import pytest
from pydantic import SecretStr
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.adaptive.config import ADAPTIVE_CONFIG_NAMES, load_config
from tokedex.adaptive.lifecycle import (
    LifecyclePorts,
    TurnBudget,
    TurnExecution,
    TurnRequest,
    TurnResult,
    _appended_prefix,  # pyright: ignore[reportPrivateUsage]
    route_turn,
)
from tokedex.adaptive.ports import (
    ConversationRecord,
    JsonObject,
    ProviderAttemptEvent,
    ProviderRequest,
    ProviderResult,
    ProviderTimeoutError,
    ProviderTransientError,
    ProviderUsage,
    RequestSettlementEvent,
    RevisionConflictError,
    TurnDeadlineExceededError,
)
from tokedex.adaptive.turns import estimate_messages_input_tokens
from tokedex.adaptive.wire import (
    ANTHROPIC_THINKING_BLOCKS_FIELD,
    RESPONSES_REASONING_ITEMS_FIELD,
)

_CORPUS_PATH = Path(__file__).parent / "fixtures/synthetic_lifecycle_corpus.json"


class _Secrets:
    async def resolve(self, name: str) -> SecretStr:
        return SecretStr(f"smoke-secret-for-{name}")


class _UnavailableSecrets:
    async def resolve(self, name: str) -> SecretStr:
        raise AssertionError(f"recovery must not resolve {name}")


class _Transport:
    def __init__(self, contents: list[str]) -> None:
        self.contents = list(contents)
        self.requests: list[ProviderRequest] = []
        self.deadlines: list[float | None] = []

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        assert secret.get_secret_value() == f"smoke-secret-for-{request.secret_name}"
        assert deadline is not None
        assert "api_key" not in request.request_kwargs
        assert request.request_kwargs["model"] == request.model
        if request.provider_api == "responses":
            assert "input" in request.request_kwargs
            assert request.request_kwargs["max_output_tokens"] == 64_000
        else:
            assert "messages" in request.request_kwargs
            assert request.request_kwargs["max_tokens"] == 64_000
        self.requests.append(request)
        self.deadlines.append(deadline)
        return ProviderResult(
            attempt_id=request.attempt_id,
            model=request.model,
            message={"role": "assistant", "content": self.contents.pop(0)},
            finish_reason="stop",
            usage=ProviderUsage(
                input_tokens=1_000,
                output_tokens=50,
                reasoning_tokens=25,
            ),
        )


class _FlakyTransport(_Transport):
    def __init__(self, contents: list[str], failures: int) -> None:
        super().__init__(contents)
        self.failures = failures

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        if self.failures:
            self.failures -= 1
            self.requests.append(request)
            self.deadlines.append(deadline)
            raise ProviderTransientError("synthetic transient failure")
        return await super().call(request, secret=secret, deadline=deadline)


class _RetryThenOversizedTransport(_Transport):
    def __init__(self) -> None:
        super().__init__(["oversized cheap draft"])
        self.failures = 3

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        if self.failures:
            self.failures -= 1
            self.requests.append(request)
            self.deadlines.append(deadline)
            raise ProviderTransientError("synthetic transient failure")
        result = await super().call(request, secret=secret, deadline=deadline)
        return result.model_copy(
            update={"usage": ProviderUsage(input_tokens=8_000, output_tokens=5_000)}
        )


class _TimeoutTransport(_Transport):
    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        self.requests.append(request)
        self.deadlines.append(deadline)
        raise ProviderTimeoutError("synthetic ambiguous timeout")


class _ReasoningTransport(_Transport):
    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        result = await super().call(request, secret=secret, deadline=deadline)
        return result.model_copy(
            update={
                "message": {
                    **result.message,
                    "reasoning_content": "private provider reasoning",
                }
            }
        )


class _AnthropicThinkingTransport(_Transport):
    thinking_blocks: list[JsonObject] = [
        {"type": "thinking", "thinking": "private plan", "signature": "sig-private"},
        {"type": "redacted_thinking", "data": "opaque-redacted"},
    ]

    def __init__(self) -> None:
        super().__init__([])

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        assert secret.get_secret_value() == "smoke-secret-for-ANTHROPIC_API_KEY"
        assert request.model == "anthropic/claude-opus-5"
        self.requests.append(request)
        self.deadlines.append(deadline)
        if len(self.requests) == 1:
            assert all(
                ANTHROPIC_THINKING_BLOCKS_FIELD not in message for message in request.messages
            )
            return ProviderResult(
                attempt_id=request.attempt_id,
                model=request.model,
                message={
                    "role": "assistant",
                    "content": "",
                    "reasoning_content": "private plan",
                    "tool_calls": [
                        {
                            "id": "call-1",
                            "type": "function",
                            "function": {"name": "bash", "arguments": '{"command":"pwd"}'},
                        }
                    ],
                },
                finish_reason="tool_calls",
                usage=ProviderUsage(input_tokens=100, output_tokens=20),
                metadata=cast(
                    JsonObject,
                    {ANTHROPIC_THINKING_BLOCKS_FIELD: self.thinking_blocks},
                ),
            )

        sent = cast(list[JsonObject], request.request_kwargs["messages"])
        assistant = next(message for message in sent if message.get("role") == "assistant")
        assert assistant[ANTHROPIC_THINKING_BLOCKS_FIELD] == self.thinking_blocks
        return ProviderResult(
            attempt_id=request.attempt_id,
            model=request.model,
            message={"role": "assistant", "content": "done"},
            finish_reason="stop",
            usage=ProviderUsage(input_tokens=150, output_tokens=5),
        )


class _ResponsesReasoningTransport(_Transport):
    reasoning_items: list[JsonObject] = [
        {
            "type": "reasoning",
            "id": "rs_1",
            "encrypted_content": "opaque-provider-state",
            "summary": [{"type": "summary_text", "text": "private plan"}],
        }
    ]

    def __init__(self) -> None:
        super().__init__([])

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        assert request.provider_api == "responses"
        self.requests.append(request)
        self.deadlines.append(deadline)
        if len(self.requests) == 1:
            return ProviderResult(
                attempt_id=request.attempt_id,
                model=request.model,
                message={
                    "role": "assistant",
                    "content": "",
                    "reasoning_content": "private plan",
                    "tool_calls": [
                        {
                            "id": "call-1",
                            "type": "function",
                            "function": {"name": "bash", "arguments": '{"command":"pwd"}'},
                        }
                    ],
                },
                finish_reason="tool_calls",
                usage=ProviderUsage(input_tokens=100, output_tokens=20),
                metadata=cast(
                    JsonObject,
                    {RESPONSES_REASONING_ITEMS_FIELD: self.reasoning_items},
                ),
            )

        sent = cast(list[JsonObject], request.request_kwargs["input"])
        reasoning_index = next(
            index for index, item in enumerate(sent) if item.get("type") == "reasoning"
        )
        call_index = next(
            index for index, item in enumerate(sent) if item.get("type") == "function_call"
        )
        output_index = next(
            index for index, item in enumerate(sent) if item.get("type") == "function_call_output"
        )
        assert sent[reasoning_index] == self.reasoning_items[0]
        assert reasoning_index < call_index < output_index
        return ProviderResult(
            attempt_id=request.attempt_id,
            model=request.model,
            message={"role": "assistant", "content": "done"},
            finish_reason="stop",
            usage=ProviderUsage(input_tokens=150, output_tokens=5),
        )


class _ZeroUsageTransport(_Transport):
    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        result = await super().call(request, secret=secret, deadline=deadline)
        return result.model_copy(update={"usage": ProviderUsage()})


class _AdvancingSizeGateTransport(_Transport):
    def __init__(self, clock: _Clock) -> None:
        super().__init__(["oversized cheap draft", "main replacement"])
        self.clock = clock

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        result = await super().call(request, secret=secret, deadline=deadline)
        if len(self.requests) == 1:
            self.clock.monotonic = 551.0
            return result.model_copy(
                update={"usage": ProviderUsage(input_tokens=8_000, output_tokens=5_000)}
            )
        return result.model_copy(
            update={"usage": ProviderUsage(input_tokens=8_000, output_tokens=300)}
        )


class _Repository:
    """In-memory mirror of the lazy-prefix repository contract.

    Prefix contents live in a side store, exactly as the Durable Object
    repository keeps them in shards: ``load`` returns state without them,
    ``read_prefix`` materializes one on demand, and ``save`` merges rungs the
    caller did not materialize as long as ``prefix_lengths`` vouches for them.
    """

    def __init__(self) -> None:
        self.records: dict[str, ConversationRecord] = {}
        self.prefix_store: dict[str, dict[str, str]] = {}
        self.public_replies: list[JsonObject | None] = []
        self.save_count = 0

    async def load(self, key: str) -> ConversationRecord | None:
        return self.records.get(key)

    async def read_prefix(self, key: str, rung_id: str) -> str | None:
        return self.prefix_store.get(key, {}).get(rung_id)

    async def save(
        self,
        key: str,
        state: JsonObject,
        *,
        expected_revision: str | None,
        public_reply: JsonObject | None = None,
    ) -> ConversationRecord:
        self.public_replies.append(deepcopy(public_reply))
        self.save_count += 1
        current = self.records.get(key)
        current_revision = current.revision if current else None
        if current_revision != expected_revision:
            raise RevisionConflictError
        stored_state = deepcopy(state)
        cache = cast(dict[str, Any], stored_state["cache"])
        provided = cast(dict[str, Any], cache.pop("prefixes", {}) or {})
        lengths = cast(dict[str, Any], cache.get("prefix_lengths", {}) or {})
        merged = {
            rung: prefix
            for rung, prefix in self.prefix_store.get(key, {}).items()
            if rung in lengths
        }
        merged.update({rung: p for rung, p in provided.items() if isinstance(p, str)})
        self.prefix_store[key] = merged
        cache["prefixes"] = {}
        record = ConversationRecord(
            key=key,
            revision=str(int(current_revision or "0") + 1),
            state=stored_state,
        )
        self.records[key] = record
        return record

    def to_json(self) -> str:
        return json.dumps(
            {key: record.model_dump(mode="json") for key, record in self.records.items()},
            separators=(",", ":"),
            sort_keys=True,
        )

    @classmethod
    def from_json(cls, payload: str) -> _Repository:
        repository = cls()
        decoded = cast(dict[str, JsonObject], json.loads(payload))
        repository.records = {
            key: ConversationRecord.model_validate(value) for key, value in decoded.items()
        }
        return repository


class _LoadFailingRepository(_Repository):
    async def load(self, key: str) -> ConversationRecord | None:
        raise OSError("synthetic storage read failure")


class _CorruptRepository(_Repository):
    async def load(self, key: str) -> ConversationRecord | None:
        return ConversationRecord(
            key=key,
            revision="1",
            state={"schema_version": 999},
        )


class _BlockingSettlementRepository(_Repository):
    def __init__(self) -> None:
        super().__init__()
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def save(
        self,
        key: str,
        state: JsonObject,
        *,
        expected_revision: str | None,
        public_reply: JsonObject | None = None,
    ) -> ConversationRecord:
        self.started.set()
        await self.release.wait()
        return await super().save(
            key,
            state,
            expected_revision=expected_revision,
            public_reply=public_reply,
        )


class _Clock:
    def __init__(self, wall: float) -> None:
        self.wall = wall
        self.monotonic = 10.0

    def wall_time(self) -> float:
        return self.wall

    def monotonic_time(self) -> float:
        return self.monotonic


class _Sleeper:
    def __init__(self) -> None:
        self.delays: list[float] = []

    async def sleep(self, delay_seconds: float) -> None:
        self.delays.append(delay_seconds)


class _Telemetry:
    def __init__(self) -> None:
        self.attempts: list[ProviderAttemptEvent] = []
        self.settlements: list[RequestSettlementEvent] = []

    async def provider_attempt(self, event: ProviderAttemptEvent) -> None:
        self.attempts.append(event)

    async def settle_request(self, event: RequestSettlementEvent) -> None:
        self.settlements.append(event)


class _FailingTelemetry(_Telemetry):
    async def provider_attempt(self, event: ProviderAttemptEvent) -> None:
        self.attempts.append(event)
        raise OSError("synthetic provider telemetry failure")

    async def settle_request(self, event: RequestSettlementEvent) -> None:
        self.settlements.append(event)
        raise OSError("synthetic settlement telemetry failure")


def _corpus() -> dict[str, Any]:
    return json.loads(_CORPUS_PATH.read_text())


def test_appended_prefix_matches_the_full_dump() -> None:
    older: list[JsonObject] = [
        {"role": "system", "content": "s"},
        {"role": "user", "content": "ü1"},
    ]
    newer: list[JsonObject] = [
        *older,
        {"role": "assistant", "content": "a1"},
        {"role": "user", "content": "u2"},
    ]
    stored = json.dumps(older, separators=(",", ":"), ensure_ascii=False)

    assert _appended_prefix(stored, len(older), newer) == json.dumps(
        newer, separators=(",", ":"), ensure_ascii=False
    )
    assert _appended_prefix(stored, len(older), older) == stored

    # A tail serialized differently (key order drift) falls back to a full dump.
    drifted = json.dumps(
        [older[0], {"content": "ü1", "role": "user"}], separators=(",", ":"), ensure_ascii=False
    )
    assert _appended_prefix(drifted, 2, newer) is None
    assert _appended_prefix(None, 2, newer) is None
    assert _appended_prefix(stored, 0, newer) is None
    assert _appended_prefix(stored, len(newer) + 1, newer) is None
    assert _appended_prefix("not json", 2, newer) is None

    # Replaced transient instructions mutate the HEAD while the tail still
    # matches; full shared-region verification must reject the append.
    old_instructions: list[JsonObject] = [{"role": "system", "content": "old rules"}, *older]
    new_instructions: list[JsonObject] = [
        {"role": "system", "content": "new rules"},
        *older,
        {"role": "user", "content": "u2"},
    ]
    stored_with_instructions = json.dumps(
        old_instructions, separators=(",", ":"), ensure_ascii=False
    )
    assert (
        _appended_prefix(stored_with_instructions, len(old_instructions), new_instructions) is None
    )
    same_instructions: list[JsonObject] = [
        {"role": "system", "content": "old rules"},
        *older,
        {"role": "user", "content": "u2"},
    ]
    assert _appended_prefix(
        stored_with_instructions, len(old_instructions), same_instructions
    ) == json.dumps(same_instructions, separators=(",", ":"), ensure_ascii=False)

    # A mutation BETWEEN head and tail - a rewritten tool-call ID that the
    # transcript fingerprints deliberately ignore - must also reject.
    tool_turns: list[JsonObject] = [
        {"role": "system", "content": "s"},
        {
            "role": "assistant",
            "tool_calls": [{"id": "call-old", "function": {"name": "exec", "arguments": "{}"}}],
        },
        {"role": "tool", "tool_call_id": "call-old", "content": "ok"},
        {"role": "user", "content": "next"},
    ]
    stored_tools = json.dumps(tool_turns, separators=(",", ":"), ensure_ascii=False)
    rewritten: list[JsonObject] = json.loads(stored_tools.replace("call-old", "call-new"))
    rewritten.append({"role": "user", "content": "more"})
    assert _appended_prefix(stored_tools, len(tool_turns), rewritten) is None


@pytest.mark.asyncio
async def test_every_config_three_turn_source_lifecycle_smoke_with_restart() -> None:
    """One tiny matched sequence per config; no cohorts, repeats, or quality eval."""
    corpus = _corpus()
    # The corpus encodes heuristic decisions; decision-model configs are covered
    # by tests/adaptive/test_jev.py with a fake oracle instead.
    heuristic_configs = [name for name in ADAPTIVE_CONFIG_NAMES if load_config(name).jev is None]
    for config_id in heuristic_configs:
        repository = _Repository()
        telemetry = _Telemetry()
        sleeper = _Sleeper()
        transport = _Transport([step["provider_content"] for step in corpus["steps"]])
        clock = _Clock(1_800_000_000.0)
        ports = LifecyclePorts(
            transport=transport,
            secrets=_Secrets(),
            conversations=repository,
            clock=clock,
            sleeper=sleeper,
            telemetry=telemetry,
        )

        messages: list[dict[str, Any]] = [{"role": "system", "content": corpus["system"]}]
        executions: list[TurnExecution] = []
        results: list[TurnResult] = []
        for turn_index, step in enumerate(corpus["steps"]):
            messages.append({"role": "user", "content": step["user_content"]})
            execution = await route_turn(
                TurnRequest(
                    request_id=f"{config_id}-request-{turn_index}",
                    principal_id="smoke-principal",
                    conversation_id=f"{config_id}-conversation",
                    config_id=config_id,
                    messages=messages,
                    tools=corpus["public_request"]["tools"],
                    tool_choice=corpus["public_request"]["tool_choice"],
                    parallel_tool_calls=False,
                    max_output_tokens=corpus["public_request"]["max_tokens"],
                ),
                ports,
            )
            assert execution.error is None
            assert execution.result is not None
            assert execution.state.transcript_fingerprints == []
            assert execution.state.transcript_length == len(messages) + 1
            assert execution.state.transcript_rolling_hash is not None
            executions.append(execution)
            results.append(execution.result)
            assert transport.requests[-1].request_kwargs["parallel_tool_calls"] is False
            # The stored prefix must stay byte-identical to a canonical dump of
            # its own parse whichever path built it - the same-rung append or
            # the full re-serialization.
            for rung_id, stored in execution.state.cache.prefixes.items():
                assert isinstance(stored, str)
                parsed = cast(list[Any], json.loads(stored))
                assert isinstance(parsed, list)
                assert len(parsed) == execution.state.cache.prefix_lengths[rung_id]
                assert stored == json.dumps(parsed, separators=(",", ":"), ensure_ascii=False)
            messages.append(execution.result.message)
            clock.wall += 5.0

            if turn_index == 1:
                # Serialize the value exactly as a storage boundary would, then
                # restore it into a fresh repository and fresh runtime ports.
                serialized_repository = repository.to_json()
                previous_repository = repository
                repository = _Repository.from_json(serialized_repository)
                assert repository is not previous_repository
                assert repository.to_json() == serialized_repository
                transport = _Transport([corpus["steps"][2]["provider_content"]])
                clock = _Clock(clock.wall)
                ports = LifecyclePorts(
                    transport=transport,
                    secrets=_Secrets(),
                    conversations=repository,
                    clock=clock,
                    sleeper=sleeper,
                    telemetry=telemetry,
                )

        expected_roles = [step["expected"]["route_role"] for step in corpus["steps"]]
        assert [result.rung_role for result in results] == expected_roles
        assert [result.task_class.value for result in results] == [
            step["expected"]["task_class"] for step in corpus["steps"]
        ]
        assert [result.decided_by for result in results] == [
            step["expected"]["decided_by"] for step in corpus["steps"]
        ]

        profile = corpus["config_profiles"][config_id]
        assert [result.provider_api for result in results] == [
            profile[role]["api"] for role in expected_roles
        ]
        assert [result.provider_model for result in results] == [
            profile[role]["model"] for role in expected_roles
        ]
        assert executions[-1].state.revision == 3
        assert set(executions[-1].state.cache.route) == {
            profile["main"]["id"],
            profile["cheap"]["id"],
        }
        assert executions[-1].state.loop is not None
        assert executions[-1].state.loop.novelty_base_shingle_digests
        assert len(telemetry.settlements) == 3
        assert all(event.status == "success" for event in telemetry.settlements)
        assert len(telemetry.attempts) == 3
        assert sleeper.delays == []

        expected_costs = corpus["expected_trace_costs"][config_id]
        for event, expected_cost in zip(telemetry.attempts, expected_costs, strict=True):
            assert {
                key: event.attributes[key]
                for key in (
                    "cost_usd",
                    "cost_usd_flat",
                    "cost_usd_actual",
                    "cost_usd_isolated",
                )
            } == expected_cost


@pytest.mark.asyncio
async def test_lifecycle_smoke_retries_transient_provider_errors_once_per_attempt() -> None:
    corpus = _corpus()
    transport = _FlakyTransport([corpus["steps"][0]["provider_content"]], failures=2)
    repository = _Repository()
    telemetry = _Telemetry()
    sleeper = _Sleeper()
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=_Clock(1_800_000_000.0),
        sleeper=sleeper,
        telemetry=telemetry,
    )
    execution = await route_turn(
        TurnRequest(
            request_id="retry-smoke",
            principal_id="smoke-principal",
            conversation_id="retry-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                {"role": "system", "content": corpus["system"]},
                {"role": "user", "content": corpus["steps"][0]["user_content"]},
            ],
            max_output_tokens=2_048,
            received_at_monotonic=5.0,
        ),
        ports,
    )

    assert execution.error is None
    assert execution.result is not None
    assert execution.result.provider_attempt_count == 3
    assert [event.attributes["status"] for event in telemetry.attempts] == [
        "error",
        "error",
        "success",
    ]
    assert sleeper.delays == [2.0, 6.0]
    assert transport.deadlines == [550.0, 550.0, 550.0]
    assert len(telemetry.settlements) == 1
    assert telemetry.settlements[0].provider_attempt_count == 3


@pytest.mark.asyncio
async def test_provider_attempt_cap_is_shared_with_regeneration() -> None:
    transport = _RetryThenOversizedTransport()
    execution = await route_turn(
        TurnRequest(
            request_id="attempt-cap",
            principal_id="smoke-principal",
            conversation_id="attempt-cap",
            config_id="2tier_sol_ds_mid",
            received_at_monotonic=0.0,
            messages=[
                {"role": "system", "content": "You are a synthetic coding agent."},
                {"role": "user", "content": "Inspect the repository."},
                {"role": "assistant", "content": "```bash\nls -la\n```"},
                {"role": "user", "content": "artifact.txt src tests"},
            ],
            max_output_tokens=2_048,
        ),
        LifecyclePorts(
            transport=transport,
            secrets=_Secrets(),
            conversations=_Repository(),
            clock=_Clock(1_800_000_000.0),
            sleeper=_Sleeper(),
            telemetry=_Telemetry(),
        ),
    )

    assert execution.result is None
    assert execution.error is not None
    assert execution.error.error_type == "ProviderRejectedError"
    assert len(transport.requests) == 4


@pytest.mark.parametrize(
    ("repository_type", "error_type"),
    [
        (_LoadFailingRepository, "OSError"),
        (_CorruptRepository, "ValidationError"),
    ],
)
@pytest.mark.asyncio
async def test_pre_route_storage_failures_settle_once_without_provider_calls(
    repository_type: type[_Repository],
    error_type: str,
) -> None:
    corpus = _corpus()
    repository = repository_type()
    telemetry = _Telemetry()
    transport = _Transport([corpus["steps"][0]["provider_content"]])
    execution = await route_turn(
        TurnRequest(
            request_id=f"pre-route-{error_type}",
            principal_id="smoke-principal",
            conversation_id="pre-route-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                {"role": "system", "content": corpus["system"]},
                {"role": "user", "content": corpus["steps"][0]["user_content"]},
            ],
            max_output_tokens=2_048,
        ),
        LifecyclePorts(
            transport=transport,
            secrets=_Secrets(),
            conversations=repository,
            clock=_Clock(1_800_000_000.0),
            sleeper=_Sleeper(),
            telemetry=telemetry,
        ),
    )

    assert execution.result is None
    assert execution.error is not None
    assert execution.error.error_type == error_type
    assert repository.save_count == 0
    assert transport.requests == []
    assert len(telemetry.settlements) == 1
    assert telemetry.settlements[0].status == "error"
    assert telemetry.settlements[0].provider_attempt_count == 0


@pytest.mark.asyncio
async def test_telemetry_failures_do_not_overturn_success_or_persist_twice() -> None:
    corpus = _corpus()
    repository = _Repository()
    telemetry = _FailingTelemetry()
    transport = _Transport([corpus["steps"][0]["provider_content"]])
    execution = await route_turn(
        TurnRequest(
            request_id="telemetry-failure",
            principal_id="smoke-principal",
            conversation_id="telemetry-failure-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                {"role": "system", "content": corpus["system"]},
                {"role": "user", "content": corpus["steps"][0]["user_content"]},
            ],
            max_output_tokens=2_048,
        ),
        LifecyclePorts(
            transport=transport,
            secrets=_Secrets(),
            conversations=repository,
            clock=_Clock(1_800_000_000.0),
            sleeper=_Sleeper(),
            telemetry=telemetry,
        ),
    )

    assert execution.error is None
    assert execution.result is not None
    assert repository.save_count == 1
    assert len(telemetry.attempts) == 1
    assert len(telemetry.settlements) == 1
    assert telemetry.settlements[0].status == "success"


@pytest.mark.asyncio
async def test_client_cancellation_does_not_interrupt_paid_result_settlement() -> None:
    corpus = _corpus()
    repository = _BlockingSettlementRepository()
    task = asyncio.create_task(
        route_turn(
            TurnRequest(
                request_id="cancel-during-settlement",
                principal_id="smoke-principal",
                conversation_id="cancel-during-settlement",
                config_id="2tier_sol_ds_mid",
                messages=[
                    {"role": "system", "content": corpus["system"]},
                    {"role": "user", "content": corpus["steps"][0]["user_content"]},
                ],
                max_output_tokens=64_000,
                received_at_monotonic=5.0,
            ),
            LifecyclePorts(
                transport=_Transport([corpus["steps"][0]["provider_content"]]),
                secrets=_Secrets(),
                conversations=repository,
                clock=_Clock(1_800_000_000.0),
                sleeper=_Sleeper(),
                telemetry=_Telemetry(),
            ),
        )
    )
    await repository.started.wait()
    task.cancel()
    await asyncio.sleep(0)
    repository.release.set()

    execution = await task

    assert execution.error is None
    assert execution.result is not None
    assert repository.save_count == 1


@pytest.mark.asyncio
async def test_client_cancellation_does_not_interrupt_canonical_result_fence() -> None:
    corpus = _corpus()
    repository = _Repository()
    started = asyncio.Event()
    release = asyncio.Event()
    persisted: list[ProviderResult] = []

    async def persist_result(result: ProviderResult) -> None:
        started.set()
        await release.wait()
        persisted.append(result)

    task = asyncio.create_task(
        route_turn(
            TurnRequest(
                request_id="cancel-during-result-fence",
                principal_id="smoke-principal",
                conversation_id="cancel-during-result-fence",
                config_id="2tier_sol_ds_mid",
                messages=[
                    {"role": "system", "content": corpus["system"]},
                    {"role": "user", "content": corpus["steps"][0]["user_content"]},
                ],
                max_output_tokens=64_000,
                received_at_monotonic=5.0,
            ),
            LifecyclePorts(
                transport=_Transport([corpus["steps"][0]["provider_content"]]),
                secrets=_Secrets(),
                conversations=repository,
                clock=_Clock(1_800_000_000.0),
                sleeper=_Sleeper(),
                telemetry=_Telemetry(),
                on_provider_result=persist_result,
            ),
        )
    )
    await asyncio.wait_for(started.wait(), timeout=HANG_LIMIT_SECONDS)
    task.cancel()
    await asyncio.sleep(0)
    release.set()

    execution = await task

    assert execution.error is None
    assert execution.result is not None
    assert len(persisted) == 1
    assert repository.save_count == 1


@pytest.mark.asyncio
async def test_portable_timeout_is_not_retried_and_uses_one_attempt_deadline() -> None:
    corpus = _corpus()
    repository = _Repository()
    telemetry = _Telemetry()
    sleeper = _Sleeper()
    transport = _TimeoutTransport([])
    execution = await route_turn(
        TurnRequest(
            request_id="timeout",
            principal_id="smoke-principal",
            conversation_id="timeout-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                {"role": "system", "content": corpus["system"]},
                {"role": "user", "content": corpus["steps"][0]["user_content"]},
            ],
            received_at_monotonic=5.0,
        ),
        LifecyclePorts(
            transport=transport,
            secrets=_Secrets(),
            conversations=repository,
            clock=_Clock(1_800_000_000.0),
            sleeper=sleeper,
            telemetry=telemetry,
        ),
    )

    assert execution.result is None
    assert execution.error is not None
    assert execution.error.code == "provider_outcome_unknown"
    assert execution.error.error_type == "ProviderTimeoutError"
    assert len(transport.requests) == 1
    assert transport.deadlines == [550.0]
    assert sleeper.delays == []
    assert repository.save_count == 1
    assert len(telemetry.attempts) == 1
    assert telemetry.attempts[0].attributes["retryable"] is False
    assert len(telemetry.settlements) == 1
    assert telemetry.settlements[0].provider_attempt_count == 1


def test_turn_budget_caps_attempts_and_preserves_settlement_reserve() -> None:
    budget = TurnBudget(deadline=2_100.0)

    assert budget.provider_deadline == 2_070.0
    assert budget.attempt_deadline(100.0, 3_000.0) == 2_070.0
    assert budget.permits_retry(2_000.0, 2.0) is True
    assert budget.permits_retry(2_009.0, 2.0) is False


def test_turn_budget_requires_a_minimum_window_only_for_retries() -> None:
    budget = TurnBudget(deadline=2_100.0)

    assert budget.attempt_deadline(2_011.0, 300.0) == 2_070.0
    with pytest.raises(TurnDeadlineExceededError, match="public turn deadline expired"):
        budget.attempt_deadline(2_011.0, 300.0, retry=True)


@pytest.mark.asyncio
async def test_recovered_result_settles_in_reserve_without_provider_or_secret() -> None:
    corpus = _corpus()
    repository = _Repository()
    clock = _Clock(1_800_000_000.0)
    clock.monotonic = 2_080.0
    transport = _Transport([])
    telemetry = _Telemetry()
    recovered = ProviderResult(
        attempt_id="persisted-attempt",
        model="openai/deepseek-v4-pro",
        message={"role": "assistant", "content": "persisted answer"},
        finish_reason="stop",
        usage=ProviderUsage(input_tokens=100, output_tokens=10),
    )

    execution = await route_turn(
        TurnRequest(
            request_id="recover-in-reserve",
            principal_id="smoke-principal",
            conversation_id="recover-in-reserve",
            config_id="2tier_sol_ds_mid",
            messages=[
                {"role": "system", "content": corpus["system"]},
                {"role": "user", "content": corpus["steps"][0]["user_content"]},
            ],
            max_output_tokens=64_000,
            received_at_monotonic=0.0,
        ),
        LifecyclePorts(
            transport=transport,
            secrets=_UnavailableSecrets(),
            conversations=repository,
            clock=clock,
            sleeper=_Sleeper(),
            telemetry=telemetry,
            recovered_provider_results=[recovered],
        ),
    )

    assert execution.error is None
    assert execution.result is not None
    assert execution.result.message["content"] == "persisted answer"
    assert execution.result.provider_model == "openai/deepseek-v4-pro"
    assert execution.result.rung_role == "cheap"
    assert execution.state.regeneration_count == 0
    assert execution.result.provider_attempt_count == 0
    assert execution.result.billed_usage == ProviderUsage()
    assert transport.requests == []
    assert telemetry.attempts == []
    assert telemetry.settlements[-1].provider_attempt_count == 0
    assert telemetry.settlements[-1].usage == ProviderUsage()
    assert repository.save_count == 1


@pytest.mark.asyncio
async def test_recovered_size_gated_result_dispatches_replacement_without_rebilling() -> None:
    corpus = _corpus()
    repository = _Repository()
    clock = _Clock(1_800_000_000.0)
    transport = _Transport(["regenerated answer"])
    telemetry = _Telemetry()
    recovered = ProviderResult(
        attempt_id="original-request:1",
        model="openai/deepseek-v4-pro",
        message={"role": "assistant", "content": "oversized draft"},
        finish_reason="stop",
        usage=ProviderUsage(input_tokens=100, output_tokens=100_000),
    )

    execution = await route_turn(
        TurnRequest(
            request_id="recovered-size-gate",
            principal_id="smoke-principal",
            conversation_id="recovered-size-gate",
            config_id="2tier_sol_ds_mid",
            max_output_tokens=64_000,
            messages=[
                {"role": "system", "content": corpus["system"]},
                {"role": "user", "content": corpus["steps"][0]["user_content"]},
            ],
            received_at_monotonic=0.0,
        ),
        LifecyclePorts(
            transport=transport,
            secrets=_Secrets(),
            conversations=repository,
            clock=clock,
            sleeper=_Sleeper(),
            telemetry=telemetry,
            recovered_provider_results=[recovered],
        ),
    )

    assert execution.error is None
    assert execution.result is not None
    assert execution.result.message["content"] == "regenerated answer"
    assert execution.result.provider_model == "openai/gpt-5.6-sol"
    assert execution.result.provider_attempt_count == 1
    assert execution.result.billed_usage == ProviderUsage(
        input_tokens=1_000,
        output_tokens=50,
        reasoning_tokens=25,
    )
    assert execution.state.regeneration_count == 1
    assert [request.attempt_id for request in transport.requests] == ["recovered-size-gate:2"]
    assert [event.attempt_id for event in telemetry.attempts] == ["recovered-size-gate:2"]
    assert telemetry.settlements[-1].provider_attempt_count == 1


@pytest.mark.asyncio
async def test_completed_state_reopens_on_a_later_request() -> None:
    corpus = _corpus()
    repository = _Repository()
    telemetry = _Telemetry()
    transport = _Transport(
        [
            '{"commands": [], "task_complete": true}',
            "Unexpected post-completion reply.",
        ]
    )
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=_Clock(1_800_000_000.0),
        sleeper=_Sleeper(),
        telemetry=telemetry,
    )
    messages: list[JsonObject] = [
        {"role": "system", "content": corpus["system"]},
        {"role": "user", "content": corpus["steps"][0]["user_content"]},
    ]
    first = await route_turn(
        TurnRequest(
            request_id="completed-1",
            principal_id="smoke-principal",
            conversation_id="completed-conversation",
            config_id="2tier_sol_ds_mid",
            messages=messages,
            max_output_tokens=2_048,
        ),
        ports,
    )
    assert first.result is not None
    assert first.state.completed is True

    messages.extend(
        [
            first.result.message,
            {"role": "user", "content": "Unexpected continuation."},
        ]
    )
    second = await route_turn(
        TurnRequest(
            request_id="completed-2",
            principal_id="smoke-principal",
            conversation_id="completed-conversation",
            config_id="2tier_sol_ds_mid",
            messages=messages,
            max_output_tokens=2_048,
        ),
        ports,
    )

    assert second.result is not None
    assert second.state.completed is False
    assert len(telemetry.settlements) == 2


@pytest.mark.asyncio
async def test_missing_usage_fallback_drives_size_gate_and_billed_totals() -> None:
    corpus = _corpus()
    oversized = "x" * 16_004
    final = "main replacement"
    transport = _ZeroUsageTransport([oversized, final])
    repository = _Repository()
    telemetry = _Telemetry()
    messages: list[JsonObject] = [
        {"role": "system", "content": corpus["system"]},
        {"role": "user", "content": corpus["steps"][0]["user_content"]},
        {"role": "assistant", "content": corpus["steps"][0]["provider_content"]},
        {"role": "user", "content": corpus["steps"][1]["user_content"]},
    ]

    execution = await route_turn(
        TurnRequest(
            request_id="usage-fallback-size-gate",
            principal_id="smoke-principal",
            conversation_id="usage-fallback-conversation",
            config_id="2tier_sol_ds_mid",
            messages=messages,
            max_output_tokens=64_000,
        ),
        LifecyclePorts(
            transport=transport,
            secrets=_Secrets(),
            conversations=repository,
            clock=_Clock(1_800_000_000.0),
            sleeper=_Sleeper(),
            telemetry=telemetry,
        ),
    )

    assert execution.error is None
    assert execution.result is not None
    assert [request.model for request in transport.requests] == [
        "openai/deepseek-v4-pro",
        "openai/gpt-5.6-sol",
    ]
    assert telemetry.attempts[0].attributes["size_gated"] is True
    fallback_input = estimate_messages_input_tokens(messages)
    assert execution.result.billed_usage == ProviderUsage(
        input_tokens=fallback_input * 2,
        output_tokens=len(oversized) // 4 + len(final) // 4,
    )
    assert execution.state.size_gate_regens == 1
    assert len(telemetry.settlements) == 1


@pytest.mark.asyncio
async def test_changed_opening_resumes_from_served_reply_and_preserves_state() -> None:
    repository = _Repository()
    telemetry = _Telemetry()
    transport = _Transport(["```bash\npytest\n```", "main continuation"])
    clock = _Clock(1_800_000_000.0)
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=telemetry,
    )
    opening: list[JsonObject] = [
        {"role": "system", "content": "You are a synthetic coding agent."},
        {"role": "user", "content": "Fix the failing build. Current terminal state: $"},
    ]
    first = await route_turn(
        TurnRequest(
            request_id="resume-first",
            principal_id="smoke-principal",
            conversation_id="resume-conversation",
            config_id="2tier_sol_ds_mid",
            messages=opening,
            max_output_tokens=2_048,
        ),
        ports,
    )
    assert first.result is not None
    first_trace_id = first.state.identity.trace_id
    first_started_at = first.state.started_at_epoch_s
    first_reply_fingerprints = list(first.state.reply_fingerprints)

    clock.wall += 5.0
    resumed = await route_turn(
        TurnRequest(
            request_id="resume-second",
            principal_id="smoke-principal",
            conversation_id="resume-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                {"role": "system", "content": "You are a synthetic coding agent."},
                {
                    "role": "user",
                    "content": "Same task with a reworded opening. Current terminal state: #",
                },
                first.result.message,
                {"role": "user", "content": "Traceback: AssertionError"},
            ],
            max_output_tokens=2_048,
        ),
        ports,
    )

    assert resumed.error is None
    assert resumed.result is not None
    assert len(transport.requests) == 2
    assert resumed.state.identity.trace_id == first_trace_id
    assert resumed.state.started_at_epoch_s == first_started_at
    assert resumed.state.reply_fingerprints[:1] == first_reply_fingerprints
    assert [event.status for event in telemetry.settlements] == ["success", "success"]


@pytest.mark.asyncio
async def test_resume_rewrite_between_head_and_tail_rebuilds_the_prefix() -> None:
    # conversation_resume can accept a transcript whose FIRST user message was
    # reworded while the served replies and the message at the old prefix
    # boundary are retained - a rewrite the append path's head and tail checks
    # cannot see. The settle must re-dump the full prefix on such a turn.
    repository = _Repository()
    transport = _Transport(["```bash\npytest\n```", "second reply", "third reply"])
    clock = _Clock(1_800_000_000.0)
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=_Telemetry(),
    )
    system: JsonObject = {"role": "system", "content": "You are a synthetic coding agent."}
    original = "Fix the failing build. Current terminal state: $"
    reworded = "Same task with a reworded opening. Current terminal state: #"
    first = await route_turn(
        TurnRequest(
            request_id="resume-mid-1",
            principal_id="smoke-principal",
            conversation_id="resume-mid-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[system, {"role": "user", "content": original}],
            max_output_tokens=2_048,
        ),
        ports,
    )
    assert first.result is not None
    clock.wall += 5.0
    boundary_user: JsonObject = {"role": "user", "content": "Traceback: AssertionError"}
    second = await route_turn(
        TurnRequest(
            request_id="resume-mid-2",
            principal_id="smoke-principal",
            conversation_id="resume-mid-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                system,
                {"role": "user", "content": original},
                first.result.message,
                boundary_user,
            ],
            max_output_tokens=2_048,
        ),
        ports,
    )
    assert second.result is not None
    clock.wall += 5.0
    third = await route_turn(
        TurnRequest(
            request_id="resume-mid-3",
            principal_id="smoke-principal",
            conversation_id="resume-mid-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                system,
                {"role": "user", "content": reworded},
                first.result.message,
                boundary_user,
                second.result.message,
                {"role": "user", "content": "Traceback: AssertionError in test_two"},
            ],
            max_output_tokens=2_048,
        ),
        ports,
    )
    assert third.error is None
    assert third.result is not None

    current = third.state.current_rung
    assert current is not None
    stored = third.state.cache.prefixes[current]
    assert isinstance(stored, str)
    assert reworded in stored
    assert original not in stored


@pytest.mark.asyncio
async def test_each_provider_attempt_and_regeneration_gets_fresh_deadline() -> None:
    clock = _Clock(1_800_000_000.0)
    clock.monotonic = 10.0
    transport = _AdvancingSizeGateTransport(clock)
    execution = await route_turn(
        TurnRequest(
            request_id="fresh-deadline-size-gate",
            principal_id="smoke-principal",
            conversation_id="fresh-deadline-conversation",
            config_id="2tier_sol_ds_mid",
            received_at_monotonic=0.0,
            messages=[
                {"role": "system", "content": "You are a synthetic coding agent."},
                {"role": "user", "content": "Inspect the repository."},
                {"role": "assistant", "content": "```bash\nls -la\n```"},
                {"role": "user", "content": "artifact.txt src tests"},
            ],
            max_output_tokens=2_048,
        ),
        LifecyclePorts(
            transport=transport,
            secrets=_Secrets(),
            conversations=_Repository(),
            clock=clock,
            sleeper=_Sleeper(),
            telemetry=_Telemetry(),
        ),
    )

    assert execution.error is None
    assert execution.result is not None
    assert execution.result.rung_role == "main"
    assert [request.model for request in transport.requests] == [
        "openai/deepseek-v4-pro",
        "openai/gpt-5.6-sol",
    ]
    assert transport.deadlines == [550.0, 1_091.0]


@pytest.mark.asyncio
async def test_idle_conversation_resets_routing_state_after_two_hours() -> None:
    repository = _Repository()
    clock = _Clock(1_800_000_000.0)
    transport = _Transport(["```bash\nls -la\n```", "cheap after idle reset"])
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=_Telemetry(),
    )
    opening: list[JsonObject] = [
        {"role": "system", "content": "You are a synthetic coding agent."},
        {"role": "user", "content": "Inspect the repository."},
    ]
    first = await route_turn(
        TurnRequest(
            request_id="idle-first",
            principal_id="smoke-principal",
            conversation_id="idle-conversation",
            config_id="2tier_sol_ds_mid",
            messages=opening,
            max_output_tokens=2_048,
        ),
        ports,
    )
    assert first.result is not None
    first_trace_id = first.state.identity.trace_id
    ((key, record),) = repository.records.items()
    stale_state = deepcopy(record.state)
    stale_state["consecutive_cheap"] = 8
    repository.records[key] = record.model_copy(update={"state": stale_state})

    clock.wall += 7_201.0
    resumed = await route_turn(
        TurnRequest(
            request_id="idle-second",
            principal_id="smoke-principal",
            conversation_id="idle-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                *opening,
                first.result.message,
                {"role": "user", "content": "artifact.txt src tests"},
            ],
            max_output_tokens=2_048,
        ),
        ports,
    )

    assert resumed.error is None
    assert resumed.result is not None
    assert resumed.result.rung_role == "cheap"
    assert resumed.result.decided_by == "size:other"
    assert resumed.state.consecutive_cheap == 1
    assert resumed.state.identity.trace_id != first_trace_id
    assert resumed.state.started_at_epoch_s == clock.wall


@pytest.mark.asyncio
async def test_divergent_transcript_without_served_reply_starts_fresh_state() -> None:
    repository = _Repository()
    telemetry = _Telemetry()
    first_messages: list[JsonObject] = [
        {"role": "system", "content": "You are a synthetic coding agent."},
        {"role": "user", "content": "Inspect the repository."},
    ]
    ports = LifecyclePorts(
        transport=_Transport(
            [
                '{"commands":[{"keystrokes":"ls"}],"task_complete":false}',
                "fresh instance reply",
            ]
        ),
        secrets=_Secrets(),
        conversations=repository,
        clock=_Clock(1_800_000_000.0),
        sleeper=_Sleeper(),
        telemetry=telemetry,
    )
    request = TurnRequest(
        request_id="valid-turn",
        principal_id="smoke-principal",
        conversation_id="divergent-transcript",
        config_id="2tier_sol_ds_mid",
        messages=first_messages,
        max_output_tokens=2_048,
    )
    first = await route_turn(request, ports)
    assert first.result is not None
    assert repository.public_replies == [first.result.message]
    first_trace_id = first.state.identity.trace_id
    first_reply_fingerprint = first.state.reply_fingerprints[0]
    saves_before = repository.save_count

    divergent_messages: list[JsonObject] = [
        *first_messages,
        {"role": "assistant", "content": "a different prior reply"},
        {"role": "user", "content": "Continue."},
    ]
    restarted = await route_turn(
        request.model_copy(
            update={
                "request_id": "divergent-turn",
                "messages": divergent_messages,
            }
        ),
        ports,
    )

    assert restarted.error is None
    assert restarted.result is not None
    assert restarted.state.identity.trace_id != first_trace_id
    assert first_reply_fingerprint not in restarted.state.reply_fingerprints
    assert repository.save_count == saves_before + 1
    assert [event.status for event in telemetry.settlements] == ["success", "success"]


@pytest.mark.asyncio
async def test_successful_request_replay_returns_persisted_answer_after_restart() -> None:
    repository = _Repository()
    telemetry = _Telemetry()
    transport = _Transport(["persisted answer", "continued answer"])
    clock = _Clock(1_800_000_000.0)
    messages: list[JsonObject] = [
        {"role": "system", "content": "You are a synthetic coding agent."},
        {"role": "user", "content": "Inspect the repository."},
    ]
    request = TurnRequest(
        request_id="lost-response-first",
        principal_id="smoke-principal",
        conversation_id="lost-response-conversation",
        config_id="2tier_sol_ds_mid",
        messages=messages,
        max_output_tokens=2_048,
    )
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=telemetry,
    )

    first = await route_turn(request, ports)
    assert first.result is not None
    first_trace_id = first.state.identity.trace_id

    repository = _Repository.from_json(repository.to_json())
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=telemetry,
    )
    clock.wall += 1.0
    replay = await route_turn(
        request.model_copy(update={"request_id": "lost-response-retry"}),
        ports,
    )

    assert replay.error is None
    assert replay.result is not None
    assert replay.result.replayed is True
    assert replay.result.billed_usage == ProviderUsage()
    assert (
        replay.result.model_copy(
            update={"replayed": False, "billed_usage": first.result.billed_usage}
        )
        == first.result
    )
    assert repository.public_replies == [first.result.message]
    assert replay.state.identity.trace_id == first_trace_id
    assert len(transport.requests) == 1
    assert telemetry.settlements[-1].provider_attempt_count == 0
    assert telemetry.settlements[-1].attributes["replayed"] is True

    clock.wall += 1.0
    continued = await route_turn(
        request.model_copy(
            update={
                "request_id": "lost-response-continuation",
                "messages": [
                    *messages,
                    first.result.message,
                    {"role": "user", "content": "Continue."},
                ],
            }
        ),
        ports,
    )

    assert continued.error is None
    assert continued.result is not None
    assert continued.result.message["content"] == "continued answer"
    assert continued.state.identity.trace_id == first_trace_id
    assert len(transport.requests) == 2


@pytest.mark.asyncio
async def test_transcript_identity_does_not_replay_independent_identical_requests() -> None:
    repository = _Repository()
    telemetry = _Telemetry()
    transport = _Transport(["first answer", "independent answer"])
    clock = _Clock(1_800_000_000.0)
    request = TurnRequest(
        request_id="stateless-first",
        principal_id="smoke-principal",
        conversation_id="transcript-derived-conversation",
        config_id="2tier_sol_ds_mid",
        messages=[
            {"role": "system", "content": "You are a synthetic coding agent."},
            {"role": "user", "content": "Inspect the repository."},
        ],
        max_output_tokens=2_048,
        request_replay_safe=False,
    )
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=telemetry,
    )

    first = await route_turn(request, ports)
    clock.wall += 1.0
    second = await route_turn(
        request.model_copy(update={"request_id": "stateless-second"}),
        ports,
    )

    assert first.result is not None
    assert second.result is not None
    assert second.result.message["content"] == "independent answer"
    assert second.state.identity.trace_id != first.state.identity.trace_id
    assert len(transport.requests) == 2
    assert [event.provider_attempt_count for event in telemetry.settlements] == [1, 1]
    assert not any(event.attributes.get("replayed") is True for event in telemetry.settlements)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "request_update",
    (
        {"max_output_tokens": 1_024},
        {"parallel_tool_calls": False},
        {"transient_instructions": [{"role": "system", "content": "Replacement."}]},
    ),
)
async def test_request_replay_requires_identical_non_message_controls(
    request_update: dict[str, object],
) -> None:
    repository = _Repository()
    transport = _Transport(["first answer", "different-control answer"])
    request = TurnRequest(
        request_id="replay-controls-first",
        principal_id="smoke-principal",
        conversation_id="replay-controls-conversation",
        config_id="2tier_sol_ds_mid",
        messages=[
            {"role": "system", "content": "You are a synthetic coding agent."},
            {"role": "user", "content": "Inspect the repository."},
        ],
        max_output_tokens=2_048,
    )
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=_Clock(1_800_000_000.0),
        sleeper=_Sleeper(),
        telemetry=_Telemetry(),
    )

    first = await route_turn(request, ports)
    changed = await route_turn(
        request.model_copy(
            update={
                "request_id": "replay-controls-changed",
                **request_update,
            }
        ),
        ports,
    )

    assert first.result is not None
    assert changed.result is not None
    assert changed.result.message["content"] == "different-control answer"
    assert len(transport.requests) == 2


@pytest.mark.asyncio
async def test_private_reasoning_is_retained_for_history_but_not_returned() -> None:
    repository = _Repository()
    execution = await route_turn(
        TurnRequest(
            request_id="reasoning-turn",
            principal_id="smoke-principal",
            conversation_id="reasoning-conversation",
            config_id="2tier_kimik3_dsflash",
            messages=[
                {"role": "system", "content": "You are a synthetic coding agent."},
                {"role": "user", "content": "Inspect the repository."},
            ],
            max_output_tokens=2_048,
        ),
        LifecyclePorts(
            transport=_ReasoningTransport(["I will inspect the repository."]),
            secrets=_Secrets(),
            conversations=repository,
            clock=_Clock(1_800_000_000.0),
            sleeper=_Sleeper(),
            telemetry=_Telemetry(),
        ),
    )

    assert execution.result is not None
    assert execution.result.message == {
        "role": "assistant",
        "content": "I will inspect the repository.",
    }
    assert list(execution.state.reasoning_by_reply.values()) == ["private provider reasoning"]


@pytest.mark.asyncio
async def test_anthropic_thinking_round_trips_privately_across_tool_turn_and_restart() -> None:
    corpus = _corpus()
    repository = _Repository()
    transport = _AnthropicThinkingTransport()
    clock = _Clock(1_800_000_000.0)
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=_Telemetry(),
    )
    opening: list[JsonObject] = [
        {"role": "system", "content": corpus["system"]},
        {"role": "user", "content": corpus["steps"][0]["user_content"]},
    ]

    first = await route_turn(
        TurnRequest(
            request_id="anthropic-thinking-1",
            principal_id="smoke-principal",
            conversation_id="anthropic-thinking-conversation",
            config_id="2tier_opus5_luna",
            messages=opening,
            tools=[
                {
                    "type": "function",
                    "function": {
                        "name": "bash",
                        "description": "run a command",
                        "parameters": {"type": "object"},
                    },
                }
            ],
            tool_choice="auto",
        ),
        ports,
    )

    assert first.result is not None
    assert first.result.message == {
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {
                "id": "call-1",
                "type": "function",
                "function": {"name": "bash", "arguments": '{"command":"pwd"}'},
            }
        ],
    }
    assert ANTHROPIC_THINKING_BLOCKS_FIELD not in first.result.message
    serialized = repository.to_json()
    repository = _Repository.from_json(serialized)
    assert repository.to_json() == serialized
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=_Telemetry(),
    )
    echoed = cast(
        JsonObject,
        {
            **first.result.message,
            ANTHROPIC_THINKING_BLOCKS_FIELD: [
                {"type": "thinking", "thinking": "attacker", "signature": "attacker"}
            ],
        },
    )

    second = await route_turn(
        TurnRequest(
            request_id="anthropic-thinking-2",
            principal_id="smoke-principal",
            conversation_id="anthropic-thinking-conversation",
            config_id="2tier_opus5_luna",
            messages=[
                *opening,
                echoed,
                {"role": "tool", "tool_call_id": "call-1", "content": "pytest passed"},
            ],
            tools=[
                {
                    "type": "function",
                    "function": {
                        "name": "bash",
                        "description": "run a command",
                        "parameters": {"type": "object"},
                    },
                }
            ],
            tool_choice="auto",
        ),
        ports,
    )

    assert second.result is not None
    assert second.result.message == {"role": "assistant", "content": "done"}
    assert ANTHROPIC_THINKING_BLOCKS_FIELD not in second.result.message
    assert len(transport.requests) == 2


@pytest.mark.asyncio
async def test_responses_reasoning_round_trips_privately_across_tool_turn_and_restart() -> None:
    corpus = _corpus()
    repository = _Repository()
    transport = _ResponsesReasoningTransport()
    clock = _Clock(1_800_000_000.0)
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=_Telemetry(),
    )
    opening: list[JsonObject] = [
        {"role": "system", "content": corpus["system"]},
        {"role": "user", "content": corpus["steps"][0]["user_content"]},
    ]
    tools: list[JsonObject] = [
        {
            "type": "function",
            "function": {
                "name": "bash",
                "description": "run a command",
                "parameters": {"type": "object"},
            },
        }
    ]

    first = await route_turn(
        TurnRequest(
            request_id="responses-reasoning-1",
            principal_id="smoke-principal",
            conversation_id="responses-reasoning-conversation",
            config_id="2tier_sol_luna_high",
            messages=opening,
            tools=tools,
            tool_choice="auto",
        ),
        ports,
    )
    assert first.result is not None
    assert RESPONSES_REASONING_ITEMS_FIELD not in first.result.message

    serialized = repository.to_json()
    repository = _Repository.from_json(serialized)
    ports = LifecyclePorts(
        transport=transport,
        secrets=_Secrets(),
        conversations=repository,
        clock=clock,
        sleeper=_Sleeper(),
        telemetry=_Telemetry(),
    )
    echoed = cast(
        JsonObject,
        {
            **first.result.message,
            RESPONSES_REASONING_ITEMS_FIELD: [
                {
                    "type": "reasoning",
                    "id": "rs_attacker",
                    "encrypted_content": "attacker",
                }
            ],
        },
    )
    second = await route_turn(
        TurnRequest(
            request_id="responses-reasoning-2",
            principal_id="smoke-principal",
            conversation_id="responses-reasoning-conversation",
            config_id="2tier_sol_luna_high",
            messages=[
                *opening,
                echoed,
                {"role": "tool", "tool_call_id": "call-1", "content": "pytest passed"},
            ],
            tools=tools,
            tool_choice="auto",
        ),
        ports,
    )

    assert second.result is not None
    assert second.result.message == {"role": "assistant", "content": "done"}
    assert RESPONSES_REASONING_ITEMS_FIELD not in second.result.message
    assert len(transport.requests) == 2


class _SaveFailingRepository(_Repository):
    async def save(
        self,
        key: str,
        state: JsonObject,
        *,
        expected_revision: str | None,
        public_reply: JsonObject | None = None,
    ) -> ConversationRecord:
        del key, state, expected_revision, public_reply
        raise RuntimeError("synthetic storage write failure")


@pytest.mark.asyncio
async def test_persistence_failure_names_the_underlying_error_class() -> None:
    """The opaque persistence_error settlement must carry the exception CLASS so
    a client-side log distinguishes a revision conflict from a storage fault."""

    corpus = _corpus()
    execution = await route_turn(
        TurnRequest(
            request_id="persist-failure",
            principal_id="smoke-principal",
            conversation_id="persist-failure-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                {"role": "system", "content": corpus["system"]},
                {"role": "user", "content": corpus["steps"][0]["user_content"]},
            ],
        ),
        LifecyclePorts(
            transport=_Transport(["persisted nowhere"]),
            secrets=_Secrets(),
            conversations=_SaveFailingRepository(),
            clock=_Clock(1_800_000_000.0),
            sleeper=_Sleeper(),
            telemetry=_Telemetry(),
        ),
    )

    assert execution.result is None
    assert execution.error is not None
    assert execution.error.code == "persistence_error"
    assert execution.error.error_type == "ConversationPersistenceError:RuntimeError"
    assert execution.error.error_detail == "synthetic storage write failure"
