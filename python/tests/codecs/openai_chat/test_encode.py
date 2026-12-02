"""codecs.openai_chat.encode — IR → OpenAI Chat Completions wire (egress).

Ports the egress behaviour of ``codecs/src/openai-chat/encode.ts``: non-stream
``chat.completion`` shaping and the ``chat.completion.chunk`` SSE sequence
(leading role chunk → content/tool-call chunks → finish chunk → optional usage
chunk → ``[DONE]``). A round-trip re-decodes the emitted stream through the
stream decoder.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator

from tokedex.codecs.openai_chat.encode import encode_response, encode_stream
from tokedex.core.codec import EncodeMeta
from tokedex.core.types import ChatDelta, ChatResponse, ToolCall, Usage

META = EncodeMeta(id="resp-1", model="public-model", created=1_700_000_000)


def _response(**overrides: object) -> ChatResponse:
    base: dict[str, object] = {
        "id": "chatcmpl-1",
        "provider": "openai",
        "model": "upstream-model",
        "text": "Hello!",
        "tool_calls": [],
        "finish_reason": "stop",
        "usage": Usage(input_tokens=4, output_tokens=1, total_tokens=5),
    }
    base.update(overrides)
    return ChatResponse.model_validate(base)


# ── encode_response ──────────────────────────────────────────────────────────


def test_encode_response_tool_calls_set_content_null() -> None:
    wire = encode_response(
        _response(
            text="",
            finish_reason="tool_calls",
            tool_calls=[ToolCall(id="c1", name="get_weather", arguments={"city": "Tokyo"})],
        ),
        META,
    )
    message = wire["choices"][0]["message"]
    assert message["content"] is None
    assert message["tool_calls"] == [
        {
            "id": "c1",
            "type": "function",
            "function": {"name": "get_weather", "arguments": '{"city":"Tokyo"}'},
        }
    ]


def test_encode_response_carries_thought_signature_in_namespaced_field() -> None:
    # TP1 (response egress): a Gemini per-call signature rides
    # extra_content.google.thought_signature on the wire tool-call.
    wire = encode_response(
        _response(
            text="",
            finish_reason="tool_calls",
            tool_calls=[
                ToolCall(id="c1", name="get_weather", arguments={"city": "Tokyo"}, signature="c2ln")
            ],
        ),
        META,
    )
    tc = wire["choices"][0]["message"]["tool_calls"][0]
    assert tc["extra_content"] == {"google": {"thought_signature": "c2ln"}}


def test_encode_response_emits_reasoning_content_and_usage_details() -> None:
    wire = encode_response(
        _response(
            reasoning="because",
            usage=Usage(
                input_tokens=2,
                output_tokens=3,
                total_tokens=5,
                cached_input_tokens=1,
                reasoning_output_tokens=2,
            ),
        ),
        META,
    )
    assert wire["choices"][0]["message"]["reasoning_content"] == "because"
    assert wire["usage"]["prompt_tokens_details"] == {"cached_tokens": 1}
    assert wire["usage"]["completion_tokens_details"] == {"reasoning_tokens": 2}


# ── encode_stream ────────────────────────────────────────────────────────────


async def _collect(deltas: list[ChatDelta]) -> list[str]:
    async def src() -> AsyncIterator[ChatDelta]:
        for d in deltas:
            yield d

    return [frame async for frame in encode_stream(src(), META)]


async def test_encode_stream_sequence() -> None:
    frames = await _collect(
        [
            ChatDelta(text="Hello"),
            ChatDelta(text="!"),
            ChatDelta(finish_reason="stop"),
            ChatDelta(usage=Usage(input_tokens=4, output_tokens=2, total_tokens=6)),
        ]
    )
    # Leading role chunk, two content chunks, a finish chunk, a usage chunk, [DONE].
    assert frames[0] == (
        'data: {"id":"resp-1","object":"chat.completion.chunk","created":1700000000,'
        '"model":"public-model","choices":[{"index":0,"delta":{"role":"assistant"},'
        '"finish_reason":null}]}\n\n'
    )
    assert frames[-1] == "data: [DONE]\n\n"

    payloads = [json.loads(f[len("data: ") :]) for f in frames[1:-1]]
    assert payloads[0]["choices"][0]["delta"] == {"content": "Hello"}
    assert payloads[1]["choices"][0]["delta"] == {"content": "!"}
    assert payloads[2]["choices"][0]["finish_reason"] == "stop"
    assert payloads[3]["choices"] == []
    assert payloads[3]["usage"] == {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}


async def test_encode_stream_no_usage_omits_usage_chunk() -> None:
    frames = await _collect([ChatDelta(text="hi"), ChatDelta(finish_reason="stop")])
    # role, content, finish, [DONE] — no empty-choices usage chunk.
    assert frames[-1] == "data: [DONE]\n\n"
    assert all('"usage"' not in f for f in frames)
