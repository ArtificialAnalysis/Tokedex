"""Client-direction SSE record framer (frame_sse).

The ONE generic Server-Sent-Events record framer for the whole SDK. The TS repo
carries two near-duplicate framers (``codecs/shared/sse.ts`` for OpenAI-style
``data:``-only records and ``codecs/anthropic/parse-sse.ts`` which additionally
captures ``event:``). In Python they collapse to one framer that ALWAYS captures
``event`` (``None`` for OpenAI-style records) — strictly a superset, byte-
compatible with both.

The framer is deliberately generic. The directional specifics layer on TOP and
never leak in: the ``[DONE]`` terminator, premature-close ⇒ typed ``NetworkError``,
Anthropic mid-stream ``error``-event ⇒ terminal raise, and ``event:``-name
dispatch all live in the provider stream loops, NOT here. This framer only turns
a byte stream into ``SseRecord`` values.

Semantics (faithful to the TS parser):

* CRLF is normalised to LF before record splitting.
* Records are split on the blank-line separator (``\\n\\n``).
* Multi-line ``data:`` blocks within one record are joined with ``\\n``.
* A single leading space after ``data:`` / ``event:`` is stripped (spec-allowed
  ``data:foo`` with no space is preserved verbatim).
* ``:``-comment lines are skipped; ``id:`` / ``retry:`` are ignored.
* A trailing record with no terminating blank line is flushed on close.
* A record with no ``data:`` line yields nothing (ping / comment-only records).
* Bytes are decoded incrementally so a multi-byte UTF-8 character split across
  chunk boundaries is reassembled correctly.
"""

from __future__ import annotations

import codecs
from collections.abc import AsyncIterable, AsyncIterator
from dataclasses import dataclass

_DATA_PREFIX = "data:"
_EVENT_PREFIX = "event:"
_RECORD_SEP = "\n\n"


@dataclass(frozen=True, slots=True)
class SseRecord:
    """One framed SSE record: the joined ``data`` payload plus the optional
    ``event`` name (``None`` for OpenAI-style ``data:``-only records)."""

    data: str
    event: str | None = None


async def frame_sse(chunks: AsyncIterable[bytes]) -> AsyncIterator[SseRecord]:
    """Frame a byte stream (e.g. ``httpx2`` ``response.aiter_bytes()``) into
    ``SseRecord`` values. See the module docstring for the exact semantics."""
    decoder = codecs.getincrementaldecoder("utf-8")()
    buffer = ""
    async for chunk in chunks:
        buffer += decoder.decode(chunk)
        # Normalise the WHOLE buffer each pass so a CRLF straddling a chunk
        # boundary still collapses before we split on the record separator.
        buffer = buffer.replace("\r\n", "\n")
        parts = buffer.split(_RECORD_SEP)
        # The last element is the not-yet-terminated record — keep it buffered.
        buffer = parts.pop()
        for part in parts:
            record = _parse_record(part)
            if record is not None:
                yield record
    # Flush any bytes the incremental decoder still holds, then the trailing
    # record some servers send without a final blank line.
    buffer += decoder.decode(b"", final=True)
    trailing = _flush_record(buffer)
    if trailing is not None:
        yield trailing


def _flush_record(raw: str) -> SseRecord | None:
    trimmed = raw.replace("\r\n", "\n")
    if trimmed.strip() == "":
        return None
    return _parse_record(trimmed)


def _parse_record(raw: str) -> SseRecord | None:
    data_lines: list[str] = []
    event: str | None = None
    for line in raw.split("\n"):
        if line.startswith(":"):
            continue  # SSE comment
        if line.startswith(_EVENT_PREFIX):
            event = _strip_prefix(line, _EVENT_PREFIX)
            continue
        if line.startswith(_DATA_PREFIX):
            data_lines.append(_strip_prefix(line, _DATA_PREFIX))
        # Ignore id: / retry: — not needed by the client stream loops.
    if not data_lines:
        return None
    return SseRecord(data="\n".join(data_lines), event=event)


def _strip_prefix(line: str, prefix: str) -> str:
    rest = line[len(prefix) :]
    # Strip a single leading space after the colon (most servers send a space).
    return rest[1:] if rest.startswith(" ") else rest
