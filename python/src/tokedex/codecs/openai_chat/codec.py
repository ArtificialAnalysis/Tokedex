"""OpenAI Chat Completions server-direction codec bundle."""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterable
from typing import Any

from tokedex.codecs.openai_chat.decode_request import OpenAiChatExtra, decode_request
from tokedex.codecs.openai_chat.encode import encode_response, encode_stream
from tokedex.core.codec import Codec, Decoded, EncodeMeta
from tokedex.core.types import ChatDelta, ChatResponse

__all__ = ["openai_chat_codec"]


class _OpenAiChatCodec:
    def decode_request(self, raw: Any) -> Decoded[OpenAiChatExtra]:
        return decode_request(raw)

    def encode_response(self, response: ChatResponse, meta: EncodeMeta) -> dict[str, Any]:
        return encode_response(response, meta)

    def encode_stream(
        self, deltas: AsyncIterable[ChatDelta], meta: EncodeMeta
    ) -> AsyncGenerator[str]:
        return encode_stream(deltas, meta)


openai_chat_codec: Codec[OpenAiChatExtra, dict[str, Any]] = _OpenAiChatCodec()
