"""Console and generic OTLP environment configuration."""

from __future__ import annotations

import json
from collections.abc import Awaitable
from typing import Any, cast

import httpx2
import pytest

import tokedex.telemetry.observability_http as observability_http
from tokedex.conformance import load_observability_console_otlp
from tokedex.core.sinks import RequestStartEvent, RequestSummary, ResponseEvent, Sink
from tokedex.core.types import Usage
from tokedex.telemetry import (
    CONSOLE_OTLP_INGEST_TOKEN_HEADER,
    MAX_OTLP_ERROR_DETAIL_CHARS,
    ObservabilityContext,
    OtelExportPayload,
    OtelHttpExportError,
    console_otel_config_from_env,
    create_observability_recorder_from_env,
    create_otel_http_drain,
    normalize_otlp_trace_endpoint,
    otel_config_from_env,
    parse_otel_headers,
)


def test_console_otel_env_matches_conformance_vector() -> None:
    vectors = load_observability_console_otlp()
    for case in vectors.cases:
        actual = console_otel_config_from_env(case.env)
        if case.expected is None:
            assert actual is None, case.name
            continue
        assert actual is not None, case.name
        assert actual.name == case.expected.name
        assert actual.url == case.expected.url
        assert actual.headers == case.expected.headers


@pytest.mark.parametrize(
    ("env", "expected"),
    [
        (
            {
                "TOKEDEX_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "https://aa/v1/traces",
                "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "https://otel/traces",
                "TOKEDEX_OTEL_EXPORTER_OTLP_ENDPOINT": "https://aa/base",
                "OTEL_EXPORTER_OTLP_ENDPOINT": "https://otel/base",
            },
            "https://aa/v1/traces",
        ),
        (
            {
                "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "https://otel/v1/traces",
                "TOKEDEX_OTEL_EXPORTER_OTLP_ENDPOINT": "https://aa/base",
                "OTEL_EXPORTER_OTLP_ENDPOINT": "https://otel/base",
            },
            "https://otel/v1/traces",
        ),
        (
            {
                "TOKEDEX_OTEL_EXPORTER_OTLP_ENDPOINT": "https://aa/v1",
                "OTEL_EXPORTER_OTLP_ENDPOINT": "https://otel/base",
            },
            "https://aa/v1/traces",
        ),
        ({"OTEL_EXPORTER_OTLP_ENDPOINT": "https://otel/otel"}, "https://otel/otel/v1/traces"),
    ],
)
def test_generic_endpoint_precedence(env: dict[str, str], expected: str) -> None:
    config = otel_config_from_env(env)
    assert config is not None
    assert config.url == expected


def test_generic_endpoint_normalization_and_percent_decoded_headers() -> None:
    assert normalize_otlp_trace_endpoint("https://collector/v1/") == "https://collector/v1/traces"
    assert parse_otel_headers(
        "authorization=Bearer%20abc,x%2Dproject=hello%2Cworld,broken,empty="
    ) == {
        "authorization": "Bearer abc",
        "x-project": "hello,world",
    }


@pytest.mark.parametrize(
    ("service_env", "expected_service_name"),
    [
        ({}, "tokedex-python"),
        ({"TOKEDEX_OTEL_SERVICE_NAME": "gateway-service"}, "gateway-service"),
    ],
)
async def test_env_recorder_posts_console_and_generic_without_header_leakage(
    service_env: dict[str, str],
    expected_service_name: str,
) -> None:
    requests: list[httpx2.Request] = []

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        return httpx2.Response(200, json={})

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(dispatch))
    try:
        recorder = create_observability_recorder_from_env(
            {
                "TOKEDEX_CONSOLE_URL": "https://console.test",
                "TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN": " console-secret ",
                "OTEL_EXPORTER_OTLP_ENDPOINT": "https://generic.test",
                "OTEL_EXPORTER_OTLP_HEADERS": "authorization=Bearer%20generic,x-team=router",
                **service_env,
            },
            http_client=client,
        )
        assert recorder is not None
        sink = recorder.sink_for(_context())
        assert sink is not None
        await _complete_one_call(sink)

        requests_by_host = {request.url.host: request for request in requests}
        assert set(requests_by_host) == {"console.test", "generic.test"}
        console = requests_by_host["console.test"]
        generic = requests_by_host["generic.test"]
        assert console.headers[CONSOLE_OTLP_INGEST_TOKEN_HEADER] == "console-secret"
        assert CONSOLE_OTLP_INGEST_TOKEN_HEADER not in generic.headers
        assert "authorization" not in console.headers
        assert generic.headers["authorization"] == "Bearer generic"
        assert generic.headers["x-team"] == "router"
        assert console.headers["content-type"] == "application/json"
        assert generic.headers["content-type"] == "application/json"
        for request in requests:
            assert (
                _resource_attributes(json.loads(request.content))["service.name"]
                == expected_service_name
            )

        await recorder.flush()
        await recorder.aclose()
        await recorder.aclose()
        assert recorder.closed
        assert not client.is_closed
    finally:
        await client.aclose()


async def test_plain_env_recorder_includes_selected_vendor_drains() -> None:
    requests: list[httpx2.Request] = []

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        return httpx2.Response(200, json={})

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(dispatch))
    try:
        recorder = create_observability_recorder_from_env(
            {
                "TOKEDEX_OTEL_MODE": "sdk",
                "TOKEDEX_OTEL_DRAINS": "datadog",
                "DD_API_KEY": "datadog-secret",
                "DD_SITE": "datadoghq.eu",
            },
            http_client=client,
        )
        assert recorder is not None

        sink = recorder.sink_for(_context())
        assert sink is not None
        await _complete_one_call(sink)

        assert [str(request.url) for request in requests] == ["https://otlp.datadoghq.eu/v1/traces"]
        assert requests[0].headers["dd-api-key"] == "datadog-secret"
        assert b"datadog-secret" not in requests[0].content
        await recorder.aclose()
        assert not client.is_closed
    finally:
        await client.aclose()


async def test_http_drain_bounds_non_2xx_detail_and_never_echoes_request_headers() -> None:
    client = httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _request: httpx2.Response(503, text="x" * 2_000))
    )
    try:
        drain = create_otel_http_drain(
            url="https://collector.test/v1/traces",
            headers={"authorization": "Bearer must-not-leak"},
            http_client=client,
        )
        with pytest.raises(OtelHttpExportError) as captured:
            await drain.export({"resourceSpans": []})

        message = str(captured.value)
        assert "status 503" in message
        assert "must-not-leak" not in message
        assert message.endswith("…")
        assert len(message.rsplit(": ", 1)[1]) == MAX_OTLP_ERROR_DETAIL_CHARS + 1
        await drain.aclose()
        await drain.aclose()
        assert not client.is_closed
    finally:
        await client.aclose()


async def test_env_recorder_closes_runtime_owned_client_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = httpx2.AsyncClient()
    monkeypatch.setattr(observability_http.httpx2, "AsyncClient", lambda: client)
    recorder = create_observability_recorder_from_env(
        {"OTEL_EXPORTER_OTLP_ENDPOINT": "https://collector.test"}
    )
    assert recorder is not None

    await recorder.aclose()
    await recorder.aclose()

    assert recorder.closed
    assert client.is_closed


def test_env_recorder_is_absent_without_any_endpoint() -> None:
    assert create_observability_recorder_from_env({}) is None


def _context() -> ObservabilityContext:
    return ObservabilityContext(endpoint="direct")


async def _complete_one_call(sink: Sink) -> None:
    await _emit(
        sink.on_request_start(
            RequestStartEvent(
                request_id="request-1",
                provider="openai",
                model="model",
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
                request_id="request-1",
                provider="openai",
                model="model",
                duration_ms=1,
                usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
                finish_reason="stop",
            )
        )
    )


def _resource_attributes(payload: OtelExportPayload) -> dict[str, object]:
    resource_spans = cast("list[dict[str, Any]]", payload["resourceSpans"])
    resource = cast("dict[str, Any]", resource_spans[0]["resource"])
    attributes = cast("list[dict[str, Any]]", resource["attributes"])
    return {
        cast("str", item["key"]): _attribute_value(cast("dict[str, Any]", item["value"]))
        for item in attributes
    }


def _attribute_value(value: dict[str, Any]) -> object:
    for key in ("stringValue", "boolValue", "intValue", "doubleValue"):
        if key in value:
            return value[key]
    return value


async def _emit(value: Awaitable[None] | None) -> None:
    if value is not None:
        await value
