"""Managed OpenTelemetry SDK bridge and environment selection."""

from __future__ import annotations

import json
import subprocess
import sys
from collections.abc import Awaitable, Mapping
from typing import Any, cast

import pytest
from opentelemetry import context as otel_context
from opentelemetry.context import Context
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import (
    NonRecordingSpan,
    SpanContext,
    SpanKind,
    TraceFlags,
    set_span_in_context,
)

import tokedex.telemetry.observability_env as observability_env
from tokedex.core.observers import CompletionEvent, PreSubmitEvent
from tokedex.core.sinks import RequestStartEvent, RequestSummary, ResponseEvent
from tokedex.core.types import ChatRequest, ChatResponse, Usage, UserMessage
from tokedex.telemetry import (
    CONSOLE_OTLP_INGEST_TOKEN_HEADER,
    ManagedOpenTelemetryRecorder,
    ObservabilityContext,
    ObservabilityPrice,
    ObservabilityRecorder,
    ObservabilityRoutePrice,
    OpenTelemetryTraceIdSource,
    OtelAttributeValue,
    OtelExportPayload,
    create_gateway_observability_from_env,
    create_managed_open_telemetry_recorder,
    create_observability_recorder,
    create_observability_recorder_from_env,
    create_open_telemetry_recorder,
    gateway_otel_sdk_config_from_env,
)


class _CaptureDrain:
    name = "capture"
    resource_attributes: Mapping[str, OtelAttributeValue] = {}

    def __init__(self) -> None:
        self.payloads: list[OtelExportPayload] = []

    def export(self, payload: OtelExportPayload) -> None:
        self.payloads.append(payload)


def test_sdk_env_config_uses_console_only_as_fallback() -> None:
    console = gateway_otel_sdk_config_from_env(
        {
            "TOKEDEX_CONSOLE_URL": "https://console.test/api/otel",
            "TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN": " token ",
            "OTEL_EXPORTER_OTLP_HEADERS": "authorization=Bearer%20generic",
        }
    )
    assert console.service_name == "tokedex-python"
    assert console.otlp_url == "https://console.test/v1/traces"
    assert console.otlp_headers == {
        "authorization": "Bearer generic",
        CONSOLE_OTLP_INGEST_TOKEN_HEADER: "token",
    }
    assert console.trace_id_source == "tokedex"

    generic = gateway_otel_sdk_config_from_env(
        {
            "TOKEDEX_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "https://collector.test/v1",
            "TOKEDEX_CONSOLE_URL": "https://console.test",
            "TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN": "must-not-leak",
            "TOKEDEX_OTEL_EXPORTER_OTLP_HEADERS": "x-team=sdk",
            "TOKEDEX_OTEL_SERVICE_NAME": "",
            "TOKEDEX_OTEL_TRACE_ID_SOURCE": "otel-context",
        }
    )
    assert generic.service_name == ""
    assert generic.otlp_url == "https://collector.test/v1/traces"
    assert generic.otlp_headers == {"x-team": "sdk"}
    assert generic.otlp_headers is not None
    assert CONSOLE_OTLP_INGEST_TOKEN_HEADER not in generic.otlp_headers
    assert generic.trace_id_source == "otel-context"


def test_sdk_explicit_empty_generic_endpoint_suppresses_console_fallback() -> None:
    config = gateway_otel_sdk_config_from_env(
        {
            "TOKEDEX_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "",
            "OTEL_EXPORTER_OTLP_ENDPOINT": "https://lower-priority.test",
            "TOKEDEX_CONSOLE_URL": "https://console.test",
            "TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN": "must-not-leak",
        }
    )
    assert config.otlp_url is None
    assert config.otlp_headers is None


def test_raw_and_gateway_environment_factories_keep_distinct_mode_contracts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert create_observability_recorder_from_env({"TOKEDEX_OTEL_MODE": "sdk"}) is None

    sentinel = create_observability_recorder()
    captured: dict[str, object] = {}

    def fake_managed(
        *,
        service_name: str,
        otlp_url: str | None,
        otlp_headers: Mapping[str, str] | None,
        trace_id_source: OpenTelemetryTraceIdSource,
    ) -> ManagedOpenTelemetryRecorder:
        captured.update(
            service_name=service_name,
            otlp_url=otlp_url,
            otlp_headers=_otel_headers_dict(otlp_headers),
            trace_id_source=trace_id_source,
        )
        return cast("ManagedOpenTelemetryRecorder", sentinel)

    monkeypatch.setattr(observability_env, "create_managed_open_telemetry_recorder", fake_managed)
    actual = create_gateway_observability_from_env(
        {
            "TOKEDEX_OTEL_MODE": "sdk",
            "OTEL_EXPORTER_OTLP_ENDPOINT": "https://collector.test",
            "TOKEDEX_OTEL_DRAINS": "datadog",
            "DD_API_KEY": "must-be-ignored-in-sdk-mode",
        }
    )
    assert actual is sentinel
    assert captured == {
        "service_name": "tokedex-python",
        "otlp_url": "https://collector.test/v1/traces",
        "otlp_headers": None,
        "trace_id_source": "tokedex",
    }


async def test_managed_sdk_exports_tokedex_identity_as_a_root_span() -> None:
    exporter = InMemorySpanExporter()
    capture = _CaptureDrain()
    recorder = create_managed_open_telemetry_recorder(
        exporter=exporter,
        span_processor="simple",
        service_name="tokedex-sdk-test",
        resource_attributes={"project.name": "sdk-demo"},
        otel_drains=(capture,),
        now=lambda: "2026-07-10T00:00:01Z",
    )
    ambient = _span_context("f" * 32, "e" * 16)
    token = otel_context.attach(set_span_in_context(NonRecordingSpan(ambient)))
    try:
        await _emit_call(
            recorder,
            ObservabilityContext(
                endpoint="direct",
                trace_id="0123456789abcdef0123456789abcdef",
            ),
        )
    finally:
        otel_context.detach(token)

    await recorder.force_flush()
    await recorder.force_flush()

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    sdk_span = spans[0]
    context = sdk_span.context
    assert context is not None
    payload_span = _first_span(capture.payloads[0])
    assert sdk_span.kind == SpanKind.CLIENT
    assert f"{context.trace_id:032x}" == "0123456789abcdef0123456789abcdef"
    assert f"{context.span_id:016x}" == payload_span["spanId"]
    assert sdk_span.parent is None
    assert sdk_span.attributes is not None
    assert sdk_span.attributes["gen_ai.provider.name"] == "openai"
    assert sdk_span.attributes["gen_ai.usage.total_tokens"] == 3
    assert sdk_span.resource.attributes["service.name"] == "tokedex-sdk-test"
    assert sdk_span.resource.attributes["project.name"] == "sdk-demo"

    await recorder.shutdown()
    await recorder.shutdown()
    assert recorder.closed


async def test_sdk_translates_lifecycle_events_captured_messages_and_cost() -> None:
    exporter = InMemorySpanExporter()
    recorder = create_managed_open_telemetry_recorder(
        exporter=exporter,
        span_processor="simple",
        now=lambda: "2026-07-10T00:00:01Z",
    )
    context = ObservabilityContext(
        endpoint="chat_completions",
        trace_enabled=True,
        capture_text=True,
        route_prices=(
            ObservabilityRoutePrice(
                provider="openai",
                model="gpt-test",
                price=ObservabilityPrice(input=0.15, output=0.6),
            ),
        ),
    )

    await _emit_lifecycle_call(
        recorder,
        context,
        prompt="captured sdk prompt",
        answer="captured sdk answer",
    )

    span = exporter.get_finished_spans()[0]
    assert span.attributes is not None
    assert (
        json.loads(cast("str", span.attributes["gen_ai.input.messages"]))[0]["content"]
        == "captured sdk prompt"
    )
    assert (
        json.loads(cast("str", span.attributes["gen_ai.output.messages"]))[0]["content"]
        == "captured sdk answer"
    )
    assert span.attributes["tokedex.cost.usd"] == pytest.approx(0.000045)
    assert [event.name for event in span.events] == [
        "tokedex.pre-submit",
        "tokedex.completion",
    ]
    assert "captured sdk prompt" in json.dumps(dict(span.events[0].attributes or {}))
    assert "captured sdk answer" in json.dumps(dict(span.events[1].attributes or {}))
    await recorder.shutdown()


async def test_sdk_capture_disabled_keeps_text_out_of_attributes_and_events() -> None:
    exporter = InMemorySpanExporter()
    recorder = create_managed_open_telemetry_recorder(
        exporter=exporter,
        span_processor="simple",
        now=lambda: "2026-07-10T00:00:01Z",
    )
    await _emit_lifecycle_call(
        recorder,
        ObservabilityContext(
            endpoint="direct",
            trace_enabled=True,
            capture_text=False,
        ),
        prompt="sdk secret prompt sentinel",
        answer="sdk secret answer sentinel",
    )

    span = exporter.get_finished_spans()[0]
    assert span.attributes is not None
    assert "gen_ai.input.messages" not in span.attributes
    assert "gen_ai.output.messages" not in span.attributes
    serialized = json.dumps(
        {
            "attributes": dict(span.attributes),
            "events": [dict(event.attributes or {}) for event in span.events],
        }
    )
    assert "sdk secret prompt sentinel" not in serialized
    assert "sdk secret answer sentinel" not in serialized
    assert [event.name for event in span.events] == [
        "tokedex.pre-submit",
        "tokedex.completion",
    ]
    await recorder.shutdown()


async def test_explicit_empty_parent_context_suppresses_ambient_context() -> None:
    exporter = InMemorySpanExporter()
    provider = TracerProvider(shutdown_on_exit=False)
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    recorder = create_open_telemetry_recorder(
        tracer=provider.get_tracer("test"),
        parent_context=Context(),
        trace_id_source="otel-context",
    )
    ambient = _span_context("a" * 32, "b" * 16)
    token = otel_context.attach(set_span_in_context(NonRecordingSpan(ambient)))
    try:
        await _emit_call(recorder, ObservabilityContext(endpoint="direct"))
    finally:
        otel_context.detach(token)

    span = exporter.get_finished_spans()[0]
    assert span.context is not None
    assert f"{span.context.trace_id:032x}" != "a" * 32
    assert span.parent is None
    await recorder.aclose()
    await _run_provider_shutdown(provider)


async def test_external_tracer_uses_tokedex_identity_as_a_remote_parent() -> None:
    exporter = InMemorySpanExporter()
    capture = _CaptureDrain()
    provider = TracerProvider(shutdown_on_exit=False)
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    recorder = create_open_telemetry_recorder(
        tracer=provider.get_tracer("test"),
        trace_id_source="tokedex",
        otel_drains=(capture,),
    )

    await _emit_call(
        recorder,
        ObservabilityContext(
            endpoint="direct",
            trace_id="0123456789abcdef0123456789abcdef",
        ),
    )

    sdk_span = exporter.get_finished_spans()[0]
    payload_span = _first_span(capture.payloads[0])
    assert sdk_span.context is not None
    assert f"{sdk_span.context.trace_id:032x}" == payload_span["traceId"]
    assert sdk_span.parent is not None
    assert sdk_span.parent.is_remote
    assert f"{sdk_span.parent.span_id:016x}" == payload_span["spanId"]
    assert f"{sdk_span.context.span_id:016x}" != payload_span["spanId"]
    await recorder.aclose()
    await _run_provider_shutdown(provider)


def test_base_import_is_safe_without_opentelemetry_and_sdk_mode_fails_clearly() -> None:
    script = """
import sys

class BlockOpenTelemetry:
    def find_spec(self, fullname, path=None, target=None):
        if fullname == "opentelemetry" or fullname.startswith("opentelemetry."):
            raise ModuleNotFoundError("blocked optional dependency")
        return None

sys.meta_path.insert(0, BlockOpenTelemetry())
import tokedex.telemetry as telemetry
assert telemetry.create_observability_recorder_from_env({}) is None
raw = telemetry.create_observability_recorder_from_env(
    {"OTEL_EXPORTER_OTLP_ENDPOINT": "https://collector.test"}
)
assert raw is not None
import asyncio
asyncio.run(raw.aclose())
try:
    telemetry.create_gateway_observability_from_env({"TOKEDEX_OTEL_MODE": "sdk"})
except telemetry.OpenTelemetrySdkUnavailableError as exc:
    assert "tokedex[telemetry]" in str(exc)
else:
    raise AssertionError("SDK mode unexpectedly succeeded")
"""
    completed = subprocess.run(
        [sys.executable, "-c", script],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode == 0, completed.stderr


async def _emit_call(
    recorder: ObservabilityRecorder,
    context: ObservabilityContext,
    *,
    request_id: str = "request-sdk",
) -> None:
    sink = recorder.sink_for(context)
    assert sink is not None
    await _emit(
        sink.on_request_start(
            RequestStartEvent(
                request_id=request_id,
                provider="openai",
                model="gpt-test",
                started_at="2026-07-10T00:00:00Z",
                request_summary=RequestSummary(
                    message_count=1,
                    has_tools=False,
                    has_images=False,
                    has_reasoning=False,
                ),
            )
        )
    )
    await _emit(
        sink.on_response(
            ResponseEvent(
                request_id=request_id,
                provider="openai",
                model="gpt-test",
                duration_ms=1_000,
                usage=Usage(input_tokens=2, output_tokens=1, total_tokens=3),
                finish_reason="stop",
            )
        )
    )


async def _emit_lifecycle_call(
    recorder: ObservabilityRecorder,
    context: ObservabilityContext,
    *,
    prompt: str,
    answer: str,
    request_id: str = "request-sdk-trace",
) -> None:
    observer = recorder.observer_for(context)
    assert observer is not None
    response = ChatResponse(
        id="response-sdk",
        provider="openai",
        model="gpt-test",
        text=answer,
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=100, output_tokens=50, total_tokens=150),
    )
    observer(
        PreSubmitEvent(
            provider_name="openai",
            model="gpt-test",
            attempt=0,
            request_id=request_id,
            at="2026-07-10T00:00:00.100Z",
            request=ChatRequest(
                model="gpt-test",
                messages=[UserMessage(content=prompt)],
            ),
        )
    )
    sink = recorder.sink_for(context)
    assert sink is not None
    await _emit(
        sink.on_request_start(
            RequestStartEvent(
                request_id=request_id,
                provider="openai",
                model="gpt-test",
                started_at="2026-07-10T00:00:00Z",
                request_summary=RequestSummary(
                    message_count=1,
                    has_tools=False,
                    has_images=False,
                    has_reasoning=False,
                ),
            )
        )
    )
    observer(
        CompletionEvent(
            provider_name="openai",
            model="gpt-test",
            attempt=0,
            request_id=request_id,
            at="2026-07-10T00:00:00.900Z",
            response=response,
            duration_ms=1_000,
        )
    )
    await _emit(
        sink.on_response(
            ResponseEvent(
                request_id=request_id,
                provider="openai",
                model="gpt-test",
                duration_ms=1_000,
                usage=response.usage,
                finish_reason="stop",
            )
        )
    )


def _span_context(trace_id: str, span_id: str) -> SpanContext:
    return SpanContext(
        trace_id=int(trace_id, 16),
        span_id=int(span_id, 16),
        is_remote=True,
        trace_flags=TraceFlags(TraceFlags.SAMPLED),
    )


def _first_span(payload: OtelExportPayload) -> dict[str, Any]:
    resource_spans = cast("list[dict[str, Any]]", payload["resourceSpans"])
    scope_spans = cast("list[dict[str, Any]]", resource_spans[0]["scopeSpans"])
    spans = cast("list[dict[str, Any]]", scope_spans[0]["spans"])
    return spans[0]


def _otel_headers_dict(value: Mapping[str, str] | None) -> dict[str, str] | None:
    return dict(value) if value is not None else None


async def _run_provider_shutdown(provider: TracerProvider) -> None:
    import asyncio

    await asyncio.to_thread(provider.shutdown)


async def _emit(value: Awaitable[None] | None) -> None:
    if value is not None:
        await value
