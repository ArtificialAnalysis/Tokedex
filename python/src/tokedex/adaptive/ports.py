"""Target-owned ports for the portable adaptive lifecycle.

The lifecycle depends on these structural interfaces rather than a particular
server, HTTP client, secret store, persistence engine, or telemetry backend.
Every serializable value is deliberately provider-neutral and JSON-safe.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Protocol, TypeAlias, runtime_checkable

from pydantic import BaseModel, ConfigDict, Field, JsonValue, SecretStr

JsonObject: TypeAlias = dict[str, JsonValue]


def _empty_json_objects() -> list[JsonObject]:
    return []


__all__ = [
    "CancellableProviderTransport",
    "Clock",
    "ConversationRecord",
    "ConversationRepository",
    "DecisionOracle",
    "DecisionRequest",
    "HeartbeatEvent",
    "HeartbeatTelemetry",
    "JsonObject",
    "ProviderAttemptEvent",
    "ProviderAssetUnavailableError",
    "ProviderRequest",
    "ProviderRejectedError",
    "ProviderFailureDisposition",
    "ProviderOutcomeUnknownError",
    "PreparedProviderTransport",
    "ProviderResult",
    "ProviderTimeoutError",
    "ProviderTransport",
    "ProviderTransportError",
    "ProviderTransientError",
    "ProviderUsage",
    "RequestSettlementEvent",
    "RevisionConflictError",
    "RouteDecision",
    "SecretResolver",
    "Sleeper",
    "Telemetry",
    "TurnDeadlineExceededError",
]


class _ValueModel(BaseModel):
    model_config = ConfigDict(
        allow_inf_nan=False,
        extra="forbid",
        frozen=True,
        strict=True,
    )


class ProviderUsage(_ValueModel):
    """Normalized usage for one provider attempt or an aggregate settlement.

    ``reasoning_tokens`` is retained as its own dimension. It is not implicitly
    added to ``output_tokens`` because providers differ on whether output already
    includes reasoning tokens.
    """

    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)
    reasoning_tokens: int = Field(default=0, ge=0)
    cache_read_tokens: int = Field(default=0, ge=0)
    cache_write_tokens: int = Field(default=0, ge=0)


class ProviderRequest(_ValueModel):
    """One normalized, buffered provider attempt.

    Credentials are intentionally absent. The lifecycle resolves ``secret_name``
    and supplies the resulting :class:`SecretStr` only to ``ProviderTransport``.
    ``messages``, ``tools``, and ``request_kwargs`` retain the normalized portable
    structures used to construct the provider wire request.
    """

    request_id: str = Field(min_length=1)
    attempt_id: str = Field(min_length=1)
    provider: str = Field(min_length=1)
    provider_api: str = Field(min_length=1)
    model: str = Field(min_length=1)
    secret_name: str = Field(min_length=1)
    base_url: str | None = None
    messages: list[JsonObject]
    tools: list[JsonObject] = Field(default_factory=_empty_json_objects)
    request_kwargs: JsonObject = Field(default_factory=dict)


class ProviderResult(_ValueModel):
    """Buffered normalized result from exactly one provider attempt."""

    attempt_id: str = Field(min_length=1)
    model: str = Field(min_length=1)
    message: JsonObject
    usage: ProviderUsage = Field(default_factory=ProviderUsage)
    response_id: str | None = None
    finish_reason: str | None = None
    metadata: JsonObject = Field(default_factory=dict)


class DecisionRequest(_ValueModel):
    """One routing question for a decision model such as TypeSafe's Jev.

    ``state`` is the JSON-safe conversation snapshot the model classifies;
    ``options`` maps each rung id to the description the model chooses between.
    Credentials are absent for the same reason as :class:`ProviderRequest`.
    """

    request_id: str = Field(min_length=1)
    model: str = Field(min_length=1)
    secret_name: str = Field(min_length=1)
    base_url: str = Field(min_length=1)
    instructions: str = Field(min_length=1)
    options: dict[str, str] = Field(min_length=2)
    state: JsonValue


class RouteDecision(_ValueModel):
    """The decision model's answer: one option plus its calibrated probabilities."""

    choice: str = Field(min_length=1)
    probabilities: dict[str, float] = Field(default_factory=dict)
    confidence: float = Field(default=0.0, ge=0.0, le=1.0)
    usage: ProviderUsage = Field(default_factory=ProviderUsage)


class ConversationRecord(_ValueModel):
    """A JSON-safe conversation snapshot with an opaque storage revision."""

    key: str = Field(min_length=1)
    revision: str = Field(min_length=1)
    state: JsonObject


class ProviderAttemptEvent(_ValueModel):
    """Telemetry for one and only one provider transport call."""

    request_id: str = Field(min_length=1)
    attempt_id: str = Field(min_length=1)
    usage: ProviderUsage = Field(default_factory=ProviderUsage)
    attributes: JsonObject = Field(default_factory=dict)


class RequestSettlementEvent(_ValueModel):
    """Exactly one terminal settlement for a routed public request."""

    request_id: str = Field(min_length=1)
    status: str = Field(min_length=1)
    provider_attempt_count: int = Field(ge=0)
    usage: ProviderUsage = Field(default_factory=ProviderUsage)
    attributes: JsonObject = Field(default_factory=dict)


class HeartbeatEvent(_ValueModel):
    """Telemetry for one cache-heartbeat attempt, never a routed request."""

    heartbeat_id: str = Field(min_length=1)
    status: str = Field(min_length=1)
    usage: ProviderUsage = Field(default_factory=ProviderUsage)
    attributes: JsonObject = Field(default_factory=dict)


class RevisionConflictError(RuntimeError):
    """The repository revision changed before an optimistic save committed."""


class ProviderFailureDisposition(StrEnum):
    """Whether another provider dispatch is safe after a failed attempt."""

    SAFE_TO_RETRY = "safe_to_retry"
    OUTCOME_UNKNOWN = "outcome_unknown"
    PERMANENT = "permanent"


class ProviderTransportError(RuntimeError):
    """Base for sanitized transport failures with an explicit retry disposition."""

    retryable: bool = False
    disposition = ProviderFailureDisposition.PERMANENT


class ProviderTransientError(ProviderTransportError):
    """A transport failure that is safe to retry within the source retry budget."""

    retryable = True
    disposition = ProviderFailureDisposition.SAFE_TO_RETRY


class ProviderOutcomeUnknownError(ProviderTransientError):
    """A dispatched attempt whose completion or billing cannot be established."""

    retryable = False
    disposition = ProviderFailureDisposition.OUTCOME_UNKNOWN


class ProviderTimeoutError(ProviderOutcomeUnknownError):
    """An ambiguous provider timeout; source semantics do not retry it locally."""


class ProviderRejectedError(ProviderTransportError):
    """A permanent provider rejection such as invalid input or authentication."""


class ProviderAssetUnavailableError(ProviderRejectedError):
    """A scoped external asset disappeared before provider dispatch."""


class TurnDeadlineExceededError(ProviderTransportError):
    """The public turn budget expired before another safe dispatch could begin."""


@runtime_checkable
class ProviderTransport(Protocol):
    """Execute a buffered provider call without owning routing policy.

    Adapters translate provider failures into the portable error classes above.
    ``deadline`` is one absolute value in the injected clock's monotonic domain.
    The lifecycle supplies a fresh deadline for every source-compatible upstream
    attempt, including retries and regenerations.
    """

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        """Return one normalized result; coroutine cancellation cancels transport."""
        ...


class CancellableProviderTransport(Protocol):
    """Extended transport capability used by request-signal-aware runtimes."""

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
        signal: object | None = None,
    ) -> ProviderResult: ...


@runtime_checkable
class PreparedProviderTransport(Protocol):
    """Transport that can validate or resolve inputs before durable dispatch."""

    async def prepare(self, request: ProviderRequest, *, secret: SecretStr) -> ProviderRequest: ...

    async def call_prepared(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
        signal: object | None = None,
    ) -> ProviderResult: ...


@runtime_checkable
class DecisionOracle(Protocol):
    """Ask a decision model one fixed question; never a generation call.

    Adapters raise the same portable transport errors as ``ProviderTransport``.
    The lifecycle treats every failure identically (route to the main rung), so
    the disposition only matters for telemetry.
    """

    async def decide(
        self,
        request: DecisionRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> RouteDecision: ...


@runtime_checkable
class SecretResolver(Protocol):
    """Resolve a named credential without consulting process-global state."""

    async def resolve(self, name: str) -> SecretStr: ...


@runtime_checkable
class ConversationRepository(Protocol):
    """Load and atomically save versioned conversation state.

    ``expected_revision=None`` means create only. Implementations must raise
    :class:`RevisionConflictError` when the record exists or its current revision
    differs from the supplied value. ``public_reply`` is the lifecycle-sanitized
    assistant message selected for this checkpoint; adapters may use it to commit
    protocol state in the same atomic write as the lifecycle record.
    """

    async def load(self, key: str) -> ConversationRecord | None: ...

    async def read_prefix(self, key: str, rung_id: str) -> str | None:
        """Materialize one rung's stored provider transcript on demand.

        ``load`` deliberately does not read prefix contents - transcripts can be
        many megabytes each and a turn touches at most one, at settlement. Valid
        after ``load`` on the same instance; returns ``None`` when the rung has
        no stored prefix.
        """
        ...

    async def save(
        self,
        key: str,
        state: JsonObject,
        *,
        expected_revision: str | None,
        public_reply: JsonObject | None = None,
    ) -> ConversationRecord: ...


@runtime_checkable
class Clock(Protocol):
    """Supply restart-safe wall time and process-local monotonic time in seconds."""

    def wall_time(self) -> float: ...

    def monotonic_time(self) -> float: ...


@runtime_checkable
class Sleeper(Protocol):
    """Suspend through an adapter-owned scheduler."""

    async def sleep(self, delay_seconds: float) -> None: ...


@runtime_checkable
class Telemetry(Protocol):
    """Keep provider-call cardinality separate from public-request settlement."""

    async def provider_attempt(self, event: ProviderAttemptEvent) -> None: ...

    async def settle_request(self, event: RequestSettlementEvent) -> None: ...


@runtime_checkable
class HeartbeatTelemetry(Protocol):
    """Record heartbeat attempts without changing routed-request cardinality."""

    async def heartbeat(self, event: HeartbeatEvent) -> None: ...
