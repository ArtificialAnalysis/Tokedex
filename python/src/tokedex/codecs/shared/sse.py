"""Server-direction (egress) SSE record **construction**.

Turns serialised payloads into ``data: …\\n\\n`` Server-Sent-Events records for
streaming responses back to a client — the *inverse* of
:func:`tokedex.core.sse.frame_sse`, which **parses** an inbound byte stream into
records (the shared ingress framer both directions reuse). There is deliberately
no overlap: ``frame_sse`` stays a pure record-splitter (no ``[DONE]``, no
premature-close, no event-name dispatch — the architecture's purity guardrail),
and this module only *builds* records for egress. Do NOT re-implement the framer
here.

OpenAI Chat Completions streams use the standard ``data: <json>`` event with
``data: [DONE]`` as the terminator — exactly what these helpers produce. JSON is
serialised **compactly** (``,``/``:`` separators, no inserted spaces) to stay
byte-identical to the TypeScript ``JSON.stringify`` the wire fidelity is measured
against.
"""

from __future__ import annotations

import json
from typing import Any

__all__ = ["DONE_FRAME", "compact_json", "frame", "frame_json"]

#: The OpenAI stream terminator record (``data: [DONE]\n\n``).
DONE_FRAME = "data: [DONE]\n\n"


def compact_json(value: Any) -> str:
    """Serialise ``value`` to compact JSON (no spaces), matching ``JSON.stringify``.

    ``separators=(",", ":")`` drops the whitespace ``json.dumps`` inserts by
    default; ``ensure_ascii=False`` emits non-ASCII characters literally as JS
    does, so the framed bytes are identical to the TypeScript reference.
    """
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def frame(payload: str) -> str:
    """Frame an already-serialised payload string into one SSE ``data:`` record:
    ``data: {payload}\\n\\n``."""
    return f"data: {payload}\n\n"


def frame_json(value: Any) -> str:
    """Frame any JSON-serialisable payload into one SSE ``data:`` record.

    The direct analog of the TS ``frame(payload)`` helper
    (``data: ${JSON.stringify(payload)}\\n\\n``).
    """
    return frame(compact_json(value))
