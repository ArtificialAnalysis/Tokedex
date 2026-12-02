"""OTLP observability behavior conformance."""

from __future__ import annotations

import json
from collections.abc import Awaitable
from dataclasses import dataclass, field
from typing import Any, cast

from tokedex.conformance import (
    ObservabilityBehaviorCase,
    ObservabilityContextVector,
    OtelAnyValue,
    load_observability_otlp_behavior,
)
from tokedex.core.errors import ProviderErrorData
from tokedex.core.finish_reason import FinishReason
from tokedex.core.sinks import ErrorEvent, RequestStartEvent, RequestSummary, ResponseEvent
from tokedex.core.types import Usage
from tokedex.telemetry import (
    ObservabilityContext,
    ObservabilityPrice,
    ObservabilityRecorder,
    ObservabilityRecorderOptions,
    ObservabilityRoutePrice,
    OtelExportPayload,
    create_observability_recorder,
)
from tokedex.telemetry.observability import OtelAttributeValue


def _empty_resource_attributes() -> dict[str, OtelAttributeValue]:
    return {}


@dataclass
class _RecordingDrain:
    payloads: list[OtelExportPayload]
    resource_attributes: dict[str, OtelAttributeValue] = field(
        default_factory=_empty_resource_attributes
    )

    def export(self, payload: OtelExportPayload) -> None:
        self.payloads.append(payload)


async def test_otlp_behavior_matches_conformance_vector() -> None:
    for case in load_observability_otlp_behavior().cases:
        payloads: list[OtelExportPayload] = []
        recorder = create_observability_recorder(
            ObservabilityRecorderOptions(
                service_name=case.service_name,
                otel_drains=[_RecordingDrain(payloads)],
                now=lambda value=case.now: value,
            )
        )
        context = case.context
        sink = recorder.sink_for(
            ObservabilityContext(
                endpoint=context.endpoint,
                agent_name=context.agent_name,
                trajectory_id=context.trajectory_id,
                trace_id=context.trace_id,
                project_id=context.project_id,
                project_name=context.project_name,
                # Passed through as-is: `trace_enabled` is TRI-state and
                # collapsing an absent vector field to `False` would read as an
                # explicit opt-out (which records nothing at all).
                trace_enabled=context.trace_enabled,
                capture_text=context.capture_text or False,
                tags=context.tags or (),
                key_hash=context.key_hash,
                key_label=context.key_label,
                route_prices=_route_prices(context),
            )
        )
        assert sink is not None

        request = case.request_start
        summary = request.request_summary
        await _emit(
            sink.on_request_start(
                RequestStartEvent(
                    request_id=request.request_id,
                    provider=request.provider,
                    model=request.model,
                    started_at=request.started_at,
                    route_tags=request.route_tags,
                    request_summary=RequestSummary(
                        message_count=summary.message_count,
                        has_tools=summary.has_tools,
                        has_images=summary.has_images,
                        has_reasoning=summary.has_reasoning,
                        tool_count=summary.tool_count,
                    ),
                )
            )
        )

        response = case.response
        usage = response.usage
        await _emit(
            sink.on_response(
                ResponseEvent(
                    request_id=response.request_id,
                    provider=response.provider,
                    model=response.model,
                    duration_ms=response.duration_ms,
                    usage=Usage(
                        input_tokens=usage.input_tokens,
                        output_tokens=usage.output_tokens,
                        total_tokens=usage.total_tokens,
                        reasoning_output_tokens=usage.reasoning_output_tokens,
                        cached_input_tokens=usage.cached_input_tokens,
                        cache_creation_input_tokens=usage.cache_creation_input_tokens,
                        image_input_tokens=usage.image_input_tokens,
                        audio_input_tokens=usage.audio_input_tokens,
                    ),
                    finish_reason=cast("FinishReason", response.finish_reason),
                )
            )
        )

        assert len(payloads) == 1, case.name
        _assert_otlp_behavior(case, payloads[0])


async def test_otlp_error_path_exports_error_span() -> None:
    payloads: list[OtelExportPayload] = []
    recorder = create_observability_recorder(
        ObservabilityRecorderOptions(
            service_name="tokedex-python",
            otel_drains=[_RecordingDrain(payloads)],
            now=lambda: "2026-07-09T00:00:00+00:00",
        )
    )
    context = ObservabilityContext(
        endpoint="chat_completions",
        agent_name=None,
        trajectory_id="trajectory",
        trace_id="trace",
        project_id=None,
        project_name=None,
        tags=(),
        key_hash=None,
        key_label=None,
        capture_text=True,
    )
    sink = recorder.sink_for(context)
    assert sink is not None

    await _emit(
        sink.on_request_start(
            RequestStartEvent(
                request_id="req-1",
                provider="openai",
                model="gpt-4o-mini",
                started_at="2026-07-09T00:00:00+00:00",
                route_tags=None,
                request_summary=RequestSummary(
                    message_count=1,
                    has_tools=False,
                    has_images=False,
                    has_reasoning=False,
                    tool_count=None,
                ),
            )
        )
    )
    await _emit(
        sink.on_error(
            ErrorEvent(
                request_id="req-1",
                provider="openai",
                model="gpt-4o-mini",
                data=ProviderErrorData(
                    provider="openai",
                    model="gpt-4o-mini",
                    subkind="ServiceUnavailable",
                    message="provider down",
                ),
            )
        )
    )

    assert len(payloads) == 1
    span = _span_at(payloads[0])
    attrs = _attr_map(cast("list[dict[str, Any]]", span["attributes"]))
    assert span["name"] == "llm openai/gpt-4o-mini"
    assert span["status"]["code"] == 2
    assert attrs["error.message"]["stringValue"] == "provider down"


def _bare_recorder() -> ObservabilityRecorder:
    return create_observability_recorder(
        ObservabilityRecorderOptions(
            service_name="tokedex-python",
            otel_drains=[_RecordingDrain([])],
        )
    )


def test_sink_is_suppressed_only_by_an_explicit_trace_opt_out() -> None:
    # `x-tokedex-trace: false` records NOTHING —
    # the metadata span too.
    recorder = _bare_recorder()

    assert recorder.sink_for(ObservabilityContext(endpoint="direct", trace_enabled=False)) is None


def test_sink_still_records_metadata_for_an_sdk_caller_with_no_opinion() -> None:
    # SDK-LANE REGRESSION GUARD. A direct-SDK caller never sets `trace_enabled`, so it
    # stays `None` — metadata-only, exactly as before default-on. The tri-state widening
    # is what preserves this: gating on "not true" would have killed every SDK span.
    recorder = _bare_recorder()

    assert ObservabilityContext(endpoint="direct").trace_enabled is None
    assert recorder.sink_for(ObservabilityContext(endpoint="direct")) is not None
    assert (
        recorder.sink_for(ObservabilityContext(endpoint="direct", trace_enabled=True)) is not None
    )


def test_observer_attaches_only_for_an_explicit_trace_opt_in() -> None:
    recorder = _bare_recorder()

    assert recorder.observer_for(ObservabilityContext(endpoint="direct")) is None
    assert (
        recorder.observer_for(ObservabilityContext(endpoint="direct", trace_enabled=False)) is None
    )
    assert (
        recorder.observer_for(ObservabilityContext(endpoint="direct", trace_enabled=True))
        is not None
    )


def _route_prices(context: ObservabilityContextVector) -> tuple[ObservabilityRoutePrice, ...]:
    return tuple(
        ObservabilityRoutePrice(
            provider=route.provider,
            model=route.model,
            price=(
                ObservabilityPrice(
                    input=route.price.input,
                    output=route.price.output,
                    cached_input=route.price.cached_input,
                )
                if route.price is not None
                else None
            ),
        )
        for route in context.route_prices or ()
    )


def _assert_otlp_behavior(case: ObservabilityBehaviorCase, payload: OtelExportPayload) -> None:
    payload_text = json.dumps(payload, sort_keys=True)
    for substring in case.forbidden_payload_substrings:
        assert substring not in payload_text, f"{case.name}: forbidden payload substring"

    span = _span_at(payload)
    expected = case.expected
    assert span["name"] == expected.span_name, case.name
    assert cast("dict[str, Any]", span["status"])["code"] == expected.status_code, case.name

    attrs = _attr_map(cast("list[dict[str, Any]]", span["attributes"]))
    for key, value in expected.attributes.items():
        assert attrs.get(key) == _otel_value(value), f"{case.name}: span attribute {key}"
    for key in expected.absent_attributes:
        assert key not in attrs, f"{case.name}: span attribute {key} must be absent"

    resource_attrs = _attr_map(_resource_attributes_at(payload))
    for key, value in expected.resource_attributes.items():
        assert resource_attrs.get(key) == _otel_value(value), (
            f"{case.name}: resource attribute {key}"
        )


def _otel_value(value: OtelAnyValue) -> dict[str, Any]:
    return value.model_dump(by_alias=True, exclude_unset=True)


def _span_at(payload: OtelExportPayload) -> dict[str, Any]:
    resource_spans = cast("list[dict[str, Any]]", payload["resourceSpans"])
    assert len(resource_spans) == 1
    scope_spans = cast("list[dict[str, Any]]", resource_spans[0]["scopeSpans"])
    assert len(scope_spans) == 1
    spans = cast("list[dict[str, Any]]", scope_spans[0]["spans"])
    assert len(spans) == 1
    return spans[0]


def _resource_attributes_at(payload: OtelExportPayload) -> list[dict[str, Any]]:
    resource_spans = cast("list[dict[str, Any]]", payload["resourceSpans"])
    resource = cast("dict[str, Any]", resource_spans[0]["resource"])
    return cast("list[dict[str, Any]]", resource["attributes"])


def _attr_map(attributes: list[dict[str, Any]]) -> dict[str, Any]:
    return {cast("str", attribute["key"]): attribute["value"] for attribute in attributes}


async def _emit(maybe: Awaitable[None] | None) -> None:
    if maybe is not None:
        await maybe
