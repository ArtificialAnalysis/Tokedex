"""Public surface for ``tokedex.codecs.responses`` — the single home for the
OpenAI Responses protocol's wire⇄IR transformation. SERVER-ONLY: no provider
speaks the Responses API upstream, so there are no client directions and no
provider repoint. The gateway imports the SERVER directions (``decode_request`` /
``encode_response`` / ``encode_stream``) + the ``responses_codec`` bundle. Keyed
by protocol, never provider.
"""

from __future__ import annotations

from tokedex.codecs.responses.codec import responses_codec
from tokedex.codecs.responses.decode_request import (
    ResponsesDecoded,
    ResponsesExtra,
    decode_request,
)
from tokedex.codecs.responses.encode import encode_response, encode_stream
from tokedex.codecs.shared.errors import WireParseError

__all__ = [
    "ResponsesDecoded",
    "ResponsesExtra",
    "WireParseError",
    "decode_request",
    "encode_response",
    "encode_stream",
    "responses_codec",
]
