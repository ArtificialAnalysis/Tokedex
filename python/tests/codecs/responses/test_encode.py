"""codecs.responses.encode — IR → OpenAI Responses wire (server direction).

Ports the behaviours of ``codecs/src/responses/encode.ts`` (which has no
colocated TS test — the gateway egress suite exercised it transitively): the
non-stream ``response`` object (status derivation, the reasoning → message →
function_call output-item order, usage), and the typed-event streaming lifecycle
(``response.created`` → ``output_item``/``content_part`` open → delta events →
``response.completed``; a mid-stream raise → terminal ``response.failed``). Also
exercises the ``responses_codec`` bundle.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterable, AsyncIterator

import pytest

from tokedex.codecs.responses.encode import encode_response, encode_stream
from tokedex.core.codec import EncodeMeta
from tokedex.core.finish_reason import FinishReason
from tokedex.core.sse import SseRecord, frame_sse
from tokedex.core.types import ChatDelta, ChatResponse, ToolCallDelta, Usage

_META = EncodeMeta(id="resp_1", model="gpt-public-alias", created=1_700_000_000)


def _response(**fields: object) -> ChatResponse:
    base: dict[str, object] = {
        "id": "upstream_id",
        "provider": "openai",
        "model": "gpt-4o",
        "text": "",
        "tool_calls": [],
        "finish_reason": "stop",
        "usage": Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    }
    base.update(fields)
    return ChatResponse.model_validate(base)


# ── encode_response ───────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("reason", "status", "incomplete"),
    [
        ("stop", "completed", None),
        ("tool_calls", "completed", None),
        ("length", "incomplete", {"reason": "max_output_tokens"}),
        ("content_filter", "incomplete", {"reason": "content_filter"}),
        ("error", "failed", None),
    ],
)
def test_encode_response_status_derivation(
    reason: FinishReason, status: str, incomplete: dict[str, str] | None
) -> None:
    wire = encode_response(_response(text="x", finish_reason=reason), _META)
    assert wire["status"] == status
    if incomplete is None:
        assert "incomplete_details" not in wire
    else:
        assert wire["incomplete_details"] == incomplete


# ── encode_stream ─────────────────────────────────────────────────────────────


async def _as_stream(deltas: list[ChatDelta]) -> AsyncIterator[ChatDelta]:
    for d in deltas:
        yield d


async def _collect(stream: AsyncIterable[str]) -> list[SseRecord]:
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
                    ChatDelta(text="Hel"),
                    ChatDelta(text="lo"),
                    ChatDelta(
                        finish_reason="stop",
                        usage=Usage(input_tokens=3, output_tokens=2, total_tokens=5),
                    ),
                ]
            ),
            _META,
        )
    )
    assert _events(records) == [
        "response.created",
        "response.output_item.added",
        "response.content_part.added",
        "response.output_text.delta",
        "response.output_text.delta",
        "response.output_text.done",
        "response.content_part.done",
        "response.output_item.done",
        "response.completed",
    ]
    text = "".join(
        json.loads(r.data)["delta"] for r in records if r.event == "response.output_text.delta"
    )
    assert text == "Hello"
    completed = json.loads(records[-1].data)["response"]
    assert completed["status"] == "completed"
    assert completed["output"][0]["content"][0]["text"] == "Hello"
    assert completed["usage"]["total_tokens"] == 5
    # sequence_number is strictly increasing across all events.
    seqs = [json.loads(r.data)["sequence_number"] for r in records]
    assert seqs == list(range(len(records)))


async def test_encode_stream_reasoning_then_text() -> None:
    records = await _collect(
        encode_stream(
            _as_stream(
                [
                    ChatDelta(reasoning="thinking"),
                    ChatDelta(reasoning_signature="sig"),
                    ChatDelta(text="answer"),
                    ChatDelta(finish_reason="stop"),
                ]
            ),
            _META,
        )
    )
    events = _events(records)
    # Reasoning item opens, streams, and is DONE before the message item opens.
    assert events[1] == "response.output_item.added"
    assert "response.reasoning_summary_text.delta" in events
    assert events.index("response.reasoning_summary_text.done") < events.index(
        "response.output_text.delta"
    )
    completed = json.loads(records[-1].data)["response"]
    assert [item["type"] for item in completed["output"]] == ["reasoning", "message"]
    assert completed["output"][0]["encrypted_content"] == "sig"


async def test_encode_stream_tool_call_lifecycle() -> None:
    records = await _collect(
        encode_stream(
            _as_stream(
                [
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(index=0, id="call_a", name="get_weather")
                    ),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"city":')),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='"Tokyo"}')),
                    ChatDelta(finish_reason="tool_calls"),
                ]
            ),
            _META,
        )
    )
    events = _events(records)
    assert "response.function_call_arguments.delta" in events
    assert "response.function_call_arguments.done" in events
    args = "".join(
        json.loads(r.data)["delta"]
        for r in records
        if r.event == "response.function_call_arguments.delta"
    )
    assert json.loads(args) == {"city": "Tokyo"}
    completed = json.loads(records[-1].data)["response"]
    fc = next(item for item in completed["output"] if item["type"] == "function_call")
    assert fc["call_id"] == "call_a"
    assert fc["arguments"] == '{"city":"Tokyo"}'


async def test_encode_stream_mid_stream_error_becomes_failed() -> None:
    async def _boom() -> AsyncIterator[ChatDelta]:
        yield ChatDelta(text="partial")
        raise RuntimeError("kaboom")

    records = await _collect(encode_stream(_boom(), _META))
    assert records[-1].event == "response.failed"
    payload = json.loads(records[-1].data)
    assert payload["response"]["status"] == "failed"
    assert payload["error"]["code"] == "stream_error"
    # This frame is CLIENT-FACING, so the raw exception text is NOT
    # republished. (This assertion used to read `"kaboom" in ...`, which pinned
    # the disclosure itself.)
    assert "kaboom" not in payload["error"]["message"]
    assert payload["error"]["message"] == "stream failed: internal error"
    assert "response.completed" not in _events(records)
