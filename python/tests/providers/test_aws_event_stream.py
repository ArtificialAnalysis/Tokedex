"""The event-stream port reproduces the shared vectors and keeps the TypeScript refusals."""

from __future__ import annotations

import base64
import json
from typing import Any

import pytest

from tokedex.conformance import vectors_root
from tokedex.providers.aws_event_stream import (
    AwsEventStreamDecoder,
    AwsEventStreamError,
    AwsEventStreamMessage,
    decode_aws_event_stream,
)

VECTORS: dict[str, Any] = json.loads(
    (vectors_root() / "aws-event-stream/frames.json").read_text(encoding="utf-8")
)


def plain(message: AwsEventStreamMessage) -> dict[str, Any]:
    def value(header_type: str, raw: object) -> object:
        if isinstance(raw, bytes):
            return base64.b64encode(raw).decode()
        if header_type in ("long", "timestamp"):
            return str(raw)
        return raw

    return {
        "payload": base64.b64encode(message.payload).decode(),
        "headers": {
            name: {"type": header.type, "value": value(header.type, header.value)}
            for name, header in message.headers.items()
        },
    }


@pytest.mark.parametrize("vector", VECTORS["valid"], ids=lambda vector: vector["name"])
def test_decodes_every_shared_vector_whole_and_split_at_every_byte(vector: dict[str, Any]) -> None:
    data = base64.b64decode(vector["bytes"])
    assert [plain(message) for message in decode_aws_event_stream(data)] == vector["messages"]
    for split in range(1, len(data)):
        decoder = AwsEventStreamDecoder()
        messages = decoder.push(data[:split]) + decoder.push(data[split:])
        decoder.end()
        assert [plain(message) for message in messages] == vector["messages"], split


@pytest.mark.parametrize(
    "vector", VECTORS["invalid"] + VECTORS["truncated"], ids=lambda vector: vector["name"]
)
def test_refuses_a_corrupt_malformed_or_truncated_stream(vector: dict[str, Any]) -> None:
    with pytest.raises(AwsEventStreamError):
        decode_aws_event_stream(base64.b64decode(vector["bytes"]))


@pytest.mark.parametrize("vector", VECTORS["preludeRefusals"], ids=lambda vector: vector["name"])
def test_refuses_a_bad_prelude_from_its_12_bytes_alone(vector: dict[str, Any]) -> None:
    prelude = base64.b64decode(vector["bytes"])
    assert len(prelude) == 12
    with pytest.raises(AwsEventStreamError):
        AwsEventStreamDecoder().push(prelude)


def _bedrock_chunk(inner: bytes) -> AwsEventStreamMessage:
    import binascii
    import struct

    headers = b"".join(
        bytes([len(name)]) + name + b"\x07" + struct.pack(">H", len(value)) + value
        for name, value in ((b":event-type", b"chunk"), (b":message-type", b"event"))
    )
    payload = json.dumps({"bytes": base64.b64encode(inner).decode()}).encode()
    prelude = struct.pack(">II", 12 + len(headers) + len(payload) + 4, len(headers))
    body = prelude + struct.pack(">I", binascii.crc32(prelude)) + headers + payload
    (message,) = decode_aws_event_stream(body + struct.pack(">I", binascii.crc32(body)))
    return message


def test_a_bedrock_chunk_with_a_non_json_constant_is_malformed() -> None:
    from tokedex.providers.aws_event_stream import bedrock_messages_record

    assert bedrock_messages_record(_bedrock_chunk(b'{"type":"ping"}')) is not None
    for constant in (b"NaN", b"Infinity", b"-Infinity"):
        with pytest.raises(AwsEventStreamError):
            bedrock_messages_record(_bedrock_chunk(b'{"type":"ping","n":' + constant + b"}"))
