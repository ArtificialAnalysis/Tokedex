"""Sinks: fire-and-forget + swallow, presence-check, privacy, LoggingSink.

Ports the sink behaviours exercised across `internal/sinks.ts` + the runner: the
privacy invariant (shape not content) lives in the EVENT TYPES; `safe_sink_invoke`
runs every sink fire-and-forget and swallows failures through the shared
warn-seam; presence is checked via `getattr` so a sink implements only the events
it wants; `LoggingSink` emits camelCase structured JSON.
"""

from __future__ import annotations

import json
from collections.abc import Awaitable
from typing import cast

from pydantic import BaseModel

from tokedex.core.errors import NetworkErrorData, ProviderErrorData
from tokedex.core.sinks import (
    ErrorEvent,
    LoggingSink,
    RequestSummary,
    ResponseEvent,
    Sink,
    StreamChunkEvent,
    safe_sink_invoke,
    set_warn_logger,
    sink_warn,
    summarize_request,
)
from tokedex.core.tools import ToolDef
from tokedex.core.types import (
    ChatRequest,
    ImagePart,
    Message,
    ReasoningConfig,
    SystemMessage,
    TextPart,
    UrlSource,
    Usage,
    UserMessage,
)


# ── helpers ─────────────────────────────────────────────────────────────────
def _response_event() -> ResponseEvent:
    return ResponseEvent(
        request_id="req_1",
        provider="openai",
        model="gpt",
        duration_ms=10.0,
        usage=Usage(input_tokens=1, output_tokens=2, total_tokens=3),
        finish_reason="stop",
    )


def _chunk_event() -> StreamChunkEvent:
    return StreamChunkEvent(
        request_id="req_1",
        provider="openai",
        model="gpt",
        chunk_index=0,
        elapsed_ms=1.0,
        text_delta_chars=1,
        reasoning_delta_chars=0,
        tool_argument_delta_chars=0,
        has_finish_reason=False,
        has_usage=False,
    )


def _maybe(sink: Sink, name: str, event: object) -> Awaitable[None] | None:
    """The runner's presence-checked invoke: call `sink.<name>(event)` iff the
    method exists (the `sink.onResponse?.(…)` analog)."""
    fn = getattr(sink, name, None)
    return fn(event) if fn is not None else None


class _RecordingSink:
    """Implements the FULL Sink surface, recording every call."""

    def __init__(self) -> None:
        self.responses: list[ResponseEvent] = []
        self.errors: list[ErrorEvent] = []

    def on_request_start(self, event: object) -> None: ...
    def on_response(self, event: ResponseEvent) -> None:
        self.responses.append(event)

    def on_error(self, event: ErrorEvent) -> None:
        self.errors.append(event)

    def on_retry_attempt(self, event: object) -> None: ...
    def on_stream_start(self, event: object) -> None: ...
    def on_stream_chunk(self, event: object) -> None: ...
    def on_stream_end(self, event: object) -> None: ...


# ── summarize_request: shape, not content ───────────────────────────────────
def test_summarize_request_counts_messages_and_clears_flags() -> None:
    messages: list[Message] = [SystemMessage(content="sys"), UserMessage(content="hi")]
    summary = summarize_request(ChatRequest(model="m", messages=messages))
    assert summary.message_count == 2
    assert summary.has_tools is False
    assert summary.has_images is False
    assert summary.has_reasoning is False
    assert summary.tool_count is None


def test_summarize_request_detects_tools_images_and_reasoning() -> None:
    class _Args(BaseModel):
        pass

    tool_def = ToolDef(
        name="t", description="d", parameters=_Args, json_schema={}, strict_compatible=True
    )
    messages: list[Message] = [
        UserMessage(content=[TextPart(text="look"), ImagePart(source=UrlSource(url="http://x"))]),
    ]
    req = ChatRequest(
        model="m",
        messages=messages,
        tools=[tool_def],
        reasoning=ReasoningConfig(effort="low"),
    )
    summary = summarize_request(req)
    assert summary.has_tools is True
    assert summary.tool_count == 1
    assert summary.has_images is True
    assert summary.has_reasoning is True


def test_summarize_request_leaks_no_prompt_content() -> None:
    messages: list[Message] = [UserMessage(content="super secret prompt")]
    wire = summarize_request(ChatRequest(model="m", messages=messages)).to_wire()
    assert "super secret prompt" not in json.dumps(wire)


def test_request_summary_to_wire_omits_tool_count_when_absent() -> None:
    summary = RequestSummary(
        message_count=1, has_tools=False, has_images=False, has_reasoning=False
    )
    wire = summary.to_wire()
    assert "toolCount" not in wire
    assert wire == {
        "messageCount": 1,
        "hasTools": False,
        "hasImages": False,
        "hasReasoning": False,
    }


# ── safe_sink_invoke: fire-and-forget + swallow ─────────────────────────────
async def test_safe_sink_invoke_runs_every_sink_and_swallows_a_throw() -> None:
    captured: list[tuple[str, object]] = []
    restore = set_warn_logger(lambda message, error: captured.append((message, error)))
    try:

        class _Boom:
            def on_response(self, event: ResponseEvent) -> None:
                raise RuntimeError("sink boom")

        good = _RecordingSink()
        # _Boom is a deliberately PARTIAL sink (on_response only) — cast past the
        # structural Sink check to exercise the runtime presence/swallow path.
        sinks: list[Sink] = [cast(Sink, _Boom()), good]
        event = _response_event()
        await safe_sink_invoke(sinks, lambda sink: _maybe(sink, "on_response", event))
    finally:
        restore()
    # The throwing sink did not block the good one.
    assert len(good.responses) == 1
    assert len(captured) == 1
    assert "sink threw — suppressed" in captured[0][0]


async def test_safe_sink_invoke_awaits_async_methods() -> None:
    class _AsyncSink:
        def __init__(self) -> None:
            self.hits = 0

        async def on_response(self, event: ResponseEvent) -> None:
            self.hits += 1

    sink = _AsyncSink()
    await safe_sink_invoke(
        [cast(Sink, sink)], lambda s: _maybe(s, "on_response", _response_event())
    )
    assert sink.hits == 1


async def test_safe_sink_invoke_skips_an_unimplemented_method() -> None:
    class _OnlyResponse:
        def __init__(self) -> None:
            self.responses: list[ResponseEvent] = []

        def on_response(self, event: ResponseEvent) -> None:
            self.responses.append(event)

    sink = _OnlyResponse()
    # The sink does NOT implement on_stream_chunk → presence-check skips it; no error.
    await safe_sink_invoke(
        [cast(Sink, sink)], lambda s: _maybe(s, "on_stream_chunk", _chunk_event())
    )
    assert sink.responses == []


async def test_safe_sink_invoke_with_no_sinks_is_a_noop() -> None:
    await safe_sink_invoke([], lambda s: _maybe(s, "on_response", _response_event()))


# ── warn-seam (set_warn_logger / sink_warn) ─────────────────────────────────
def test_set_warn_logger_swaps_and_restores() -> None:
    seen: list[str] = []
    restore = set_warn_logger(lambda message, _error: seen.append(message))
    sink_warn("captured", None)
    restore()
    sink_warn("not-captured", None)  # routed to the restored (default) logger
    assert seen == ["captured"]


# ── LoggingSink output ──────────────────────────────────────────────────────
def test_logging_sink_emits_camelcase_structured_json() -> None:
    lines: list[str] = []
    sink = LoggingSink(log=lines.append)
    sink.on_response(_response_event())
    assert len(lines) == 1
    payload = json.loads(lines[0])
    assert payload["event"] == "response"
    assert payload["requestId"] == "req_1"
    assert payload["durationMs"] == 10.0
    assert payload["finishReason"] == "stop"
    assert payload["usage"]["inputTokens"] == 1
    assert payload["usage"]["totalTokens"] == 3


def test_logging_sink_serializes_error_data() -> None:
    lines: list[str] = []
    sink = LoggingSink(log=lines.append)
    sink.on_error(
        ErrorEvent(
            request_id="req_1",
            provider="openai",
            model="gpt",
            data=ProviderErrorData(
                subkind="RateLimit",
                provider="openai",
                model="gpt",
                message="slow down",
                status_code=429,
                retry_after_ms=1000,
            ),
        )
    )
    payload = json.loads(lines[0])
    assert payload["event"] == "error"
    assert payload["error"]["kind"] == "Provider"
    assert payload["error"]["subkind"] == "RateLimit"
    assert payload["error"]["retryAfterMs"] == 1000


def test_logging_sink_excludes_error_text_and_raw_provider_data() -> None:
    lines: list[str] = []
    sink = LoggingSink(log=lines.append)
    sink.on_error(
        ErrorEvent(
            request_id="req_1",
            provider="openai",
            model="gpt",
            data=ProviderErrorData(
                subkind="BadRequest",
                provider="openai",
                model="gpt",
                message="secret prompt in provider message",
                status_code=400,
                raw={"prompt": "secret prompt in raw body"},
            ),
        )
    )

    payload = json.loads(lines[0])
    assert payload["error"] == {
        "kind": "Provider",
        "subkind": "BadRequest",
        "provider": "openai",
        "model": "gpt",
        "statusCode": 400,
    }
    assert "secret prompt" not in lines[0]


def test_logging_sink_handles_non_json_exception_causes() -> None:
    lines: list[str] = []
    sink = LoggingSink(log=lines.append)
    sink.on_error(
        ErrorEvent(
            request_id="req_1",
            provider="openai",
            model="gpt",
            data=NetworkErrorData(
                subkind="ConnectionRefused",
                provider="openai",
                model="gpt",
                message="connection contained a secret",
                cause=RuntimeError("non-serializable secret cause"),
            ),
        )
    )

    payload = json.loads(lines[0])
    assert payload["error"] == {
        "kind": "Network",
        "subkind": "ConnectionRefused",
        "provider": "openai",
        "model": "gpt",
    }
    assert "secret" not in lines[0]


def test_logging_sink_is_a_full_sink() -> None:
    # Structural conformance: LoggingSink implements every Sink method.
    sink: Sink = LoggingSink(log=lambda _line: None)
    assert isinstance(sink, Sink)
