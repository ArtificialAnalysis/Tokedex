"""Telemetry config — a plain frozen value (port of ``config.ts``).

Mirrors the way ``create_router`` returns plain config. ``telemetry_config``
requires an endpoint, applies defaults and injects the two IO seams — the
``httpx2`` client (the Python analog of TS's injected ``fetch``) and the ``now``
clock — so the driver and reducer stay deterministic and testable.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime

import httpx2

from tokedex.core.errors import ConfigurationError, ConfigurationErrorData

__all__ = [
    "TokedexTelemetryOptions",
    "TelemetryConfig",
    "telemetry_config",
]


def _iso_now() -> str:
    """Millisecond-precision ISO-8601 in UTC with a ``Z`` suffix — matches JS
    ``Date.toISOString()``."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@dataclass(frozen=True, kw_only=True)
class TokedexTelemetryOptions:
    """Opt-in telemetry options (port of ``TokedexTelemetryOptions``)."""

    # Optional token for your collector, sent as ``Authorization: Bearer <token>``
    # to ``endpoint`` only. Leave it ``None`` and no ``Authorization`` header is sent.
    collector_token: str | None = field(default=None, repr=False)
    # Collector URL that receives event batches. Required: there is no default
    # receiver, so point it at a collector you run that accepts the published
    # ``EventBatch`` schema. ``telemetry_config`` rejects ``None`` or blank.
    endpoint: str | None = None
    # Size-based flush threshold. Default 50.
    max_batch: int | None = None
    # Fraction of requests to report, keyed deterministically by requestId.
    # Default 1.
    sample_rate: float | None = None
    # Injected transport (tests, custom runtimes). Defaults to a fresh
    # ``httpx2.AsyncClient``. The Python analog of TS's injected ``fetch``.
    http_client: httpx2.AsyncClient | None = None
    # Clock for batch ``sentAt``. Defaults to millisecond ISO-8601 UTC.
    now: Callable[[], str] | None = None


@dataclass(frozen=True)
class TelemetryConfig:
    endpoint: str
    collector_token: str | None = field(repr=False)
    max_batch: int
    sample_rate: float
    # Injected transport — the only network IO the driver performs.
    http_client: httpx2.AsyncClient
    owns_http_client: bool
    # Injected clock — sourced once per batch for ``sentAt``.
    now: Callable[[], str]


def telemetry_config(options: TokedexTelemetryOptions) -> TelemetryConfig:
    # Checked before the owned httpx2 client is created, so a refusal leaks none.
    if options.endpoint is None or not options.endpoint.strip():
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig",
                message=(
                    "tokedex_telemetry: `endpoint` is required. There is no default telemetry "
                    "receiver; set it to a collector you run that accepts the published "
                    "EventBatch schema."
                ),
            )
        )
    return TelemetryConfig(
        endpoint=options.endpoint,
        collector_token=options.collector_token,
        max_batch=options.max_batch if options.max_batch is not None else 50,
        sample_rate=options.sample_rate if options.sample_rate is not None else 1.0,
        http_client=(
            options.http_client if options.http_client is not None else httpx2.AsyncClient()
        ),
        owns_http_client=options.http_client is None,
        now=options.now if options.now is not None else _iso_now,
    )
