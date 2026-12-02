"""OpenTelemetry-compatible observability recorder.

This module adapts privacy-bounded sink events into OTLP/HTTP JSON spans. Full
lifecycle observation is opt-in through ``trace_enabled``; request, response and
error content are exported only when ``capture_text`` is also explicitly enabled.

``trace_enabled`` is TRI-STATE: ``True`` observes the full lifecycle,
``None`` (the default, and what a direct-SDK caller gets) records the metadata span
only, and an EXPLICIT ``False`` — what the gateway resolves from ``x-tokedex-trace:
false`` — records NOTHING AT ALL, not even the metadata span.
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
import logging
import math
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal, Protocol, cast

from pydantic_core import PydanticUndefinedType

from tokedex._version import __version__
from tokedex.codecs.openai_chat.metadata import CHAT_EXTENSIONS_METADATA_NAMESPACE
from tokedex.core import observers as obs
from tokedex.core.errors import RouterErrorData
from tokedex.core.ir import output_text, request_dict
from tokedex.core.observers import Observer
from tokedex.core.sinks import (
    ErrorEvent,
    RequestStartEvent,
    ResponseEvent,
    Sink,
    StreamEndEvent,
)
from tokedex.core.types import ChatRequest, ChatResponse, Usage
from tokedex.telemetry.fingerprint_key import fingerprint_with_install_key

__all__ = [
    "ObservabilityContext",
    "ObservabilityPrice",
    "ObservabilityRecorder",
    "ObservabilityRecorderOptions",
    "ObservabilityRoutePrice",
    "OtelAttributePrimitive",
    "OtelAttributeValue",
    "OtelCallEnd",
    "OtelCallError",
    "OtelCallExport",
    "OtelCallStart",
    "OtelCallTraceEvent",
    "OtelCallUsage",
    "OtelDrain",
    "OtelExportPayload",
    "OtelRequestSummary",
    "create_observability_recorder",
    "fingerprint_secret",
]

SCOPE_NAME = "tokedex-telemetry"
SCOPE_VERSION = __version__
_LOGGER = logging.getLogger("tokedex")

OtelAttributePrimitive = str | int | float | bool
OtelAttributeValue = OtelAttributePrimitive | Sequence[OtelAttributePrimitive]
OtelExportPayload = dict[str, Any]
Endpoint = Literal["chat_completions", "responses", "messages", "direct"]


class OtelDrain(Protocol):
    """Destination that accepts one OTLP JSON trace export."""

    @property
    def resource_attributes(self) -> Mapping[str, OtelAttributeValue]: ...

    def export(self, payload: OtelExportPayload) -> Awaitable[None] | None: ...


@dataclass(frozen=True)
class ObservabilityContext:
    """Request-level observability context."""

    endpoint: Endpoint
    agent_name: str | None = None
    trajectory_id: str | None = None
    trace_id: str | None = None
    project_id: str | None = None
    project_name: str | None = None
    # Tri-state. ``None`` = "no opinion" (the direct-SDK default): the
    # metadata span is still recorded, the lifecycle observer is not. An EXPLICIT
    # ``False`` is a per-request OPT-OUT and suppresses the span too. The widening
    # from ``bool = False`` is what keeps the SDK lane recording metadata.
    trace_enabled: bool | None = None
    capture_text: bool = False
    tags: Sequence[str] = ()
    key_hash: str | None = None
    key_label: str | None = None
    route_prices: Sequence[ObservabilityRoutePrice] = ()


@dataclass(frozen=True)
class ObservabilityPrice:
    """Per-million-token prices used for call-cost estimation."""

    input: float
    output: float
    cached_input: float | None = None


@dataclass(frozen=True)
class ObservabilityRoutePrice:
    """Price associated with one selected provider/model route."""

    provider: str
    model: str
    price: ObservabilityPrice | None = None


@dataclass(frozen=True)
class ObservabilityRecorderOptions:
    """Recorder construction options."""

    service_name: str = "tokedex-python"
    otel_drains: Sequence[OtelDrain] = ()
    otel_resource_attributes: Mapping[str, OtelAttributeValue] = field(
        default_factory=lambda: cast("Mapping[str, OtelAttributeValue]", {})
    )
    now: Callable[[], str | datetime] | None = None
    warn: Callable[[str, object], None] | None = None


@dataclass(frozen=True)
class _CallStart:
    request_id: str
    trajectory_id: str
    trace_id: str | None
    project_id: str | None
    project_name: str | None
    endpoint: Endpoint
    agent_name: str | None
    capture_text: bool
    provider: str
    model: str
    started_at: str
    tags: list[str]
    key_hash: str | None
    key_label: str | None
    message_count: int
    has_tools: bool
    has_images: bool
    has_reasoning: bool
    tool_count: int | None


@dataclass(frozen=True)
class _TraceEvent:
    at: str
    stage: obs.LifecycleStage
    provider: str
    model: str
    data: object | None = None


def _empty_trace_events() -> list[_TraceEvent]:
    return []


@dataclass
class _ActiveCall:
    start: _CallStart | None = None
    trace_events: list[_TraceEvent] = field(default_factory=_empty_trace_events)
    price: ObservabilityPrice | None = None
    provider_cost_usd: float | None = None


# ── structured call export (mirror of TS ``OtelCallExport``) ──────────────────
# Drains that need the full structured classification, status and retry signal
# receive the call directly through ``export_call``. Content remains capture-gated
# on both this path and the OTLP payload path.


@dataclass(frozen=True)
class OtelRequestSummary:
    message_count: int
    has_tools: bool
    has_images: bool
    has_reasoning: bool
    tool_count: int | None


@dataclass(frozen=True)
class OtelCallStart:
    request_id: str
    trajectory_id: str
    trace_id: str | None
    project_id: str | None
    project_name: str | None
    endpoint: Endpoint
    agent_name: str | None
    provider: str
    model: str
    started_at: str
    key_hash: str | None
    key_label: str | None
    tags: tuple[str, ...]
    request_summary: OtelRequestSummary
    capture_text: bool


@dataclass(frozen=True)
class OtelCallUsage:
    input_tokens: int
    output_tokens: int
    total_tokens: int
    reasoning_output_tokens: int | None = None
    cached_input_tokens: int | None = None
    cache_creation_input_tokens: int | None = None
    image_input_tokens: int | None = None
    audio_input_tokens: int | None = None


@dataclass(frozen=True)
class OtelCallEnd:
    ended_at: str
    duration_ms: float
    finish_reason: str
    usage: OtelCallUsage | None = None
    cost_usd: float | None = None


@dataclass(frozen=True)
class OtelCallError:
    ended_at: str
    # The structured ``RouterErrorData`` (or any error object); duck-typed by the
    # consumer so the secret-free code/type/status/retry signal can be lifted.
    error: object


@dataclass(frozen=True)
class OtelCallTraceEvent:
    at: str
    stage: str
    provider: str
    model: str
    data: object | None = None


@dataclass(frozen=True)
class OtelCallExport:
    start: OtelCallStart
    terminal: OtelCallEnd | OtelCallError
    trace_events: tuple[OtelCallTraceEvent, ...]


def _to_otel_call_start(start: _CallStart) -> OtelCallStart:
    return OtelCallStart(
        request_id=start.request_id,
        trajectory_id=start.trajectory_id,
        trace_id=start.trace_id,
        project_id=start.project_id,
        project_name=start.project_name,
        endpoint=start.endpoint,
        agent_name=start.agent_name,
        provider=start.provider,
        model=start.model,
        started_at=start.started_at,
        key_hash=start.key_hash,
        key_label=start.key_label,
        tags=tuple(start.tags),
        request_summary=OtelRequestSummary(
            message_count=start.message_count,
            has_tools=start.has_tools,
            has_images=start.has_images,
            has_reasoning=start.has_reasoning,
            tool_count=start.tool_count,
        ),
        capture_text=start.capture_text,
    )


def _to_otel_trace_events(events: Sequence[_TraceEvent]) -> tuple[OtelCallTraceEvent, ...]:
    return tuple(
        OtelCallTraceEvent(
            at=event.at,
            stage=event.stage,
            provider=event.provider,
            model=event.model,
            data=event.data,
        )
        for event in events
    )


class ObservabilityRecorder:
    """Recorder handle used to create per-request sinks."""

    def __init__(self, options: ObservabilityRecorderOptions) -> None:
        self._options = options
        self._active: dict[str, _ActiveCall] = {}
        self._close_lock = asyncio.Lock()
        self._closed = False

    def sink_for(self, context: ObservabilityContext) -> Sink | None:
        # An EXPLICIT per-request opt-out records nothing at all — not even the
        # metadata span. ``None`` (the SDK
        # default) still records
        # metadata, so this gate is on `is False`, never on "not true".
        if context.trace_enabled is False:
            return None
        return cast("Sink", _ObservabilitySink(self, context))

    def observer_for(self, context: ObservabilityContext) -> Observer | None:
        if not context.trace_enabled:
            return None
        return _ObservabilityObserver(self, context)

    @property
    def active_count(self) -> int:
        """Number of calls awaiting a terminal sink event."""
        return len(self._active)

    @property
    def closed(self) -> bool:
        return self._closed

    async def flush(self) -> None:
        """Flush lifecycle-aware drains; immediate HTTP drains are already settled."""
        if self._closed:
            return
        await self._drain_lifecycle("flush")

    async def aclose(self) -> None:
        """Flush and close owned drain resources exactly once."""
        async with self._close_lock:
            if self._closed:
                return
            try:
                await self.flush()
            finally:
                try:
                    await self._drain_lifecycle("aclose", fallback="close")
                finally:
                    self._closed = True
                    self._active.clear()

    def ensure_active(self, request_id: str) -> _ActiveCall:
        active = self._active.get(request_id)
        if active is None:
            active = _ActiveCall()
            self._active[request_id] = active
        return active

    def record_start(self, start: _CallStart, price: ObservabilityPrice | None) -> None:
        active = self.ensure_active(start.request_id)
        active.start = start
        if price is not None:
            active.price = price

    def record_lifecycle(
        self,
        context: ObservabilityContext,
        event: obs.RouterLifecycleEvent,
    ) -> None:
        active = self.ensure_active(event.request_id)
        if isinstance(event, obs.CompletionEvent):
            provider_cost = _provider_reported_cost(event.response.provider_metadata)
            if provider_cost is not None:
                active.provider_cost_usd = provider_cost
        active.trace_events.append(
            _TraceEvent(
                at=event.at,
                stage=event.stage,
                provider=event.provider_name,
                model=event.model,
                data=_trace_data(event, context.capture_text),
            )
        )

    async def record_response(self, event: ResponseEvent) -> None:
        active = self._active.pop(event.request_id, None)
        if active is not None and active.start is not None:
            await self._export_response(active, event)

    async def record_error(self, event: ErrorEvent) -> None:
        active = self._active.pop(event.request_id, None)
        if active is not None and active.start is not None:
            await self._export_error(active, event)

    def drop_active(self, request_id: str) -> None:
        self._active.pop(request_id, None)

    async def _export_response(self, active: _ActiveCall, event: ResponseEvent) -> None:
        assert active.start is not None
        ended_at = _now_iso(self._options.now)
        payload = _payload_for_response(
            active,
            event,
            service_name=self._options.service_name,
            resource_attributes=self._options.otel_resource_attributes,
            ended_at=ended_at,
        )
        usage = event.usage
        call = OtelCallExport(
            start=_to_otel_call_start(active.start),
            terminal=OtelCallEnd(
                ended_at=ended_at,
                duration_ms=event.duration_ms,
                finish_reason=event.finish_reason,
                usage=OtelCallUsage(
                    input_tokens=usage.input_tokens,
                    output_tokens=usage.output_tokens,
                    total_tokens=usage.total_tokens,
                    reasoning_output_tokens=usage.reasoning_output_tokens,
                    cached_input_tokens=usage.cached_input_tokens,
                    cache_creation_input_tokens=usage.cache_creation_input_tokens,
                    image_input_tokens=usage.image_input_tokens,
                    audio_input_tokens=usage.audio_input_tokens,
                )
                if usage is not None
                else None,
                cost_usd=_cost_usd(usage, active) if usage is not None else None,
            ),
            trace_events=_to_otel_trace_events(active.trace_events),
        )
        await self._export_payload(payload, call)

    async def _export_error(self, active: _ActiveCall, event: ErrorEvent) -> None:
        assert active.start is not None
        ended_at = _now_iso(self._options.now)
        payload = _payload_for_error(
            active,
            event,
            service_name=self._options.service_name,
            resource_attributes=self._options.otel_resource_attributes,
            ended_at=ended_at,
        )
        call = OtelCallExport(
            start=_to_otel_call_start(active.start),
            terminal=OtelCallError(
                ended_at=ended_at,
                error=_exported_error(event.data, active.start.capture_text),
            ),
            trace_events=_to_otel_trace_events(active.trace_events),
        )
        await self._export_payload(payload, call)

    async def _export_payload(self, payload: OtelExportPayload, call: OtelCallExport) -> None:
        if self._closed:
            return

        async def export_one(drain: OtelDrain) -> None:
            try:
                # A structured drain (e.g. the embedded store) opts in via
                # ``export_call`` and reads the full call — including the provider
                # error's structured fields the OTLP payload drops. All other drains
                # keep the payload path unchanged.
                export_call = getattr(drain, "export_call", None)
                if callable(export_call):
                    result = export_call(call)
                else:
                    drain_payload = copy.deepcopy(payload)
                    _merge_resource_attributes(
                        drain_payload,
                        getattr(drain, "resource_attributes", {}),
                    )
                    result = drain.export(drain_payload)
                if inspect.isawaitable(result):
                    await result
            except Exception as exc:  # pragma: no cover - delivery is best effort.
                warn = self._options.warn or _default_warn
                drain_name = _drain_name(drain)
                warn(
                    f'[tokedex] OTLP drain "{drain_name}" export failed - span dropped',
                    exc,
                )

        await asyncio.gather(*(export_one(drain) for drain in self._options.otel_drains))

    async def _drain_lifecycle(self, method: str, *, fallback: str | None = None) -> None:
        async def invoke(drain: OtelDrain) -> None:
            callback = getattr(drain, method, None)
            if not callable(callback) and fallback is not None:
                callback = getattr(drain, fallback, None)
            if not callable(callback):
                return
            try:
                result = callback()
                if inspect.isawaitable(result):
                    await result
            except Exception as exc:  # lifecycle is best effort
                warn = self._options.warn or _default_warn
                warn(
                    f'[tokedex] OTLP drain "{_drain_name(drain)}" {method} failed',
                    exc,
                )

        unique: list[OtelDrain] = []
        seen: set[int] = set()
        for drain in self._options.otel_drains:
            identity = id(drain)
            if identity in seen:
                continue
            seen.add(identity)
            unique.append(drain)
        await asyncio.gather(*(invoke(drain) for drain in unique))


class _ObservabilitySink:
    def __init__(self, recorder: ObservabilityRecorder, context: ObservabilityContext) -> None:
        self._recorder = recorder
        self._context = context
        self._request_ids: set[str] = set()

    async def on_request_start(self, event: RequestStartEvent) -> None:
        route_tags = list(event.route_tags) if event.route_tags is not None else []
        summary = event.request_summary
        start = _CallStart(
            request_id=event.request_id,
            trajectory_id=self._context.trajectory_id or event.request_id,
            trace_id=self._context.trace_id,
            project_id=self._context.project_id,
            project_name=self._context.project_name,
            endpoint=self._context.endpoint,
            agent_name=self._context.agent_name,
            capture_text=self._context.capture_text,
            provider=event.provider,
            model=event.model,
            started_at=event.started_at,
            tags=_normalize_tags([*route_tags, *self._context.tags]),
            key_hash=self._context.key_hash,
            key_label=self._context.key_label,
            message_count=summary.message_count,
            has_tools=summary.has_tools,
            has_images=summary.has_images,
            has_reasoning=summary.has_reasoning,
            tool_count=summary.tool_count,
        )
        self._recorder.record_start(
            start,
            _price_for(event.provider, event.model, self._context.route_prices),
        )
        self._request_ids.add(event.request_id)

    async def on_response(self, event: ResponseEvent) -> None:
        try:
            await self._recorder.record_response(event)
        finally:
            self._request_ids.discard(event.request_id)

    async def on_error(self, event: ErrorEvent) -> None:
        try:
            await self._recorder.record_error(event)
        finally:
            self._request_ids.discard(event.request_id)

    async def on_stream_end(self, event: StreamEndEvent) -> None:
        if event.error is None:
            return
        try:
            await self._recorder.record_error(
                ErrorEvent(
                    request_id=event.request_id,
                    provider=event.provider,
                    model=event.model,
                    data=event.error,
                )
            )
        finally:
            self._request_ids.discard(event.request_id)

    def close(self) -> None:
        """Release calls left active when a stream consumer disconnects early."""
        for request_id in self._request_ids:
            self._recorder.drop_active(request_id)
        self._request_ids.clear()


class _ObservabilityObserver:
    def __init__(self, recorder: ObservabilityRecorder, context: ObservabilityContext) -> None:
        self._recorder = recorder
        self._context = context
        self._request_ids: set[str] = set()

    def __call__(self, event: obs.RouterLifecycleEvent) -> None:
        self._request_ids.add(event.request_id)
        self._recorder.record_lifecycle(self._context, event)

    def close(self) -> None:
        for request_id in self._request_ids:
            self._recorder.drop_active(request_id)
        self._request_ids.clear()


def _drain_name(drain: object) -> str:
    value = getattr(drain, "name", None)
    return value if isinstance(value, str) and value != "" else "otlp"


def _default_warn(message: str, error: object) -> None:
    _LOGGER.warning("%s %r", message, error)


def create_observability_recorder(
    options: ObservabilityRecorderOptions | None = None,
) -> ObservabilityRecorder:
    return ObservabilityRecorder(options or ObservabilityRecorderOptions())


def fingerprint_secret(secret: str, label: str = "key") -> str:
    """A stable, secret-free fingerprint of a key for telemetry: ``"<label>_" + 16
    hex chars``.

    The digest is HMAC-SHA256 under the install-local ``fingerprint.key``, NOT a
    bare ``sha256(secret)``. An unsalted short hash still satisfies
    "never the raw key" but is offline-verifiable — a holder of a telemetry export
    can confirm a candidate key against it, and exports from separate installs
    correlate. See :mod:`tokedex.telemetry.fingerprint_key`.

    The ``<label>_<16 hex>`` display shape is unchanged: ``key_label`` slices its
    last 6 characters and dashboards group on the opaque string.
    """
    return f"{label}_{fingerprint_with_install_key(secret, 8)}"


def _trace_data(event: obs.RouterLifecycleEvent, capture_text: bool) -> object | None:
    if isinstance(event, obs.CanonicalLifecycleEvent):
        if event.request is not None:
            request = request_dict(event.request)
            if capture_text:
                return {
                    "request": {
                        key: value
                        for key, value in request.items()
                        if key not in {"tools", "providerOptions"}
                    }
                }
            return {
                "requestSummary": {
                    "itemCount": len(event.request.input)
                    if isinstance(event.request.input, list)
                    else 1,
                    "hasTools": bool(event.request.tools),
                    "hasReasoning": event.request.reasoning is not None,
                }
            }
        if event.result is not None:
            if capture_text:
                return {"result": event.result.model_dump(by_alias=True, exclude_unset=True)}
            return {
                "responses": [
                    {
                        "id": response.id,
                        "status": response.status,
                        "usage": response.usage,
                        "textChars": len(output_text(response)),
                        "toolCallNames": [
                            item["name"]
                            for item in response.output
                            if item["type"] == "function_call" or item["type"] == "custom_tool_call"
                        ],
                    }
                    for response in event.result.responses
                ],
                "coordinates": event.result.coordinates,
            }
        if event.event is not None:
            if capture_text:
                return {"event": event.event.model_dump(by_alias=True, exclude_unset=True)}
            wrapped = event.event.model_dump(by_alias=True, exclude_unset=True)
            canonical = wrapped["event"]
            return {
                "eventType": canonical["type"],
                "hasDelta": "delta" in canonical,
                **{
                    key: wrapped[key]
                    for key in ("responseIndex", "inputIndex", "candidateIndex")
                    if key in wrapped
                },
            }
        if event.error is not None:
            return {
                "error": _trace_error(event.error, capture_text),
                **(
                    {"backoffMs": event.backoff_ms}
                    if event.stage == "retry-attempt"
                    else {"durationMs": event.duration_ms}
                ),
            }
        if event.route is not None:
            return {
                "route": {
                    "provider": event.route.provider.name,
                    "model": event.route.model,
                    "tags": list(event.route.tags or ()),
                }
            }
        return None
    if isinstance(event, obs.RouteSelectEvent):
        return {
            "route": {
                "provider": event.route.provider.name,
                "model": event.route.model,
                "tags": list(event.route.tags or ()),
            }
        }
    if isinstance(event, obs.PreSubmitEvent):
        if capture_text:
            return {"request": _request_to_wire(event.request)}
        return {
            "requestSummary": {
                "messageCount": len(event.request.messages),
                "hasTools": bool(event.request.tools),
                "hasReasoning": event.request.reasoning is not None,
            }
        }
    if isinstance(event, obs.CompletionEvent | obs.CacheLookupEvent):
        if capture_text:
            return {"response": _response_to_wire(event.response)}
        return {
            "usage": event.response.usage.model_dump(by_alias=True, exclude_none=True),
            "finishReason": event.response.finish_reason,
            "textChars": len(event.response.text),
            "toolCallCount": len(event.response.tool_calls),
            # Emitted tool-call NAMES are developer-defined identifiers (same class
            # as agentName/model and OTel GenAI's gen_ai.tool.name), so they ride
            # the capture-off summary alongside ``toolCallCount`` —
            # capture-independent. ARGUMENTS are content and never appear here; they
            # live only under the capture-gated ``{"response": ...}`` branch.
            "toolCallNames": [call.name for call in event.response.tool_calls],
        }
    if isinstance(event, obs.ErrorEvent):
        return {
            "error": _trace_error(event.error, capture_text),
            "durationMs": event.duration_ms,
        }
    if isinstance(event, obs.RetryAttemptEvent):
        return {
            "error": _trace_error(event.error, capture_text),
            "backoffMs": event.backoff_ms,
        }
    if isinstance(event, obs.ChunkEvent):
        if capture_text:
            return {
                key: value
                for key, value in {
                    "text": event.delta.text,
                    "reasoning": event.delta.reasoning,
                    "finishReason": event.delta.finish_reason,
                }.items()
                if value is not None
            }
        return {
            "hasText": event.delta.text is not None,
            "hasUsage": event.delta.usage is not None,
        }
    return None


def _request_to_wire(request: ChatRequest) -> dict[str, object]:
    wire = cast(
        "dict[str, object]",
        request.model_dump(by_alias=True, exclude_none=True, exclude={"tools"}),
    )
    if request.tools:
        wire["tools"] = [
            {
                "name": tool.name,
                "description": tool.description,
                **(
                    {"parameters": tool.json_schema}
                    if not isinstance(tool.json_schema, PydanticUndefinedType)
                    else {}
                ),
            }
            for tool in request.tools
        ]
    return wire


def _response_to_wire(response: ChatResponse) -> dict[str, object]:
    return cast(
        "dict[str, object]",
        response.model_dump(by_alias=True, exclude_none=True),
    )


def _provider_reported_cost(metadata: object) -> float | None:
    if not isinstance(metadata, Mapping):
        return None
    metadata_map = cast("Mapping[str, object]", metadata)
    extensions = metadata_map.get(CHAT_EXTENSIONS_METADATA_NAMESPACE)
    if not isinstance(extensions, Mapping):
        return None
    cost = cast("Mapping[str, object]", extensions).get("cost")
    if isinstance(cost, bool) or not isinstance(cost, int | float):
        return None
    value = float(cost)
    return value if math.isfinite(value) else None


def _price_for(
    provider: str,
    model: str,
    route_prices: Sequence[ObservabilityRoutePrice],
) -> ObservabilityPrice | None:
    for route in route_prices:
        if route.provider == provider and route.model == model:
            return route.price
    return None


def _cost_usd(usage: Usage, active: _ActiveCall) -> float | None:
    if active.provider_cost_usd is not None:
        return active.provider_cost_usd
    price = active.price
    if price is None:
        return None
    cached = usage.cached_input_tokens or 0
    cache_creation = usage.cache_creation_input_tokens or 0
    regular_input = max(usage.input_tokens - cached - cache_creation, 0)
    cached_price = price.cached_input if price.cached_input is not None else price.input
    return (
        regular_input * price.input
        + cached * cached_price
        + cache_creation * price.input
        + usage.output_tokens * price.output
    ) / 1_000_000


def _captured_input_messages(events: Sequence[_TraceEvent]) -> str | None:
    for event in events:
        data = _as_mapping(event.data)
        if event.stage != "pre-submit" or data is None:
            continue
        request = data.get("request")
        request_map = _as_mapping(request)
        if request_map is None:
            return None
        if "messages" in request_map:
            return _safe_json(request_map["messages"])
        if "input" in request_map:
            return _safe_json(
                _canonical_messages(request_map.get("instructions"), "system")
                + _canonical_messages(request_map["input"], "user")
            )
    return None


def _captured_output_messages(events: Sequence[_TraceEvent]) -> str | None:
    for event in reversed(events):
        data = _as_mapping(event.data)
        if event.stage not in {"completion", "cache-lookup"} or data is None:
            continue
        response = data.get("response")
        response_map = _as_mapping(response)
        if response_map is None:
            result = _as_mapping(data.get("result"))
            responses = result.get("responses") if result is not None else None
            if isinstance(responses, list):
                return _safe_json(
                    [
                        message
                        for response in cast("list[object]", responses)
                        if (row := _as_mapping(response)) is not None
                        for message in _canonical_messages(row.get("output"), "assistant")
                    ]
                )
            return None
        text = response_map.get("text")
        tool_calls = response_map.get("toolCalls")
        if text is None and tool_calls is None:
            return None
        message: dict[str, object] = {"role": "assistant"}
        if isinstance(text, str) and text != "":
            message["content"] = text
        if tool_calls is not None:
            message["toolCalls"] = tool_calls
        return _safe_json([message])
    return None


def _canonical_messages(value: object, role: str) -> list[dict[str, object]]:
    if value is None:
        return []
    if isinstance(value, str):
        return [{"role": role, "content": value}]
    if isinstance(value, list):
        return [
            message
            for item in cast("list[object]", value)
            for message in _canonical_messages(item, role)
        ]
    item = _as_mapping(value)
    if item is None:
        return []
    kind = item.get("type")
    if kind == "message":
        return [{"role": item["role"], "content": item["content"]}]
    if kind in {"function_call", "custom_tool_call"}:
        call = {"id": item["callId"], "name": item["name"]}
        call.update({key: item[key] for key in ("arguments", "input", "namespace") if key in item})
        return [{"role": "assistant", "toolCalls": [call]}]
    if kind in {"function_call_output", "custom_tool_call_output"}:
        return [{"role": "tool", "toolCallId": item["callId"], "content": item["output"]}]
    return [{"role": role, "content": [item]}]


def _as_mapping(value: object) -> Mapping[str, object] | None:
    if not isinstance(value, Mapping):
        return None
    return cast("Mapping[str, object]", value)


def _otel_span_event(event: _TraceEvent) -> dict[str, object]:
    return {
        "name": f"tokedex.{event.stage}",
        "timeUnixNano": _unix_nano(event.at),
        "attributes": _otel_attributes(
            {
                "tokedex.event.stage": event.stage,
                "tokedex.provider": event.provider,
                "tokedex.model": event.model,
                "tokedex.event.data_json": (
                    _safe_json(event.data) if event.data is not None else None
                ),
            }
        ),
    }


def _safe_json(value: object) -> str:
    return json.dumps(
        value,
        default=str,
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _payload_for_response(
    active: _ActiveCall,
    event: ResponseEvent,
    *,
    service_name: str,
    resource_attributes: Mapping[str, OtelAttributeValue],
    ended_at: str,
) -> OtelExportPayload:
    start = active.start
    assert start is not None
    usage = event.usage
    # A count the provider did not report is left out rather than sent as 0, so a
    # reader can tell the two apart.
    cached = usage.cached_input_tokens if usage is not None else None
    cache_creation = usage.cache_creation_input_tokens if usage is not None else None
    non_cached = (
        max(usage.input_tokens - (cached or 0) - (cache_creation or 0), 0)
        if usage is not None
        else None
    )
    finish_reason = event.finish_reason

    attributes = _otel_attributes(
        {
            **_common_otel_call_attributes(start),
            "gen_ai.input.messages": _captured_input_messages(active.trace_events),
            "gen_ai.output.messages": _captured_output_messages(active.trace_events),
            "gen_ai.usage.input_tokens": usage.input_tokens if usage is not None else None,
            "gen_ai.usage.output_tokens": usage.output_tokens if usage is not None else None,
            "gen_ai.usage.cache_read.input_tokens": cached,
            "gen_ai.usage.cache_creation.input_tokens": cache_creation,
            "gen_ai.usage.reasoning.output_tokens": usage.reasoning_output_tokens
            if usage is not None
            else None,
            "gen_ai.usage.total_tokens": usage.total_tokens if usage is not None else None,
            "tokedex.usage.input_tokens": usage.input_tokens if usage is not None else None,
            "tokedex.usage.output_tokens": usage.output_tokens if usage is not None else None,
            "tokedex.usage.non_cached_input_tokens": non_cached,
            "tokedex.usage.cached_input_tokens": cached,
            "tokedex.usage.cache_creation_input_tokens": cache_creation,
            "tokedex.usage.total_tokens": usage.total_tokens if usage is not None else None,
            "tokedex.usage.image_input_tokens": usage.image_input_tokens
            if usage is not None
            else None,
            "tokedex.usage.audio_input_tokens": usage.audio_input_tokens
            if usage is not None
            else None,
            "tokedex.duration_ms": event.duration_ms,
            "tokedex.finish_reason": finish_reason,
            "tokedex.cost.usd": _cost_usd(usage, active) if usage is not None else None,
            "gen_ai.response.finish_reasons": [finish_reason],
        }
    )

    return _otel_payload(
        active=active,
        service_name=service_name,
        resource_attributes=resource_attributes,
        ended_at=ended_at,
        attributes=attributes,
        status_code=1,
    )


def _payload_for_error(
    active: _ActiveCall,
    event: ErrorEvent,
    *,
    service_name: str,
    resource_attributes: Mapping[str, OtelAttributeValue],
    ended_at: str,
) -> OtelExportPayload:
    start = active.start
    assert start is not None
    message = _error_message(event.data) if start.capture_text else None
    fields = _structured_error_fields(event.data)
    kind = _error_field(event.data, "kind")
    error_type = (
        fields["code"]
        or fields["type"]
        or (
            kind
            if isinstance(kind, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,64}", kind)
            else "_OTHER"
        )
    )
    return _otel_payload(
        active=active,
        service_name=service_name,
        resource_attributes=resource_attributes,
        ended_at=ended_at,
        attributes=_otel_attributes(
            {
                **_common_otel_call_attributes(start),
                "error.type": error_type,
                "error.message": message,
            }
        ),
        status_code=2,
        status_message=message or str(error_type),
    )


def _common_otel_call_attributes(active: _CallStart) -> dict[str, object]:
    return {
        "gen_ai.operation.name": _operation_name(active.endpoint),
        "gen_ai.provider.name": active.provider,
        "gen_ai.system": active.provider,
        "gen_ai.request.model": active.agent_name or active.model,
        "gen_ai.response.model": active.model,
        "tokedex.endpoint": active.endpoint,
        "tokedex.capture_text": active.capture_text,
        "tokedex.provider": active.provider,
        "tokedex.model": active.model,
        "tokedex.agent.name": active.agent_name,
        "tokedex.request.id": active.request_id,
        "tokedex.trajectory_id": active.trajectory_id,
        "tokedex.trace_id": active.trace_id,
        "tokedex.project.id": active.project_id,
        "tokedex.project.name": active.project_name,
        "tokedex.key.hash": active.key_hash,
        "tokedex.key.label": active.key_label,
        "tokedex.tags": active.tags,
        "tokedex.request.message_count": active.message_count,
        "tokedex.request.has_tools": active.has_tools,
        "tokedex.request.has_images": active.has_images,
        "tokedex.request.has_reasoning": active.has_reasoning,
        "tokedex.request.tool_count": active.tool_count,
    }


def _otel_payload(
    *,
    active: _ActiveCall,
    service_name: str,
    resource_attributes: Mapping[str, OtelAttributeValue],
    ended_at: str,
    attributes: list[dict[str, object]],
    status_code: int,
    status_message: str | None = None,
) -> OtelExportPayload:
    start = active.start
    assert start is not None
    status: dict[str, object] = {"code": status_code}
    if status_message is not None:
        status["message"] = status_message

    resource = _otel_attributes(
        {
            "service.name": service_name,
            "telemetry.sdk.name": SCOPE_NAME,
            "telemetry.sdk.language": "python",
            **resource_attributes,
        }
    )
    trace_key = start.trace_id or start.trajectory_id
    return {
        "resourceSpans": [
            {
                "resource": {"attributes": resource},
                "scopeSpans": [
                    {
                        "scope": {"name": SCOPE_NAME, "version": SCOPE_VERSION},
                        "spans": [
                            {
                                "traceId": _otel_trace_id(trace_key),
                                "spanId": _otel_span_id(f"{start.request_id}\0{start.started_at}"),
                                "name": f"llm {start.provider}/{start.model}",
                                "kind": 3,
                                "startTimeUnixNano": _unix_nano(start.started_at),
                                "endTimeUnixNano": _unix_nano(ended_at),
                                "attributes": attributes,
                                "events": [
                                    _otel_span_event(event) for event in active.trace_events
                                ],
                                "status": status,
                            }
                        ],
                    }
                ],
            }
        ]
    }


def _merge_resource_attributes(
    payload: OtelExportPayload,
    extra: Mapping[str, OtelAttributeValue],
) -> None:
    if not extra:
        return
    resource_spans = cast("list[dict[str, Any]]", payload["resourceSpans"])
    resource = cast("dict[str, Any]", resource_spans[0]["resource"])
    attributes = cast("list[dict[str, object]]", resource["attributes"])
    attributes.extend(_otel_attributes(extra))


def _otel_attributes(values: Mapping[str, object]) -> list[dict[str, object]]:
    attributes: list[dict[str, object]] = []
    for key, value in values.items():
        otel_value = _otel_any_value(value)
        if otel_value is not None:
            attributes.append({"key": key, "value": otel_value})
    return attributes


def _otel_any_value(value: object) -> dict[str, object] | None:
    if value is None:
        return None
    if isinstance(value, str):
        return None if value == "" else {"stringValue": value}
    if isinstance(value, bool):
        return {"boolValue": value}
    if isinstance(value, int):
        return {"intValue": str(value)}
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        return {"intValue": str(int(value))} if value.is_integer() else {"doubleValue": value}
    if isinstance(value, Sequence) and not isinstance(value, bytes | bytearray | str):
        items = cast("Sequence[object]", value)
        values = [_otel_any_value(item) for item in items]
        present = [item for item in values if item is not None]
        return None if len(present) == 0 else {"arrayValue": {"values": present}}
    return {"stringValue": _safe_json(value)}


def _error_message(error: object) -> str | None:
    if isinstance(error, str):
        return error
    if isinstance(error, Mapping):
        error_map = cast("Mapping[str, object]", error)
        message = error_map.get("message")
        if isinstance(message, str):
            return message
        kind = error_map.get("kind")
        return kind if isinstance(kind, str) else _safe_json(error_map)
    message = getattr(error, "message", None)
    if isinstance(message, str):
        return message
    if isinstance(error, BaseException):
        return str(error)
    return None


def _exported_error(error: object, capture_text: bool) -> object:
    return error if capture_text else _structured_error_fields(error)


def _trace_error(error: RouterErrorData, capture_text: bool) -> object:
    return (
        error.model_dump(by_alias=True, exclude_none=True)
        if capture_text
        else _structured_error_fields(error)
    )


def _error_field(error: object, *names: str) -> object:
    values = _as_mapping(error)
    for name in names:
        value = values.get(name) if values is not None else getattr(error, name, None)
        if value is not None:
            return value
    return None


def _structured_error_fields(error: object) -> dict[str, object]:
    nested = _error_field(error, "data")
    foreign = _error_field(error, "error")

    def token(*candidates: object) -> str | None:
        candidate = next((value for value in candidates if isinstance(value, str) and value), None)
        return (
            candidate
            if isinstance(candidate, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,64}", candidate)
            else None
        )

    status = next(
        (
            value
            for value in (
                _error_field(error, "httpStatus", "http_status"),
                _error_field(error, "statusCode", "status_code"),
                _error_field(error, "status"),
                _error_field(nested, "statusCode", "status_code"),
                _error_field(nested, "status"),
            )
            if isinstance(value, int) and not isinstance(value, bool) and 100 <= value <= 599
        ),
        None,
    )
    retryable = _error_field(error, "retryable")
    if not isinstance(retryable, bool):
        signal = _error_field(error, "retryAfterMs", "retry_after_ms")
        if signal is None:
            signal = _error_field(nested, "retryAfterMs", "retry_after_ms")
        retryable = (
            True
            if isinstance(signal, int | float)
            and not isinstance(signal, bool)
            and signal >= 0
            and (not isinstance(signal, float) or math.isfinite(signal))
            else (status == 429 or status >= 500)
            if status is not None and status >= 400
            else None
        )
    return {
        "httpStatus": status,
        "code": token(
            _error_field(error, "providerCode", "provider_code"),
            _error_field(nested, "providerCode", "provider_code"),
            _error_field(error, "code"),
            _error_field(foreign, "code"),
        ),
        "type": token(
            _error_field(error, "providerType", "provider_type"),
            _error_field(nested, "providerType", "provider_type"),
            _error_field(error, "type"),
            _error_field(foreign, "type"),
            _error_field(error, "subkind"),
            _error_field(nested, "subkind"),
        ),
        "retryable": retryable,
    }


def _operation_name(endpoint: Endpoint) -> str:
    return "responses" if endpoint == "responses" else "chat"


def _normalize_tags(tags: Sequence[str]) -> list[str]:
    normalized: list[str] = []
    for tag in tags:
        trimmed = tag.strip()
        if trimmed == "" or trimmed in normalized:
            continue
        normalized.append(trimmed)
    return normalized


def _now_iso(now: Callable[[], str | datetime] | None) -> str:
    value = now() if now is not None else datetime.now(UTC)
    if isinstance(value, str):
        return value
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _unix_nano(value: str) -> str:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        parsed = datetime.now(UTC)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return str(int(parsed.timestamp() * 1_000_000_000))


def _otel_trace_id(value: str) -> str:
    normalized = _normalized_hex(value, 32)
    return normalized if normalized is not None else _stable_hex(value, 32)


def _otel_span_id(value: str) -> str:
    normalized = _normalized_hex(value, 16)
    return normalized if normalized is not None else _stable_hex(value, 16)


def _normalized_hex(value: str, length: int) -> str | None:
    cleaned = value.replace("-", "").lower()
    if len(cleaned) != length or not all(ch in "0123456789abcdef" for ch in cleaned):
        return None
    return None if set(cleaned) == {"0"} else cleaned


def _stable_hex(value: str, length: int) -> str:
    output = ""
    seed = 0x811C9DC5
    while len(output) < length:
        seed = _fnv1a(f"{seed}:{value}")
        output += f"{seed:08x}"
    hex_value = output[:length]
    return f"1{hex_value[1:]}" if set(hex_value) == {"0"} else hex_value


def _fnv1a(value: str) -> int:
    hash_value = 0x811C9DC5
    for char in value:
        hash_value ^= ord(char)
        hash_value = (hash_value * 0x01000193) & 0xFFFFFFFF
    return hash_value
