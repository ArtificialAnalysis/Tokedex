"""codecs.shared.sse — server-direction (egress) SSE record construction.

Layers on :func:`tokedex.core.sse.frame_sse` (the ingress framer) without
duplicating it: these helpers only *build* ``data: …\\n\\n`` records. The
round-trip test proves the built records re-parse through ``frame_sse``.
"""

from __future__ import annotations

from collections.abc import AsyncIterator

import pytest

from tokedex.codecs.shared.sse import DONE_FRAME, frame_json
from tokedex.core.sse import frame_sse


def test_frames_json_values_compactly() -> None:
    assert frame_json({"a": 1}) == 'data: {"a":1}\n\n'


def test_done_terminator_is_the_canonical_record() -> None:
    assert DONE_FRAME == "data: [DONE]\n\n"


async def test_built_records_reparse_through_frame_sse() -> None:
    # Egress construction is the inverse of the ingress framer: a frame_json
    # record + the [DONE] terminator must re-frame back into the same records.
    body = frame_json({"id": "c1", "choices": []}) + DONE_FRAME

    async def chunks() -> AsyncIterator[bytes]:
        yield body.encode()

    records = [rec async for rec in frame_sse(chunks())]
    assert [r.data for r in records] == ['{"id":"c1","choices":[]}', "[DONE]"]
    assert all(r.event is None for r in records)


@pytest.mark.parametrize("payload", [{"role": "assistant"}, {"content": "x"}, []])
def test_frame_json_always_ends_with_record_separator(payload: object) -> None:
    out = frame_json(payload)
    assert out.startswith("data: ")
    assert out.endswith("\n\n")
