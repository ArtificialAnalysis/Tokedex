"""The Anthropic Messages SERVER-direction codec bundle.

Port of ``codecs/src/anthropic/codec.ts``. The bundle a gateway composer consumes
(``decode_request`` / ``encode_response`` / ``encode_stream``). It carries the
BASE (route-blind) ``encode_response``; the gateway layers the outbound
metadata-lane overlay atop it gateway-side, so the bundle itself stays
provider-blind. The malformed-input ``WireParseError`` → 400 mapping is a
gateway-edge concern. Keyed by PROTOCOL, never provider.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterable
from typing import Any

from tokedex.codecs.anthropic.decode_request import AnthropicExtra, decode_request
from tokedex.codecs.anthropic.encode import encode_response, encode_stream
from tokedex.core.codec import Codec, Decoded, EncodeMeta
from tokedex.core.types import ChatDelta, ChatResponse

__all__ = ["anthropic_codec"]


class _AnthropicCodec:
    """Concrete :class:`~tokedex.core.codec.Codec` impl delegating to the free
    server-direction functions."""

    def decode_request(self, raw: Any) -> Decoded[AnthropicExtra]:
        return decode_request(raw)

    def encode_response(self, response: ChatResponse, meta: EncodeMeta) -> dict[str, Any]:
        return encode_response(response, meta)

    def encode_stream(
        self, deltas: AsyncIterable[ChatDelta], meta: EncodeMeta
    ) -> AsyncGenerator[str]:
        return encode_stream(deltas, meta)


#: The Anthropic Messages server-direction codec bundle.
anthropic_codec: Codec[AnthropicExtra, dict[str, Any]] = _AnthropicCodec()
