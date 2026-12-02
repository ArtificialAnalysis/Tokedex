"""Privacy-bounded Sink protocol + LoggingSink + event types + warn-seam.

Port of `internal/sinks.ts`.

Sinks are fire-and-forget observability emitters. Request events contain only a
shape summary; error events retain structured error data for custom sinks, while
the default logging sink projects it to privacy-safe, JSON-safe metadata.

Every `Sink` method is OPTIONAL (a sink implements only the events it cares
about); `safe_sink_invoke` presence-checks via `getattr` and runs each invoke
fire-and-forget — exceptions are swallowed and routed through the shared
warn-seam (`set_warn_logger` / `sink_warn`), never propagating into the user's
request. `safe_sink_invoke` and `fanout_observers` share that seam because both
swallow third-party-callback errors with the same shape.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Protocol, cast, runtime_checkable

from tokedex.core.errors import RouterErrorData
from tokedex.core.types import ChatRequest, Usage

if TYPE_CHECKING:
    from tokedex.core.router import Route

__all__ = [
    "ErrorEvent",
    "LoggingSink",
    "RequestStartEvent",
    "RequestSummary",
    "ResponseEvent",
    "RetryAttemptSinkEvent",
    "Sink",
    "StreamChunkEvent",
    "StreamEndEvent",
    "StreamStartEvent",
    "safe_sink_invoke",
    "set_warn_logger",
    "sink_warn",
    "summarize_request",
]


# ── privacy-bounded request summary (shape, never content) ──────────────────
@dataclass(frozen=True)
class RequestSummary:
    """Content-free shape of a request for logging: message count and whether it has tools, images
    or reasoning.
    """

    message_count: int
    has_tools: bool
    has_images: bool
    has_reasoning: bool
    tool_count: int | None = None

    def to_wire(self) -> dict[str, Any]:
        """camelCase dict for logging, with `toolCount` omitted when absent
        (the TS conditional-spread)."""
        wire: dict[str, Any] = {
            "messageCount": self.message_count,
            "hasTools": self.has_tools,
            "hasImages": self.has_images,
            "hasReasoning": self.has_reasoning,
        }
        if self.tool_count is not None:
            wire["toolCount"] = self.tool_count
        return wire


def summarize_request(req: ChatRequest) -> RequestSummary:
    """Project a `ChatRequest` down to its privacy-bounded shape (port of
    `summarizeRequest`)."""
    tool_count = len(req.tools) if req.tools else 0
    return RequestSummary(
        message_count=len(req.messages),
        has_tools=tool_count > 0,
        has_images=_any_message_has_image(req),
        has_reasoning=req.reasoning is not None,
        tool_count=tool_count if tool_count > 0 else None,
    )


def _any_message_has_image(req: ChatRequest) -> bool:
    for message in req.messages:
        if message.role == "tool":
            continue
        content = message.content
        if isinstance(content, str):
            continue
        for part in content:
            if part.type == "image":
                return True
    return False


# ── sink event payloads (the privacy-bounded subset per stage) ──────────────
@dataclass(frozen=True)
class RequestStartEvent:
    """Sink payload for the start of a request: ids, provider, model, start time, the request
    summary and the route's tags (never the call's tags).
    """

    request_id: str
    provider: str
    model: str
    started_at: str
    request_summary: RequestSummary
    route_tags: Sequence[str] | None = None


@dataclass(frozen=True)
class ResponseEvent:
    """Sink payload for a completed response: ids, duration in milliseconds, finish reason and usage
    when known.
    """

    request_id: str
    provider: str
    model: str
    duration_ms: float
    finish_reason: str
    usage: Usage | None = None


@dataclass(frozen=True)
class ErrorEvent:
    """Sink payload for a failed attempt: ids, the structured error data and usage when known.

    The error data is the full structured data, so it can carry the error message and raw
    provider data.
    """

    request_id: str
    provider: str
    model: str
    data: RouterErrorData
    usage: Usage | None = None


@dataclass(frozen=True)
class RetryAttemptSinkEvent:
    """Sink payload for a scheduled retry: the failed route and its error, the number of the
    attempt about to run, and the backoff in milliseconds.
    """

    request_id: str
    route: Route
    attempt: int
    error: RouterErrorData
    backoff_ms: float


@dataclass(frozen=True)
class StreamStartEvent:
    """Sink payload for the start of a streamed response."""

    request_id: str
    provider: str
    model: str
    started_at: str


@dataclass(frozen=True)
class StreamChunkEvent:
    """Sink payload for one streamed chunk: its index, elapsed time and character counts, never the
    content.
    """

    request_id: str
    provider: str
    model: str
    chunk_index: int
    elapsed_ms: float
    text_delta_chars: int
    reasoning_delta_chars: int
    tool_argument_delta_chars: int
    has_finish_reason: bool
    has_usage: bool


@dataclass(frozen=True)
class StreamEndEvent:
    """Sink payload for the end of a stream: duration, chunk and character totals, time to first
    chunk and token, and the error if it failed.
    """

    request_id: str
    provider: str
    model: str
    duration_ms: float
    chunk_count: int
    text_chars: int
    reasoning_chars: int
    tool_argument_chars: int
    time_to_first_chunk_ms: float | None = None
    time_to_first_token_ms: float | None = None
    error: RouterErrorData | None = None


# ── the Sink protocol — every method OPTIONAL, presence-checked via getattr ──
@runtime_checkable
class Sink(Protocol):
    """The full sink surface. Each method is OPTIONAL at the call site — a sink
    implements only the events it wants, and `safe_sink_invoke`'s closures
    presence-check with `getattr(sink, "on_response", None)` (the TS
    `sink.onResponse?.(…)` analog). Methods may be sync OR async. Subclass it to get
    a no-op for every event you leave out."""

    def on_request_start(self, event: RequestStartEvent) -> Awaitable[None] | None:
        """Called when a request begins."""
        return None

    def on_response(self, event: ResponseEvent) -> Awaitable[None] | None:
        """Called when a response completes."""
        return None

    def on_error(self, event: ErrorEvent) -> Awaitable[None] | None:
        """Called for each failed attempt, including ones that are then retried or failed over."""
        return None

    def on_retry_attempt(self, event: RetryAttemptSinkEvent) -> Awaitable[None] | None:
        """Called before a retry the router decides itself, not one an `on_error` hook requests."""
        return None

    def on_stream_start(self, event: StreamStartEvent) -> Awaitable[None] | None:
        """Called when a streamed response begins."""
        return None

    def on_stream_chunk(self, event: StreamChunkEvent) -> Awaitable[None] | None:
        """Called for each streamed chunk."""
        return None

    def on_stream_end(self, event: StreamEndEvent) -> Awaitable[None] | None:
        """Called when a stream ends."""
        return None


# ── the shared warn-seam (port of setSinkWarnLogger / sinkWarn) ─────────────
WarnLogger = Callable[[str, object], None]

_logger = logging.getLogger("tokedex")


def _default_warn_logger(message: str, error: object) -> None:
    _logger.warning("%s %r", message, error)


# Module-level mutable ref; swapped by `set_warn_logger` (a single-element list
# avoids a `global` statement and keeps the closure cheap).
_warn_logger_ref: list[WarnLogger] = [_default_warn_logger]


def sink_warn(message: str, error: object) -> None:
    """Route a suppressed third-party-callback error through the CURRENT warn
    logger. Used by both `safe_sink_invoke` and `fanout_observers`."""
    _warn_logger_ref[0](message, error)


def set_warn_logger(fn: WarnLogger) -> Callable[[], None]:
    """Swap the warn logger (tests capture intentional suppressed-error noise).
    Returns a restorer that reinstates the previous logger."""
    previous = _warn_logger_ref[0]
    _warn_logger_ref[0] = fn

    def restore() -> None:
        _warn_logger_ref[0] = previous

    return restore


# ── fire-and-forget invoker ─────────────────────────────────────────────────
async def safe_sink_invoke(
    sinks: Sequence[Sink],
    invoke: Callable[[Sink], Awaitable[None] | None],
) -> None:
    """Run `invoke` against every sink concurrently, swallowing + warning on any
    failure (port of `safeSinkInvoke`). The invoke closures presence-check the
    target method; a sync invoke returns `None` (nothing to await), an async one
    returns an awaitable that is awaited here. No exception ever escapes."""

    async def run_one(sink: Sink) -> None:
        try:
            result = invoke(sink)
            if inspect.isawaitable(result):
                await result
        except Exception as exc:  # sinks are fire-and-forget; never propagate
            sink_warn("[tokedex] sink threw — suppressed:", exc)

    await asyncio.gather(*(run_one(sink) for sink in sinks))


def _print_line(line: str) -> None:
    print(line)  # LoggingSink's default destination is stdout


_PRIVATE_ERROR_FIELDS = frozenset({"cause", "message", "raw", "toolCallId", "toolName"})


def _error_to_wire(data: RouterErrorData) -> dict[str, Any]:
    value = data.model_dump(by_alias=True, exclude_none=True)
    return _strip_private_error_fields(value)


def _strip_private_error_fields(value: object) -> Any:
    if isinstance(value, dict):
        items = cast("dict[str, Any]", value)
        return {
            key: _strip_private_error_fields(item)
            for key, item in items.items()
            if key not in _PRIVATE_ERROR_FIELDS
        }
    if isinstance(value, (list, tuple)):
        items = cast("list[Any] | tuple[Any, ...]", value)
        return [_strip_private_error_fields(item) for item in items]
    return value


# ── default sink — structured JSON per line (port of LoggingSink) ───────────
class LoggingSink:
    """Default sink: one structured JSON object per event to a `log` callable
    (default `print`). Consumes the `request_summary` METADATA, never the raw
    request. Error payloads exclude `message`, raw provider data, tool identifiers,
    and exception causes, but keep a provider error's sanitized upstream body. Keys are
    emitted camelCase to match the wire log shape."""

    def __init__(self, log: Callable[[str], None] | None = None) -> None:
        self._log: Callable[[str], None] = log if log is not None else _print_line

    def _emit(self, payload: dict[str, Any]) -> None:
        self._log(json.dumps(payload))

    def on_request_start(self, event: RequestStartEvent) -> None:
        """Log a `request_start` line with the request summary."""
        self._emit(
            {
                "event": "request_start",
                "requestId": event.request_id,
                "provider": event.provider,
                "model": event.model,
                "startedAt": event.started_at,
                "routeTags": list(event.route_tags) if event.route_tags is not None else None,
                "requestSummary": event.request_summary.to_wire(),
            }
        )

    def on_response(self, event: ResponseEvent) -> None:
        """Log a `response` line with duration, finish reason and usage."""
        self._emit(
            {
                "event": "response",
                "requestId": event.request_id,
                "provider": event.provider,
                "model": event.model,
                "durationMs": event.duration_ms,
                "finishReason": event.finish_reason,
                **(
                    {"usage": event.usage.model_dump(by_alias=True, exclude_none=True)}
                    if event.usage is not None
                    else {}
                ),
            }
        )

    def on_error(self, event: ErrorEvent) -> None:
        """Log an `error` line without the error's message, cause and raw data; a provider's
        sanitized upstream body stays in.
        """
        self._emit(
            {
                "event": "error",
                "requestId": event.request_id,
                "provider": event.provider,
                "model": event.model,
                "error": _error_to_wire(event.data),
            }
        )

    def on_retry_attempt(self, event: RetryAttemptSinkEvent) -> None:
        """Log a `retry_attempt` line with the attempt, backoff and error."""
        self._emit(
            {
                "event": "retry_attempt",
                "requestId": event.request_id,
                "attempt": event.attempt,
                "backoffMs": event.backoff_ms,
                "error": _error_to_wire(event.error),
            }
        )

    def on_stream_start(self, event: StreamStartEvent) -> None:
        """Log a `stream_start` line."""
        self._emit(
            {
                "event": "stream_start",
                "requestId": event.request_id,
                "provider": event.provider,
                "model": event.model,
                "startedAt": event.started_at,
            }
        )

    def on_stream_chunk(self, event: StreamChunkEvent) -> None:
        """Log a `stream_chunk` line with the chunk's size counts."""
        self._emit(
            {
                "event": "stream_chunk",
                "requestId": event.request_id,
                "provider": event.provider,
                "model": event.model,
                "chunkIndex": event.chunk_index,
                "elapsedMs": event.elapsed_ms,
                "textDeltaChars": event.text_delta_chars,
                "reasoningDeltaChars": event.reasoning_delta_chars,
                "toolArgumentDeltaChars": event.tool_argument_delta_chars,
                "hasFinishReason": event.has_finish_reason,
                "hasUsage": event.has_usage,
            }
        )

    def on_stream_end(self, event: StreamEndEvent) -> None:
        """Log a `stream_end` line with the stream totals."""
        self._emit(
            {
                "event": "stream_end",
                "requestId": event.request_id,
                "provider": event.provider,
                "model": event.model,
                "durationMs": event.duration_ms,
                "chunkCount": event.chunk_count,
                "textChars": event.text_chars,
                "reasoningChars": event.reasoning_chars,
                "toolArgumentChars": event.tool_argument_chars,
                "timeToFirstChunkMs": event.time_to_first_chunk_ms,
                "timeToFirstTokenMs": event.time_to_first_token_ms,
                "error": (_error_to_wire(event.error) if event.error is not None else None),
            }
        )
