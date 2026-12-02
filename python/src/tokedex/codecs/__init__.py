"""Protocol framing codecs; shared native execution is in codecs.canonical."""

from tokedex.codecs.openai_chat import (
    CANONICAL_KEYS,
    CHAT_ROUTING_EXTENSION_KEYS,
    OpenAiChatDecoded,
    OpenAiChatExtra,
    WireParseError,
    decode_request,
    encode_response,
    encode_stream,
    openai_chat_codec,
)

__all__ = [
    "CANONICAL_KEYS",
    "CHAT_ROUTING_EXTENSION_KEYS",
    "OpenAiChatDecoded",
    "OpenAiChatExtra",
    "WireParseError",
    "decode_request",
    "encode_response",
    "encode_stream",
    "openai_chat_codec",
]
