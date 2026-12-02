"""Optional OpenTelemetry SDK bridge for gateway call spans.

The module itself is safe to import without OpenTelemetry installed. SDK
dependencies are loaded only when one of the construction helpers is called.
"""

from __future__ import annotations

import asyncio
import importlib
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Literal, Protocol, cast

from tokedex._version import __version__
from tokedex.telemetry.observability import (
    ObservabilityRecorder,
    ObservabilityRecorderOptions,
    OtelAttributeValue,
    OtelDrain,
    OtelExportPayload,
)

if TYPE_CHECKING:
    from opentelemetry.context import Context
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import SpanProcessor, TracerProvider
    from opentelemetry.sdk.trace.export import SpanExporter
    from opentelemetry.sdk.trace.id_generator import IdGenerator
    from opentelemetry.trace import Span, Tracer

__all__ = [
    "ForcingIdGenerator",
    "ManagedOpenTelemetryRecorder",
    "OpenTelemetryBatchConfig",
    "OpenTelemetrySdkUnavailableError",
    "OpenTelemetrySpanDrain",
    "OpenTelemetryTraceIdSource",
    "SpanIdForcer",
    "create_managed_open_telemetry_recorder",
    "create_open_telemetry_recorder",
    "create_open_telemetry_span_drain",
]

OpenTelemetryTraceIdSource = Literal["tokedex", "otel-context"]
_SdkAttributeValue = (
    str | bool | int | float | Sequence[str] | Sequence[bool] | Sequence[int] | Sequence[float]
)


class OpenTelemetrySdkUnavailableError(ImportError):
    """Raised when SDK mode is requested without the telemetry extra."""


class SpanIdForcer(Protocol):
    """Queues the identity used by the next SDK-created span."""

    def force(self, trace_id: str, span_id: str) -> None: ...


class _ForcedIds(threading.local):
    trace_id: int | None = None
    span_id: int | None = None


class ForcingIdGenerator:
    """Use one queued Tokedex identity, then resume random SDK IDs."""

    def __init__(self, delegate: IdGenerator | None = None) -> None:
        if delegate is None:
            _require_sdk()
            from opentelemetry.sdk.trace.id_generator import RandomIdGenerator

            delegate = RandomIdGenerator()
        self._delegate = delegate
        self._forced = _ForcedIds()

    def force(self, trace_id: str, span_id: str) -> None:
        self._forced.trace_id = _parse_otel_id(trace_id, length=32)
        self._forced.span_id = _parse_otel_id(span_id, length=16)

    def generate_trace_id(self) -> int:
        forced = self._forced.trace_id
        self._forced.trace_id = None
        return self._delegate.generate_trace_id() if forced is None else forced

    def generate_span_id(self) -> int:
        forced = self._forced.span_id
        self._forced.span_id = None
        return self._delegate.generate_span_id() if forced is None else forced

    def is_trace_id_random(self) -> bool:
        """Forced caller IDs are not guaranteed to be uniformly random."""
        return False


@dataclass(frozen=True, slots=True)
class OpenTelemetryBatchConfig:
    """Optional overrides for the SDK batch span processor."""

    max_queue_size: int | None = None
    schedule_delay_millis: float | None = None
    max_export_batch_size: int | None = None
    export_timeout_millis: float | None = None


class OpenTelemetrySpanDrain:
    """Translate Tokedex's first OTLP JSON span into an SDK span."""

    name = "opentelemetry-sdk"

    def __init__(
        self,
        *,
        tracer: Tracer,
        parent_context: Context | None = None,
        trace_id_source: OpenTelemetryTraceIdSource = "tokedex",
        force_ids: SpanIdForcer | None = None,
        resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    ) -> None:
        self.tracer = tracer
        self.parent_context = parent_context
        self.trace_id_source = trace_id_source
        self.force_ids = force_ids
        self.resource_attributes = dict(resource_attributes or {})

    def export(self, payload: OtelExportPayload) -> None:
        span = _first_otel_span(payload)
        if span is None:
            return
        self._export_span(span)

    def _export_span(self, span: Mapping[str, object]) -> Span:
        _require_sdk()
        from opentelemetry.trace import SpanKind, Status, StatusCode

        trace_id = _required_string(span, "traceId")
        span_id = _required_string(span, "spanId")
        if self.trace_id_source == "tokedex" and self.force_ids is not None:
            self.force_ids.force(trace_id, span_id)

        sdk_span = self.tracer.start_span(
            _required_string(span, "name"),
            context=self._parent_context(trace_id, span_id),
            kind=SpanKind.CLIENT,
            start_time=_required_nanoseconds(span, "startTimeUnixNano"),
            attributes=_attributes_from_otel(span.get("attributes")),
        )
        for event in _otel_events(span.get("events")):
            sdk_span.add_event(
                _required_string(event, "name"),
                attributes=_attributes_from_otel(event.get("attributes")),
                timestamp=_required_nanoseconds(event, "timeUnixNano"),
            )

        status_map = _object_mapping(span.get("status")) or {}
        if status_map.get("code") == 2:
            message = status_map.get("message")
            sdk_span.set_status(
                Status(
                    StatusCode.ERROR,
                    message if isinstance(message, str) else None,
                )
            )
        else:
            sdk_span.set_status(Status(StatusCode.OK))
        sdk_span.end(end_time=_required_nanoseconds(span, "endTimeUnixNano"))
        return sdk_span

    def _parent_context(self, trace_id: str, span_id: str) -> Context:
        _require_sdk()
        from opentelemetry import context as otel_context
        from opentelemetry.context import Context
        from opentelemetry.trace import (
            NonRecordingSpan,
            SpanContext,
            TraceFlags,
            set_span_in_context,
        )

        base_context = (
            self.parent_context if self.parent_context is not None else otel_context.get_current()
        )
        if self.trace_id_source == "otel-context":
            return base_context
        if self.force_ids is not None:
            return Context()
        parent = NonRecordingSpan(
            SpanContext(
                trace_id=_parse_otel_id(trace_id, length=32),
                span_id=_parse_otel_id(span_id, length=16),
                is_remote=True,
                trace_flags=TraceFlags(TraceFlags.SAMPLED),
            )
        )
        return set_span_in_context(parent, base_context)


class ManagedOpenTelemetryRecorder(ObservabilityRecorder):
    """Recorder that owns one private SDK tracer provider."""

    def __init__(
        self,
        options: ObservabilityRecorderOptions,
        *,
        tracer: Tracer,
        tracer_provider: TracerProvider,
    ) -> None:
        super().__init__(options)
        self.tracer = tracer
        self.tracer_provider = tracer_provider
        self._sdk_operation_lock = asyncio.Lock()
        self._sdk_close_lock = asyncio.Lock()
        self._sdk_shutdown = False

    async def force_flush(self) -> None:
        """Flush SDK processors without blocking the event loop."""
        async with self._sdk_operation_lock:
            if self.closed or self._sdk_shutdown:
                return
            completed = await asyncio.to_thread(self.tracer_provider.force_flush)
            if not completed:
                raise TimeoutError("OpenTelemetry SDK force_flush timed out")

    async def flush(self) -> None:
        if self.closed:
            return
        await super().flush()
        await self.force_flush()

    async def shutdown(self) -> None:
        """Force-flush and shut down the owned provider exactly once."""
        await self.aclose()

    async def aclose(self) -> None:
        async with self._sdk_close_lock:
            if self._sdk_shutdown:
                return
            try:
                await super().aclose()
            finally:
                async with self._sdk_operation_lock:
                    if not self._sdk_shutdown:
                        await asyncio.to_thread(self.tracer_provider.shutdown)
                        self._sdk_shutdown = True


def create_open_telemetry_span_drain(
    *,
    tracer: Tracer,
    parent_context: Context | None = None,
    trace_id_source: OpenTelemetryTraceIdSource = "tokedex",
    force_ids: SpanIdForcer | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
) -> OpenTelemetrySpanDrain:
    _require_sdk()
    return OpenTelemetrySpanDrain(
        tracer=tracer,
        parent_context=parent_context,
        trace_id_source=trace_id_source,
        force_ids=force_ids,
        resource_attributes=resource_attributes,
    )


def create_open_telemetry_recorder(
    *,
    tracer: Tracer,
    parent_context: Context | None = None,
    trace_id_source: OpenTelemetryTraceIdSource = "tokedex",
    force_ids: SpanIdForcer | None = None,
    service_name: str = "tokedex-python",
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    otel_drains: Sequence[OtelDrain] = (),
    now: Callable[[], str | datetime] | None = None,
    warn: Callable[[str, object], None] | None = None,
) -> ObservabilityRecorder:
    sdk_drain = create_open_telemetry_span_drain(
        tracer=tracer,
        parent_context=parent_context,
        trace_id_source=trace_id_source,
        force_ids=force_ids,
    )
    return ObservabilityRecorder(
        ObservabilityRecorderOptions(
            service_name=service_name,
            otel_drains=(sdk_drain, *otel_drains),
            otel_resource_attributes=dict(resource_attributes or {}),
            now=now,
            warn=warn,
        )
    )


def create_managed_open_telemetry_recorder(
    *,
    service_name: str = "tokedex-python",
    otlp_url: str | None = None,
    otlp_headers: Mapping[str, str] | None = None,
    exporter: SpanExporter | None = None,
    span_processor: Literal["batch", "simple"] = "batch",
    batch_config: OpenTelemetryBatchConfig | None = None,
    span_processors: Sequence[SpanProcessor] | None = None,
    resource: Resource | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    register_global: bool = False,
    trace_id_source: OpenTelemetryTraceIdSource = "tokedex",
    id_generator: IdGenerator | None = None,
    otel_drains: Sequence[OtelDrain] = (),
    now: Callable[[], str | datetime] | None = None,
    warn: Callable[[str, object], None] | None = None,
) -> ManagedOpenTelemetryRecorder:
    _require_sdk()
    from opentelemetry import trace
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor, SimpleSpanProcessor

    if span_processors is None and span_processor not in {"batch", "simple"}:
        raise ValueError(f"unsupported span processor: {span_processor}")
    attributes = {
        "service.name": service_name,
        **dict(resource_attributes or {}),
    }
    sdk_resource = (
        resource
        if resource is not None
        else Resource.create(cast("Mapping[str, _SdkAttributeValue]", attributes))
    )
    forcing_id_generator = ForcingIdGenerator(id_generator)
    provider = TracerProvider(
        resource=sdk_resource,
        shutdown_on_exit=False,
        id_generator=cast("IdGenerator", forcing_id_generator),
    )

    processors: Sequence[SpanProcessor]
    if span_processors is not None:
        processors = span_processors
    else:
        sdk_exporter = exporter
        if sdk_exporter is None:
            sdk_exporter = OTLPSpanExporter(
                endpoint=otlp_url,
                headers=dict(otlp_headers) if otlp_headers is not None else None,
            )
        if span_processor == "simple":
            processors = (SimpleSpanProcessor(sdk_exporter),)
        elif span_processor == "batch":
            config = batch_config or OpenTelemetryBatchConfig()
            processors = (
                BatchSpanProcessor(
                    sdk_exporter,
                    max_queue_size=config.max_queue_size,
                    schedule_delay_millis=config.schedule_delay_millis,
                    max_export_batch_size=config.max_export_batch_size,
                    export_timeout_millis=config.export_timeout_millis,
                ),
            )
    for processor in processors:
        provider.add_span_processor(processor)

    if register_global:
        trace.set_tracer_provider(provider)
    tracer = provider.get_tracer("@tokedex/gateway", __version__)
    sdk_drain = create_open_telemetry_span_drain(
        tracer=tracer,
        trace_id_source=trace_id_source,
        force_ids=forcing_id_generator,
    )
    return ManagedOpenTelemetryRecorder(
        ObservabilityRecorderOptions(
            service_name=service_name,
            otel_drains=(sdk_drain, *otel_drains),
            otel_resource_attributes=dict(resource_attributes or {}),
            now=now,
            warn=warn,
        ),
        tracer=tracer,
        tracer_provider=provider,
    )


def _require_sdk() -> None:
    try:
        importlib.import_module("opentelemetry.exporter.otlp.proto.http.trace_exporter")
        importlib.import_module("opentelemetry.sdk.trace")
    except ImportError as exc:
        raise OpenTelemetrySdkUnavailableError(
            "OpenTelemetry SDK mode requires the optional telemetry dependencies; "
            'install them with `pip install "tokedex[telemetry]"`'
        ) from exc


def _first_otel_span(payload: OtelExportPayload) -> Mapping[str, object] | None:
    resource_spans = cast("object", payload.get("resourceSpans"))
    if not isinstance(resource_spans, list) or not resource_spans:
        return None
    resource_span = _object_mapping(cast("list[object]", resource_spans)[0])
    if resource_span is None:
        return None
    scope_spans = resource_span.get("scopeSpans")
    if not isinstance(scope_spans, list) or not scope_spans:
        return None
    scope_span = _object_mapping(cast("list[object]", scope_spans)[0])
    if scope_span is None:
        return None
    spans = scope_span.get("spans")
    if not isinstance(spans, list) or not spans:
        return None
    return _object_mapping(cast("list[object]", spans)[0])


def _otel_events(value: object) -> list[Mapping[str, object]]:
    if not isinstance(value, list):
        return []
    return [
        mapping
        for item in cast("list[object]", value)
        if (mapping := _object_mapping(item)) is not None
    ]


def _attributes_from_otel(value: object) -> Mapping[str, _SdkAttributeValue]:
    if not isinstance(value, list):
        return {}
    attributes: dict[str, _SdkAttributeValue] = {}
    for raw_item in cast("list[object]", value):
        item = _object_mapping(raw_item)
        if item is None:
            continue
        key = item.get("key")
        raw_value = _object_mapping(item.get("value"))
        if not isinstance(key, str) or raw_value is None:
            continue
        converted = _attribute_value_from_otel(raw_value)
        if converted is not None:
            attributes[key] = converted
    return attributes


def _attribute_value_from_otel(value: Mapping[str, object]) -> _SdkAttributeValue | None:
    string_value = value.get("stringValue")
    if isinstance(string_value, str):
        return string_value
    bool_value = value.get("boolValue")
    if isinstance(bool_value, bool):
        return bool_value
    int_value = value.get("intValue")
    if isinstance(int_value, int) and not isinstance(int_value, bool):
        return int_value
    if isinstance(int_value, str):
        try:
            return int(int_value)
        except ValueError:
            return None
    double_value = value.get("doubleValue")
    if isinstance(double_value, int | float) and not isinstance(double_value, bool):
        return float(double_value)
    array_value = _object_mapping(value.get("arrayValue"))
    if array_value is None:
        return None
    raw_items = array_value.get("values")
    if not isinstance(raw_items, list):
        return None
    converted: list[_SdkAttributeValue] = []
    for raw_item in cast("list[object]", raw_items):
        item = _object_mapping(raw_item)
        if item is None:
            continue
        parsed = _attribute_value_from_otel(item)
        if parsed is not None:
            converted.append(parsed)
    if not converted:
        return None
    if all(isinstance(item, str) for item in converted):
        return cast("list[str]", converted)
    if all(isinstance(item, bool) for item in converted):
        return cast("list[bool]", converted)
    if all(isinstance(item, int) and not isinstance(item, bool) for item in converted):
        return cast("list[int]", converted)
    if all(isinstance(item, int | float) and not isinstance(item, bool) for item in converted):
        return [float(cast("int | float", item)) for item in converted]
    return [str(item) for item in converted]


def _required_string(value: Mapping[str, object], key: str) -> str:
    item = value.get(key)
    if not isinstance(item, str):
        raise ValueError(f"OTLP span field {key!r} must be a string")
    return item


def _required_nanoseconds(value: Mapping[str, object], key: str) -> int:
    item = value.get(key)
    if isinstance(item, bool) or not isinstance(item, int | str):
        raise ValueError(f"OTLP span field {key!r} must be an integer")
    try:
        return int(item)
    except ValueError as exc:
        raise ValueError(f"OTLP span field {key!r} must be an integer") from exc


def _parse_otel_id(value: str, *, length: int) -> int:
    if len(value) != length:
        raise ValueError(f"OpenTelemetry ID must contain {length} hexadecimal characters")
    try:
        parsed = int(value, 16)
    except ValueError as exc:
        raise ValueError("OpenTelemetry ID must be hexadecimal") from exc
    if parsed == 0:
        raise ValueError("OpenTelemetry ID must be non-zero")
    return parsed


def _object_mapping(value: object) -> Mapping[str, object] | None:
    if not isinstance(value, Mapping):
        return None
    return cast("Mapping[str, object]", value)
