"""Tool-call signature interop through the Anthropic dialect — port of
``codecs/src/anthropic/thought-signature.test.ts``.

Egress puts the opaque ``ToolCall.signature`` on the ``tool_use`` block as
``signature`` — the dialect's own ``thinking.signature`` precedent, deliberately
NOT the OpenAI dialects' ``extra_content`` spelling — so clients that echo
content blocks verbatim round-trip it back; ingress reads it back off that field
onto ``ToolCall.signature``. Canonical PROVIDER egress refuses foreign per-call
signatures rather than silently dropping replay state. This differs from the
legacy translator's ``toNative`` API, which drops those signatures.
See ``codecs/shared/tool_call_signature.py`` for the cross-dialect note and the
presence rule (empty means absent).
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterable, AsyncIterator
from typing import Any, cast

import pytest
from tests.codecs.native_helpers import encode_messages_request

from tokedex.codecs.anthropic.decode_request import decode_request
from tokedex.codecs.anthropic.encode import encode_response, encode_stream
from tokedex.core.codec import EncodeMeta
from tokedex.core.ir import FidelityError
from tokedex.core.types import (
    AssistantMessage,
    ChatDelta,
    ChatRequest,
    ChatResponse,
    ToolCall,
    ToolCallDelta,
    Usage,
)

_META = EncodeMeta(id="msg_x", model="gemini-3-pro", created=1_700_000_000)


def _base(tool_calls: list[ToolCall]) -> ChatResponse:
    return ChatResponse(
        id="msg_x",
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


def _assistant_tool_call(decoded: Any) -> ToolCall:
    msg = decoded.request.messages[0]
    assert isinstance(msg, AssistantMessage)
    assert msg.tool_calls is not None
    return msg.tool_calls[0]


# ── egress (non-stream) ──────────────────────────────────────────────────────


def test_encode_emits_signature_on_a_signed_tool_use_block() -> None:
    wire = encode_response(
        _base(
            [ToolCall(id="toolu_0", name="record_result", arguments={"v": 1}, signature="SIG==")]
        ),
        _META,
    )
    block = cast("list[dict[str, Any]]", wire["content"])[0]
    assert block["type"] == "tool_use"
    assert block["signature"] == "SIG=="


def test_encode_omits_signature_for_an_unsigned_tool_use_block() -> None:
    wire = encode_response(
        _base([ToolCall(id="toolu_0", name="record_result", arguments={"v": 1})]),
        _META,
    )
    block = cast("list[dict[str, Any]]", wire["content"])[0]
    assert block["type"] == "tool_use"
    assert "signature" not in block


def test_encode_treats_an_empty_signature_as_absent() -> None:
    wire = encode_response(
        _base([ToolCall(id="toolu_0", name="record_result", arguments={"v": 1}, signature="")]),
        _META,
    )
    assert "signature" not in cast("list[dict[str, Any]]", wire["content"])[0]


# ── egress (streaming) ───────────────────────────────────────────────────────


async def test_stream_carries_the_signature_on_the_opening_content_block_start() -> None:
    payloads = await _collect_data_payloads(
        encode_stream(
            _stream(
                [
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(
                            index=0, id="toolu_0", name="record_result", signature="SIG=="
                        )
                    ),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"v":1}')),
                    ChatDelta(finish_reason="tool_calls"),
                ]
            ),
            _META,
        )
    )
    start = next(
        p
        for p in payloads
        if p["type"] == "content_block_start" and p["content_block"]["type"] == "tool_use"
    )
    assert start["content_block"]["signature"] == "SIG=="


async def test_stream_deliberately_ignores_a_signature_after_the_opening_delta() -> None:
    payloads = await _collect_data_payloads(
        encode_stream(
            _stream(
                [
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(index=0, id="toolu_0", name="record_result")
                    ),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"v":')),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, signature="LATE==")),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk="1}")),
                    ChatDelta(finish_reason="tool_calls"),
                ]
            ),
            _META,
        )
    )
    start = next(
        p
        for p in payloads
        if p["type"] == "content_block_start" and p["content_block"]["type"] == "tool_use"
    )
    assert "signature" not in start["content_block"]
    assert [
        payload["delta"]["partial_json"]
        for payload in payloads
        if payload["type"] == "content_block_delta"
    ] == ['{"v":', "1}"]


async def test_stream_omits_signature_for_an_unsigned_call() -> None:
    payloads = await _collect_data_payloads(
        encode_stream(
            _stream(
                [
                    ChatDelta(
                        tool_call_delta=ToolCallDelta(index=0, id="toolu_0", name="record_result")
                    ),
                    ChatDelta(tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"v":1}')),
                    ChatDelta(finish_reason="tool_calls"),
                ]
            ),
            _META,
        )
    )
    start = next(
        p
        for p in payloads
        if p["type"] == "content_block_start" and p["content_block"]["type"] == "tool_use"
    )
    assert "signature" not in start["content_block"]


async def test_stream_treats_an_empty_opening_signature_exactly_like_absent() -> None:
    async def encode(signature: str | None) -> list[dict[str, Any]]:
        return await _collect_data_payloads(
            encode_stream(
                _stream(
                    [
                        ChatDelta(
                            tool_call_delta=ToolCallDelta(
                                index=0,
                                id="toolu_0",
                                name="record_result",
                                signature=signature,
                            )
                        ),
                        ChatDelta(
                            tool_call_delta=ToolCallDelta(index=0, arguments_chunk='{"v":1}')
                        ),
                        ChatDelta(finish_reason="tool_calls"),
                    ]
                ),
                _META,
            )
        )

    absent = await encode(None)
    empty = await encode("")
    assert empty == absent


# ── ingress ──────────────────────────────────────────────────────────────────


def test_decode_reads_tool_use_signature_back_onto_tool_call_signature() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "toolu_0",
                            "name": "record_result",
                            "input": {"v": 1},
                            "signature": "SIG==",
                        }
                    ],
                }
            ],
        }
    )
    assert _assistant_tool_call(decoded).signature == "SIG=="


def test_decode_tool_use_without_signature_has_no_signature() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": [{"type": "tool_use", "id": "toolu_0", "name": "f", "input": {}}],
                }
            ],
        }
    )
    assert _assistant_tool_call(decoded).signature is None


def test_decode_treats_an_empty_signature_as_absent() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "toolu_0",
                            "name": "f",
                            "input": {},
                            "signature": "",
                        }
                    ],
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
                    id="toolu_0", name="record_result", arguments={"v": 1}, signature="ROUNDTRIP=="
                )
            ]
        ),
        _META,
    )
    # A verbatim-echoing client replays the assistant content blocks as-is.
    decoded = decode_request(
        {"model": "m", "messages": [{"role": "assistant", "content": wire["content"]}]}
    )
    assert _assistant_tool_call(decoded).signature == "ROUNDTRIP=="


# ── canonical provider egress refuses foreign signatures ────────────────────


def test_provider_egress_refuses_a_foreign_per_call_signature() -> None:
    # Canonical replay must refuse foreign state, not silently strip it as the
    # legacy translator does. The same unsigned call remains a native control.
    request = ChatRequest.model_validate(
        {
            "model": "claude-3-5-haiku-latest",
            "messages": [
                {
                    "role": "assistant",
                    "content": "",
                    "toolCalls": [
                        {
                            "id": "toolu_1",
                            "name": "get_weather",
                            "arguments": {"city": "Tokyo"},
                            "signature": "c2lnLTEyMw==",
                        }
                    ],
                }
            ],
        }
    )
    with pytest.raises(FidelityError) as caught:
        encode_messages_request(request)
    assert caught.value.phase == "request"
    assert str(caught.value) == (
        "Canonical mapping is unsupported ($.input[0]: function call metadata/replay state)"
    )
    assert [
        issue.model_dump(by_alias=True, exclude_unset=True) for issue in caught.value.issues
    ] == [
        {
            "path": "$.input[0]",
            "feature": "function call metadata/replay state",
            "fidelity": "unsupported",
        }
    ]

    unsigned = request.model_dump(by_alias=True, exclude_unset=True)
    del unsigned["messages"][0]["toolCalls"][0]["signature"]
    body = encode_messages_request(ChatRequest.model_validate(unsigned))
    assert "c2lnLTEyMw==" not in json.dumps(body)
    # Without foreign state, the native tool_use block is intact.
    blocks = cast("list[dict[str, Any]]", body["messages"][0]["content"])
    assert blocks[0] == {
        "type": "tool_use",
        "id": "toolu_1",
        "name": "get_weather",
        "input": {"city": "Tokyo"},
    }
