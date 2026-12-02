"""Versioned, JSON-only conversation state for adaptive runtimes.

The pinned source keeps a ``QueryRouter``, cache stores, loop detectors, provider
prefixes, and request claims on one in-memory ``Conversation`` object.  Durable
Objects need a narrower boundary: only values cross a storage/restart boundary;
routers, clients, locks, tasks, and claims are rebuilt by the runtime adapter.

All timestamps in this contract are Unix epoch seconds.  In particular, adapters
must translate the source server's process-relative monotonic cache timestamps at
the boundary instead of persisting them verbatim.
"""

from __future__ import annotations

from typing import Literal, Self

from pydantic import BaseModel, ConfigDict, Field, JsonValue

STATE_SCHEMA_VERSION = 1
STATE_CLOCK = "epoch-v1"


def quarantine_unprovenanced_prefixes(state: ConversationState) -> None:
    """Drop cached provider prefixes that predate origin tracking.

    ``cache.prefixes`` stores the messages actually SENT, so a prefix written before
    provenance existed can contain reasoning restored for the wrong rung. Both entry
    points must call this: ``route_turn`` builds fresh turns, but the keepalive loop
    independently loads state and replays the stored prefix verbatim, so a scheduled
    alarm firing before the next routed turn would re-send a legacy foreign payload.

    A conversation holding stored payloads but no origins for them is exactly the
    pre-fix shape, so its prefixes are discarded. That costs one cold re-read and
    keeps the fail-closed promise honest for state already live on the deployment.
    """
    has_payloads = bool(
        state.reasoning_by_reply
        or state.anthropic_thinking_by_reply
        or state.responses_reasoning_by_reply
    )
    if has_payloads and not state.reasoning_origin_by_reply:
        state.cache.prefixes.clear()
        state.cache.prefix_lengths.clear()
        state.cache.heartbeat.clear()


def _empty_prefix_history() -> list[LoopPrefixFingerprint]:
    return []


def _empty_shingle_history() -> list[list[str]]:
    return []


class _StateValue(BaseModel):
    """Base for strict values accepted at the Durable Object storage boundary."""

    model_config = ConfigDict(
        allow_inf_nan=False,
        extra="forbid",
        validate_assignment=True,
    )


class ReasoningOrigin(_StateValue):
    """Which rung produced a stored private-reasoning payload.

    Hidden reasoning (chat ``reasoning_content``, Responses reasoning items,
    Anthropic thinking blocks) is signed or encrypted by the model that produced
    it, so it is only ever valid for that exact model.  Restoration matched on
    protocol family alone, which let a payload from one rung reach the other rung
    whenever both spoke the same protocol.  Every stored payload now carries its
    origin and is replayed only on an exact match.

    Payloads persisted before this record existed have no origin, and are treated
    as non-replayable rather than being given a synthetic one.
    """

    rung_id: str = Field(min_length=1)
    provider_api: str = Field(min_length=1)
    provider_model: str = Field(min_length=1)
    config_id: str = Field(min_length=1)


class ConversationIdentity(_StateValue):
    """Opaque ownership and routing identity for one persisted conversation."""

    principal_id: str = Field(min_length=1)
    conversation_id: str = Field(min_length=1)
    config_id: str = Field(min_length=1)
    trace_id: str = Field(min_length=1)
    routing_key: str = Field(min_length=1)


class CacheEntryState(_StateValue):
    """Serializable equivalent of one ``EndpointCacheState``.

    ``last_used_at_epoch_s`` deliberately names its clock.  The source router's
    cache model calls the same value ``last_used_at`` but receives elapsed seconds;
    an adapter can consistently feed epoch seconds to both sides because only the
    difference between ``now`` and ``last_used_at`` is significant.
    """

    cached_prefix_tokens: int = Field(default=0, ge=0)
    last_used_at_epoch_s: float | None = Field(default=None, ge=0)


class ConversationCacheState(_StateValue):
    """Modeled routing cache plus provider-prefix state used by heartbeats."""

    route: dict[str, CacheEntryState] = Field(default_factory=dict)
    heartbeat: dict[str, CacheEntryState] = Field(default_factory=dict)
    # Encoded JSON of the message list actually sent to the rung, kept OPAQUE in
    # memory: parsing a megabyte transcript into Python object trees on every
    # load multiplied peak memory ~10-20x and blew the Worker's fixed 128MB
    # isolate limit (Cloudflare error 1102) on byte-heavy conversations. The
    # routed turn only ever needs the SENT MESSAGE COUNT (`prefix_lengths`);
    # the heartbeat parses lazily in the alarm, the one place that replays it.
    prefixes: dict[str, str] = Field(default_factory=dict)
    prefix_lengths: dict[str, int] = Field(default_factory=dict)
    tool_specs: dict[str, list[dict[str, JsonValue]] | None] = Field(default_factory=dict)


class RepetitionState(_StateValue):
    """Value form of ``RepetitionTracker``'s progress.

    The strike threshold stays in the selected config; persisting only progress
    avoids silently retaining stale policy after a reviewed config change.
    """

    last_fingerprint: str | None = None
    repeats: int = Field(default=0, ge=0)


class LoopPrefixFingerprint(_StateValue):
    """One prefix/full-fingerprint pair from the v2 recurrence detector."""

    prefix: str
    fingerprint: str


class LoopState(_StateValue):
    """Portable value form of the source v2 loop detector's progress.

    The source novelty base contains Python ``hash()`` integers, which are not
    stable across processes.  This contract instead stores stable string digests;
    the lifecycle adapter must compute those digests before checkpointing.
    """

    reason: str | None = None
    last_normalized_fingerprint: str | None = None
    repeats: int = Field(default=0, ge=0)
    normalized_history: list[str] = Field(default_factory=list)
    recurrence_history: list[str] = Field(default_factory=list)
    prefix_history: list[LoopPrefixFingerprint] = Field(default_factory=_empty_prefix_history)
    cycle_period: int = Field(default=0, ge=0)
    cycle_run: int = Field(default=0, ge=0)
    stall_streak: int = Field(default=0, ge=0)
    stall_sends: int = Field(default=0, ge=0)
    novelty_base_shingle_digests: list[list[str]] = Field(default_factory=_empty_shingle_history)


class ConversationState(_StateValue):
    """The complete adaptive-router value checkpoint for one conversation.

    ``revision`` is an optimistic-concurrency generation owned by the storage
    adapter.  Transient request claims are intentionally absent: a Durable Object
    serializes access and must rebuild any lease/claim after an isolate restart.
    """

    schema_version: Literal[1] = STATE_SCHEMA_VERSION
    revision: int = Field(default=0, ge=0)
    clock: Literal["epoch-v1"] = STATE_CLOCK

    identity: ConversationIdentity
    started_at_epoch_s: float = Field(ge=0)
    last_seen_at_epoch_s: float = Field(ge=0)

    turn_index: int = Field(default=0, ge=0)
    current_rung: str | None = None
    completed: bool = False

    transcript_length: int = Field(default=0, ge=0)
    transcript_rolling_hash: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    transcript_fingerprints: list[str] = Field(default_factory=list)
    reply_fingerprints: list[str] = Field(default_factory=list)
    # An exact successful-request replay (for example after a client-side timeout)
    # returns the already persisted public result without another provider call.
    last_served_request_fingerprint: str | None = None
    last_served_result: dict[str, JsonValue] | None = None
    # Origin of every private-reasoning payload below, keyed by the same reply
    # fingerprint.  A fingerprint absent from this map is non-replayable: it
    # predates origin tracking, so we cannot prove which model produced it.
    reasoning_origin_by_reply: dict[str, ReasoningOrigin] = Field(default_factory=dict)
    reasoning_by_reply: dict[str, str] = Field(default_factory=dict)
    # Provider-produced Anthropic thinking/redacted-thinking blocks are opaque,
    # hidden replay state.  They are keyed by the same public reply fingerprint
    # used for reasoning restoration and never projected into a TurnResult.
    anthropic_thinking_by_reply: dict[str, list[dict[str, JsonValue]]] = Field(default_factory=dict)
    # Provider-produced Responses reasoning items are opaque replay state. They
    # remain private and are restored only for the provider that produced them.
    responses_reasoning_by_reply: dict[str, list[dict[str, JsonValue]]] = Field(
        default_factory=dict
    )

    cache: ConversationCacheState = Field(default_factory=ConversationCacheState)
    repetition: RepetitionState = Field(default_factory=RepetitionState)
    loop: LoopState | None = None

    saw_terminus_reply: bool = False
    consecutive_cheap: int = Field(default=0, ge=0)
    force_main_next: bool = False
    size_gate_regens: int = Field(default=0, ge=0)
    regeneration_count: int = Field(default=0, ge=0)
    escalation_count: int = Field(default=0, ge=0)
    last_reply_degenerate: bool = False

    def to_json(self) -> str:
        """Encode the storage value without retaining any live object reference."""

        return self.model_dump_json()

    @classmethod
    def from_json(cls, payload: str | bytes) -> Self:
        """Validate and rehydrate a storage value from a JSON checkpoint."""

        return cls.model_validate_json(payload)


__all__ = [
    "STATE_CLOCK",
    "STATE_SCHEMA_VERSION",
    "CacheEntryState",
    "ConversationCacheState",
    "ConversationIdentity",
    "ConversationState",
    "LoopPrefixFingerprint",
    "LoopState",
    "RepetitionState",
]
