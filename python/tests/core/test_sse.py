"""Tests for the generic client SSE record framer (`frame_sse`).

Ports `codecs/shared/sse.test.ts` (the OpenAI `data:`-only cases, where
`event is None`) and adds the Anthropic-style `event:`-capture cases plus a
cross-chunk multi-byte UTF-8 reassembly case (the incremental-decoder guarantee).
"""

from __future__ import annotations

from collections.abc import AsyncIterator

from tokedex.core.sse import SseRecord, frame_sse


async def _stream(chunks: list[str | bytes]) -> AsyncIterator[bytes]:
    for chunk in chunks:
        yield chunk.encode("utf-8") if isinstance(chunk, str) else chunk


async def _collect(chunks: list[str | bytes]) -> list[SseRecord]:
    return [record async for record in frame_sse(_stream(chunks))]


# ── ported OpenAI `data:`-only cases (event is None) ─────────────────────────


async def test_multiple_events_separated_by_blank_lines() -> None:
    out = await _collect(["data: one\n\ndata: two\n\ndata: three\n\n"])
    assert out == [SseRecord(data="one"), SseRecord(data="two"), SseRecord(data="three")]


async def test_crlf_line_endings() -> None:
    assert await _collect(["data: a\r\n\r\ndata: b\r\n\r\n"]) == [
        SseRecord(data="a"),
        SseRecord(data="b"),
    ]


async def test_ignores_comment_lines() -> None:
    assert await _collect([": ping\ndata: real\n\n"]) == [SseRecord(data="real")]


async def test_flushes_trailing_event_without_final_blank_line() -> None:
    assert await _collect(["data: tail"]) == [SseRecord(data="tail")]


# ── event: capture (Anthropic-style) ─────────────────────────────────────────


async def test_captures_event_name() -> None:
    out = await _collect(['event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n'])
    assert out == [SseRecord(event="content_block_delta", data='{"type":"content_block_delta"}')]


async def test_empty_stream_yields_nothing() -> None:
    assert await _collect([]) == []


# ── cross-chunk multi-byte UTF-8 reassembly (incremental decoder) ────────────


async def test_multibyte_char_split_across_chunks() -> None:
    # "é" is 0xC3 0xA9 in UTF-8; split the two bytes across chunks.
    payload = "café".encode()
    head, tail = payload[:4], payload[4:]  # split mid-"é"
    out = await _collect([b"data: ", head, tail, b"\n\n"])
    assert out == [SseRecord(data="café")]
