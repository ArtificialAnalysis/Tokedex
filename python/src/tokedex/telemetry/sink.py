"""``tokedex_telemetry`` sink + flush — the imperative shell (port of ``sink.ts``).

Holds the one mutable cell (``buffer.current``) and the IO (the injected httpx2
client + ``now`` clock), and adapts the pure reducer to the core ``Sink`` surface
the router fans out to. There is NO built-in timer: a batch ships when it reaches
``max_batch`` (via ``should_flush``) or on an explicit ``flush_telemetry(t)``. A
host that wants periodic flushing owns its own interval and calls
``flush_telemetry``.

Delivery is fire-and-forget: a failed POST is dropped and never surfaces to the
caller, matching the core sink contract. The buffer is swapped out BEFORE the
POST is awaited, so events enqueued during the POST land in the next batch rather
than being lost or double-sent.

**Privacy invariant** (the whole reason this package exists): the sink event →
wire mappers below copy only named metadata fields — counts, usage, durations,
finish reasons, and the error *kind/subkind/status*. Prompts, tool arguments,
tool names, and response text are never read, so they can never be shipped.

*Divergence from TS, by design:* the auto-flush on reaching ``max_batch`` is
``await``-ed inside the (async) sink method rather than left as a floating
promise. This keeps the swap-before-POST drain deterministic and never blocks
incorrectly — ``flush`` swallows all transport errors, so awaiting it is still
fire-and-forget from the caller's perspective.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import cast

import httpx2

from tokedex._version import __version__
from tokedex.core.errors import RouterErrorData
from tokedex.core.sinks import (
    ErrorEvent,
    RequestStartEvent,
    ResponseEvent,
    RetryAttemptSinkEvent,
    Sink,
)
from tokedex.telemetry.config import TelemetryConfig, TokedexTelemetryOptions, telemetry_config
from tokedex.telemetry.reducer import EMPTY_BUFFER, BufferState, drain, enqueue, should_flush
from tokedex.telemetry.schema import (
    SCHEMA_VERSION,
    ErrorTelemetryEvent,
    EventBatch,
    RequestStartTelemetryEvent,
    RequestSummaryWire,
    ResponseTelemetryEvent,
    RetryAttemptTelemetryEvent,
    Sdk,
    TelemetryEvent,
    UsageWire,
    WireError,
)

__all__ = ["Telemetry", "tokedex_telemetry", "aclose_telemetry", "flush_telemetry"]

SDK = Sdk(name="@tokedex/telemetry", version=__version__)
# A no-op auth flow: ``auth=None`` would fall back to URL-userinfo Basic auth.
_NO_AUTH = httpx2.Auth()


class _BufferCell:
    """The single mutable state cell (the TS ``{ current: BufferState }``)."""

    def __init__(self) -> None:
        self.current: BufferState = EMPTY_BUFFER


@dataclass(frozen=True)
class Telemetry:
    """Plain telemetry data — no methods. ``config`` is the declarative settings,
    ``buffer`` is the single mutable state cell, and ``sink`` is the object the
    router calls. Control lives in the free function ``flush_telemetry``."""

    config: TelemetryConfig
    buffer: _BufferCell
    sink: Sink


def tokedex_telemetry(options: TokedexTelemetryOptions) -> Telemetry:
    """Build an opt-in telemetry handle. Wire it via
    ``create_router(sinks=[t.sink])``.

    It buffers the privacy-bounded lifecycle events the router emits, ships them
    in batches (on reaching ``max_batch``, or on ``flush_telemetry``), and POSTs
    each batch to the configured endpoint with the collector token if one is
    set. Raises ``ConfigurationError`` when ``endpoint`` is missing or blank,
    before anything is sent. Delivery is fire-and-forget: a failed POST is
    dropped and never surfaces to the caller.
    """
    config = telemetry_config(options)
    buffer = _BufferCell()
    # `_TelemetrySink` implements only the four non-stream events; the core
    # invoker presence-checks each method via `getattr`, so a partial sink is
    # valid at the call site (the `Sink` Protocol declares the full surface).
    sink = cast("Sink", _TelemetrySink(config, buffer))
    return Telemetry(config=config, buffer=buffer, sink=sink)


async def flush_telemetry(t: Telemetry) -> None:
    """Ship whatever is buffered now. Free-function control surface, matching
    ``chat`` / ``structured``. Safe to call any time; a no-op when the buffer is
    empty. Fire-and-forget — never raises on transport failure."""
    await _flush_buffer(t.config, t.buffer)


async def aclose_telemetry(t: Telemetry) -> None:
    """Flush pending events and close an internally created HTTP client.

    An injected client remains caller-owned. The operation is safe to call more
    than once; telemetry delivery errors retain the usual best-effort behavior.
    """
    try:
        await flush_telemetry(t)
    finally:
        if t.config.owns_http_client:
            await t.config.http_client.aclose()


class _TelemetrySink:
    """Core ``Sink`` implementation: records each lifecycle event into the buffer
    and auto-flushes on reaching ``max_batch``. Only the four non-stream events
    are implemented (telemetry reports request/response/error/retry metadata, not
    per-chunk stream detail); the core invoker presence-checks each method via
    ``getattr``."""

    def __init__(self, config: TelemetryConfig, buffer: _BufferCell) -> None:
        self._config = config
        self._buffer = buffer

    async def _record(self, event: TelemetryEvent) -> None:
        self._buffer.current = enqueue(self._config, self._buffer.current, event)
        if should_flush(self._config, self._buffer.current):
            await _flush_buffer(self._config, self._buffer)

    async def on_request_start(self, event: RequestStartEvent) -> None:
        await self._record(_to_request_start(event))

    async def on_response(self, event: ResponseEvent) -> None:
        await self._record(_to_response(event))

    async def on_error(self, event: ErrorEvent) -> None:
        await self._record(_to_error(event))

    async def on_retry_attempt(self, event: RetryAttemptSinkEvent) -> None:
        await self._record(_to_retry_attempt(event))


async def _flush_buffer(config: TelemetryConfig, buffer: _BufferCell) -> None:
    # Swap the buffer out BEFORE awaiting the POST so events enqueued during the
    # POST land in the next batch rather than being lost or double-sent.
    batch, next_state = drain(buffer.current)
    buffer.current = next_state
    if len(batch) == 0:
        return
    envelope = EventBatch(
        sdk=SDK,
        schema_version=SCHEMA_VERSION,
        sent_at=config.now(),
        events=list(batch),
    )
    body = envelope.model_dump_json(by_alias=True, exclude_none=True)
    try:
        request = config.http_client.build_request(
            "POST", config.endpoint, headers={"Content-Type": "application/json"}, content=body
        )
        # The sink owns Authorization, not the injected client: its default
        # headers, its auth flow and URL userinfo are all overridden here.
        if config.collector_token is None:
            request.headers.pop("Authorization", None)
        else:
            request.headers["Authorization"] = f"Bearer {config.collector_token}"
        # An injected client may follow redirects; the token goes to ``endpoint`` only.
        await config.http_client.send(request, auth=_NO_AUTH, follow_redirects=False)
    except Exception:
        # Fire-and-forget: telemetry must never affect the caller. Drop on
        # failure; matches the core sink contract.
        return


# ── Core Sink event → wire TelemetryEvent mappers (pure) ────────────────────


def _to_request_start(event: RequestStartEvent) -> RequestStartTelemetryEvent:
    s = event.request_summary
    return RequestStartTelemetryEvent(
        request_id=event.request_id,
        provider=event.provider,
        model=event.model,
        started_at=event.started_at,
        route_tags=list(event.route_tags) if event.route_tags is not None else None,
        request_summary=RequestSummaryWire(
            message_count=s.message_count,
            has_tools=s.has_tools,
            has_images=s.has_images,
            has_reasoning=s.has_reasoning,
            tool_count=s.tool_count,
        ),
    )


def _to_response(event: ResponseEvent) -> ResponseTelemetryEvent:
    u = event.usage
    return ResponseTelemetryEvent(
        request_id=event.request_id,
        provider=event.provider,
        model=event.model,
        duration_ms=event.duration_ms,
        finish_reason=event.finish_reason,
        usage=UsageWire(
            input_tokens=u.input_tokens,
            output_tokens=u.output_tokens,
            total_tokens=u.total_tokens,
            reasoning_output_tokens=u.reasoning_output_tokens,
            cached_input_tokens=u.cached_input_tokens,
            cache_creation_input_tokens=u.cache_creation_input_tokens,
            image_input_tokens=u.image_input_tokens,
            audio_input_tokens=u.audio_input_tokens,
        )
        if u is not None
        else None,
    )


def _to_error(event: ErrorEvent) -> ErrorTelemetryEvent:
    return ErrorTelemetryEvent(
        request_id=event.request_id,
        provider=event.provider,
        model=event.model,
        error=_to_wire_error(event.data),
    )


def _to_retry_attempt(event: RetryAttemptSinkEvent) -> RetryAttemptTelemetryEvent:
    return RetryAttemptTelemetryEvent(
        request_id=event.request_id,
        provider=event.route.provider.name,
        model=event.route.model,
        attempt=event.attempt,
        backoff_ms=event.backoff_ms,
        error=_to_wire_error(event.error),
    )


def _to_wire_error(data: RouterErrorData) -> WireError:
    """Project an error down to metadata ONLY — kind / subkind / statusCode /
    retryAfterMs. Free-text ``message``, ``provider`` / ``model``, ``raw``, and
    ``cause`` are DROPPED (the privacy invariant). Mirrors the TS ``toWireError``,
    which only copies the fields that are present on a given error-data variant."""
    subkind = getattr(data, "subkind", None)
    status_code = getattr(data, "status_code", None)
    retry_after_ms = getattr(data, "retry_after_ms", None)
    return WireError(
        kind=data.kind,
        subkind=subkind if isinstance(subkind, str) else None,
        status_code=status_code if isinstance(status_code, int) else None,
        retry_after_ms=retry_after_ms if isinstance(retry_after_ms, int) else None,
    )
