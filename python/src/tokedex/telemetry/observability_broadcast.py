"""Helpers for configuring upstream trace broadcasts to an OTLP collector."""

from __future__ import annotations

__all__ = [
    "create_otel_broadcast_headers",
    "create_otel_trace_metadata",
]


def create_otel_broadcast_headers(
    *,
    header_prefix: str,
    api_key: str,
    collector_endpoint: str,
    referer: str,
    title: str,
    collector_authorization: str | None = None,
) -> dict[str, str]:
    """Build opt-in OTLP broadcast headers using the upstream's header prefix."""
    headers = {
        "HTTP-Referer": referer,
        "Authorization": f"Bearer {api_key}",
        "X-Title": title,
        f"{header_prefix}-Provider": "opentelemetry",
        f"{header_prefix}-Endpoint": collector_endpoint,
    }
    if collector_authorization is not None:
        headers[f"{header_prefix}-Authorization"] = collector_authorization
    return headers


def create_otel_trace_metadata(
    *,
    trace_id: str | None = None,
    generation_name: str | None = None,
) -> dict[str, dict[str, str]]:
    """Build trace metadata for an upstream request."""
    metadata = {
        key: value
        for key, value in {
            "trace_id": trace_id,
            "generation_name": generation_name,
        }.items()
        if value is not None
    }
    return {"metadata": metadata} if metadata else {}
