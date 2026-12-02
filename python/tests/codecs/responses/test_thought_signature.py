"""Tool-call signature interop through the Responses dialect — port of
``codecs/src/responses/thought-signature.test.ts``.

Egress puts the opaque ``ToolCall.signature`` on the ``function_call`` item at
the SAME ``extra_content.google.thought_signature`` path as the openai-chat
dialect, so the standard Responses tool loop (echo the ``function_call`` item +
append ``function_call_output``) round-trips it back; ingress reads it back off
that path onto ``ToolCall.signature``. See
``codecs/shared/tool_call_signature.py`` for the shape rationale, the presence
rule (empty means absent), and the tripwire.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterable, AsyncIterator
from typing import Any, cast

from tokedex.codecs.responses.decode_request import decode_request
from tokedex.codecs.responses.encode import encode_response, encode_stream
from tokedex.core.codec import EncodeMeta
from tokedex.core.types import (
    AssistantMessage,
    ChatDelta,
    ChatResponse,
    ToolCall,
    ToolCallDelta,
    Usage,
)

_META = EncodeMeta(id="resp_x", model="gemini-3-pro", created=1_700_000_000)
_EXTRA = {"google": {"thought_signature": "SIG=="}}


def _base(tool_calls: list[ToolCall]) -> ChatResponse:
    return ChatResponse(
        id="resp_x",
        provider="google",
        model="gemini-3-pro",
        text="",
        tool_calls=tool_calls,
        finish_reason="tool_calls",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )


async def _stream(deltas: list[ChatDelta]) -> AsyncIterator[ChatDelta]:
    for delta in deltas:
        yield delta


async def _collect_data_payloads(frames: AsyncIterable[str]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    async for frame in frames:
        for line in frame.split("\n"):
            if line.startswith("data: "):
                out.append(cast("dict[str, Any]", json.loads(line[len("data: ") :])))
    return out


def _function_call_item(wire: dict[str, Any]) -> dict[str, Any]:
    items = cast("list[dict[str, Any]]", wire["output"])
    return next(item for item in items if item["type"] == "function_call")


def _assistant_tool_call(decoded: Any) -> ToolCall:
    msg = decoded.request.messages[0]
    assert isinstance(msg, AssistantMessage)
    assert msg.tool_calls is not None
    return msg.tool_calls[0]


# ── egress (non-stream) ──────────────────────────────────────────────────────


def test_encode_treats_an_empty_signature_as_absent() -> None:
    wire = encode_response(
        _base([ToolCall(id="call_0", name="record_result", arguments={"v": 1}, signature="")]),
        _META,
    )
    assert "extra_content" not in _function_call_item(wire)


# ── egress (streaming) ───────────────────────────────────────────────────────


async def test_stream_carries_the_signature_on_added_done_and_the_completed_response() -> None:
    payloads = await _collect_data_payloads(
        encode_stream(
            _stream(
                [
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(
                            index=0, id="call_0", name="record_result", signature="SIG=="
                        )
                    ),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"v":1}')),
                    ChatDelta(finish_reason="tool_calls"),
                ]
            ),
            _META,
        )
    )
    added = next(p for p in payloads if p["type"] == "response.output_item.added")
    done = next(p for p in payloads if p["type"] == "response.output_item.done")
    assert added["item"]["extra_content"] == _EXTRA
    assert done["item"]["extra_content"] == _EXTRA

    completed = next(p for p in payloads if p["type"] == "response.completed")
    output = cast("list[dict[str, Any]]", completed["response"]["output"])
    fc = next(item for item in output if item["type"] == "function_call")
    assert fc["extra_content"] == _EXTRA


async def test_stream_later_delta_signature_updates_the_state() -> None:
    # A signature arriving on a LATER delta than the opening frame still lands:
    # it updates the stored per-tool state, so `output_item.done` and the
    # assembled `response.completed` carry it. The already-emitted
    # `output_item.added` stays key-less — frames are not rewritten after the
    # fact. (Parity pin: TS `responses/thought-signature.test.ts`.)
    payloads = await _collect_data_payloads(
        encode_stream(
            _stream(
                [
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(index=0, id="call_0", name="record_result")
                    ),
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(
                            index=0, arguments_chunk='{"v":1}', signature="LATE=="
                        )
                    ),
                    ChatDelta(finish_reason="tool_calls"),
                ]
            ),
            _META,
        )
    )
    late = {"google": {"thought_signature": "LATE=="}}
    added = next(p for p in payloads if p["type"] == "response.output_item.added")
    assert "extra_content" not in added["item"]
    done = next(p for p in payloads if p["type"] == "response.output_item.done")
    assert done["item"]["extra_content"] == late

    completed = next(p for p in payloads if p["type"] == "response.completed")
    output = cast("list[dict[str, Any]]", completed["response"]["output"])
    fc = next(item for item in output if item["type"] == "function_call")
    assert fc["extra_content"] == late


async def test_stream_empty_later_signature_does_not_clobber_the_stored_one() -> None:
    # The presence rule applies to the streaming STATE UPDATE, not just the emit:
    # an empty-string signature means "absent", and absent must never erase a
    # signature the stream already established. Getting this wrong silently drops
    # a real Gemini signature and 400s the client's turn 2.
    payloads = await _collect_data_payloads(
        encode_stream(
            _stream(
                [
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(
                            index=0, id="call_0", name="record_result", signature="KEEP=="
                        )
                    ),
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(
                            index=0, arguments_chunk='{"v":1}', signature=""
                        )
                    ),
                    ChatDelta(finish_reason="tool_calls"),
                ]
            ),
            _META,
        )
    )
    keep = {"google": {"thought_signature": "KEEP=="}}
    done = next(p for p in payloads if p["type"] == "response.output_item.done")
    assert done["item"]["extra_content"] == keep

    completed = next(p for p in payloads if p["type"] == "response.completed")
    output = cast("list[dict[str, Any]]", completed["response"]["output"])
    fc = next(item for item in output if item["type"] == "function_call")
    assert fc["extra_content"] == keep


# ── ingress ──────────────────────────────────────────────────────────────────


def test_decode_reads_extra_content_back_onto_tool_call_signature() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "input": [
                {
                    "type": "function_call",
                    "call_id": "call_0",
                    "name": "record_result",
                    "arguments": '{"v":1}',
                    "extra_content": {"google": {"thought_signature": "SIG=="}},
                },
                {"type": "function_call_output", "call_id": "call_0", "output": "ok"},
            ],
        }
    )
    assert _assistant_tool_call(decoded).signature == "SIG=="


def test_decode_function_call_item_without_extra_content_has_no_signature() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "input": [
                {"type": "function_call", "call_id": "call_0", "name": "f", "arguments": "{}"}
            ],
        }
    )
    assert _assistant_tool_call(decoded).signature is None


def test_decode_treats_an_empty_signature_as_absent() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "input": [
                {
                    "type": "function_call",
                    "call_id": "call_0",
                    "name": "f",
                    "arguments": "{}",
                    "extra_content": {"google": {"thought_signature": ""}},
                }
            ],
        }
    )
    assert _assistant_tool_call(decoded).signature is None


def test_full_round_trip_egress_signature_client_echo_ingress_verbatim() -> None:
    wire = encode_response(
        _base(
            [
                ToolCall(
                    id="call_0", name="record_result", arguments={"v": 1}, signature="ROUNDTRIP=="
                )
            ]
        ),
        _META,
    )
    # The standard Responses tool loop replays the function_call item as-is.
    decoded = decode_request({"model": "m", "input": [_function_call_item(wire)]})
    assert _assistant_tool_call(decoded).signature == "ROUNDTRIP=="
