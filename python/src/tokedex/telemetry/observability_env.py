"""Environment-selected raw OTLP drains and managed OpenTelemetry SDK mode."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal
from urllib.parse import unquote

import httpx2

from tokedex.telemetry.observability import (
    ObservabilityRecorder,
    ObservabilityRecorderOptions,
    OtelDrain,
    create_observability_recorder,
)
from tokedex.telemetry.observability_http import create_otel_http_drain
from tokedex.telemetry.observability_sdk import (
    OpenTelemetryTraceIdSource,
    create_managed_open_telemetry_recorder,
)
from tokedex.telemetry.observability_vendors import vendor_otel_drains_from_env

__all__ = [
    "CONSOLE_OTLP_INGEST_TOKEN_HEADER",
    "ConsoleOtelEnvConfig",
    "GatewayOtelSdkEnvConfig",
    "GenericOtelEnvConfig",
    "console_otel_config_from_env",
    "create_gateway_observability_from_env",
    "create_observability_recorder_from_env",
    "gateway_otel_sdk_config_from_env",
    "normalize_console_otlp_trace_endpoint",
    "normalize_otlp_trace_endpoint",
    "otel_config_from_env",
    "parse_otel_headers",
    "sdk_mode_enabled",
]

CONSOLE_OTLP_INGEST_TOKEN_HEADER = "x-tokedex-console-otlp-ingest-token"


@dataclass(frozen=True)
class ConsoleOtelEnvConfig:
    name: Literal["tokedex-console"]
    url: str
    headers: dict[str, str]


@dataclass(frozen=True)
class GenericOtelEnvConfig:
    name: Literal["otlp-http"]
    url: str
    headers: dict[str, str]


@dataclass(frozen=True)
class GatewayOtelSdkEnvConfig:
    service_name: str
    otlp_url: str | None
    otlp_headers: dict[str, str] | None
    trace_id_source: OpenTelemetryTraceIdSource


def console_otel_config_from_env(env: Mapping[str, str | None]) -> ConsoleOtelEnvConfig | None:
    console_url = (
        env.get("TOKEDEX_CONSOLE_OTLP_ENDPOINT")
        if env.get("TOKEDEX_CONSOLE_OTLP_ENDPOINT") is not None
        else env.get("TOKEDEX_CONSOLE_URL")
    )
    if console_url is None or console_url == "":
        return None

    token = env.get("TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN")
    trimmed_token = token.strip() if token is not None else ""
    headers = {CONSOLE_OTLP_INGEST_TOKEN_HEADER: trimmed_token} if trimmed_token != "" else {}
    return ConsoleOtelEnvConfig(
        name="tokedex-console",
        url=normalize_console_otlp_trace_endpoint(console_url),
        headers=headers,
    )


def normalize_console_otlp_trace_endpoint(endpoint: str) -> str:
    trimmed = endpoint.rstrip("/")
    if trimmed.endswith("/api/otel/v1/traces"):
        return f"{trimmed[: -len('/api/otel/v1/traces')]}/v1/traces"
    if trimmed.endswith("/v1/traces"):
        return trimmed
    if trimmed.endswith("/api/otel"):
        return f"{trimmed[: -len('/api/otel')]}/v1/traces"
    if trimmed.endswith("/otel"):
        return f"{trimmed}/v1/traces"
    return f"{trimmed}/v1/traces"


def otel_config_from_env(env: Mapping[str, str | None]) -> GenericOtelEnvConfig | None:
    endpoint = _first_defined(
        env,
        (
            "TOKEDEX_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "TOKEDEX_OTEL_EXPORTER_OTLP_ENDPOINT",
            "OTEL_EXPORTER_OTLP_ENDPOINT",
        ),
    )
    if endpoint is None or endpoint == "":
        return None
    headers = _first_defined(
        env,
        (
            "TOKEDEX_OTEL_EXPORTER_OTLP_HEADERS",
            "OTEL_EXPORTER_OTLP_HEADERS",
        ),
    )
    return GenericOtelEnvConfig(
        name="otlp-http",
        url=normalize_otlp_trace_endpoint(endpoint),
        headers=parse_otel_headers(headers),
    )


def normalize_otlp_trace_endpoint(endpoint: str) -> str:
    trimmed = endpoint.rstrip("/")
    if trimmed.endswith("/v1/traces"):
        return trimmed
    if trimmed.endswith("/v1"):
        return f"{trimmed}/traces"
    if trimmed.endswith("/otel"):
        return f"{trimmed}/v1/traces"
    return f"{trimmed}/v1/traces"


def parse_otel_headers(value: str | None) -> dict[str, str]:
    if value is None or value.strip() == "":
        return {}
    headers: dict[str, str] = {}
    for raw_pair in value.split(","):
        pair = raw_pair.strip()
        if pair == "":
            continue
        key, separator, header_value = pair.partition("=")
        if separator == "":
            continue
        decoded_key = unquote(key.strip())
        decoded_value = unquote(header_value.strip())
        if decoded_key != "" and decoded_value != "":
            headers[decoded_key] = decoded_value
    return headers


def create_observability_recorder_from_env(
    env: Mapping[str, str | None],
    *,
    http_client: httpx2.AsyncClient | None = None,
    extra_drains: Sequence[OtelDrain] = (),
) -> ObservabilityRecorder | None:
    """Create the dependency-light raw HTTP recorder configured by ``env``.

    ``extra_drains`` are composed ALONGSIDE the env-configured OTLP drains (e.g.
    the embedded observability store's in-process drain); they make the recorder
    non-empty even when no env OTLP drain is configured."""
    return _create_plain_observability_recorder_from_env(
        env, http_client=http_client, extra_drains=extra_drains
    )


def create_gateway_observability_from_env(
    env: Mapping[str, str | None],
    *,
    http_client: httpx2.AsyncClient | None = None,
    extra_drains: Sequence[OtelDrain] = (),
) -> ObservabilityRecorder | None:
    """Select raw HTTP or managed SDK mode for a gateway runtime. ``extra_drains``
    are wired only in the default (plain HTTP-drain) mode; SDK mode uses the OTel
    BatchSpanProcessor path, which the embedded store does not plug into."""
    if sdk_mode_enabled(env):
        config = gateway_otel_sdk_config_from_env(env)
        return create_managed_open_telemetry_recorder(
            service_name=config.service_name,
            otlp_url=config.otlp_url,
            otlp_headers=config.otlp_headers,
            trace_id_source=config.trace_id_source,
        )
    return create_observability_recorder_from_env(
        env, http_client=http_client, extra_drains=extra_drains
    )


def sdk_mode_enabled(env: Mapping[str, str | None]) -> bool:
    mode = env.get("TOKEDEX_OTEL_MODE")
    return (mode is not None and mode.strip().lower() == "sdk") or env.get(
        "TOKEDEX_OTEL_SDK"
    ) == "1"


def gateway_otel_sdk_config_from_env(
    env: Mapping[str, str | None],
) -> GatewayOtelSdkEnvConfig:
    configured_endpoint = _first_defined(
        env,
        (
            "TOKEDEX_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "TOKEDEX_OTEL_EXPORTER_OTLP_ENDPOINT",
            "OTEL_EXPORTER_OTLP_ENDPOINT",
        ),
    )
    console = console_otel_config_from_env(env)
    selected_endpoint = (
        configured_endpoint
        if configured_endpoint is not None
        else (console.url if console is not None else None)
    )
    configured_headers = _first_defined(
        env,
        (
            "TOKEDEX_OTEL_EXPORTER_OTLP_HEADERS",
            "OTEL_EXPORTER_OTLP_HEADERS",
        ),
    )
    headers = parse_otel_headers(configured_headers)
    if configured_endpoint is None and console is not None:
        headers.update(console.headers)
    service_name = env.get("TOKEDEX_OTEL_SERVICE_NAME")
    return GatewayOtelSdkEnvConfig(
        service_name=service_name if service_name is not None else "tokedex-python",
        otlp_url=(
            normalize_otlp_trace_endpoint(selected_endpoint)
            if selected_endpoint is not None and selected_endpoint != ""
            else None
        ),
        otlp_headers=headers or None,
        trace_id_source=(
            "otel-context"
            if env.get("TOKEDEX_OTEL_TRACE_ID_SOURCE") == "otel-context"
            else "tokedex"
        ),
    )


def _create_plain_observability_recorder_from_env(
    env: Mapping[str, str | None],
    *,
    http_client: httpx2.AsyncClient | None,
    extra_drains: Sequence[OtelDrain] = (),
) -> ObservabilityRecorder | None:
    drains: list[OtelDrain] = []
    console = console_otel_config_from_env(env)
    if console is not None:
        drains.append(
            create_otel_http_drain(
                name=console.name,
                url=console.url,
                headers=console.headers,
                http_client=http_client,
            )
        )
    generic = otel_config_from_env(env)
    if generic is not None:
        drains.append(
            create_otel_http_drain(
                name=generic.name,
                url=generic.url,
                headers=generic.headers,
                http_client=http_client,
            )
        )
    drains.extend(vendor_otel_drains_from_env(env, http_client=http_client))
    drains.extend(extra_drains)
    if not drains:
        return None
    configured_service_name = env.get("TOKEDEX_OTEL_SERVICE_NAME")
    service_name = (
        configured_service_name if configured_service_name is not None else "tokedex-python"
    )
    return create_observability_recorder(
        ObservabilityRecorderOptions(
            service_name=service_name,
            otel_drains=tuple(drains),
        )
    )


def _first_defined(
    env: Mapping[str, str | None],
    names: tuple[str, ...],
) -> str | None:
    for name in names:
        value = env.get(name)
        if value is not None:
            return value
    return None
