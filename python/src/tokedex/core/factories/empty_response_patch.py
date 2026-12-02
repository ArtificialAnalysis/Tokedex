"""Pre-submit hook for providers that reject blank message content."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, cast

from tokedex.core.hooks import HookCtx, PreSubmitHook
from tokedex.core.types import AssistantMessage, ChatRequest, Message, ToolMessage

__all__ = [
    "EmptyResponsePatchMode",
    "EmptyResponsePatchOptions",
    "empty_response_patch",
]

EmptyResponsePatchMode = Literal["empty_without_tools", "empty_always"]


@dataclass(frozen=True, slots=True)
class EmptyResponsePatchOptions:
    """Options for `empty_response_patch`: which messages to patch (`mode`) and the text substituted
    for blank content (`placeholder`).
    """

    mode: EmptyResponsePatchMode = "empty_without_tools"
    placeholder: str = "(no text)"


def empty_response_patch(
    options: EmptyResponsePatchOptions | None = None,
    /,
    *,
    mode: EmptyResponsePatchMode | None = None,
    placeholder: str | None = None,
) -> PreSubmitHook:
    """Return a hook that replaces whitespace-only string content.

    Keyword overrides provide the natural Python call form while ``options``
    remains available for callers that prefer a reusable option value.
    """
    configured = options or EmptyResponsePatchOptions()
    selected_mode = mode if mode is not None else configured.mode
    selected_placeholder = placeholder if placeholder is not None else configured.placeholder

    def patch(request: ChatRequest, _ctx: HookCtx) -> ChatRequest:
        messages = _patch_messages(request.messages, selected_mode, selected_placeholder)
        if messages is request.messages:
            return request
        return request.model_copy(update={"messages": messages})

    return cast("PreSubmitHook", patch)


def _patch_messages(
    messages: list[Message],
    mode: EmptyResponsePatchMode,
    placeholder: str,
) -> list[Message]:
    patched = [_patch_message(message, mode, placeholder) for message in messages]
    unchanged = all(after is before for before, after in zip(messages, patched, strict=True))
    return messages if unchanged else patched


def _patch_message(
    message: Message,
    mode: EmptyResponsePatchMode,
    placeholder: str,
) -> Message:
    if isinstance(message, ToolMessage):
        return message
    if not isinstance(message.content, str) or message.content.strip() != "":
        return message
    if (
        mode == "empty_without_tools"
        and isinstance(message, AssistantMessage)
        and message.tool_calls
    ):
        return message
    return message.model_copy(update={"content": placeholder})
