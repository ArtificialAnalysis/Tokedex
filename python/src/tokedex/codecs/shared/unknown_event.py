"""Stream events nobody has named, which no client of another API is sent."""

from __future__ import annotations

import re
from typing import Any

from tokedex.core.ir import FidelityError, FidelityIssue

# How each API names the stream events that carry the answer itself.
_CONTENT_EVENTS = {
    "anthropic.messages": re.compile(r"content_block"),
    "bedrock.converse": re.compile(r"contentBlock"),
    "cohere.chat": re.compile(r"(?:content|tool)-"),
    "openai.chat-completions": re.compile(r".*\.delta\Z", re.DOTALL),
    "openai.responses": re.compile(r".*\.delta\Z", re.DOTALL),
}


def carries_content(dialect: str, kind: str) -> bool:
    """Whether an event nobody has named carries part of the answer, by its name. One that does
    is refused, never left out."""
    named = _CONTENT_EVENTS.get(dialect)
    return named is not None and named.match(kind) is not None


def leave_out_event(event: dict[str, Any]) -> None:
    """Leave an ``opaque`` event out of a client's stream, because it may say what the operator
    pays. The fidelity report names it."""
    dialect, kind = event["dialect"], event["nativeType"]
    if carries_content(dialect, kind):
        raise FidelityError(
            [
                FidelityIssue(
                    path="$.stream", feature=f"provider stream event {kind}", fidelity="unsupported"
                )
            ]
        )
