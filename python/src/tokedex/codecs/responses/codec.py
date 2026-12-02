"""The OpenAI Responses SERVER-direction codec bundle.

Port of ``codecs/src/responses/codec.ts``. The bundle a gateway composer consumes
(``decode_request`` / ``encode_response`` / ``encode_stream``). Responses is
SERVER-ONLY + LANE-LESS: there is no client inverse and no metadata-lane overlay,
so this bundle IS the whole transformation — the gateway egress re-exports it
verbatim. The malformed-input ``WireParseError`` → 400 mapping + the
``previous_response_id`` store lookup + the store persist stay gateway-edge
concerns. Keyed by PROTOCOL, never provider; route-blind.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterable
from typing import Any

from tokedex.codecs.responses.decode_request import ResponsesExtra, decode_request
from tokedex.codecs.responses.encode import encode_response, encode_stream
from tokedex.core.codec import Codec, Decoded, EncodeMeta
from tokedex.core.types import ChatDelta, ChatResponse

__all__ = ["responses_codec"]


class _ResponsesCodec:
    """Concrete :class:`~tokedex.core.codec.Codec` impl delegating to the free
    server-direction functions."""

    def decode_request(self, raw: Any) -> Decoded[ResponsesExtra]:
        return decode_request(raw)

    def encode_response(self, response: ChatResponse, meta: EncodeMeta) -> dict[str, Any]:
        return encode_response(response, meta)

    def encode_stream(
        self, deltas: AsyncIterable[ChatDelta], meta: EncodeMeta
    ) -> AsyncGenerator[str]:
        return encode_stream(deltas, meta)


#: The OpenAI Responses server-direction codec bundle.
responses_codec: Codec[ResponsesExtra, dict[str, Any]] = _ResponsesCodec()
