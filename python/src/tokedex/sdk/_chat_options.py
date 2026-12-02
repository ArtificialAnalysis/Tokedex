"""Typed reasoning and streaming controls for the bounded run helpers."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Literal, TypeAlias, cast

from typing_extensions import TypedDict

from tokedex.core.types import (
    ChatStreamOptions,
    ReasoningConfig,
    ReasoningEffort,
)


class _ChatStreamOptions(TypedDict, total=False):
    include_usage: bool | None


class _ChatReasoningOptions(TypedDict, total=False):
    effort: ReasoningEffort | None
    budget_tokens: int | None
    mode: str | None
    summary: Literal["auto", "concise", "detailed"] | None
    context: Literal["auto", "current_turn", "all_turns"] | None
    display: Literal["summarized", "omitted"] | None
    include_thoughts: bool | None
    extensions: dict[str, dict[str, Any]] | None


ChatStreamInput: TypeAlias = ChatStreamOptions | _ChatStreamOptions | None
ChatReasoningInput: TypeAlias = ReasoningConfig | _ChatReasoningOptions | None


def validate_run_controls(
    *, stream_options: ChatStreamInput, reasoning: ChatReasoningInput
) -> None:
    """Validate helper keyword names while core models own their values."""
    values = {"stream_options": stream_options, "reasoning": reasoning}
    aliases = {
        "stream_options": {"includeUsage": "include_usage"},
        "reasoning": {"budgetTokens": "budget_tokens", "includeThoughts": "include_thoughts"},
    }
    fields = {
        "stream_options": _ChatStreamOptions.__annotations__,
        "reasoning": _ChatReasoningOptions.__annotations__,
    }
    for field, known in fields.items():
        value = values.get(field)
        if isinstance(value, Mapping):
            mapping = cast(Mapping[str, Any], value)
            for wire_name, python_name in aliases.get(field, {}).items():
                if wire_name in mapping:
                    raise TypeError(f"{field}.{wire_name}: use {python_name!r} in keyword inputs")
            for name in mapping:
                if name not in known:
                    raise TypeError(f"{field} got an unexpected field {name!r}")
