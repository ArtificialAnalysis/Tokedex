"""OpenAI Chat gateway framing and reviewed host composition."""

from tokedex.codecs.openai_chat.codec import openai_chat_codec
from tokedex.codecs.openai_chat.decode_request import (
    CANONICAL_KEYS,
    CHAT_ROUTING_EXTENSION_KEYS,
    OpenAiChatDecoded,
    OpenAiChatExtra,
    decode_request,
)
from tokedex.codecs.openai_chat.encode import encode_response, encode_stream
from tokedex.codecs.openai_chat.metadata import extract_provider_metadata
from tokedex.codecs.shared.errors import WireParseError
from tokedex.core.sse import SseRecord, frame_sse

__all__ = [
    "CANONICAL_KEYS",
    "CHAT_ROUTING_EXTENSION_KEYS",
    "OpenAiChatDecoded",
    "OpenAiChatExtra",
    "SseRecord",
    "WireParseError",
    "decode_request",
    "encode_response",
    "encode_stream",
    "extract_provider_metadata",
    "frame_sse",
    "openai_chat_codec",
]
