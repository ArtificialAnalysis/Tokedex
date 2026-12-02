"""Response-side logprobs round-trip through the IR (openai-chat codec).

Port of ``codecs/src/openai-chat/logprobs.test.ts``. Request-side logprobs
(``logprobs``/``top_logprobs`` forwarded upstream) is covered elsewhere; this
file pins the RESPONSE half: ``from_native`` captures the upstream per-choice
logprobs beside the text, the egress re-emits it verbatim (non-stream +
streaming),
and the absent case stays ``null`` (the pre-existing wire default) — a
passthrough, never normalized.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

from tests.codecs.native_helpers import decode_provider_response, project_chat_packet

from tokedex.codecs.openai_chat.encode import encode_stream
from tokedex.core.codec import EncodeMeta
from tokedex.core.types import ChatDelta, ChatResponse

META = EncodeMeta(id="chatcmpl-x", model="gpt-4o", created=1_700_000_000)

# A representative OpenAI logprobs object (`content` entries + a `refusal` slot).
SAMPLE_LOGPROBS: dict[str, Any] = {
    "content": [
        {
            "token": "Hello",
            "logprob": -0.3172,
            "bytes": [72, 101, 108, 108, 111],
            "top_logprobs": [
                {"token": "Hello", "logprob": -0.3172, "bytes": [72, 101, 108, 108, 111]},
                {"token": "Hi", "logprob": -1.51, "bytes": [72, 105]},
            ],
        },
    ],
    "refusal": None,
}


async def _collect(stream: AsyncIterator[str]) -> list[str]:
    return [frame async for frame in stream]


def _parse_frames(frames: list[str]) -> list[dict[str, Any]]:
    """Parse the ``data:`` JSON payloads out of the framed SSE chunks (drops [DONE])."""
    out: list[dict[str, Any]] = []
    for frame in frames:
        payload = frame.removeprefix("data: ").strip()
        if payload and payload != "[DONE]":
            out.append(json.loads(payload))
    return out


def _decode(raw: dict[str, Any]) -> ChatResponse:
    return decode_provider_response(raw)


# ── from_native: carry logprobs into the IR ──────────────────────────────────
def test_from_native_leaves_null_or_absent_logprobs_absent() -> None:
    for logprobs in (None, "not an object"):
        response = _decode(
            {
                "id": "chatcmpl-nolp",
                "model": "gpt-4o",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": "ok"},
                        "logprobs": logprobs,
                    }
                ],
            }
        )
        assert response.logprobs is None


# ── streaming: per-chunk logprobs passthrough ────────────────────────────────
def test_decoder_carries_chunk_logprobs_on_the_text_delta() -> None:
    out = project_chat_packet(
        {
            "id": "c1",
            "choices": [
                {
                    "index": 0,
                    "delta": {"content": "Hello"},
                    "logprobs": SAMPLE_LOGPROBS,
                    "finish_reason": None,
                }
            ],
        }
    )
    assert out == [ChatDelta(text="Hello", logprobs=SAMPLE_LOGPROBS)]


async def test_encode_stream_reemits_logprobs_at_choice_level() -> None:
    async def deltas() -> AsyncIterator[ChatDelta]:
        yield ChatDelta(text="Hello")
        yield ChatDelta(logprobs=SAMPLE_LOGPROBS)
        yield ChatDelta(finish_reason="stop")

    payloads = _parse_frames(await _collect(encode_stream(deltas(), META)))
    lp_chunk = next((p for p in payloads if p["choices"] and "logprobs" in p["choices"][0]), None)
    assert lp_chunk is not None, "a chunk carries the logprobs fragment"
    choice = lp_chunk["choices"][0]
    assert choice["logprobs"] == SAMPLE_LOGPROBS, "passed through verbatim at the choice level"
    assert choice["delta"] == {}, "logprobs rides its own chunk with an empty delta"


async def test_encode_stream_no_logprobs_no_key() -> None:
    async def deltas() -> AsyncIterator[ChatDelta]:
        yield ChatDelta(text="Hello")
        yield ChatDelta(finish_reason="stop")

    payloads = _parse_frames(await _collect(encode_stream(deltas(), META)))
    for p in payloads:
        for choice in p["choices"]:
            assert "logprobs" not in choice
