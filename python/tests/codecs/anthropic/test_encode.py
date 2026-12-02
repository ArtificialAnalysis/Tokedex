"""codecs.anthropic.encode — IR → Anthropic Messages wire (server direction).

Ports the behaviours of ``codecs/src/anthropic/encode.ts``: ``encode_response``
emits the canonical non-stream ``message`` object (thinking → text → tool_use
block order, ``stop_sequence: null``, the finish-reason → stop_reason map,
cumulative usage); ``encode_stream`` synthesizes the Anthropic event lifecycle
(message_start → content blocks → message_delta → message_stop) and turns a
mid-stream raise into a terminal ``error`` event. Also exercises the
``anthropic_codec`` bundle.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterable, AsyncIterator

import pytest

from tokedex.codecs.anthropic.encode import encode_response, encode_stream
from tokedex.core.codec import EncodeMeta
from tokedex.core.sse import SseRecord, frame_sse
from tokedex.core.types import ChatDelta, ChatResponse, ToolCall, ToolCallDelta, Usage

_META = EncodeMeta(id="msg_gw_1", model="claude-public-alias", created=1_700_000_000)


def _response(**fields: object) -> ChatResponse:
    base: dict[str, object] = {
        "id": "upstream_id",
        "provider": "anthropic",
        "model": "claude-3-5-haiku",
        "text": "",
        "tool_calls": [],
        "finish_reason": "stop",
        "usage": Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    }
    base.update(fields)
    return ChatResponse.model_validate(base)


# ── encode_response ───────────────────────────────────────────────────────────


def test_encode_response_block_order_thinking_text_tool_use() -> None:
    wire = encode_response(
        _response(
            text="answer",
            reasoning="because",
            reasoning_signature="sig",
            tool_calls=[ToolCall(id="toolu_1", name="get_weather", arguments='{"city":"Tokyo"}')],
            finish_reason="tool_calls",
        ),
        _META,
    )
    assert wire["content"] == [
        {"type": "thinking", "thinking": "because", "signature": "sig"},
        {"type": "text", "text": "answer"},
        # string arguments parse back to a structured object on the wire.
        {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {"city": "Tokyo"}},
    ]
    assert wire["stop_reason"] == "tool_use"


@pytest.mark.parametrize("cached,written,ordinary", [(None, None, 100), (0, 0, 100), (80, 80, 0)])
def test_encode_response_preserves_cache_presence_and_nonnegative_input(
    cached: int | None, written: int | None, ordinary: int
) -> None:
    wire = encode_response(
        _response(
            usage=Usage(
                input_tokens=100,
                output_tokens=20,
                total_tokens=120,
                cached_input_tokens=cached,
                cache_creation_input_tokens=written,
            )
        ),
        _META,
    )
    assert wire["usage"] == {
        "input_tokens": ordinary,
        "output_tokens": 20,
        **({"cache_read_input_tokens": cached} if cached is not None else {}),
        **({"cache_creation_input_tokens": written} if written is not None else {}),
    }


# ── encode_stream ─────────────────────────────────────────────────────────────


async def _as_stream(deltas: list[ChatDelta]) -> AsyncIterator[ChatDelta]:
    for d in deltas:
        yield d


async def _collect(stream: AsyncIterable[str]) -> list[SseRecord]:
    # Round-trip the emitted frames back through the shared framer to recover the
    # (event, data) records — proving the egress framing is well-formed SSE.
    async def _bytes() -> AsyncIterator[bytes]:
        async for frame in stream:
            yield frame.encode()

    return [rec async for rec in frame_sse(_bytes())]


def _events(records: list[SseRecord]) -> list[str | None]:
    return [r.event for r in records]


async def test_encode_stream_text_lifecycle() -> None:
    records = await _collect(
        encode_stream(
            _as_stream(
                [
                    ChatDelta(text="Hello"),
                    ChatDelta(text="!"),
                    ChatDelta(
                        finish_reason="stop",
                        usage=Usage(
                            input_tokens=8,
                            output_tokens=2,
                            total_tokens=10,
                            cached_input_tokens=3,
                            cache_creation_input_tokens=1,
                        ),
                    ),
                ]
            ),
            _META,
        )
    )
    assert _events(records) == [
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
    ]
    text = "".join(
        json.loads(r.data)["delta"]["text"] for r in records if r.event == "content_block_delta"
    )
    assert text == "Hello!"
    msg_delta = next(json.loads(r.data) for r in records if r.event == "message_delta")
    assert msg_delta["delta"]["stop_reason"] == "end_turn"
    assert msg_delta["usage"] == {
        "input_tokens": 4,
        "output_tokens": 2,
        "cache_read_input_tokens": 3,
        "cache_creation_input_tokens": 1,
    }


async def test_encode_stream_tool_call_lifecycle() -> None:
    records = await _collect(
        encode_stream(
            _as_stream(
                [
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(index=0, id="toolu_a", name="get_weather")
                    ),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"city":')),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='"Tokyo"}')),
                    ChatDelta(finish_reason="tool_calls"),
                ]
            ),
            _META,
        )
    )
    start = next(json.loads(r.data) for r in records if r.event == "content_block_start")
    assert start["content_block"] == {
        "type": "tool_use",
        "id": "toolu_a",
        "name": "get_weather",
        "input": {},
    }
    args = "".join(
        json.loads(r.data)["delta"]["partial_json"]
        for r in records
        if r.event == "content_block_delta"
    )
    assert json.loads(args) == {"city": "Tokyo"}
    assert _events(records)[-1] == "message_stop"


async def test_encode_stream_mid_stream_error_becomes_terminal_error_event() -> None:
    async def _boom() -> AsyncIterator[ChatDelta]:
        yield ChatDelta(text="partial")
        raise RuntimeError("upstream exploded")

    records = await _collect(encode_stream(_boom(), _META))
    # message_start + the text block opening, then a terminal `error` event.
    assert records[-1].event == "error"
    err = json.loads(records[-1].data)
    assert err["error"]["type"] == "api_error"
    # This frame is CLIENT-FACING, so the raw exception text is NOT
    # republished. (This assertion used to read `"upstream exploded" in ...`,
    # which pinned the disclosure itself.)
    assert "upstream exploded" not in err["error"]["message"]
    assert err["error"]["message"] == "stream failed: internal error"
    # No message_stop after the error (the generator returns).
    assert "message_stop" not in _events(records)
