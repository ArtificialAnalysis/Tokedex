"""Lifecycle trace, capture, cost, and recorder-isolation behavior."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable
from dataclasses import dataclass, field
from typing import Any, cast

import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.core.errors import ProviderErrorData, RouterErrorData
from tokedex.core.ir import CanonicalResponseRequest, InputItem, ModelInvocationResult
from tokedex.core.observers import (
    CanonicalLifecycleEvent,
    CompletionEvent,
    ErrorEvent,
    PreSubmitEvent,
    RetryAttemptEvent,
)
from tokedex.core.sinks import (
    ErrorEvent as SinkErrorEvent,
)
from tokedex.core.sinks import (
    RequestStartEvent,
    RequestSummary,
    ResponseEvent,
    Sink,
)
from tokedex.core.types import ChatRequest, ChatResponse, ToolCall, Usage, UserMessage
from tokedex.telemetry import (
    ObservabilityContext,
    ObservabilityPrice,
    ObservabilityRecorder,
    ObservabilityRecorderOptions,
    ObservabilityRoutePrice,
    OtelAttributeValue,
    OtelCallError,
    OtelCallExport,
    OtelExportPayload,
    create_observability_recorder,
)


def _empty_attributes() -> dict[str, OtelAttributeValue]:
    return {}


@pytest.mark.parametrize("primitive_input", [False, True])
async def test_canonical_capture_exports_ordered_conversation_attributes(
    primitive_input: bool,
) -> None:
    context = ObservabilityContext(endpoint="responses", trace_enabled=True, capture_text=True)
    recorder, sink, payloads = _recorder(context)
    observe = recorder.observer_for(context)
    assert observe is not None
    call: InputItem = {
        "type": "function_call",
        "id": "function_fixture",
        "assistantMessageId": "assistant_call",
        "callId": "call_lookup",
        "callIdSource": "provider",
        "name": "lookup",
        "arguments": '{"key":"λ"}',
    }
    items: list[InputItem] = [
        {"type": "message", "role": "user", "content": "Start"},
        call,
        {"type": "function_call_output", "callId": "call_lookup", "output": "Found λ"},
        {"type": "message", "role": "user", "content": "Continue"},
    ]
    request = CanonicalResponseRequest(
        model="invented",
        input="Start" if primitive_input else items,
        instructions="Keep the order",
        provider_options={"other": {"fixture": {"apiKey": "never export credential"}}},
    )
    base: dict[str, Any] = {
        "provider_name": "fixture",
        "model": "invented",
        "attempt": 0,
        "request_id": "canonical-capture",
        "at": "2026-07-10T00:00:01Z",
    }
    observe(CanonicalLifecycleEvent(**base, stage="pre-submit", request=request))
    await _start(sink, request_id="canonical-capture", started_at="2026-07-10T00:00:00Z")
    output: list[dict[str, Any]] = [
        {
            "type": "message",
            "id": "message_before",
            "assistantMessageId": "assistant_before",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "Before", "annotations": []}],
        },
        {**call, "assistantMessageId": "assistant_next", "callId": "call_next"},
        {
            "type": "message",
            "id": "message_after",
            "assistantMessageId": "assistant_after",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "After", "annotations": []}],
        },
    ]
    result = ModelInvocationResult.model_validate(
        {
            "responses": [
                {
                    "id": "response_fixture",
                    "object": "response",
                    "provider": "fixture",
                    "model": "invented",
                    "createdAt": 0,
                    "status": "completed",
                    "output": output,
                }
            ],
            "coordinates": [{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
        }
    )
    observe(CanonicalLifecycleEvent(**base, stage="completion", result=result, duration_ms=1))
    await _finish(sink, request_id="canonical-capture")
    attrs = _attributes(_span(payloads[0]))
    expected_input: list[dict[str, Any]] = [
        {"role": "system", "content": "Keep the order"},
        {"role": "user", "content": "Start"},
    ]
    if not primitive_input:
        expected_input.extend(
            [
                {
                    "role": "assistant",
                    "toolCalls": [
                        {"id": "call_lookup", "name": "lookup", "arguments": '{"key":"λ"}'}
                    ],
                },
                {"role": "tool", "toolCallId": "call_lookup", "content": "Found λ"},
                {"role": "user", "content": "Continue"},
            ]
        )
    assert json.loads(attrs["gen_ai.input.messages"]) == expected_input
    assert json.loads(attrs["gen_ai.output.messages"]) == [
        {"role": "assistant", "content": output[0]["content"]},
        {
            "role": "assistant",
            "toolCalls": [{"id": "call_next", "name": "lookup", "arguments": '{"key":"λ"}'}],
        },
        {"role": "assistant", "content": output[2]["content"]},
    ]
    assert "never export credential" not in json.dumps(payloads)


@pytest.mark.parametrize("canonical", [False, True])
@pytest.mark.parametrize("capture_text", [False, True])
async def test_error_capture_gates_content_for_otlp_and_structured_drains(
    canonical: bool,
    capture_text: bool,
) -> None:
    @dataclass
    class StructuredDrain:
        calls: list[OtelCallExport] = field(
            default_factory=lambda: cast("list[OtelCallExport]", [])
        )

        def export_call(self, call: OtelCallExport) -> None:
            self.calls.append(call)

    payloads: list[OtelExportPayload] = []
    structured = StructuredDrain()
    recorder = create_observability_recorder(
        ObservabilityRecorderOptions(
            otel_drains=(_RecordingDrain(payloads), cast("Any", structured)),
            now=lambda: "2026-07-10T00:00:02Z",
        )
    )
    context = ObservabilityContext(
        endpoint="responses" if canonical else "direct",
        trace_enabled=True,
        capture_text=capture_text,
    )
    observe = recorder.observer_for(context)
    sink = recorder.sink_for(context)
    assert observe is not None and sink is not None
    await _start(sink, request_id="error-capture", started_at="2026-07-10T00:00:00Z")
    sentinel = "PRIVATE CONTENT SENTINEL"
    error = ProviderErrorData(
        provider="fixture",
        model="invented",
        subkind="RateLimit",
        status_code=429,
        provider_code=sentinel if canonical else "rate_limit",
        provider_type=sentinel if canonical else "bounded_type",
        retry_after_ms=100,
        message=f"{sentinel} [redacted]",
        raw={"prompt": sentinel, "authorization": "[redacted]"},
        upstream={"body": sentinel},
    )
    base: dict[str, Any] = {
        "provider_name": "fixture",
        "model": "invented",
        "attempt": 0,
        "request_id": "error-capture",
        "at": "2026-07-10T00:00:01Z",
    }
    if canonical:
        observe(CanonicalLifecycleEvent(**base, stage="retry-attempt", error=error, backoff_ms=1))
        observe(CanonicalLifecycleEvent(**base, stage="error", error=error, duration_ms=1))
    else:
        observe(RetryAttemptEvent(**base, error=error, backoff_ms=1))
        observe(ErrorEvent(**base, error=error, duration_ms=1))
    await _emit(
        sink.on_error(
            SinkErrorEvent(
                request_id="error-capture", provider="fixture", model="invented", data=error
            )
        )
    )
    exported = json.dumps(payloads) + repr(structured.calls)
    if capture_text:
        assert sentinel in exported and "[redacted]" in exported
    else:
        assert sentinel not in exported
        assert "raw" not in exported and "upstream" not in exported
        attrs = _attributes(_span(payloads[0]))
        assert "error.message" not in attrs
        assert attrs["error.type"] == ("Provider" if canonical else "rate_limit")
        assert _span(payloads[0])["status"]["code"] == 2
        terminal = structured.calls[0].terminal
        assert isinstance(terminal, OtelCallError)
        assert terminal.error == {
            "httpStatus": 429,
            "code": None if canonical else "rate_limit",
            "type": None if canonical else "bounded_type",
            "retryable": True,
        }


@pytest.mark.parametrize("lifecycle", [None, "chat", "canonical"])
async def test_capture_disabled_never_serializes_provider_error_payload_graphs(
    lifecycle: str | None,
) -> None:
    context = ObservabilityContext(endpoint="responses", trace_enabled=True, capture_text=False)
    recorder, sink, payloads = _recorder(context)
    observe = recorder.observer_for(context)
    assert observe is not None
    await _start(sink, request_id="cyclic-error", started_at="2026-07-10T00:00:00Z")
    raw: dict[str, Any] = {}
    raw["self"] = raw
    error = ProviderErrorData(
        provider="fixture",
        model="invented",
        subkind="ServerError",
        status_code=503,
        message="private error body",
        raw=raw,
        upstream={"body": raw},
    )
    base: dict[str, Any] = {
        "provider_name": "fixture",
        "model": "invented",
        "attempt": 0,
        "request_id": "cyclic-error",
        "at": "2026-07-10T00:00:01Z",
    }
    if lifecycle == "canonical":
        observe(CanonicalLifecycleEvent(**base, stage="error", error=error, duration_ms=1))
    elif lifecycle == "chat":
        observe(ErrorEvent(**base, error=error, duration_ms=1))
    await _emit(
        sink.on_error(
            SinkErrorEvent(
                request_id="cyclic-error",
                provider="fixture",
                model="invented",
                data=error,
            )
        )
    )
    assert len(payloads) == 1
    assert _attributes(_span(payloads[0]))["error.type"] == "ServerError"
    assert "private error body" not in json.dumps(payloads)


async def test_canonical_lifecycle_records_usage_without_exporting_content_by_default() -> None:
    context = ObservabilityContext(endpoint="responses", trace_enabled=True, capture_text=False)
    recorder, sink, payloads = _recorder(context)
    observe = recorder.observer_for(context)
    assert observe is not None
    await _start(sink, request_id="canonical", started_at="2026-07-10T00:00:00Z")
    base: dict[str, Any] = {
        "provider_name": "fixture",
        "model": "invented",
        "attempt": 0,
        "request_id": "canonical",
        "at": "2026-07-10T00:00:01Z",
    }
    observe(
        CanonicalLifecycleEvent(
            **base,
            stage="pre-submit",
            request=CanonicalResponseRequest(model="invented", input="private prompt sentinel"),
        )
    )
    result = ModelInvocationResult.model_validate(
        {
            "responses": [
                {
                    "id": "response_fixture",
                    "object": "response",
                    "provider": "fixture",
                    "model": "invented",
                    "createdAt": 0,
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "id": "message_fixture",
                            "assistantMessageId": "assistant_fixture",
                            "role": "assistant",
                            "content": [
                                {
                                    "type": "output_text",
                                    "text": "private answer sentinel",
                                    "annotations": [],
                                }
                            ],
                        }
                    ],
                    "usage": {"inputTokens": 2, "outputTokens": 3, "totalTokens": 5},
                }
            ],
            "coordinates": [{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
        }
    )
    observe(CanonicalLifecycleEvent(**base, stage="completion", result=result, duration_ms=1))
    await _finish(
        sink, request_id="canonical", usage=Usage(input_tokens=2, output_tokens=3, total_tokens=5)
    )
    serialized = json.dumps(payloads)
    assert (
        "private prompt sentinel" not in serialized and "private answer sentinel" not in serialized
    )
    completion = next(
        event for event in _span(payloads[0])["events"] if event["name"] == "tokedex.completion"
    )
    data = json.loads(_attributes(completion)["tokedex.event.data_json"])
    assert data["responses"][0]["usage"]["totalTokens"] == 5
    assert data["responses"][0]["textChars"] == len("private answer sentinel")


@dataclass
class _RecordingDrain:
    payloads: list[OtelExportPayload]
    resource_attributes: dict[str, OtelAttributeValue] = field(default_factory=_empty_attributes)

    def export(self, payload: OtelExportPayload) -> None:
        self.payloads.append(payload)


def _recorder(
    context: ObservabilityContext,
) -> tuple[ObservabilityRecorder, Sink, list[OtelExportPayload]]:
    payloads: list[OtelExportPayload] = []
    recorder = create_observability_recorder(
        ObservabilityRecorderOptions(
            otel_drains=(_RecordingDrain(payloads),),
            now=lambda: "2026-07-10T00:00:02Z",
        )
    )
    sink = recorder.sink_for(context)
    # Never None for these contexts: only an EXPLICIT `trace_enabled=False` opts out.
    assert sink is not None
    return recorder, sink, payloads


def _request(prompt: str = "captured prompt") -> ChatRequest:
    return ChatRequest(model="up-model", messages=[UserMessage(content=prompt)])


def _response(
    text: str = "captured answer",
    *,
    provider_metadata: dict[str, dict[str, Any]] | None = None,
    logprobs: dict[str, Any] | None = None,
) -> ChatResponse:
    return ChatResponse(
        id="response-1",
        provider="openai",
        model="up-model",
        text=text,
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(
            input_tokens=100,
            output_tokens=50,
            total_tokens=150,
            cached_input_tokens=20,
            cache_creation_input_tokens=10,
        ),
        provider_metadata=provider_metadata,
        logprobs=logprobs,
    )


def _summary() -> RequestSummary:
    return RequestSummary(
        message_count=1,
        has_tools=False,
        has_images=False,
        has_reasoning=False,
    )


async def _start(sink: Sink, *, request_id: str, started_at: str) -> None:
    await _emit(
        sink.on_request_start(
            RequestStartEvent(
                request_id=request_id,
                provider="openai",
                model="up-model",
                started_at=started_at,
                request_summary=_summary(),
            )
        )
    )


async def _finish(sink: Sink, *, request_id: str, usage: Usage | None = None) -> None:
    await _emit(
        sink.on_response(
            ResponseEvent(
                request_id=request_id,
                provider="openai",
                model="up-model",
                duration_ms=1_000,
                usage=usage or _response().usage,
                finish_reason="stop",
            )
        )
    )


async def test_observer_before_start_exports_trace_events_captured_messages_and_cost() -> None:
    context = ObservabilityContext(
        endpoint="chat_completions",
        agent_name="fast",
        trajectory_id="trajectory",
        trace_enabled=True,
        capture_text=True,
        route_prices=(
            ObservabilityRoutePrice(
                provider="openai",
                model="up-model",
                price=ObservabilityPrice(input=0.15, output=0.6, cached_input=0.075),
            ),
        ),
    )
    recorder, sink, payloads = _recorder(context)
    observer = recorder.observer_for(context)
    assert observer is not None

    observer(
        PreSubmitEvent(
            provider_name="openai",
            model="up-model",
            attempt=0,
            request_id="request-1",
            at="2026-07-10T00:00:00.100Z",
            request=_request(),
        )
    )
    await _start(sink, request_id="request-1", started_at="2026-07-10T00:00:00Z")
    response = _response()
    observer(
        CompletionEvent(
            provider_name="openai",
            model="up-model",
            attempt=0,
            request_id="request-1",
            at="2026-07-10T00:00:01Z",
            response=response,
            duration_ms=1_000,
        )
    )
    await _finish(sink, request_id="request-1", usage=response.usage)

    assert recorder.active_count == 0
    assert len(payloads) == 1
    span = _span(payloads[0])
    assert [event["name"] for event in span["events"]] == [
        "tokedex.pre-submit",
        "tokedex.completion",
    ]
    attrs = _attributes(span)
    assert json.loads(attrs["gen_ai.input.messages"])[0]["content"] == "captured prompt"
    assert json.loads(attrs["gen_ai.output.messages"])[0]["content"] == "captured answer"
    assert attrs["tokedex.cost.usd"] == pytest.approx(0.0000435)
    assert attrs["tokedex.capture_text"] is True


async def test_capture_disabled_keeps_prompt_and_response_text_out_of_entire_payload() -> None:
    context = ObservabilityContext(
        endpoint="direct",
        trace_enabled=True,
        capture_text=False,
    )
    recorder, sink, payloads = _recorder(context)
    observer = recorder.observer_for(context)
    assert observer is not None
    observer(
        PreSubmitEvent(
            provider_name="openai",
            model="up-model",
            attempt=0,
            request_id="private-request",
            at="2026-07-10T00:00:00.100Z",
            request=_request("never export this prompt"),
        )
    )
    await _start(
        sink,
        request_id="private-request",
        started_at="2026-07-10T00:00:00Z",
    )
    response = _response("never export this answer")
    observer(
        CompletionEvent(
            provider_name="openai",
            model="up-model",
            attempt=0,
            request_id="private-request",
            at="2026-07-10T00:00:01Z",
            response=response,
            duration_ms=1_000,
        )
    )
    await _finish(sink, request_id="private-request", usage=response.usage)

    payload_text = json.dumps(payloads[0])
    assert "never export this prompt" not in payload_text
    assert "never export this answer" not in payload_text
    attrs = _attributes(_span(payloads[0]))
    assert "gen_ai.input.messages" not in attrs
    assert "gen_ai.output.messages" not in attrs
    assert attrs["tokedex.capture_text"] is False


async def test_capture_disabled_records_tool_call_names_but_never_arguments() -> None:
    # Emitted tool-call NAMES are identifiers — they ride the capture-off completion
    # summary (like the count). Tool ARGUMENTS are content and must never appear in
    # the non-capture payload. Sentinel: the arg string is absent, the name present.
    arg_sentinel = "TOOL_ARG_SENTINEL_TOKEN"
    context = ObservabilityContext(
        endpoint="direct",
        trace_enabled=True,
        capture_text=False,
    )
    recorder, sink, payloads = _recorder(context)
    observer = recorder.observer_for(context)
    assert observer is not None
    observer(
        PreSubmitEvent(
            provider_name="openai",
            model="up-model",
            attempt=0,
            request_id="tool-request",
            at="2026-07-10T00:00:00.100Z",
            request=_request(),
        )
    )
    await _start(sink, request_id="tool-request", started_at="2026-07-10T00:00:00Z")
    response = ChatResponse(
        id="response-1",
        provider="openai",
        model="up-model",
        text="",
        tool_calls=[
            ToolCall(id="call_1", name="get_weather", arguments={"city": arg_sentinel}),
            ToolCall(id="call_2", name="get_weather", arguments={"city": f"{arg_sentinel}_2"}),
        ],
        finish_reason="tool_calls",
        usage=Usage(input_tokens=10, output_tokens=5, total_tokens=15),
    )
    observer(
        CompletionEvent(
            provider_name="openai",
            model="up-model",
            attempt=0,
            request_id="tool-request",
            at="2026-07-10T00:00:01Z",
            response=response,
            duration_ms=1_000,
        )
    )
    await _finish(sink, request_id="tool-request", usage=response.usage)

    # The ARGUMENT (content) is nowhere in the capture-off payload.
    assert arg_sentinel not in json.dumps(payloads[0]), "tool arguments must not leak capture-off"
    # The NAMES ride the completion summary data_json, order + repeats preserved.
    completion = next(
        event for event in _span(payloads[0])["events"] if event["name"] == "tokedex.completion"
    )
    data = json.loads(_attributes(completion)["tokedex.event.data_json"])
    assert data["toolCallNames"] == ["get_weather", "get_weather"]
    assert data["toolCallCount"] == 2
    assert "response" not in data  # the capture-gated content branch is absent


async def test_capture_disabled_keeps_response_logprobs_out_of_entire_payload() -> None:
    # Sentinel: response logprobs is response CONTENT, so it must ride only the
    # capture-gated path — never the non-capture allowlist summary. A recognizable
    # token inside the logprobs object must NOT appear anywhere in the exported
    # OTLP payload when capture_text is False.
    sentinel = "LOGPROBS_SENTINEL_TOKEN"
    context = ObservabilityContext(
        endpoint="direct",
        trace_enabled=True,
        capture_text=False,
    )
    recorder, sink, payloads = _recorder(context)
    observer = recorder.observer_for(context)
    assert observer is not None
    observer(
        PreSubmitEvent(
            provider_name="openai",
            model="up-model",
            attempt=0,
            request_id="lp-request",
            at="2026-07-10T00:00:00.100Z",
            request=_request(),
        )
    )
    await _start(sink, request_id="lp-request", started_at="2026-07-10T00:00:00Z")
    response = _response(
        logprobs={
            "content": [{"token": sentinel, "logprob": -0.1, "bytes": [1], "top_logprobs": []}],
            "refusal": None,
        }
    )
    observer(
        CompletionEvent(
            provider_name="openai",
            model="up-model",
            attempt=0,
            request_id="lp-request",
            at="2026-07-10T00:00:01Z",
            response=response,
            duration_ms=1_000,
        )
    )
    await _finish(sink, request_id="lp-request", usage=response.usage)

    assert len(payloads) == 1
    assert sentinel not in json.dumps(payloads[0]), (
        "logprobs content must not leak into the non-capture OTLP payload"
    )


@pytest.mark.parametrize(
    ("namespace", "expected_cost"),
    [
        ("chat_extensions", 0.00123),
        ("openai-compatible", 0.015),
    ],
)
async def test_reported_cost_requires_extension_metadata(
    namespace: str, expected_cost: float
) -> None:
    context = ObservabilityContext(
        endpoint="responses",
        trace_enabled=True,
        route_prices=(
            ObservabilityRoutePrice(
                provider="openai",
                model="up-model",
                price=ObservabilityPrice(input=100, output=100),
            ),
        ),
    )
    recorder, sink, payloads = _recorder(context)
    observer = recorder.observer_for(context)
    assert observer is not None
    await _start(sink, request_id="cost-request", started_at="2026-07-10T00:00:00Z")
    response = _response(provider_metadata={namespace: {"cost": 0.00123}})
    observer(
        CompletionEvent(
            provider_name="openai",
            model="up-model",
            attempt=0,
            request_id="cost-request",
            at="2026-07-10T00:00:01Z",
            response=response,
            duration_ms=1_000,
        )
    )
    await _finish(sink, request_id="cost-request", usage=response.usage)

    assert _attributes(_span(payloads[0]))["tokedex.cost.usd"] == pytest.approx(expected_cost)


async def test_retry_attempts_share_trace_but_use_distinct_span_ids() -> None:
    recorder, sink, payloads = _recorder(
        ObservabilityContext(endpoint="chat_completions", trajectory_id="retry-trajectory")
    )
    await _start(sink, request_id="retry-request", started_at="2026-07-10T00:00:00Z")
    await _emit(
        sink.on_error(
            SinkErrorEvent(
                request_id="retry-request",
                provider="openai",
                model="up-model",
                data=ProviderErrorData(
                    provider="openai",
                    model="up-model",
                    subkind="ServiceUnavailable",
                    message="retry",
                ),
            )
        )
    )
    await _start(sink, request_id="retry-request", started_at="2026-07-10T00:00:01Z")
    await _finish(sink, request_id="retry-request")

    first, second = (_span(payload) for payload in payloads)
    assert first["traceId"] == second["traceId"]
    assert first["spanId"] != second["spanId"]
    assert recorder.active_count == 0


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        ({"message": "mapped message"}, "mapped message"),
        ({"kind": "MappedKind"}, "MappedKind"),
        ("string error", "string error"),
    ],
)
async def test_mapping_and_string_errors_are_readable(error: object, expected: str) -> None:
    _recorder_handle, sink, payloads = _recorder(
        ObservabilityContext(endpoint="direct", capture_text=True)
    )
    await _start(sink, request_id="error-request", started_at="2026-07-10T00:00:00Z")
    await _emit(
        sink.on_error(
            SinkErrorEvent(
                request_id="error-request",
                provider="openai",
                model="up-model",
                data=cast("RouterErrorData", error),
            )
        )
    )

    span = _span(payloads[0])
    assert span["status"]["message"] == expected
    assert _attributes(span)["error.message"] == expected


async def test_drains_export_concurrently_and_one_failure_does_not_block_another(
    caplog: pytest.LogCaptureFixture,
) -> None:
    started = 0
    both_started = asyncio.Event()
    payloads: list[OtelExportPayload] = []

    @dataclass
    class BarrierDrain:
        name: str
        fail: bool = False
        resource_attributes: dict[str, OtelAttributeValue] = field(
            default_factory=_empty_attributes
        )

        async def export(self, payload: OtelExportPayload) -> None:
            nonlocal started
            started += 1
            if started == 2:
                both_started.set()
            await asyncio.wait_for(both_started.wait(), timeout=HANG_LIMIT_SECONDS)
            if self.fail:
                raise RuntimeError("drain failed")
            payloads.append(payload)

    recorder = create_observability_recorder(
        ObservabilityRecorderOptions(
            otel_drains=(BarrierDrain("broken", fail=True), BarrierDrain("healthy")),
        )
    )
    sink = recorder.sink_for(ObservabilityContext(endpoint="direct"))
    assert sink is not None
    await _start(sink, request_id="drain-request", started_at="2026-07-10T00:00:00Z")
    with caplog.at_level(logging.WARNING, logger="tokedex"):
        await _finish(sink, request_id="drain-request")

    assert len(payloads) == 1
    assert 'OTLP drain "broken" export failed' in caplog.text


def _span(payload: OtelExportPayload) -> dict[str, Any]:
    resource_spans = cast("list[dict[str, Any]]", payload["resourceSpans"])
    scope_spans = cast("list[dict[str, Any]]", resource_spans[0]["scopeSpans"])
    spans = cast("list[dict[str, Any]]", scope_spans[0]["spans"])
    return spans[0]


def _attributes(span: dict[str, Any]) -> dict[str, Any]:
    attributes = cast("list[dict[str, Any]]", span["attributes"])
    return {
        cast("str", attribute["key"]): _attribute_value(cast("dict[str, Any]", attribute["value"]))
        for attribute in attributes
    }


def _attribute_value(value: dict[str, Any]) -> Any:
    if "stringValue" in value:
        return value["stringValue"]
    if "boolValue" in value:
        return value["boolValue"]
    if "intValue" in value:
        return int(value["intValue"])
    if "doubleValue" in value:
        return value["doubleValue"]
    array = cast("dict[str, Any]", value["arrayValue"])
    return [_attribute_value(item) for item in cast("list[dict[str, Any]]", array["values"])]


async def _emit(value: Awaitable[None] | None) -> None:
    if value is not None:
        await value
