"""Portable execution of source-compatible provider-cache heartbeats.

Scheduling belongs to the runtime adapter. This module handles one alarm/tick for
one persisted conversation: select due rungs, send their exact stored prefix and
tools with a tiny nudge, refresh only heartbeat time on success, and persist one
optimistic revision. Heartbeats never settle a routed public request.
"""

from __future__ import annotations

import json
from copy import deepcopy
from dataclasses import dataclass
from typing import cast
from urllib.parse import urlparse

from tokedex.adaptive.accounting import actual_cost
from tokedex.adaptive.config import RungConfig, build_catalog, load_config
from tokedex.adaptive.heartbeat import HEARTBEAT_NUDGE, CacheHeartbeat
from tokedex.adaptive.ports import (
    Clock,
    ConversationRepository,
    HeartbeatEvent,
    HeartbeatTelemetry,
    JsonObject,
    ProviderRequest,
    ProviderTransport,
    SecretResolver,
)
from tokedex.adaptive.pricing import CacheStateStore, EndpointCacheState
from tokedex.adaptive.state import (
    CacheEntryState,
    ConversationState,
    quarantine_unprovenanced_prefixes,
)
from tokedex.adaptive.wire import (
    build_provider_kwargs,
    cap_key,
)

# The source server deliberately raises the standalone heartbeat helper's one-token
# cap to four: thinking rungs can consume a one-token budget without returning text.
HEARTBEAT_OUTPUT_TOKENS = 4
# A ping is a cached-prefix read plus at most 4 output tokens; it completes in
# seconds or it is not going to complete. It must NEVER inherit a rung's
# generation ceiling: the alarm holds the conversation lock for the ping's
# whole deadline, so a hung ping with a 30-minute rung timeout silently blocks
# every queued turn for 30 minutes - observed wedging a gdpval conversation for
# the client's full 90-minute budget.
HEARTBEAT_UPSTREAM_TIMEOUT_SECONDS = 60.0


@dataclass(frozen=True)
class HeartbeatPorts:
    transport: ProviderTransport
    secrets: SecretResolver
    conversations: ConversationRepository
    clock: Clock
    telemetry: HeartbeatTelemetry


@dataclass(frozen=True)
class HeartbeatExecution:
    """Result of one adapter-scheduled conversation heartbeat tick."""

    state: ConversationState | None
    due_count: int
    provider_attempt_count: int
    success_count: int
    persisted: bool
    deferred_due_count: int = 0
    last_provider_call_rung_id: str | None = None


async def _best_effort_heartbeat(
    telemetry: HeartbeatTelemetry,
    event: HeartbeatEvent,
) -> None:
    try:
        await telemetry.heartbeat(event)
    except Exception:
        pass


def _heartbeat_store(state: ConversationState) -> CacheStateStore:
    store = CacheStateStore()
    store.restore(
        {
            rung_id: EndpointCacheState(
                cached_prefix_tokens=entry.cached_prefix_tokens,
                last_used_at=entry.last_used_at_epoch_s,
            )
            for rung_id, entry in state.cache.heartbeat.items()
        }
    )
    return store


def _provider_name(rung: RungConfig) -> str:
    return urlparse(rung.api_base).netloc if rung.api_base else rung.litellm_model.split("/", 1)[0]


def _event_attributes(
    state: ConversationState,
    rung: RungConfig,
    *,
    strategy: str | None,
    provider_called: bool,
) -> JsonObject:
    return {
        "config": state.identity.config_id,
        "conversation": state.identity.trace_id,
        "strategy": strategy,
        "rung": rung.id,
        "rung_role": rung.role,
        "provider_api": rung.api,
        "model": rung.litellm_model,
        "ping": True,
        "provider_called": provider_called,
    }


def _heartbeat_request(
    *,
    state: ConversationState,
    rung: RungConfig,
    prefix: list[JsonObject],
    tools: list[JsonObject] | None,
    heartbeat_id: str,
) -> ProviderRequest:
    messages = [*deepcopy(prefix), cast(JsonObject, deepcopy(HEARTBEAT_NUDGE))]
    request_kwargs = build_provider_kwargs(
        rung,
        messages,
        api_key=None,
        request_max_tokens=None,
        boundary=None,
        tools=tools,
        timeout_seconds=HEARTBEAT_UPSTREAM_TIMEOUT_SECONDS,
    )
    request_kwargs[cap_key(rung)] = HEARTBEAT_OUTPUT_TOKENS
    return ProviderRequest(
        request_id=f"heartbeat:{state.identity.trace_id}",
        attempt_id=heartbeat_id,
        provider=_provider_name(rung),
        provider_api=rung.api,
        model=rung.litellm_model,
        secret_name=rung.api_key_env,
        base_url=rung.api_base,
        messages=messages,
        tools=tools or [],
        request_kwargs=cast(JsonObject, request_kwargs),
    )


async def run_heartbeat(
    storage_key: str,
    ports: HeartbeatPorts,
    *,
    max_provider_calls: int | None = None,
    start_after_rung_id: str | None = None,
) -> HeartbeatExecution:
    """Run one source-compatible heartbeat tick for a persisted conversation.

    Provider and credential failures are swallowed after best-effort heartbeat
    telemetry. A successful provider call advances the selected rung's heartbeat
    timestamp and mirrors that freshness onto the rung's routing-cache entry (plus
    the snapshot revision); prefixes, cached-token counts, turn counters,
    completion, and request-settlement cardinality stay untouched.
    ``max_provider_calls=None`` preserves the source loop's all-due tick; runtimes
    with a shorter execution budget may cap one tick and schedule the deferred due
    work separately. A capped runtime may resume after the last called rung; an
    absent or stale cursor leaves the source due order unchanged.
    """

    if max_provider_calls is not None and (
        isinstance(max_provider_calls, bool) or max_provider_calls < 1
    ):
        raise ValueError("max_provider_calls must be a positive integer")

    record = await ports.conversations.load(storage_key)
    if record is None:
        return HeartbeatExecution(None, 0, 0, 0, False)

    state = ConversationState.model_validate(record.state)
    # The keepalive replays cache.prefixes verbatim, so a legacy prefix would
    # re-send foreign reasoning on the first alarm after deployment.
    quarantine_unprovenanced_prefixes(state)
    config = load_config(state.identity.config_id)
    now = ports.clock.wall_time()
    if (
        not config.heartbeat
        or state.completed
        or now - state.last_seen_at_epoch_s > config.ping_idle_cutoff_s
    ):
        return HeartbeatExecution(state, 0, 0, 0, False)

    catalog = build_catalog(config)
    store = _heartbeat_store(state)
    heartbeat = CacheHeartbeat(store=store, ping_margin=config.heartbeat_margin_s)
    current = None if config.ping_current_rung else state.current_rung
    due = heartbeat.endpoints_due(catalog.all(), current, now)
    if max_provider_calls is not None and start_after_rung_id is not None:
        due_ids = [endpoint.id for endpoint in due]
        try:
            cursor_index = due_ids.index(start_after_rung_id)
        except ValueError:
            pass
        else:
            due = due[cursor_index + 1 :] + due[: cursor_index + 1]
    rungs = {rung.id: rung for rung in config.rungs}
    provider_attempt_count = 0
    success_count = 0
    deferred_due_count = 0
    last_provider_call_rung_id: str | None = None

    for due_index, endpoint in enumerate(due):
        if max_provider_calls is not None and provider_attempt_count >= max_provider_calls:
            deferred_due_count = len(due) - due_index
            break
        if endpoint.id not in state.cache.prefix_lengths:
            continue
        # Materialized on demand and released before the next rung's iteration:
        # load() no longer carries transcript contents, so at most one rung's
        # prefix is resident at a time even when several rungs are due.
        raw_prefix = await ports.conversations.read_prefix(storage_key, endpoint.id)
        if raw_prefix is None:
            continue
        rung = rungs[endpoint.id]
        # The prefix is stored as opaque encoded JSON; the alarm is the one
        # consumer that replays it, so it alone pays the parse.
        prefix: list[JsonObject] | None = cast(list[JsonObject], json.loads(raw_prefix))
        raw_prefix = None
        raw_tools = state.cache.tool_specs.get(endpoint.id)
        tools = deepcopy(raw_tools)
        heartbeat_id = f"heartbeat:{state.identity.trace_id}:{rung.id}:{record.revision}:{now:.6f}"
        provider_called = False
        request: ProviderRequest | None = None
        # Source timestamps the refresh immediately before constructing/sending the
        # ping, then applies that timestamp only when the call succeeds.
        ping_started_at = ports.clock.wall_time()
        try:
            try:
                # Record the call only after request construction and credential
                # lookup succeed; those failures never reached a provider in the
                # source server.
                request = _heartbeat_request(
                    state=state,
                    rung=rung,
                    prefix=prefix,
                    tools=tools,
                    heartbeat_id=heartbeat_id,
                )
                secret = await ports.secrets.resolve(rung.api_key_env)
                deadline = ports.clock.monotonic_time() + HEARTBEAT_UPSTREAM_TIMEOUT_SECONDS
                provider_called = True
                provider_attempt_count += 1
                last_provider_call_rung_id = rung.id
                result = await ports.transport.call(
                    request,
                    secret=secret,
                    deadline=deadline,
                )
                if result.attempt_id != heartbeat_id or result.model != rung.litellm_model:
                    raise ValueError("heartbeat provider result identity mismatch")
            except Exception as exc:
                await _best_effort_heartbeat(
                    ports.telemetry,
                    HeartbeatEvent(
                        heartbeat_id=heartbeat_id,
                        status="error",
                        attributes={
                            **_event_attributes(
                                state,
                                rung,
                                strategy=config.strategy,
                                provider_called=provider_called,
                            ),
                            "error_type": type(exc).__name__,
                        },
                    ),
                )
                continue
        finally:
            # Release the transcript-sized locals on EVERY iteration exit -
            # success, failure, or a pre-provider error - or the previous
            # rung's parsed tree and deep-copied request would coexist with
            # the next rung's materialization.
            prefix = None
            request = None
            tools = None

        heartbeat.refresh(rung.id, ping_started_at)
        refreshed = store.get(rung.id)
        state.cache.heartbeat[rung.id] = CacheEntryState(
            cached_prefix_tokens=refreshed.cached_prefix_tokens,
            last_used_at_epoch_s=refreshed.last_used_at,
        )
        # The routing cost model reads `cache.route`, not `cache.heartbeat`. Without
        # this mirror a successful ping keeps the provider cache warm while the
        # router still prices the rung as cold - and may switch away because of it.
        route_entry = state.cache.route.get(rung.id)
        if route_entry is not None:
            state.cache.route[rung.id] = CacheEntryState(
                cached_prefix_tokens=route_entry.cached_prefix_tokens,
                last_used_at_epoch_s=refreshed.last_used_at,
            )
        success_count += 1
        await _best_effort_heartbeat(
            ports.telemetry,
            HeartbeatEvent(
                heartbeat_id=heartbeat_id,
                status="success",
                usage=result.usage,
                attributes={
                    **_event_attributes(
                        state,
                        rung,
                        strategy=config.strategy,
                        provider_called=True,
                    ),
                    "cost_usd_actual": round(actual_cost(rung, result.usage), 6),
                },
            ),
        )

    if success_count == 0:
        return HeartbeatExecution(
            state,
            len(due),
            provider_attempt_count,
            success_count,
            False,
            deferred_due_count,
            last_provider_call_rung_id,
        )

    previous_revision = state.revision
    state.revision += 1
    try:
        await ports.conversations.save(
            storage_key,
            state.model_dump(mode="json"),
            expected_revision=record.revision,
        )
    except BaseException:
        state.revision = previous_revision
        raise
    return HeartbeatExecution(
        state,
        len(due),
        provider_attempt_count,
        success_count,
        True,
        deferred_due_count,
        last_provider_call_rung_id,
    )


__all__ = [
    "HEARTBEAT_OUTPUT_TOKENS",
    "HEARTBEAT_UPSTREAM_TIMEOUT_SECONDS",
    "HeartbeatExecution",
    "HeartbeatPorts",
    "run_heartbeat",
]
