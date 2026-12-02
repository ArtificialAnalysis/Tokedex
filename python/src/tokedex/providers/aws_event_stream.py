"""AWS event-stream framing (``application/vnd.amazon.eventstream``), as Bedrock streams responses.

The port of TypeScript's ``core/src/provider-utils/aws-event-stream.ts``. Each message is a
12-byte prelude (total length, headers length, prelude CRC32), typed headers, a payload and
a CRC32 over everything before it. Every SDK reproduces
``conformance/vectors/aws-event-stream/frames.json``.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
import struct
import uuid
from collections.abc import AsyncIterable, AsyncIterator
from dataclasses import dataclass
from typing import Literal, cast

from tokedex.core.sse import SseRecord

__all__ = [
    "AwsEventStreamDecoder",
    "AwsEventStreamError",
    "AwsEventStreamHeader",
    "AwsEventStreamMessage",
    "bedrock_messages_record",
    "bedrock_messages_records",
    "ConverseStreamFault",
    "converse_record",
    "converse_records",
    "decode_aws_event_stream",
]

_PRELUDE = 12
_MINIMUM = _PRELUDE + 4
# A local memory bound, not a protocol check: the largest legal frame under
# https://smithy.io/2.0/aws/amazon-eventstream.html (a 24 MiB payload, 128 KiB of encoded
# headers, the prelude and the message CRC). Clients must not enforce the payload and header
# limits themselves, so no legal frame is refused.
_MAX_FRAME = 24 * 1024 * 1024 + 128 * 1024 + _MINIMUM
# Header names are 1..255 bytes and string and byte-array values 1..32767.
_MAX_VALUE = 32767

HeaderType = Literal[
    "boolean", "byte", "short", "integer", "long", "timestamp", "bytes", "string", "uuid"
]


class AwsEventStreamError(ValueError):
    """A malformed, oversized or truncated event stream."""


@dataclass(frozen=True)
class AwsEventStreamHeader:
    """One header value with its wire type."""

    type: HeaderType
    value: bool | int | bytes | str


@dataclass(frozen=True)
class AwsEventStreamMessage:
    """One decoded message: headers by name, payload bytes uninterpreted."""

    headers: dict[str, AwsEventStreamHeader]
    payload: bytes

    def string(self, name: str) -> str | None:
        """A string header's value, or None."""
        header = self.headers.get(name)
        return header.value if header is not None and header.type == "string" else None  # type: ignore[return-value]


_FIXED: dict[int, tuple[HeaderType, str]] = {
    2: ("byte", ">b"),
    3: ("short", ">h"),
    4: ("integer", ">i"),
    5: ("long", ">q"),
    8: ("timestamp", ">q"),
}


def _headers(block: bytes) -> dict[str, AwsEventStreamHeader]:
    headers: dict[str, AwsEventStreamHeader] = {}
    offset = 0

    def take(count: int) -> bytes:
        nonlocal offset
        if offset + count > len(block):
            raise AwsEventStreamError("event-stream header overruns its block")
        chunk = block[offset : offset + count]
        offset += count
        return chunk

    while offset < len(block):
        name_length = take(1)[0]
        if name_length == 0:
            raise AwsEventStreamError("event-stream header name is empty")
        try:
            name = take(name_length).decode("utf-8")
        except UnicodeDecodeError as error:
            raise AwsEventStreamError("event-stream header name is not UTF-8") from error
        kind = take(1)[0]
        header: AwsEventStreamHeader
        if kind in (0, 1):
            header = AwsEventStreamHeader("boolean", kind == 0)
        elif kind in _FIXED:
            label, fmt = _FIXED[kind]
            header = AwsEventStreamHeader(label, struct.unpack(fmt, take(struct.calcsize(fmt)))[0])
        elif kind in (6, 7):
            length = struct.unpack(">H", take(2))[0]
            if length == 0 or length > _MAX_VALUE:
                raise AwsEventStreamError("event-stream header value length out of range")
            raw = take(length)
            if kind == 6:
                header = AwsEventStreamHeader("bytes", raw)
            else:
                try:
                    header = AwsEventStreamHeader("string", raw.decode("utf-8"))
                except UnicodeDecodeError as error:
                    raise AwsEventStreamError("event-stream string is not UTF-8") from error
        elif kind == 9:
            header = AwsEventStreamHeader("uuid", str(uuid.UUID(bytes=take(16))))
        else:
            raise AwsEventStreamError(f"unknown event-stream header type {kind}")
        if name in headers:
            raise AwsEventStreamError("duplicate event-stream header")
        headers[name] = header
    return headers


def _checked_prelude(prelude: bytes) -> int:
    """Every refusal the 12-byte prelude alone decides; returns the frame's total length."""
    total, headers_length, prelude_crc = struct.unpack(">III", prelude)
    if binascii.crc32(prelude[:8]) != prelude_crc:
        raise AwsEventStreamError("event-stream prelude CRC mismatch")
    if total < _MINIMUM or total > _MAX_FRAME:
        raise AwsEventStreamError("event-stream message length out of range")
    if headers_length > total - _MINIMUM:
        raise AwsEventStreamError("event-stream headers overrun the message")
    return total


def _frame(data: bytes) -> AwsEventStreamMessage:
    """Decodes one complete frame whose prelude was already checked."""
    headers_length = struct.unpack(">I", data[4:8])[0]
    end = len(data) - 4
    if binascii.crc32(data[:end]) != struct.unpack(">I", data[end:])[0]:
        raise AwsEventStreamError("event-stream message CRC mismatch")
    return AwsEventStreamMessage(
        _headers(data[_PRELUDE : _PRELUDE + headers_length]), data[_PRELUDE + headers_length : end]
    )


class AwsEventStreamDecoder:
    """Push response bytes as they arrive and take the complete messages.

    The prelude is checked as soon as its 12 bytes arrive; each byte is then copied once,
    into a buffer of exactly the frame's declared length.
    """

    def __init__(self) -> None:
        self._prelude = bytearray()
        self._frame: bytearray | None = None
        self._total = 0

    def push(self, chunk: bytes) -> list[AwsEventStreamMessage]:
        """Appends bytes and returns every message they complete."""
        messages: list[AwsEventStreamMessage] = []
        view = memoryview(chunk)
        offset = 0
        while offset < len(view):
            if self._frame is None:
                count = min(_PRELUDE - len(self._prelude), len(view) - offset)
                self._prelude += view[offset : offset + count]
                offset += count
                if len(self._prelude) < _PRELUDE:
                    break
                self._total = _checked_prelude(bytes(self._prelude))
                self._frame = bytearray(self._prelude)
                self._prelude = bytearray()
            count = min(self._total - len(self._frame), len(view) - offset)
            self._frame += view[offset : offset + count]
            offset += count
            if len(self._frame) == self._total:
                frame, self._frame = bytes(self._frame), None
                messages.append(_frame(frame))
        return messages

    def end(self) -> None:
        """Refuses leftover bytes: the stream ended inside a message."""
        if self._prelude or self._frame is not None:
            raise AwsEventStreamError("event-stream ended inside a message")


def decode_aws_event_stream(data: bytes) -> list[AwsEventStreamMessage]:
    """Decodes a whole buffered event stream."""
    decoder = AwsEventStreamDecoder()
    messages = decoder.push(data)
    decoder.end()
    return messages


# Bedrock's documented stream exceptions, as the Anthropic error type that
# classifies them the same way. An unlisted one is a plain ``api_error``.
_EXCEPTION_TYPES = {
    "throttlingException": "rate_limit_error",
    "serviceUnavailableException": "overloaded_error",
    "validationException": "invalid_request_error",
    "internalServerException": "api_error",
    "modelStreamErrorException": "api_error",
    "modelTimeoutException": "api_error",
}
_BASE64 = re.compile(r"(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?")


def _field(value: object, name: str) -> object:
    return cast("dict[str, object]", value).get(name) if isinstance(value, dict) else None


def _malformed() -> AwsEventStreamError:
    return AwsEventStreamError("Bedrock stream chunk is malformed")


def _text(data: bytes) -> str:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise _malformed() from error


# The deepest container nesting a chunk may use: serde_json's limit, which Rust
# enforces, so the three SDKs refuse the same chunks on every Python version.
MAX_JSON_DEPTH = 127


def _within_depth(source: str) -> bool:
    depth = 0
    in_string = escaped = False
    for character in source:
        if in_string:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == '"':
                in_string = False
        elif character == '"':
            in_string = True
        elif character in "[{":
            depth += 1
            if depth > MAX_JSON_DEPTH:
                return False
        elif character in "]}":
            depth -= 1
    return True


def _constant(name: str) -> object:
    raise ValueError(f"{name} is not JSON")


def _json(source: str) -> object:
    """Strict JSON: no NaN or Infinity, and no nesting deeper than ``MAX_JSON_DEPTH``,
    checked before parsing so no Python version's recursion behavior decides it."""
    if not _within_depth(source):
        raise _malformed()
    try:
        return json.loads(source, parse_constant=_constant)
    except (ValueError, RecursionError) as error:
        raise _malformed() from error


def _base64(source: str) -> bytes:
    """Canonical padded base64 only: nonzero padding bits are refused."""
    if _BASE64.fullmatch(source) is None:
        raise _malformed()
    raw = base64.b64decode(source)
    if base64.b64encode(raw).decode("ascii") != source:
        raise _malformed()
    return raw


def _required(message: AwsEventStreamMessage, name: str) -> str:
    """A header the message type requires: present, and a string."""
    value = message.string(name)
    if value is None:
        raise _malformed()
    return value


def _error_record(kind: str, message: object) -> SseRecord:
    error = {"type": kind, "message": message if isinstance(message, str) else ""}
    return SseRecord(json.dumps({"type": "error", "error": error}), "error")


def bedrock_messages_record(message: AwsEventStreamMessage) -> SseRecord | None:
    """One InvokeModelWithResponseStream frame as the Messages SSE record it carries.

    A ``chunk`` holds one Messages event as base64 JSON; an exception becomes a
    Messages ``error`` event. Another well-formed event type is skipped, as an AWS
    SDK skips an event its model does not know; a frame missing a header its
    message type requires is refused.
    """
    kind = _required(message, ":message-type")
    if kind == "exception":
        exception = _required(message, ":exception-type")
        payload = _json(_text(message.payload))
        return _error_record(
            _EXCEPTION_TYPES.get(exception, "api_error"), _field(payload, "message")
        )
    if kind == "error":
        _required(message, ":error-code")
        return _error_record("api_error", _required(message, ":error-message"))
    if kind != "event":
        raise _malformed()
    if _required(message, ":event-type") != "chunk":
        return None
    encoded = _field(_json(_text(message.payload)), "bytes")
    if not isinstance(encoded, str):
        raise _malformed()
    # Decoded once: the event text is both what is parsed and what is passed on.
    data = _text(_base64(encoded))
    event_type = _field(_json(data), "type")
    if not isinstance(event_type, str):
        raise _malformed()
    return SseRecord(data, event_type)


async def bedrock_messages_records(chunks: AsyncIterable[bytes]) -> AsyncIterator[SseRecord]:
    """Bedrock InvokeModelWithResponseStream bytes as Messages SSE records."""
    decoder = AwsEventStreamDecoder()
    async for chunk in chunks:
        for message in decoder.push(chunk):
            record = bedrock_messages_record(message)
            if record is not None:
                yield record
    decoder.end()


# ConverseStream's documented exceptions, as the subkind that classifies each.
CONVERSE_EXCEPTION_SUBKINDS = {
    "throttlingException": "RateLimit",
    "serviceUnavailableException": "ServiceUnavailable",
    "validationException": "BadRequest",
    "internalServerException": "ServerError",
    "modelStreamErrorException": "ServerError",
}


class ConverseStreamFault(Exception):
    """A ConverseStream ``exception`` or ``error`` frame, for the caller to classify.

    It arrives after a 200, so it has no HTTP status. A modeled exception names its type,
    and its prose is never carried.
    """

    def __init__(self, exception_type: str | None) -> None:
        super().__init__("Converse stream fault")
        self.exception_type = exception_type


def converse_record(message: AwsEventStreamMessage) -> SseRecord:
    """One ConverseStream frame as its event type and JSON payload text.

    An ``exception`` or ``error`` frame raises ``ConverseStreamFault``; a frame missing a
    header its message type requires, or with a payload that is not strict JSON, is
    malformed. Unknown event names pass through for the codec to skip.
    """
    kind = _required(message, ":message-type")
    if kind == "exception":
        exception = _required(message, ":exception-type")
        if not isinstance(_json(_text(message.payload)), dict):
            raise _malformed()
        raise ConverseStreamFault(exception)
    if kind == "error":
        _required(message, ":error-code")
        _required(message, ":error-message")
        raise ConverseStreamFault(None)
    if kind != "event":
        raise _malformed()
    event_type = _required(message, ":event-type")
    data = _text(message.payload)
    _json(data)
    return SseRecord(data, event_type)


async def converse_records(chunks: AsyncIterable[bytes]) -> AsyncIterator[SseRecord]:
    """Bedrock ConverseStream bytes as records of each event's type and payload."""
    decoder = AwsEventStreamDecoder()
    async for chunk in chunks:
        for message in decoder.push(chunk):
            yield converse_record(message)
    decoder.end()
