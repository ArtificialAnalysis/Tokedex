"""How the reason an answer ended reads to a client."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

from tokedex.core._internal.json import object_value

# The canonical reason each of Anthropic's own implies. Any other is one nobody has named.
MESSAGES_STOP_REASONS = {
    "max_tokens": "length",
    "model_context_window_exceeded": "length",
    "schema_enforcement_failed": "length",
    "tool_use": "tool_calls",
    "pause_turn": "pause",
    "refusal": "content_filter",
    "end_turn": "stop",
    "stop_sequence": "stop",
}


def named_reason(
    termination: object, status: object, output: Iterable[Mapping[str, Any]] | None
) -> str | None:
    """The canonical reason a client is told.

    A reason nobody has named reads as the ordinary end of the answer, or as a cut where the
    provider says that the answer is incomplete. So does one that names a tool call the answer
    doesn't hold: a client would wait for the call. The fidelity report names the raw reason.
    """
    reason = object_value(termination).get("reason")
    if reason not in {"unknown", "tool_calls"}:
        return reason
    cut = status == "incomplete"
    if any(item["type"] in {"function_call", "custom_tool_call"} for item in output or []):
        return "length" if cut and reason == "unknown" else "tool_calls"
    return "length" if cut else "stop"


def ended_unexplained(termination: object, error: object) -> bool:
    """Whether an incomplete response gives no reason the client can be told: it states none, or
    a failure beside one nobody has named."""
    reason = object_value(termination).get("reason")
    return reason is None or (reason == "unknown" and error is not None)
