"""Portable adaptive request lifecycle derived from the pinned source server.

The module owns deterministic routing, retries, gates, state transitions, cache
accounting, and telemetry cardinality.  HTTP, provider I/O, secrets, persistence,
and time remain target-owned ports.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import Awaitable, Callable
from copy import deepcopy
from dataclasses import dataclass, field
from typing import cast
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, JsonValue

from tokedex.adaptive.accounting import add_usage, attempt_costs
from tokedex.adaptive.classifier import HeuristicClassifier
from tokedex.adaptive.config import (
    RungConfig,
    ServerConfig,
    build_catalog,
    build_policy,
    load_config,
)
from tokedex.adaptive.domain import TaskClass
from tokedex.adaptive.jev import choose_rung
from tokedex.adaptive.loop_detect import (
    LoopDetector,
    RepetitionTracker,
    is_degenerate_output,
    request_fingerprint,
)
from tokedex.adaptive.optimizer import build_plan
from tokedex.adaptive.ports import (
    CancellableProviderTransport,
    Clock,
    ConversationRepository,
    DecisionOracle,
    JsonObject,
    PreparedProviderTransport,
    ProviderAssetUnavailableError,
    ProviderAttemptEvent,
    ProviderFailureDisposition,
    ProviderOutcomeUnknownError,
    ProviderRejectedError,
    ProviderRequest,
    ProviderResult,
    ProviderTransport,
    ProviderTransportError,
    ProviderUsage,
    RequestSettlementEvent,
    SecretResolver,
    Sleeper,
    Telemetry,
    TurnDeadlineExceededError,
)
from tokedex.adaptive.pricing import EndpointCacheState
from tokedex.adaptive.router import QueryRouter
from tokedex.adaptive.state import (
    CacheEntryState,
    ConversationIdentity,
    ConversationState,
    LoopState,
    ReasoningOrigin,
    RepetitionState,
    quarantine_unprovenanced_prefixes,
)
from tokedex.adaptive.turns import (
    conversation_key,
    message_fingerprint,
    narration_reply,
    required_modalities,
    terminus_command_list,
    terminus_task_complete,
    transcript_fingerprints,
    turn_context,
)
from tokedex.adaptive.wire import (
    ANTHROPIC_THINKING_BLOCKS_FIELD,
    DEFAULT_UPSTREAM_TIMEOUT_SECONDS,
    RESPONSES_REASONING_ITEMS_FIELD,
    build_provider_kwargs,
    inject_reasoning_handoff,
    origin_key,
    payload_key,
    restore_anthropic_thinking_history,
    restore_reasoning_history,
    restore_responses_reasoning_history,
    strip_anthropic_thinking_history,
    strip_responses_reasoning_history,
    switch_back_boundary,
)

_UPSTREAM_ATTEMPTS = 4
_RETRY_BACKOFF_SECONDS = 2.0
_RETRY_BACKOFF_GROWTH = 3.0
_CONVERSATION_IDLE_EVICT_SECONDS = 7_200.0
TURN_DEADLINE_SECONDS = 2_100.0
TURN_SETTLEMENT_RESERVE_SECONDS = 30.0
MIN_RETRY_WINDOW_SECONDS = 60.0


def _empty_json_objects() -> list[JsonObject]:
    return []


async def _best_effort_provider_attempt(
    telemetry: Telemetry,
    event: ProviderAttemptEvent,
) -> None:
    """Emit evidence without allowing an observability outage to alter routing."""

    try:
        await telemetry.provider_attempt(event)
    except Exception:
        pass


async def _best_effort_request_settlement(
    telemetry: Telemetry,
    event: RequestSettlementEvent,
) -> None:
    """Attempt one terminal settlement; callers must never retry an ambiguous write."""

    try:
        await telemetry.settle_request(event)
    except Exception:
        pass


async def _persist_canonical_provider_result(
    ports: LifecyclePorts,
    result: ProviderResult,
    budget: TurnBudget,
) -> None:
    callback = ports.on_provider_result
    if callback is None:
        return
    remaining = min(
        TURN_SETTLEMENT_RESERVE_SECONDS,
        max(0.0, budget.deadline - ports.clock.monotonic_time()),
    )
    if remaining <= 0:
        raise ProviderOutcomeUnknownError("provider result persistence deadline expired")

    async def run_callback() -> None:
        await callback(result)

    task = asyncio.create_task(run_callback())
    try:
        await asyncio.wait_for(asyncio.shield(task), timeout=remaining)
    except TimeoutError:
        task.cancel()
        raise ProviderOutcomeUnknownError("provider result persistence deadline expired") from None
    except asyncio.CancelledError:
        remaining = min(
            TURN_SETTLEMENT_RESERVE_SECONDS,
            max(0.0, budget.deadline - ports.clock.monotonic_time()),
        )
        if remaining > 0:
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=remaining)
            except TimeoutError:
                task.cancel()
                raise ProviderOutcomeUnknownError(
                    "provider result persistence deadline expired"
                ) from None
            return
        task.cancel()
        raise ProviderOutcomeUnknownError("provider result persistence deadline expired") from None


def _retryable_provider_error(exc: Exception) -> bool:
    if isinstance(exc, ProviderTransportError):
        return exc.disposition is ProviderFailureDisposition.SAFE_TO_RETRY
    return False


def _terminal_error_retryable(exc: BaseException) -> bool:
    if isinstance(exc, ProviderTransportError):
        return exc.retryable
    return isinstance(exc, TimeoutError)


@dataclass(frozen=True, slots=True)
class TurnBudget:
    """One ingress-anchored deadline shared by every attempt and regeneration."""

    deadline: float
    settlement_reserve_seconds: float = TURN_SETTLEMENT_RESERVE_SECONDS

    @property
    def provider_deadline(self) -> float:
        return self.deadline - self.settlement_reserve_seconds

    def attempt_deadline(self, now: float, timeout_seconds: float, *, retry: bool = False) -> float:
        remaining = self.provider_deadline - now
        if remaining <= 0 or (retry and remaining < MIN_RETRY_WINDOW_SECONDS):
            raise TurnDeadlineExceededError("public turn deadline expired")
        return min(now + timeout_seconds, self.provider_deadline)

    def permits_retry(self, now: float, backoff_seconds: float) -> bool:
        return self.provider_deadline - now - backoff_seconds >= MIN_RETRY_WINDOW_SECONDS


def _usage_with_source_fallbacks(
    usage: ProviderUsage,
    *,
    fallback_input_tokens: int,
    content: str,
) -> ProviderUsage:
    """Apply the pinned server's char/4 fallbacks when usage is absent."""

    return usage.model_copy(
        update={
            "input_tokens": usage.input_tokens or fallback_input_tokens,
            "output_tokens": usage.output_tokens or len(content) // 4,
        }
    )


def _reasoning_origin(state: ConversationState, rung: RungConfig) -> ReasoningOrigin:
    """The identity a stored private-reasoning payload must match to be replayed."""

    return ReasoningOrigin(
        rung_id=rung.id,
        provider_api=rung.api,
        provider_model=rung.litellm_model,
        config_id=state.identity.config_id,
    )


def _provider_messages(
    state: ConversationState,
    rung: RungConfig,
    messages: list[JsonObject],
    config: ServerConfig,
) -> list[JsonObject]:
    """Build trusted provider history while keeping private fields off public input."""

    output = strip_responses_reasoning_history(strip_anthropic_thinking_history(messages))
    origin = _reasoning_origin(state, rung)
    origins = state.reasoning_origin_by_reply
    if rung.echo_reasoning_history:
        output = restore_reasoning_history(
            state.reasoning_by_reply, output, origin_by_reply=origins, origin=origin
        )
    if rung.api == "responses":
        output = restore_responses_reasoning_history(
            state.responses_reasoning_by_reply,
            output,
            origin_by_reply=origins,
            origin=origin,
        )
    if rung.is_anthropic_routed():
        output = restore_anthropic_thinking_history(
            state.anthropic_thinking_by_reply,
            output,
            origin_by_reply=origins,
            origin=origin,
        )
    if config.reasoning_handoff == "inject_text":
        # Provider-bound only. The client transcript and the fingerprint chain are
        # both built from the incoming messages, so this cannot affect conversation
        # identity - but it does change the cache prefix, so the turn that first
        # introduces it pays a partial re-read.
        output = inject_reasoning_handoff(
            output,
            origin_by_reply=origins,
            origin=origin,
            chat_reasoning=state.reasoning_by_reply,
            responses_items=state.responses_reasoning_by_reply,
            anthropic_blocks=state.anthropic_thinking_by_reply,
        )
    return output


def _appended_prefix(
    previous_prefix: object,
    previous_length: int | None,
    sent_messages: list[JsonObject],
) -> str | None:
    """Extend the stored prefix dump instead of re-serializing the transcript.

    The entire shared region is verified byte-for-byte, one message at a time,
    against the stored dump before appending - any divergence (replaced
    transient instructions, a resume rewrite, tool-call IDs the transcript
    fingerprints deliberately ignore, a client re-serializing history
    differently) falls back to the full dump. Verification costs the same
    serialization walk the full dump would, but never materializes a
    transcript-sized buffer; the point of the append is peak memory, not CPU,
    on the 128MB isolate.
    """

    if not isinstance(previous_prefix, str) or previous_length is None:
        return None
    if previous_length < 1 or previous_length > len(sent_messages):
        return None
    if not (previous_prefix.startswith("[") and previous_prefix.endswith("]")):
        return None
    position = 1
    for index in range(previous_length):
        encoded = json.dumps(sent_messages[index], separators=(",", ":"), ensure_ascii=False)
        end = position + len(encoded)
        if previous_prefix[position:end] != encoded:
            return None
        position = end
        if index < previous_length - 1:
            if previous_prefix[position : position + 1] != ",":
                return None
            position += 1
    if position != len(previous_prefix) - 1:
        return None
    suffix = ",".join(
        json.dumps(message, separators=(",", ":"), ensure_ascii=False)
        for message in sent_messages[previous_length:]
    )
    if not suffix:
        return previous_prefix
    # The caller popped its reference, so dropping the parameter binding after
    # slicing frees the original before the combined string is allocated -
    # peak assembly memory is the trimmed copy plus the result, matching the
    # full-dump path's two transcript-sized strings.
    trimmed = previous_prefix[:-1]
    del previous_prefix
    return f"{trimmed},{suffix}]"


class _LifecycleValue(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class TurnRequest(_LifecycleValue):
    """Normalized public request consumed by the portable lifecycle."""

    request_id: str = Field(min_length=1)
    principal_id: str = Field(min_length=1)
    conversation_id: str = Field(min_length=1)
    config_id: str = Field(min_length=1)
    model: str = "aa/adaptive-source"
    # Responses ``instructions`` affect only the current provider call. They are
    # deliberately outside the append-only transcript so a later
    # ``previous_response_id`` request can replace them without weakening public
    # history validation.
    transient_instructions: list[JsonObject] = Field(default_factory=_empty_json_objects)
    messages: list[JsonObject] = Field(min_length=1)
    tools: list[JsonObject] = Field(default_factory=_empty_json_objects)
    tool_choice: JsonValue = None
    parallel_tool_calls: bool | None = None
    # Only retry an already-settled request when the protocol supplied stable
    # session evidence. Transcript-derived identities preserve unmodified agent
    # continuation, but identical independent prompts are not safe to replay.
    request_replay_safe: bool = True
    max_output_tokens: int | None = Field(default=None, ge=1)
    # Retained for adapter-owned dispatch/settlement timing.  Source-compatible
    # provider timeouts begin at each upstream attempt, not at public receipt.
    received_at_monotonic: float | None = Field(default=None, ge=0)


class TurnResult(_LifecycleValue):
    """Buffered lifecycle result for target-owned response projection."""

    message: JsonObject
    finish_reason: str = "stop"
    rung_id: str
    rung_role: str
    provider_api: str
    provider_model: str
    task_class: TaskClass
    decided_by: str
    usage: ProviderUsage
    billed_usage: ProviderUsage
    provider_attempt_count: int = Field(ge=0)
    # True when this response was served from the stored last-served result for a
    # resent identical request. A replay makes no provider calls, so its
    # `billed_usage` is zeroed; `usage` keeps the original call's counts so the
    # projected response body stays byte-faithful to what the client lost.
    replayed: bool = False


class TurnError(_LifecycleValue):
    """Sanitized terminal error; provider or credential text is never retained."""

    code: str
    error_type: str
    retryable: bool = False
    # Sanitized text of the underlying failure (exception str, truncated).
    # Included in client-visible bodies only on nonprod deployments.
    error_detail: str | None = None


class TurnExecution(_LifecycleValue):
    """Persisted state plus exactly one terminal result or error."""

    state: ConversationState
    result: TurnResult | None = None
    error: TurnError | None = None


@dataclass(frozen=True)
class LifecyclePorts:
    transport: ProviderTransport
    secrets: SecretResolver
    conversations: ConversationRepository
    clock: Clock
    sleeper: Sleeper
    telemetry: Telemetry
    signal: object | None = None
    on_provider_dispatched: Callable[[ProviderRequest], Awaitable[None]] | None = None
    on_provider_result: Callable[[ProviderResult], Awaitable[None]] | None = None
    on_provider_failure: Callable[[str, ProviderFailureDisposition], Awaitable[None]] | None = None
    recovered_provider_results: list[ProviderResult] = field(
        default_factory=lambda: list[ProviderResult]()
    )
    forbid_provider_dispatch: bool = False
    # Optional decision model; only consulted when the config sets `jev`.
    oracle: DecisionOracle | None = None


@dataclass
class _TurnRuntime:
    request: TurnRequest
    config: ServerConfig
    ports: LifecyclePorts
    state: ConversationState
    storage_key: str
    router: QueryRouter
    classifier: HeuristicClassifier
    turn: int
    task_class: TaskClass
    decided_by: str
    command_head: str | None
    loop_reason: str | None
    context_guard: bool
    modality_guard: bool
    # Per-rung, not a fixed number: a regeneration can run on a DIFFERENT rung than
    # the one selected, and each rung is sent a different handoff, so a single value
    # would account the main attempt using the cheap rung's overhead whenever the
    # provider omits input usage.
    fallback_input_tokens: Callable[[RungConfig], int]
    request_max_tokens: int | None
    budget: TurnBudget
    provider_attempt_count: int = 0
    # Counts recovered and newly dispatched calls for attempt IDs and the hard
    # per-turn attempt ceiling. ``provider_attempt_count`` intentionally counts
    # only transport calls made by this execution so recovery does not emit or
    # bill the same durable provider result twice.
    provider_attempt_sequence: int = 0
    recovered_attempt_ids: set[str] = field(default_factory=set[str])
    billed_usage: ProviderUsage = ProviderUsage()
    provider_name: str | None = None
    # invoke()'s built provider history, per rung, so settle() does not run the
    # strip/restore/inject pipeline a second time over the full transcript. The
    # replayed-result settle path (no preceding invoke) still rebuilds.
    sent_messages_by_rung: dict[str, list[JsonObject]] = field(
        default_factory=dict[str, list[JsonObject]]
    )
    # False when a conversation_resume re-key accepted a rewritten transcript
    # this turn: the rewrite can change messages between the append check's
    # verified head and tail, so the stored prefix must be fully re-dumped.
    prefix_append_allowed: bool = True
    overhead_ms: float | None = None
    upstream_ms: float = 0.0
    # Wall clock at the moment the last attempt was DISPATCHED. The provider reads
    # (and so re-dates) its cached prefix during prefill, when it starts serving the
    # request - not when the reply lands. Stamping cache freshness from a clock read
    # after the reply understates the cache's true age by the whole generation, which
    # schedules the keepalive late and lets the prefix lapse into a cold re-read.
    dispatched_wall: float | None = None

    async def invoke(
        self,
        rung: RungConfig,
        messages: list[JsonObject],
    ) -> ProviderResult:
        previous_length = self.state.cache.prefix_lengths.get(rung.id)
        # Build the provider history FIRST, then measure the boundary against it.
        # The stored length counts what was actually sent, so with handoff
        # injection enabled it covers the expanded list; measuring the raw
        # `messages` would undercount once accumulated handoffs outnumber the
        # new raw turns, and the length check would silently stop returning a
        # checkpoint at all.
        sent_messages = _provider_messages(self.state, rung, messages, self.config)
        self.sent_messages_by_rung[rung.id] = sent_messages
        boundary = switch_back_boundary(
            previous_length,
            self.state.current_rung,
            rung.id,
            sent_messages,
        )
        upstream_timeout = rung.upstream_timeout_seconds or DEFAULT_UPSTREAM_TIMEOUT_SECONDS
        wire_kwargs = build_provider_kwargs(
            rung,
            sent_messages,
            api_key=None,
            request_max_tokens=self.request_max_tokens,
            boundary=boundary,
            tools=self.request.tools or None,
            tool_choice=self.request.tool_choice,
            parallel_tool_calls=self.request.parallel_tool_calls,
            timeout_seconds=upstream_timeout,
        )
        provider_name = (
            urlparse(rung.api_base).netloc if rung.api_base else rung.litellm_model.split("/", 1)[0]
        )
        self.provider_name = provider_name
        for local_attempt in range(1, _UPSTREAM_ATTEMPTS + 1):
            if self.provider_attempt_sequence >= _UPSTREAM_ATTEMPTS:
                raise ProviderRejectedError("provider attempt budget exhausted")
            attempt_started = self.ports.clock.monotonic_time()
            attempt_id = f"{self.request.request_id}:{self.provider_attempt_sequence + 1}"
            if self.overhead_ms is None and self.request.received_at_monotonic is not None:
                self.overhead_ms = round(
                    max(
                        0.0,
                        (attempt_started - self.request.received_at_monotonic) * 1000.0,
                    ),
                    2,
                )
            provider_request = ProviderRequest(
                request_id=self.request.request_id,
                attempt_id=attempt_id,
                provider=provider_name,
                provider_api=rung.api,
                model=rung.litellm_model,
                secret_name=rung.api_key_env,
                base_url=rung.api_base,
                messages=sent_messages,
                tools=self.request.tools,
                request_kwargs=wire_kwargs,
            )
            if self.ports.recovered_provider_results:
                recovered = self.ports.recovered_provider_results.pop(0)
                _prefix, separator, raw_ordinal = recovered.attempt_id.rpartition(":")
                recovered_ordinal = (
                    int(raw_ordinal)
                    if separator and raw_ordinal.isdigit() and int(raw_ordinal) > 0
                    else self.provider_attempt_sequence + 1
                )
                self.provider_attempt_sequence = max(
                    self.provider_attempt_sequence,
                    recovered_ordinal,
                )
                self.recovered_attempt_ids.add(recovered.attempt_id)
                result = recovered
                result = result.model_copy(
                    update={
                        "usage": _usage_with_source_fallbacks(
                            result.usage,
                            fallback_input_tokens=self.fallback_input_tokens(rung),
                            content=_message_content(result.message),
                        )
                    }
                )
                return result
            if self.ports.forbid_provider_dispatch:
                raise ProviderOutcomeUnknownError("settled turn attempted another dispatch")
            if bool(getattr(self.ports.signal, "aborted", False)):
                raise asyncio.CancelledError
            deadline = self.budget.attempt_deadline(
                attempt_started,
                upstream_timeout,
                retry=self.provider_attempt_sequence > 0,
            )
            try:
                secret = await self.ports.secrets.resolve(rung.api_key_env)
                prepared_transport = (
                    self.ports.transport
                    if isinstance(self.ports.transport, PreparedProviderTransport)
                    else None
                )
                if prepared_transport is not None:
                    provider_request = await prepared_transport.prepare(
                        provider_request, secret=secret
                    )
                self.dispatched_wall = self.ports.clock.wall_time()
                if self.ports.on_provider_dispatched is not None:
                    await self.ports.on_provider_dispatched(provider_request)
                self.provider_attempt_count += 1
                self.provider_attempt_sequence += 1
                if prepared_transport is not None:
                    result = await prepared_transport.call_prepared(
                        provider_request,
                        secret=secret,
                        deadline=deadline,
                        signal=self.ports.signal,
                    )
                elif self.ports.signal is None:
                    result = await self.ports.transport.call(
                        provider_request, secret=secret, deadline=deadline
                    )
                else:
                    transport = cast(CancellableProviderTransport, self.ports.transport)
                    result = await transport.call(
                        provider_request,
                        secret=secret,
                        deadline=deadline,
                        signal=self.ports.signal,
                    )
                if result.attempt_id != attempt_id or result.model != rung.litellm_model:
                    raise ValueError("provider result identity mismatch")
                result = result.model_copy(
                    update={
                        "usage": _usage_with_source_fallbacks(
                            result.usage,
                            fallback_input_tokens=self.fallback_input_tokens(rung),
                            content=_message_content(result.message),
                        )
                    }
                )
            except Exception as exc:
                self.upstream_ms += max(
                    0.0,
                    (self.ports.clock.monotonic_time() - attempt_started) * 1000.0,
                )
                backoff_seconds = _RETRY_BACKOFF_SECONDS * _RETRY_BACKOFF_GROWTH ** (
                    local_attempt - 1
                )
                retryable = (
                    local_attempt < _UPSTREAM_ATTEMPTS
                    and self.provider_attempt_sequence < _UPSTREAM_ATTEMPTS
                    and _retryable_provider_error(exc)
                    and self.budget.permits_retry(
                        self.ports.clock.monotonic_time(), backoff_seconds
                    )
                )
                if self.ports.on_provider_failure is not None:
                    disposition = (
                        exc.disposition
                        if isinstance(exc, ProviderTransportError)
                        else ProviderFailureDisposition.PERMANENT
                    )
                    await self.ports.on_provider_failure(attempt_id, disposition)
                await _best_effort_provider_attempt(
                    self.ports.telemetry,
                    ProviderAttemptEvent(
                        request_id=self.request.request_id,
                        attempt_id=attempt_id,
                        attributes={
                            "status": "error",
                            "error_type": type(exc).__name__,
                            "retryable": retryable,
                            "rung": rung.id,
                            "provider_api": rung.api,
                            "model": rung.litellm_model,
                            "ping": False,
                            "phase": "provider",
                            "remaining_budget_seconds": round(
                                max(0.0, self.budget.deadline - attempt_started), 3
                            ),
                        },
                    ),
                )
                if not retryable:
                    raise
                await self.ports.sleeper.sleep(backoff_seconds)
            except BaseException as exc:
                self.upstream_ms += max(
                    0.0,
                    (self.ports.clock.monotonic_time() - attempt_started) * 1000.0,
                )
                await _best_effort_provider_attempt(
                    self.ports.telemetry,
                    ProviderAttemptEvent(
                        request_id=self.request.request_id,
                        attempt_id=attempt_id,
                        attributes={
                            "status": "cancelled",
                            "error_type": type(exc).__name__,
                            "retryable": False,
                            "rung": rung.id,
                            "provider_api": rung.api,
                            "model": rung.litellm_model,
                            "ping": False,
                            "phase": "provider",
                            "remaining_budget_seconds": round(
                                max(0.0, self.budget.deadline - attempt_started), 3
                            ),
                        },
                    ),
                )
                raise
            else:
                self.upstream_ms += max(
                    0.0,
                    (self.ports.clock.monotonic_time() - attempt_started) * 1000.0,
                )
                return result
        raise RuntimeError("unreachable provider retry state")

    async def settle(
        self,
        rung: RungConfig,
        result: ProviderResult,
        messages: list[JsonObject],
        *,
        flags: dict[str, JsonValue] | None = None,
    ) -> None:
        # Cache freshness dates from dispatch, not from this settlement. See
        # `dispatched_wall`. The fallback keeps a settle without a preceding attempt
        # (replayed result) on the old behaviour rather than crashing.
        now = (
            self.dispatched_wall
            if self.dispatched_wall is not None
            else self.ports.clock.wall_time()
        )
        modeled = self.router.account(
            rung.id,
            result.usage.input_tokens,
            result.usage.output_tokens,
            now=now,
        )
        costs = attempt_costs(rung, result.usage, modeled)
        _store_router_cache(self.state, self.router)
        sent_messages = self.sent_messages_by_rung.get(rung.id)
        if sent_messages is None:
            sent_messages = _provider_messages(self.state, rung, messages, self.config)
        # Stored encoded and reused verbatim by the checkpoint writer: the other
        # rung's transcript is no longer re-encoded (or even parsed) every turn.
        # A same-rung continuation appends the new suffix to the stored dump
        # instead of re-serializing the whole transcript; current_rung still
        # names the previous turn's rung here (it advances after settlement).
        # The stored prefix is materialized HERE, on demand, for exactly this
        # append - load() no longer reads transcript contents, and the helper
        # holds the last reference so it can drop the original before
        # assembling the replacement (two transcript-sized strings, not three).
        appended = None
        if (
            self.prefix_append_allowed
            and self.state.current_rung == rung.id
            and rung.id not in self.state.cache.prefixes
            and self.state.cache.prefix_lengths.get(rung.id) is not None
        ):
            try:
                # The read is passed INLINE so the helper's parameter is the
                # sole reference and its ownership-transfer del keeps assembly
                # at two transcript-sized strings; a named local here would
                # resurrect the third copy the append exists to avoid.
                appended = _appended_prefix(
                    await self.ports.conversations.read_prefix(self.storage_key, rung.id),
                    self.state.cache.prefix_lengths.get(rung.id),
                    sent_messages,
                )
            except (Exception, asyncio.CancelledError):
                # The provider call is already paid for; an unreadable stored
                # prefix is an append MISS, not a turn failure - the full dump
                # below rebuilds it from this turn's own sent messages.
                appended = None
        elif self.prefix_append_allowed and self.state.current_rung == rung.id:
            # A same-turn re-settle (regeneration) already wrote this rung's
            # fresh prefix into the state; append against that copy.
            appended = _appended_prefix(
                self.state.cache.prefixes.pop(rung.id, None),
                self.state.cache.prefix_lengths.get(rung.id),
                sent_messages,
            )
        self.state.cache.prefixes[rung.id] = (
            appended
            if appended is not None
            else json.dumps(sent_messages, separators=(",", ":"), ensure_ascii=False)
        )
        self.state.cache.prefix_lengths[rung.id] = len(sent_messages)
        self.state.cache.tool_specs[rung.id] = (
            [dict(tool) for tool in self.request.tools] if self.request.tools else None
        )
        self.state.cache.heartbeat[rung.id] = CacheEntryState(
            cached_prefix_tokens=(result.usage.input_tokens + result.usage.output_tokens),
            last_used_at_epoch_s=now,
        )
        recovered = result.attempt_id in self.recovered_attempt_ids
        if not recovered:
            self.billed_usage = add_usage(self.billed_usage, result.usage)
        attributes: dict[str, JsonValue] = {
            "status": "success",
            "strategy": self.config.strategy,
            "config": self.request.config_id,
            "turn": self.turn,
            "task_class": self.task_class.value,
            "rung": rung.id,
            "rung_role": rung.role,
            "provider_api": rung.api,
            "provider": self.provider_name,
            "model": rung.litellm_model,
            "overhead_ms": self.overhead_ms,
            "upstream_ms": round(self.upstream_ms, 2),
            "ping": False,
            "context_guard": self.context_guard,
            "modality_guard": self.modality_guard,
            "decided_by": self.decided_by,
            "command_head": self.command_head,
            "loop_reason": self.loop_reason,
            "cost_usd": round(costs.modeled_usd, 6),
            "cost_usd_flat": round(costs.flat_usd, 6),
            "cost_usd_actual": round(costs.actual_usd, 6),
            "cost_usd_isolated": round(costs.isolated_usd, 6),
            "phase": "provider",
            "remaining_budget_seconds": round(
                max(0.0, self.budget.deadline - self.ports.clock.monotonic_time()), 3
            ),
        }
        provider_wire_bytes = result.metadata.get("provider_wire_bytes")
        if isinstance(provider_wire_bytes, int) and not isinstance(provider_wire_bytes, bool):
            attributes["provider_wire_bytes"] = provider_wire_bytes
        attributes.update(flags or {})
        if not recovered:
            try:
                await _best_effort_provider_attempt(
                    self.ports.telemetry,
                    ProviderAttemptEvent(
                        request_id=self.request.request_id,
                        attempt_id=result.attempt_id,
                        usage=result.usage,
                        attributes=attributes,
                    ),
                )
            except asyncio.CancelledError:
                pass
            # The coordinator result becomes recoverable only after this attempt
            # has been accounted and selected for lifecycle settlement. Recovery
            # can therefore skip duplicate billing/telemetry while still applying
            # any adaptive gate that follows an intermediate settlement.
            await _persist_canonical_provider_result(self.ports, result, self.budget)


def _storage_key(request: TurnRequest) -> str:
    raw = f"{request.principal_id}\x00{request.config_id}\x00{request.conversation_id}"
    return hashlib.sha256(raw.encode()).hexdigest()


def _rolling_transcript_hash(fingerprints: list[str]) -> str:
    digest = bytes(32)
    for fingerprint in fingerprints:
        digest = hashlib.sha256(digest + b"\0" + fingerprint.encode()).digest()
    return digest.hex()


def _transcript_checkpoint_matches(state: ConversationState, fingerprints: list[str]) -> bool:
    if state.transcript_rolling_hash is not None or state.transcript_length:
        return (
            state.transcript_rolling_hash is not None
            and len(fingerprints) >= state.transcript_length
            and _rolling_transcript_hash(fingerprints[: state.transcript_length])
            == state.transcript_rolling_hash
        )
    legacy = state.transcript_fingerprints
    return not legacy or fingerprints[: len(legacy)] == legacy


def _store_transcript_checkpoint(state: ConversationState, fingerprints: list[str]) -> None:
    state.transcript_length = len(fingerprints)
    state.transcript_rolling_hash = _rolling_transcript_hash(fingerprints)
    state.transcript_fingerprints = []


def _prune_unreachable_reasoning(state: ConversationState, messages: list[JsonObject]) -> None:
    occurrences: dict[str, int] = {}
    live_payloads: set[str] = set()
    live_origins: set[str] = set()
    for message in messages:
        if message.get("role") != "assistant":
            continue
        fingerprint = message_fingerprint(message)
        occurrence = occurrences.get(fingerprint, 0)
        occurrences[fingerprint] = occurrence + 1
        live_payloads.add(payload_key(fingerprint, occurrence))
        for carrier in ("served", "chat", "anthropic", "responses"):
            live_origins.add(origin_key(carrier, fingerprint, occurrence))
    state.reasoning_by_reply = {
        key: value for key, value in state.reasoning_by_reply.items() if key in live_payloads
    }
    state.anthropic_thinking_by_reply = {
        key: value
        for key, value in state.anthropic_thinking_by_reply.items()
        if key in live_payloads
    }
    state.responses_reasoning_by_reply = {
        key: value
        for key, value in state.responses_reasoning_by_reply.items()
        if key in live_payloads
    }
    state.reasoning_origin_by_reply = {
        key: value for key, value in state.reasoning_origin_by_reply.items() if key in live_origins
    }


def request_replay_fingerprint(request: TurnRequest) -> str:
    """Identify public request semantics while excluding per-attempt timing/IDs."""

    payload = {
        "config_id": request.config_id,
        "max_output_tokens": request.max_output_tokens,
        "messages": request.messages,
        "model": request.model,
        "parallel_tool_calls": request.parallel_tool_calls,
        "request_id": None if request.request_replay_safe else request.request_id,
        "tool_choice": request.tool_choice,
        "tools": request.tools,
        "transient_instructions": request.transient_instructions,
    }
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(encoded.encode()).hexdigest()


def _new_state(
    request: TurnRequest,
    now: float,
    *,
    trace_ordinal: int = 0,
    revision: int = 0,
) -> ConversationState:
    routing_key = conversation_key(request.messages)
    return ConversationState(
        revision=revision,
        identity=ConversationIdentity(
            principal_id=request.principal_id,
            conversation_id=request.conversation_id,
            config_id=request.config_id,
            trace_id=f"{routing_key}#{trace_ordinal}",
            routing_key=routing_key,
        ),
        started_at_epoch_s=now,
        last_seen_at_epoch_s=now,
    )


def _validate_identity_owner(state: ConversationState, request: TurnRequest) -> None:
    identity = state.identity
    if (
        identity.principal_id != request.principal_id
        or identity.conversation_id != request.conversation_id
        or identity.config_id != request.config_id
    ):
        raise ValueError("conversation identity mismatch")


def _fresh_state_after(
    state: ConversationState,
    request: TurnRequest,
    now: float,
) -> ConversationState:
    """Replace one expired/divergent instance without recycling its trace id."""

    return _new_state(
        request,
        now,
        trace_ordinal=max(1, state.revision),
        revision=state.revision,
    )


def _request_contains_served_reply(
    state: ConversationState,
    messages: list[JsonObject],
) -> bool:
    served = set(state.reply_fingerprints)
    return any(
        message.get("role") == "assistant" and message_fingerprint(message) in served
        for message in reversed(messages)
    )


def _router_from_state(
    config: ServerConfig,
    state: ConversationState,
    classifier: HeuristicClassifier,
) -> QueryRouter:
    catalog = build_catalog(config)
    router = QueryRouter(
        catalog,
        build_plan(catalog, build_policy(config)),
        classifier=classifier,
    )
    assert router.cache is not None
    router.cache.restore(
        {
            rung_id: EndpointCacheState(
                cached_prefix_tokens=entry.cached_prefix_tokens,
                last_used_at=entry.last_used_at_epoch_s,
            )
            for rung_id, entry in state.cache.route.items()
        }
    )
    return router


def _store_router_cache(state: ConversationState, router: QueryRouter) -> None:
    assert router.cache is not None
    state.cache.route = {
        rung_id: CacheEntryState(
            cached_prefix_tokens=entry.cached_prefix_tokens,
            last_used_at_epoch_s=entry.last_used_at,
        )
        for rung_id, entry in router.cache.snapshot().items()
    }


def _detector_from_state(
    config: ServerConfig,
    state: ConversationState,
) -> tuple[RepetitionTracker, LoopDetector | None]:
    repetition = RepetitionTracker(strikes_to_escalate=config.repeat_strikes)
    repetition.restore_progress(
        state.repetition.last_fingerprint,
        state.repetition.repeats,
    )
    detector = LoopDetector(**config.loop_v2.model_dump()) if config.loop_v2 else None
    if detector is not None and state.loop is not None:
        detector.restore_progress(state.loop)
    return repetition, detector


def _store_detectors(
    state: ConversationState,
    repetition: RepetitionTracker,
    detector: LoopDetector | None,
) -> None:
    last, repeats = repetition.export_progress()
    state.repetition = RepetitionState(last_fingerprint=last, repeats=repeats)
    state.loop = (
        LoopState.model_validate(detector.export_progress()) if detector is not None else None
    )


def _message_content(message: JsonObject) -> str:
    content = message.get("content")
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    output: list[str] = []
    for block in content:
        if isinstance(block, dict):
            text = block.get("text")
            if isinstance(text, str):
                output.append(text)
    return "".join(output)


def _has_tool_calls(message: JsonObject) -> bool:
    calls = message.get("tool_calls")
    return isinstance(calls, list) and bool(calls)


def _public_assistant_message(message: JsonObject) -> JsonObject:
    """Project provider output to the source public assistant-message contract."""

    calls = message.get("tool_calls")
    has_calls = isinstance(calls, list) and bool(calls)
    content = _message_content(message)
    projected: JsonObject = {
        "role": "assistant",
        "content": content or (None if has_calls else ""),
    }
    if has_calls:
        projected["tool_calls"] = deepcopy(calls)
    return projected


def handoff_overhead_tokens(
    state: ConversationState,
    config: ServerConfig,
    rung: RungConfig,
    messages: list[JsonObject],
) -> int:
    """Rough size of the reasoning handoff this rung would be sent, in tokens.

    `turn_context` estimates input size from the raw transcript, which omits anything
    the wire layer adds. With `inject_text` a switch turn also carries the previous
    rung's reasoning, added inside `_provider_messages()` - after the window has been
    checked. Ignoring it lets a switch overflow the very window the guard protects.

    Measured by running the injector and weighing what it added, rather than by summing
    the stores. Summing counted every foreign payload ever stored, including turns from
    before this rung last spoke that the injector deliberately skips, so a long
    conversation accumulated phantom tokens and could trip the guard over text that was
    never going to be sent. Sharing the one implementation is what keeps the estimate
    and the injection from drifting apart again.
    """
    if config.reasoning_handoff != "inject_text":
        return 0
    injected = inject_reasoning_handoff(
        messages,
        origin_by_reply=state.reasoning_origin_by_reply,
        origin=_reasoning_origin(state, rung),
        chat_reasoning=state.reasoning_by_reply,
        responses_items=state.responses_reasoning_by_reply,
        anthropic_blocks=state.anthropic_thinking_by_reply,
    )
    added = len(injected) - len(messages)
    if added <= 0:
        return 0
    original = {id(message) for message in messages}
    return (
        sum(
            len(str(message.get("content", "")))
            for message in injected
            if id(message) not in original
        )
        // 4
    )


def rung_is_eligible(
    rung: RungConfig,
    needed: set[str],
    input_tokens: int,
    output_reserve: int | None = None,
) -> bool:
    """Both constraints at once: the rung can read the turn AND the turn fits.

    Evaluating them as two independent guards lets each undo the other - the modality
    guard moves to a capable rung, then the context guard moves off it to one that
    fits the window but cannot read the turn. Composing them means a candidate is only
    chosen if it satisfies both.
    """
    return accepts_modalities(rung, needed) and fits_context(rung, input_tokens, output_reserve)


def accepts_modalities(rung: RungConfig, needed: set[str]) -> bool:
    """Whether a rung can consume the non-text parts a turn carries.

    A rung that declares no `input_modalities` is unconstrained, which preserves the
    behaviour of every config written before this guard existed.
    """
    if rung.input_modalities is None:
        return True
    return needed <= set(rung.input_modalities)


def fits_context(rung: RungConfig, input_tokens: int, output_reserve: int | None = None) -> bool:
    """Whether the prompt AND the reply it may produce both fit inside the window.

    The old form kept a flat quarter of the window for the reply, which is not the
    same question the provider asks. On a 500k window with a 128k output cap, 375k
    input passed the 75% test and then needed 503k - so the guard admitted a request
    the provider must reject. Reserving the rung's actual output budget makes the test
    exact; the flat fraction remains only as the fallback when no budget is known.

    Public because it is part of the routing contract: an adapter or a test needs to
    be able to ask the same question the router asks.
    """
    if rung.context_window is None:
        return True
    reserve = rung.max_tokens if output_reserve is None else min(rung.max_tokens, output_reserve)
    return input_tokens + reserve <= rung.context_window


async def _persist(
    ports: LifecyclePorts,
    key: str,
    state: ConversationState,
    expected_revision: str | None,
    *,
    public_reply: JsonObject | None = None,
) -> None:
    state.revision += 1
    await ports.conversations.save(
        key,
        state.model_dump(mode="json"),
        expected_revision=expected_revision,
        public_reply=public_reply,
    )


async def _persist_paid_result(
    ports: LifecyclePorts,
    key: str,
    state: ConversationState,
    expected_revision: str | None,
    budget: TurnBudget,
    *,
    public_reply: JsonObject,
) -> None:
    remaining = min(
        TURN_SETTLEMENT_RESERVE_SECONDS,
        max(0.0, budget.deadline - ports.clock.monotonic_time()),
    )
    if remaining <= 0:
        raise TurnDeadlineExceededError("public turn settlement deadline expired")
    task = asyncio.create_task(
        _persist(
            ports,
            key,
            state,
            expected_revision,
            public_reply=public_reply,
        )
    )
    try:
        await asyncio.wait_for(asyncio.shield(task), timeout=remaining)
    except TimeoutError:
        task.cancel()
        raise TurnDeadlineExceededError("public turn settlement deadline expired") from None
    except asyncio.CancelledError:
        remaining = min(
            TURN_SETTLEMENT_RESERVE_SECONDS,
            max(0.0, budget.deadline - ports.clock.monotonic_time()),
        )
        if remaining > 0:
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=remaining)
            except TimeoutError:
                task.cancel()
                raise TurnDeadlineExceededError("public turn settlement deadline expired") from None
            return
        task.cancel()
        raise TurnDeadlineExceededError("public turn settlement deadline expired") from None


async def route_turn(request: TurnRequest, ports: LifecyclePorts) -> TurnExecution:
    """Execute one routed request and attempt exactly one terminal settlement."""
    storage_key = _storage_key(request)
    # A valid fallback lets pre-load/corrupt-state failures return a sanitized
    # execution and settle once without overwriting an unreadable repository row.
    state = _new_state(request, 0.0)
    expected_revision: str | None = None
    checkpoint_safe = False
    persistence_attempted = False
    persisted = False
    provider_attempt_count = 0
    billed_usage = ProviderUsage()
    runtime: _TurnRuntime | None = None
    router: QueryRouter | None = None
    repetition: RepetitionTracker | None = None
    detector: LoopDetector | None = None
    execution: TurnExecution | None = None
    settlement: RequestSettlementEvent | None = None
    fatal_error: BaseException | None = None
    budget = TurnBudget(
        deadline=(
            request.received_at_monotonic
            if request.received_at_monotonic is not None
            else ports.clock.monotonic_time()
        )
        + TURN_DEADLINE_SECONDS
    )

    try:
        now = ports.clock.wall_time()
        config = load_config(request.config_id)
        record = await ports.conversations.load(storage_key)
        state = (
            ConversationState.model_validate(record.state)
            if record is not None
            else _new_state(request, now)
        )
        expected_revision = record.revision if record is not None else None
        loaded_from_storage = record is not None
        # The record's state dict shares the immutable prefix strings with the
        # validated state. Holding it for the rest of the turn would pin a
        # second reference to every transcript-sized string and defeat the
        # settle-time pop that bounds append assembly at two copies.
        record = None
        quarantine_unprovenanced_prefixes(state)
        _validate_identity_owner(state, request)
        transcript = transcript_fingerprints(request.messages)
        routing_key = conversation_key(request.messages)
        replay_fingerprint = request_replay_fingerprint(request)
        if (
            loaded_from_storage
            and now - state.last_seen_at_epoch_s > _CONVERSATION_IDLE_EVICT_SECONDS
        ):
            state = _fresh_state_after(state, request, now)
        elif (
            state.last_served_result is not None
            and replay_fingerprint == state.last_served_request_fingerprint
        ):
            # A successful request may be resent when its response was lost after
            # persistence. Replaying the exact public result keeps the live source
            # instance intact and avoids a second ambiguous paid provider call.
            # The served copy is marked and its billed usage zeroed so cost
            # accounting downstream never double-counts the original attempts.
            result = TurnResult.model_validate(state.last_served_result).model_copy(
                update={"replayed": True, "billed_usage": ProviderUsage()}
            )
            checkpoint_safe = True
            state.last_seen_at_epoch_s = now
            persistence_attempted = True
            await _persist(
                ports,
                storage_key,
                state,
                expected_revision,
                public_reply=result.message,
            )
            persisted = True
            execution = TurnExecution(state=state, result=result)
            settlement = RequestSettlementEvent(
                request_id=request.request_id,
                status="success",
                provider_attempt_count=0,
                attributes={
                    "config": request.config_id,
                    "conversation": state.identity.trace_id,
                    "replayed": True,
                },
            )
            await _best_effort_request_settlement(ports.telemetry, settlement)
            return execution
        resumed_rekey = False
        if state.identity.routing_key != routing_key:
            if config.conversation_resume and _request_contains_served_reply(
                state, request.messages
            ):
                # Source re-keys the whole instance: cache, counters, loop state,
                # hidden reasoning, start time, and trace identity all survive.
                # The rewrite can change messages BETWEEN the checked head and
                # tail, so this turn must not extend the stored prefix dump.
                state.identity.routing_key = routing_key
                resumed_rekey = True
            else:
                state = _fresh_state_after(state, request, now)
        elif not _transcript_checkpoint_matches(state, transcript):
            # A same-opening divergent/compacted transcript is a fresh source
            # instance.  The single-record target replaces the old checkpoint.
            state = _fresh_state_after(state, request, now)
        checkpoint_safe = True
        state.last_seen_at_epoch_s = now
        # Source reopens a completed conversation as soon as a later turn claims
        # it; the new reply may mark it complete again.
        state.completed = False

        classifier = HeuristicClassifier(
            exec_result_markers=config.exec_result_markers,
            authoring_heredoc_only=config.authoring_heredoc_only,
            size_agentic_input_tokens=config.size_agentic_input_tokens,
            size_debug_input_tokens=config.size_debug_input_tokens,
            demote_wait_turns=config.demote_wait_turns,
            write_intent=config.write_intent,
        )
        router = _router_from_state(config, state, classifier)
        repetition, detector = _detector_from_state(config, state)
        turn = sum(1 for message in request.messages if message.get("role") == "assistant")
        effective_messages = [*request.transient_instructions, *request.messages]
        context = turn_context(
            effective_messages,
            turn,
            state.current_rung,
            now,
        )
        task_class, decided_by = classifier.classify_with_reason(context)
        pinned: str | None = None
        if config.assignments is not None:
            target = config.assignments.get(
                f"{task_class.value}:{decided_by}"
            ) or config.assignments.get(task_class.value)
            if target and target != "cost":
                pinned = target
                decided_by = f"{decided_by}->pin"
        elif (
            config.debug_floor_reasons is not None
            and task_class is TaskClass.DEBUG
            and decided_by not in config.debug_floor_reasons
        ):
            task_class = TaskClass.OTHER
            decided_by = f"{decided_by}->cost"

        context = context.model_copy(update={"task_class": task_class})
        rungs = {rung.id: rung for rung in config.rungs}
        rung = rungs[pinned] if pinned is not None else rungs[router.decide(context).endpoint_id]
        main = config.main_rung()
        if config.jev is not None:
            # One fixed question per turn replaces the classifier, the assignments
            # and the cost objective. The guards below still apply to its answer.
            chosen, decided_by = await choose_rung(
                ports.oracle,
                ports.secrets,
                config,
                request_id=request.request_id,
                messages=effective_messages,
                turn_index=turn,
                current_rung=state.current_rung,
                deadline=ports.clock.monotonic_time() + config.jev.timeout_s,
            )
            rung = rungs[chosen]

        stuck = False
        loop_reason: str | None = None
        if config.loop_escalation and context.tool_name is not None:
            if detector is not None:
                narration = (
                    not context.text_is_tool_result
                    and state.saw_terminus_reply
                    and narration_reply(effective_messages)
                )
                stuck = detector.observe(
                    context.tool_name,
                    context.last_command,
                    context.text,
                    wait_signal=context.wait_signal,
                    narration=narration,
                )
                loop_reason = detector.reason
            else:
                stuck = repetition.record(
                    request_fingerprint(
                        context.tool_name,
                        context.last_command or context.text,
                    )
                )

        was_degenerate = state.last_reply_degenerate
        state.last_reply_degenerate = False
        force_main = state.force_main_next
        state.force_main_next = False
        if rung.id != main.id:
            if config.loop_escalation and stuck:
                rung, decided_by = main, f"{decided_by}->loop"
                state.escalation_count += 1
            elif config.loop_escalation and was_degenerate:
                rung, decided_by = main, f"{decided_by}->degenerate"
                state.escalation_count += 1
            elif (
                config.max_consecutive_cheap is not None
                and state.consecutive_cheap >= config.max_consecutive_cheap
            ):
                rung, decided_by = main, f"{decided_by}->cheapcap"
                state.escalation_count += 1
            elif force_main:
                rung, decided_by = main, f"{decided_by}->emptystick"
                state.escalation_count += 1

        # Every escalation to main below is guarded by the same fits_context test.
        # The initial decision is not the only place a turn reaches the main rung:
        # an empty reply, the size gate and the verify gate each re-invoke it after
        # the fact, and a 500k main rung would overflow there just as readily.
        #
        # Overflow is checked on whichever rung was selected, not only the cheap one.
        # The old form skipped main entirely, which was harmless while every pair had
        # main >= cheap - and silently wrong the moment one did not (Grok 4.6 at 500k
        # against DeepSeek V4 Pro at 1M). Move to any rung that fits, in whichever
        # direction that is; if none fits, keep the choice and let the provider reject,
        # with context_guard on the trace so the failure is explainable.
        # The reserve has to be what will ACTUALLY be sent. `build_provider_kwargs`
        # caps output at min(rung.max_tokens, request_max_tokens), so reserving the
        # rung's full configured cap over-reserves whenever the caller asked for less -
        # a 100k prompt capped at 64k was rerouted off a rung whose real 164k budget fit
        # comfortably. Computed here, above the guards, because they need it.
        request_max_tokens = request.max_output_tokens
        if request_max_tokens is not None and config.request_max_tokens_floor:
            request_max_tokens = max(request_max_tokens, config.request_max_tokens_floor)

        # A turn carrying images (or audio/files) must go to a rung that can read them.
        # Same shape as the context guard: move to a rung that can, else keep the choice
        # and let the provider reject it with the guard recorded on the trace.
        needed = required_modalities(request.messages)
        # Ordered preference: main first, then the rest, so an escalation is preferred
        # over a lateral move when the current rung cannot serve the turn.
        candidates = (main, *(r for r in config.rungs if r.id != main.id))

        # Which reasoning counts as foreign depends on the candidate, so the overhead
        # is computed per candidate rather than once for the initial pick.
        # Anchored to the raw transcript size, captured before `context` is rebound
        # below to carry the selected rung's handoff. Reading `context.input_tokens`
        # from inside the closure is late-bound, so every later call would have counted
        # the selected rung's handoff AND the candidate's - and a main rung that
        # actually fits could be judged ineligible, letting an empty cheap reply stand
        # instead of being regenerated.
        raw_input_tokens = context.input_tokens

        def sized_for(candidate: RungConfig) -> int:
            return raw_input_tokens + handoff_overhead_tokens(
                state, config, candidate, effective_messages
            )

        modality_guard = bool(needed) and not accepts_modalities(rung, needed)
        context_guard = not fits_context(rung, sized_for(rung), request_max_tokens)
        if modality_guard or context_guard:
            eligible = next(
                (
                    candidate
                    for candidate in candidates
                    if candidate.id != rung.id
                    and rung_is_eligible(
                        candidate, needed, sized_for(candidate), request_max_tokens
                    )
                ),
                None,
            )
            if eligible is not None:
                if eligible.id == main.id:
                    state.escalation_count += 1
                rung = eligible

        recovering_result = bool(ports.recovered_provider_results)
        if recovering_result:
            recovered_model = ports.recovered_provider_results[0].model
            recovered_rung = next(
                (
                    candidate
                    for candidate in config.rungs
                    if candidate.litellm_model == recovered_model
                ),
                None,
            )
            if recovered_rung is None:
                raise ProviderOutcomeUnknownError("stored provider result model is invalid")
            rung = recovered_rung
            decided_by = f"{decided_by}->result-recovery"

        context = context.model_copy(update={"input_tokens": sized_for(rung)})
        request_max_tokens = request.max_output_tokens
        if request_max_tokens is not None and config.request_max_tokens_floor:
            request_max_tokens = max(request_max_tokens, config.request_max_tokens_floor)

        runtime = _TurnRuntime(
            request=request,
            config=config,
            ports=ports,
            state=state,
            storage_key=storage_key,
            router=router,
            classifier=classifier,
            turn=turn,
            task_class=task_class,
            decided_by=decided_by,
            command_head=(context.last_command or "")[:160] or None,
            loop_reason=loop_reason,
            context_guard=context_guard,
            modality_guard=modality_guard,
            fallback_input_tokens=sized_for,
            request_max_tokens=request_max_tokens,
            budget=budget,
            prefix_append_allowed=not resumed_rekey,
        )
        messages = strip_anthropic_thinking_history(effective_messages)
        call = await runtime.invoke(rung, messages)
        content = _message_content(call.message)

        if (
            not content.strip()
            and not _has_tool_calls(call.message)
            and rung.id != main.id
            and rung_is_eligible(main, needed, sized_for(main), request_max_tokens)
        ):
            await runtime.settle(rung, call, messages, flags={"empty_escalated": True})
            rung = main
            state.escalation_count += 1
            if config.empty_escalation_sticky:
                state.force_main_next = True
            call = await runtime.invoke(rung, messages)
            content = _message_content(call.message)

        gate = config.size_gate
        if (
            gate is not None
            and rung.id != main.id
            and rung_is_eligible(main, needed, sized_for(main), request_max_tokens)
            and state.size_gate_regens < gate.max_regens_per_conversation
            and call.usage.output_tokens > gate.output_tokens_threshold
        ):
            await runtime.settle(rung, call, messages, flags={"size_gated": True})
            state.size_gate_regens += 1
            state.regeneration_count += 1
            state.escalation_count += 1
            rung, runtime.decided_by = main, f"{runtime.decided_by}->sizegate"
            call = await runtime.invoke(rung, messages)
            content = _message_content(call.message)

        if (
            config.verify_user_facing
            and rung.id != main.id
            and rung_is_eligible(main, needed, sized_for(main), request_max_tokens)
            and task_class is TaskClass.RETRIEVAL
            and not _has_tool_calls(call.message)
        ):
            await runtime.settle(rung, call, messages, flags={"verify_draft": True})
            state.regeneration_count += 1
            state.escalation_count += 1
            rung, runtime.decided_by = main, f"{runtime.decided_by}->verify"
            call = await runtime.invoke(rung, messages)
            content = _message_content(call.message)

        if not content.strip() and not _has_tool_calls(call.message) and rung.id == main.id:
            await runtime.settle(rung, call, messages, flags={"empty_escalated": True})
            state.regeneration_count += 1
            call = await runtime.invoke(rung, messages)
            content = _message_content(call.message)

        await runtime.settle(rung, call, messages)
        provider_attempt_count = runtime.provider_attempt_count
        billed_usage = runtime.billed_usage
        state.current_rung = rung.id
        state.consecutive_cheap = 0 if rung.id == main.id else state.consecutive_cheap + 1
        state.turn_index = turn + 1
        state.completed = terminus_task_complete(content)
        if not state.saw_terminus_reply and terminus_command_list(content) is not None:
            state.saw_terminus_reply = True
        state.last_reply_degenerate = (
            config.loop_escalation
            and not _has_tool_calls(call.message)
            and is_degenerate_output(content)
        )
        public_message = _public_assistant_message(call.message)
        reply_fingerprint = message_fingerprint(public_message)
        origin = _reasoning_origin(state, rung)
        # Which occurrence of this fingerprint this reply is, counted the SAME way the
        # restore helpers count it: over assistant messages in the transcript, not over
        # router-served replies. A client-supplied assistant message (a few-shot
        # example) that happens to match a routed reply would otherwise shift the two
        # counts apart, and the payload would attach to the wrong turn.
        occurrence = sum(
            1
            for earlier in messages
            if earlier.get("role") == "assistant"
            and message_fingerprint(earlier) == reply_fingerprint
        )
        # Recorded for EVERY served reply, whether or not it carried a payload. The
        # handoff window needs to know which turns this rung produced, and a rung with
        # no reasoning carrier would otherwise be invisible to it.
        state.reasoning_origin_by_reply[origin_key("served", reply_fingerprint, occurrence)] = (
            origin
        )
        reasoning = call.message.get("reasoning_content")
        # `echo_reasoning_history` says whether this rung wants its own reasoning handed
        # BACK to it, which is a separate question from whether the reasoning is worth
        # keeping at all. With the text handoff on, a rung that declines the echo still
        # has reasoning another rung can use - the Grok rung is exactly that shape - so
        # gating storage on the echo alone made the handoff inert for it.
        keep_chat_reasoning = (
            rung.echo_reasoning_history or config.reasoning_handoff == "inject_text"
        )
        if keep_chat_reasoning and isinstance(reasoning, str) and reasoning:
            state.reasoning_by_reply[payload_key(reply_fingerprint, occurrence)] = reasoning
            state.reasoning_origin_by_reply[origin_key("chat", reply_fingerprint, occurrence)] = (
                origin
            )
        raw_thinking = call.metadata.get(ANTHROPIC_THINKING_BLOCKS_FIELD)
        if (
            rung.is_anthropic_routed()
            and isinstance(raw_thinking, list)
            and raw_thinking
            and all(isinstance(block, dict) for block in raw_thinking)
        ):
            state.anthropic_thinking_by_reply[payload_key(reply_fingerprint, occurrence)] = [
                cast(JsonObject, deepcopy(block)) for block in raw_thinking
            ]
            state.reasoning_origin_by_reply[
                origin_key("anthropic", reply_fingerprint, occurrence)
            ] = origin
        raw_responses_reasoning = call.metadata.get(RESPONSES_REASONING_ITEMS_FIELD)
        if (
            rung.api == "responses"
            and isinstance(raw_responses_reasoning, list)
            and raw_responses_reasoning
            and all(isinstance(item, dict) for item in raw_responses_reasoning)
        ):
            state.responses_reasoning_by_reply[payload_key(reply_fingerprint, occurrence)] = [
                cast(JsonObject, deepcopy(item)) for item in raw_responses_reasoning
            ]
            state.reasoning_origin_by_reply[
                origin_key("responses", reply_fingerprint, occurrence)
            ] = origin
        _store_transcript_checkpoint(state, [*transcript, reply_fingerprint])
        state.reply_fingerprints.append(reply_fingerprint)
        _prune_unreachable_reasoning(state, [*messages, public_message])
        _store_detectors(state, repetition, detector)
        result = TurnResult(
            message=public_message,
            finish_reason=call.finish_reason or "stop",
            rung_id=rung.id,
            rung_role=rung.role,
            provider_api=rung.api,
            provider_model=rung.litellm_model,
            task_class=task_class,
            decided_by=runtime.decided_by,
            usage=call.usage,
            billed_usage=billed_usage,
            provider_attempt_count=provider_attempt_count,
        )
        state.last_served_request_fingerprint = replay_fingerprint
        state.last_served_result = cast(JsonObject, result.model_dump(mode="json"))
        persistence_attempted = True
        await _persist_paid_result(
            ports,
            storage_key,
            state,
            expected_revision,
            budget,
            public_reply=public_message,
        )
        persisted = True

        execution = TurnExecution(state=state, result=result)
        settlement = RequestSettlementEvent(
            request_id=request.request_id,
            status="success",
            provider_attempt_count=provider_attempt_count,
            usage=billed_usage,
            attributes={
                "config": request.config_id,
                "conversation": state.identity.trace_id,
                "model": request.model,
                "provider": runtime.provider_name,
                "provider_model": result.provider_model,
                "provider_api": result.provider_api,
                "rung": rung.id,
                "task_class": task_class.value,
                "decided_by": runtime.decided_by,
                "overhead_ms": runtime.overhead_ms,
                "upstream_ms": round(runtime.upstream_ms, 2),
            },
        )
    except BaseException as exc:
        fatal_error = exc if not isinstance(exc, Exception) else None
        if runtime is not None:
            provider_attempt_count = runtime.provider_attempt_count
            billed_usage = runtime.billed_usage
        if checkpoint_safe and router is not None:
            _store_router_cache(state, router)
        if checkpoint_safe and repetition is not None:
            _store_detectors(state, repetition, detector)
        if checkpoint_safe:
            _store_transcript_checkpoint(state, transcript_fingerprints(request.messages))

        # When the normal-path persist raised, `exc` IS the persistence exception.
        persist_error: BaseException | None = (
            exc if persistence_attempted and not persisted else None
        )
        if checkpoint_safe and not persistence_attempted:
            persistence_attempted = True
            try:
                await _persist(ports, storage_key, state, expected_revision)
                persisted = True
            except Exception as late_persist_error:
                persist_error = late_persist_error
        persistence_failed = persistence_attempted and not persisted

        if persistence_failed:
            # The client sees only an opaque 503; carrying the exception CLASS
            # distinguishes a revision conflict from a storage fault from a
            # checkpoint-shape bug without server-side log access. The detail
            # text rides in error_detail, which the worker exposes on nonprod
            # deployments only.
            persist_cause = None if persist_error is None else persist_error.__cause__
            error = TurnError(
                code="persistence_error",
                error_type=(
                    "ConversationPersistenceError"
                    if persist_error is None
                    else f"ConversationPersistenceError:{type(persist_error).__name__}"
                ),
                error_detail=(
                    None
                    if persist_error is None
                    else str(persist_cause if persist_cause is not None else persist_error)[:160]
                    or None
                ),
            )
        else:
            cause = exc.__cause__
            error = TurnError(
                code=(
                    "asset_unavailable"
                    if isinstance(exc, ProviderAssetUnavailableError)
                    else (
                        "turn_timeout"
                        if isinstance(exc, TurnDeadlineExceededError)
                        else (
                            "provider_outcome_unknown"
                            if isinstance(exc, ProviderOutcomeUnknownError)
                            else "request_failed"
                        )
                    )
                ),
                # The cause CLASS (never message text) rides along so a wrapped
                # runtime failure still names itself in the client-visible body.
                error_type=(
                    type(exc).__name__
                    if cause is None
                    else f"{type(exc).__name__}:{type(cause).__name__}"
                ),
                error_detail=str(cause if cause is not None else exc)[:160] or None,
                retryable=_terminal_error_retryable(exc),
            )
        execution = TurnExecution(state=state, error=error)
        settlement = RequestSettlementEvent(
            request_id=request.request_id,
            status="cancelled" if fatal_error is not None else "error",
            provider_attempt_count=provider_attempt_count,
            usage=billed_usage,
            attributes={
                "config": request.config_id,
                "error_type": error.error_type,
                # The guard's intended failure path is: no rung accepts the modality,
                # so the turn stays put and the provider rejects it. Recording the flag
                # only on success left exactly that case with no marker explaining it -
                # the one failure this guard exists to make legible.
                "modality_guard": runtime is not None and runtime.modality_guard,
                "context_guard": runtime is not None and runtime.context_guard,
            },
        )

    assert execution is not None
    assert settlement is not None
    await _best_effort_request_settlement(ports.telemetry, settlement)
    if fatal_error is not None:
        raise fatal_error
    return execution


__all__ = [
    "LifecyclePorts",
    "TurnError",
    "TurnExecution",
    "TurnRequest",
    "TurnResult",
    "TurnBudget",
    "TURN_DEADLINE_SECONDS",
    "TURN_SETTLEMENT_RESERVE_SECONDS",
    "request_replay_fingerprint",
    "route_turn",
]
