"""Telemetry wire schema — wire-compatible with ``telemetry/internal/schema.ts``.

Pydantic mirror of the zod schemas in ``schema.ts``. Every event mirrors a core
``Sink`` event plus a ``type`` discriminator, so the SDK's sink events stay the
single source of truth. **Privacy**: these are metadata only — message counts,
model, provider, usage, durations, error kinds. There is NO field for prompts,
tool arguments, or response text, because the underlying sink events don't carry
them and the mappers in ``sink.py`` copy only named metadata fields.

Wire shape: camelCase keys (``requestId``, ``messageCount``, ``retryAfterMs``, …)
via the shared ``to_camel`` alias generator; optional fields are omitted on the
wire — dump with ``model_dump_json(by_alias=True, exclude_none=True)`` — which
reproduces the TS conditional spread (``...(x !== undefined ? {x} : {})``).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError
from pydantic.alias_generators import to_camel

from tokedex.core._ir_validation import CanonicalValidationError, validate

__all__ = [
    "SCHEMA_VERSION",
    "ErrorTelemetryEvent",
    "EventBatch",
    "RequestStartTelemetryEvent",
    "RequestSummaryWire",
    "ResponseTelemetryEvent",
    "RetryAttemptTelemetryEvent",
    "Sdk",
    "TelemetryEvent",
    "UsageWire",
    "WireError",
]

SCHEMA_VERSION = 1


class _Wire(BaseModel):
    """Shared config for the telemetry wire models: camelCase aliases, closed,
    frozen. Dump with ``model_dump(by_alias=True, exclude_none=True)``."""

    model_config = ConfigDict(
        frozen=True,
        populate_by_name=True,
        alias_generator=to_camel,
        extra="forbid",
    )


class RequestSummaryWire(_Wire):
    message_count: int
    has_tools: bool
    has_images: bool
    has_reasoning: bool
    tool_count: int | None = None


class UsageWire(_Wire):
    input_tokens: int
    output_tokens: int
    total_tokens: int
    reasoning_output_tokens: int | None = None
    cached_input_tokens: int | None = None
    cache_creation_input_tokens: int | None = None
    image_input_tokens: int | None = None
    audio_input_tokens: int | None = None


class WireError(_Wire):
    """The privacy-bounded error projection: kind + optional subkind/status/
    retry-after ONLY. No free-text message, provider/model, raw, or cause."""

    kind: str
    subkind: str | None = None
    status_code: int | None = None
    retry_after_ms: int | None = None


class RequestStartTelemetryEvent(_Wire):
    type: Literal["request_start"] = "request_start"
    request_id: str
    provider: str
    model: str
    started_at: str
    route_tags: list[str] | None = None
    request_summary: RequestSummaryWire


class ResponseTelemetryEvent(_Wire):
    type: Literal["response"] = "response"
    request_id: str
    provider: str
    model: str
    duration_ms: float
    finish_reason: str
    usage: UsageWire | None = None


class ErrorTelemetryEvent(_Wire):
    type: Literal["error"] = "error"
    request_id: str
    provider: str
    model: str
    error: WireError


class RetryAttemptTelemetryEvent(_Wire):
    type: Literal["retry_attempt"] = "retry_attempt"
    request_id: str
    provider: str
    model: str
    attempt: int
    backoff_ms: float
    error: WireError


TelemetryEvent = Annotated[
    RequestStartTelemetryEvent
    | ResponseTelemetryEvent
    | ErrorTelemetryEvent
    | RetryAttemptTelemetryEvent,
    Field(discriminator="type"),
]


class Sdk(_Wire):
    name: str
    version: str


class EventBatch(_Wire):
    sdk: Sdk
    schema_version: int
    sent_at: str
    events: list[TelemetryEvent]


@dataclass(frozen=True)
class TelemetrySchemaResult:
    success: bool
    data: Any = None
    error: Exception | None = None


class TelemetrySchema:
    def __init__(self, model: Any, root: str) -> None:
        self._adapter: TypeAdapter[Any] = TypeAdapter(model)
        self._root = root

    def parse(self, value: Any) -> Any:
        wire = (
            value.model_dump(by_alias=True, exclude_none=True)
            if isinstance(value, BaseModel)
            else value
        )
        validate(self._root, wire)
        return self._adapter.validate_python(wire, strict=True)

    def model_validate(self, value: Any) -> Any:
        return self.parse(value)

    def safe_parse(self, value: Any) -> TelemetrySchemaResult:
        try:
            return TelemetrySchemaResult(True, self.parse(value))
        except (ValidationError, CanonicalValidationError) as error:
            return TelemetrySchemaResult(False, error=error)


EventBatchSchema = TelemetrySchema(EventBatch, "EventBatchSchema")
TelemetryEventSchema = TelemetrySchema(TelemetryEvent, "TelemetryEventSchema")
__all__ += ["EventBatchSchema", "TelemetryEventSchema"]
