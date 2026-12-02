from __future__ import annotations

from tokedex.telemetry import (
    create_otel_broadcast_headers,
    create_otel_trace_metadata,
)


def test_otel_broadcast_omits_collector_authorization() -> None:
    headers = create_otel_broadcast_headers(
        header_prefix="X-Other",
        api_key="synthetic-provider-key",
        collector_endpoint="https://collector.example/v1/traces",
        referer="https://gateway.example",
        title="AA Router",
    )

    assert headers["X-Other-Provider"] == "opentelemetry"
    assert "X-Other-Authorization" not in headers

    included_empty = create_otel_broadcast_headers(
        header_prefix="X-Synthetic",
        api_key="synthetic-provider-key",
        collector_endpoint="https://collector.example/v1/traces",
        referer="https://gateway.example",
        title="AA Router",
        collector_authorization="",
    )
    assert included_empty["X-Synthetic-Authorization"] == ""


def test_otel_trace_metadata() -> None:
    assert create_otel_trace_metadata(
        trace_id="trace-1",
        generation_name="gateway-call",
    ) == {
        "metadata": {
            "trace_id": "trace-1",
            "generation_name": "gateway-call",
        }
    }
    assert create_otel_trace_metadata(trace_id="trace-1") == {"metadata": {"trace_id": "trace-1"}}
    assert create_otel_trace_metadata(trace_id="") == {"metadata": {"trace_id": ""}}
    assert create_otel_trace_metadata() == {}
