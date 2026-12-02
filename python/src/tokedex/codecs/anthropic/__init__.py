"""Anthropic gateway framing and cache placement over the shared canonical engine."""

from tokedex.codecs.anthropic.cache_breakpoints import apply_anthropic_cache_breakpoints
from tokedex.codecs.anthropic.codec import anthropic_codec
from tokedex.codecs.anthropic.decode_request import (
    AnthropicDecoded,
    AnthropicExtra,
    decode_request,
)
from tokedex.codecs.anthropic.encode import encode_response, encode_stream
from tokedex.codecs.anthropic.metadata import extract_provider_metadata
from tokedex.codecs.shared.errors import WireParseError

__all__ = [
    "AnthropicDecoded",
    "AnthropicExtra",
    "WireParseError",
    "anthropic_codec",
    "apply_anthropic_cache_breakpoints",
    "decode_request",
    "encode_response",
    "encode_stream",
    "extract_provider_metadata",
]
