from __future__ import annotations

import json
from copy import deepcopy
from typing import Any, cast

import pytest
from pydantic import SecretStr

from tokedex.adaptive.accounting import actual_cost
from tokedex.adaptive.config import ADAPTIVE_CONFIG_NAMES, load_config
from tokedex.adaptive.heartbeat_runner import (
    HEARTBEAT_OUTPUT_TOKENS,
    HEARTBEAT_UPSTREAM_TIMEOUT_SECONDS,
    HeartbeatPorts,
    run_heartbeat,
)
from tokedex.adaptive.ports import (
    ConversationRecord,
    HeartbeatEvent,
    JsonObject,
    ProviderRequest,
    ProviderResult,
    ProviderTransientError,
    ProviderUsage,
    RevisionConflictError,
)
from tokedex.adaptive.state import (
    CacheEntryState,
    ConversationCacheState,
    ConversationIdentity,
    ConversationState,
    ReasoningOrigin,
)
from tokedex.adaptive.wire import cap_key, origin_key

_STORAGE_KEY = "heartbeat-conversation"
_NOW = 1_800_000_000.0
_USAGE = ProviderUsage(
    input_tokens=2_100,
    output_tokens=1,
    reasoning_tokens=1,
    cache_read_tokens=2_000,
)


class _Secrets:
    def __init__(self) -> None:
        self.names: list[str] = []

    async def resolve(self, name: str) -> SecretStr:
        self.names.append(name)
        return SecretStr(f"heartbeat-secret-for-{name}")


class _Transport:
    def __init__(self, *, failure: Exception | None = None) -> None:
        self.failure = failure
        self.requests: list[ProviderRequest] = []
        self.deadlines: list[float | None] = []

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        assert secret.get_secret_value() == (f"heartbeat-secret-for-{request.secret_name}")
        self.requests.append(request)
        self.deadlines.append(deadline)
        if self.failure is not None:
            raise self.failure
        return ProviderResult(
            attempt_id=request.attempt_id,
            model=request.model,
            message={"role": "assistant", "content": "ok"},
            usage=_USAGE,
        )


class _Repository:
    def __init__(self, state: ConversationState) -> None:
        self.record = ConversationRecord(
            key=_STORAGE_KEY,
            revision=str(state.revision),
            state=deepcopy(state.model_dump(mode="json")),
        )
        self.save_count = 0

    async def load(self, key: str) -> ConversationRecord | None:
        return self.record if key == self.record.key else None

    async def read_prefix(self, key: str, rung_id: str) -> str | None:
        # The fixture keeps prefixes inline on the record's state; serve them
        # the way the lazy repository serves shard contents.
        if key != self.record.key:
            return None
        cache = cast(dict[str, Any], self.record.state["cache"])
        value = cast(dict[str, Any], cache.get("prefixes", {})).get(rung_id)
        return value if isinstance(value, str) else None

    async def save(
        self,
        key: str,
        state: JsonObject,
        *,
        expected_revision: str | None,
        public_reply: JsonObject | None = None,
    ) -> ConversationRecord:
        del public_reply
        if key != self.record.key or expected_revision != self.record.revision:
            raise RevisionConflictError
        self.save_count += 1
        self.record = ConversationRecord(
            key=key,
            revision=str(int(self.record.revision) + 1),
            state=deepcopy(state),
        )
        return self.record


class _Clock:
    def __init__(self) -> None:
        self.wall_reads: list[float] = []
        self.monotonic = 40.0

    def wall_time(self) -> float:
        value = _NOW + 0.25 * len(self.wall_reads)
        self.wall_reads.append(value)
        return value

    def monotonic_time(self) -> float:
        return self.monotonic


class _Telemetry:
    def __init__(self) -> None:
        self.heartbeats: list[HeartbeatEvent] = []
        self.settlement_count = 0

    async def heartbeat(self, event: HeartbeatEvent) -> None:
        self.heartbeats.append(event)

    async def settle_request(self, event: object) -> None:
        self.settlement_count += 1
        raise AssertionError(f"heartbeat requested public settlement: {event!r}")


def _state(
    config_id: str,
    *,
    completed: bool = False,
    idle_age_s: float = 30.0,
    heartbeat_age_s: float = 275.0,
) -> ConversationState:
    config = load_config(config_id)
    heartbeat: dict[str, CacheEntryState] = {}
    route: dict[str, CacheEntryState] = {}
    prefixes: dict[str, str] = {}
    prefix_lengths: dict[str, int] = {}
    tool_specs: dict[str, list[JsonObject] | None] = {}
    for index, rung in enumerate(config.rungs):
        heartbeat[rung.id] = CacheEntryState(
            cached_prefix_tokens=2_000 + index,
            last_used_at_epoch_s=_NOW - heartbeat_age_s,
        )
        route[rung.id] = CacheEntryState(
            cached_prefix_tokens=7_000 + index,
            last_used_at_epoch_s=_NOW - 5.0,
        )
        stored_prefix: list[JsonObject] = [
            {"role": "system", "content": f"stored prefix for {rung.id}"},
            {"role": "user", "content": "continue the task"},
        ]
        prefixes[rung.id] = json.dumps(stored_prefix, separators=(",", ":"))
        prefix_lengths[rung.id] = len(stored_prefix)
        tool_specs[rung.id] = [
            {
                "type": "function",
                "function": {
                    "name": f"tool_{rung.id}",
                    "description": "stored tool",
                    "parameters": {"type": "object", "properties": {}},
                },
            }
        ]
    return ConversationState(
        revision=7,
        identity=ConversationIdentity(
            principal_id="heartbeat-principal",
            conversation_id="heartbeat-conversation",
            config_id=config_id,
            trace_id=f"heartbeat-trace-{config_id}",
            routing_key="heartbeat-routing-key",
        ),
        started_at_epoch_s=_NOW - 1_000.0,
        last_seen_at_epoch_s=_NOW - idle_age_s,
        turn_index=9,
        current_rung=config.main_rung().id,
        completed=completed,
        transcript_fingerprints=["transcript-before-heartbeat"],
        reply_fingerprints=["reply-before-heartbeat"],
        reasoning_by_reply={"reply-before-heartbeat": "reasoning"},
        # Provenanced, so this reads as post-upgrade state: without an origin the
        # quarantine would treat it as legacy and clear the cached prefixes.
        reasoning_origin_by_reply={
            origin_key("chat", "reply-before-heartbeat"): ReasoningOrigin(
                rung_id="kimik3",
                provider_api="chat",
                provider_model="openai/kimi-k3",
                config_id="2tier_kimik3_dsflash",
            )
        },
        cache=ConversationCacheState(
            route=route,
            heartbeat=heartbeat,
            prefixes=prefixes,
            prefix_lengths=prefix_lengths,
            tool_specs=tool_specs,
        ),
        consecutive_cheap=2,
        force_main_next=True,
        regeneration_count=3,
        escalation_count=1,
    )


def _ports(
    state: ConversationState,
    *,
    failure: Exception | None = None,
) -> tuple[HeartbeatPorts, _Transport, _Repository, _Clock, _Secrets, _Telemetry]:
    transport = _Transport(failure=failure)
    repository = _Repository(state)
    clock = _Clock()
    secrets = _Secrets()
    telemetry = _Telemetry()
    ports = HeartbeatPorts(
        transport=transport,
        secrets=secrets,
        conversations=repository,
        clock=clock,
        telemetry=telemetry,
    )
    return ports, transport, repository, clock, secrets, telemetry


@pytest.mark.asyncio
@pytest.mark.parametrize("config_id", ADAPTIVE_CONFIG_NAMES)
async def test_heartbeat_refreshes_due_stored_rungs_for_each_adaptive_config(
    config_id: str,
) -> None:
    config = load_config(config_id)
    assert config.ping_current_rung is True
    state = _state(config_id)
    before = state.model_dump(mode="json")
    ports, transport, repository, clock, secrets, telemetry = _ports(state)

    execution = await run_heartbeat(_STORAGE_KEY, ports)

    assert execution.state is not None
    assert execution.due_count == 2
    assert execution.provider_attempt_count == 2
    assert execution.success_count == 2
    assert execution.persisted is True
    assert execution.deferred_due_count == 0
    assert execution.last_provider_call_rung_id == config.rungs[-1].id
    assert len(transport.requests) == 2
    assert repository.save_count == 1
    assert repository.record.revision == "8"
    assert telemetry.settlement_count == 0
    assert len(telemetry.heartbeats) == 2
    assert secrets.names == [rung.api_key_env for rung in config.rungs]

    expected = deepcopy(before)
    expected["revision"] = 8
    for index, (rung, request, event) in enumerate(
        zip(config.rungs, transport.requests, telemetry.heartbeats, strict=True)
    ):
        stored_prefix = json.loads(before["cache"]["prefixes"][rung.id])
        stored_tools = before["cache"]["tool_specs"][rung.id]
        assert request.messages == [
            *stored_prefix,
            {"role": "user", "content": "."},
        ]
        assert request.tools == stored_tools
        # Pings never inherit the rung's generation ceiling: a hung ping holds
        # the conversation lock for its whole deadline.
        assert request.request_kwargs[cap_key(rung)] == HEARTBEAT_OUTPUT_TOKENS
        assert request.request_kwargs["timeout"] == HEARTBEAT_UPSTREAM_TIMEOUT_SECONDS
        assert "api_key" not in request.request_kwargs
        assert transport.deadlines[index] == (clock.monotonic + HEARTBEAT_UPSTREAM_TIMEOUT_SECONDS)

        ping_started_at = clock.wall_reads[index + 1]
        expected["cache"]["heartbeat"][rung.id]["last_used_at_epoch_s"] = ping_started_at
        # A successful ping mirrors its freshness onto the routing-cache entry so
        # the cost model prices the kept-warm rung as warm.
        expected["cache"]["route"][rung.id]["last_used_at_epoch_s"] = ping_started_at
        assert event.status == "success"
        assert event.usage == _USAGE
        assert event.attributes["ping"] is True
        assert event.attributes["provider_called"] is True
        assert event.attributes["rung"] == rung.id
        assert event.attributes["strategy"] == config.strategy
        assert event.attributes["cost_usd_actual"] == round(actual_cost(rung, _USAGE), 6)

    # Heartbeat/route freshness timestamps and the snapshot revision are the only
    # persisted changes.
    assert execution.state.model_dump(mode="json") == expected
    assert repository.record.state == expected
    assert ConversationState.from_json(json.dumps(repository.record.state)) == (execution.state)


@pytest.mark.asyncio
async def test_optional_provider_call_cap_persists_one_due_rung_and_defers_the_other() -> None:
    config_id = "2tier_grok46_ds_pro"
    config = load_config(config_id)
    state = _state(config_id)
    second_before = state.cache.heartbeat[config.rungs[1].id].last_used_at_epoch_s
    ports, transport, repository, _clock, secrets, telemetry = _ports(state)

    execution = await run_heartbeat(
        _STORAGE_KEY,
        ports,
        max_provider_calls=1,
        start_after_rung_id="stale-rung-id",
    )

    assert execution.state is not None
    assert execution.due_count == 2
    assert execution.provider_attempt_count == 1
    assert execution.success_count == 1
    assert execution.deferred_due_count == 1
    assert execution.last_provider_call_rung_id == config.rungs[0].id
    assert execution.persisted is True
    assert len(transport.requests) == 1
    assert len(secrets.names) == 1
    assert len(telemetry.heartbeats) == 1
    assert repository.save_count == 1
    assert repository.record.revision == "8"
    assert execution.state.cache.heartbeat[config.rungs[0].id].last_used_at_epoch_s != (
        _NOW - 275.0
    )
    assert execution.state.cache.heartbeat[config.rungs[1].id].last_used_at_epoch_s == (
        second_before
    )


@pytest.mark.asyncio
async def test_heartbeat_failure_is_swallowed_without_retry_refresh_or_save() -> None:
    config_id = "2tier_grok46_ds_pro"
    config = load_config(config_id)
    state = _state(config_id)
    # Keep exactly one rung due so the one-call/no-retry assertion is unambiguous.
    state.cache.heartbeat[config.rungs[1].id].last_used_at_epoch_s = _NOW - 100.0
    before = state.model_dump(mode="json")
    ports, transport, repository, _clock, secrets, telemetry = _ports(
        state,
        failure=ProviderTransientError("synthetic heartbeat failure"),
    )

    execution = await run_heartbeat(_STORAGE_KEY, ports)

    assert execution.state is not None
    assert execution.due_count == 1
    assert execution.provider_attempt_count == 1
    assert execution.success_count == 0
    assert execution.persisted is False
    assert len(transport.requests) == 1
    assert len(secrets.names) == 1
    assert repository.save_count == 0
    assert repository.record.state == before
    assert execution.state.model_dump(mode="json") == before
    assert telemetry.settlement_count == 0
    assert len(telemetry.heartbeats) == 1
    event = telemetry.heartbeats[0]
    assert event.status == "error"
    assert event.usage == ProviderUsage()
    assert event.attributes["provider_called"] is True
    assert event.attributes["error_type"] == "ProviderTransientError"
    assert "cost_usd_actual" not in event.attributes


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("completed", "idle_age_s", "heartbeat_age_s"),
    (
        (True, 30.0, 275.0),
        (False, 600.001, 275.0),
        (False, 30.0, 300.001),
        (False, 30.0, 269.999),
    ),
    ids=("complete", "idle-over-cutoff", "expired", "not-due"),
)
async def test_heartbeat_skips_ineligible_conversations_and_rungs(
    completed: bool,
    idle_age_s: float,
    heartbeat_age_s: float,
) -> None:
    state = _state(
        "2tier_grok46_ds_pro",
        completed=completed,
        idle_age_s=idle_age_s,
        heartbeat_age_s=heartbeat_age_s,
    )
    before = state.model_dump(mode="json")
    ports, transport, repository, _clock, secrets, telemetry = _ports(state)

    execution = await run_heartbeat(_STORAGE_KEY, ports)

    assert execution.state is not None
    assert execution.due_count == 0
    assert execution.provider_attempt_count == 0
    assert execution.success_count == 0
    assert execution.persisted is False
    assert transport.requests == []
    assert secrets.names == []
    assert telemetry.heartbeats == []
    assert telemetry.settlement_count == 0
    assert repository.save_count == 0
    assert repository.record.state == before
    assert execution.state.model_dump(mode="json") == before
