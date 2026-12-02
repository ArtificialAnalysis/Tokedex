"""Anthropic 4-breakpoint cache-placement strategy.

Port of ``codecs/src/anthropic/cache-breakpoints.ts``. Anthropic allows up to 4
``cache_control: {type:"ephemeral"}`` breakpoints per Messages call; they stack
cumulatively (longest prefix wins), so placing them on the stable parts of the
request (system prompt, early tool definitions, early conversation turns)
maximises the cache-hit rate.

Allocation (v0.1, deliberately simple):

* a system message exists → 1 breakpoint on the **last** system message;
* tools exist → 1 breakpoint on the **last** tool definition (caches the whole
  tools-array prefix);
* the remaining slots land on the last two **user** messages, **skipping** the
  most-recent (volatile) user turn.

The markers live on typed messages, content parts and tool definitions and
reach the canonical encoder without an adapter-specific index side channel.
"""

from __future__ import annotations

from dataclasses import replace

from tokedex.core.ir import PromptCacheBreakpoint
from tokedex.core.types import (
    ChatRequest,
    ContentPart,
    FilePart,
    ImagePart,
    Message,
    SystemMessage,
    TextPart,
)

__all__ = ["apply_anthropic_cache_breakpoints"]

_CACHE_BREAKPOINT_MAX = 4


def apply_anthropic_cache_breakpoints(req: ChatRequest) -> ChatRequest:
    """Return a copy of ``req`` carrying cache-breakpoint hints, or ``req``
    unchanged when there is nothing stable to cache."""
    markable = (TextPart, ImagePart, FilePart)
    if any(tool.prompt_cache_breakpoint is not None for tool in req.tools or []) or any(
        getattr(message, "prompt_cache_breakpoint", None) is not None
        or isinstance(message.content, list)
        and any(
            isinstance(part, markable) and part.prompt_cache_breakpoint is not None
            for part in message.content
        )
        for message in req.messages
    ):
        return req
    breakpoints: list[tuple[str, int]] = []

    # Slot 1: last system message.
    system_indices = _collect_system_indices(req.messages)
    if len(system_indices) > 0:
        breakpoints.append(("system", system_indices[-1]))

    # Slot 2: last tool definition (caches the whole tools-array prefix).
    if req.tools is not None and len(req.tools) > 0:
        breakpoints.append(("tools", len(req.tools) - 1))

    # Slots 3-4: stable conversation turns. Pick the last two user messages,
    # skipping the most-recent (volatile) one.
    user_indices = _collect_user_indices(req.messages)
    stable_users = user_indices[:-1][-2:]
    for idx in stable_users:
        if len(breakpoints) >= _CACHE_BREAKPOINT_MAX:
            break
        breakpoints.append(("messages", idx))

    if len(breakpoints) == 0:
        return req

    marker = PromptCacheBreakpoint(type="prompt_cache_breakpoint")
    messages = list(req.messages)
    tools = list(req.tools) if req.tools is not None else None
    for kind, index in breakpoints:
        if kind == "tools" and tools is not None:
            tools[index] = replace(tools[index], prompt_cache_breakpoint=marker)
        elif kind == "system":
            messages[index] = messages[index].model_copy(update={"prompt_cache_breakpoint": marker})
        else:
            message = messages[index]
            content: list[ContentPart] = (
                [TextPart(text=message.content)]
                if isinstance(message.content, str)
                else list(message.content)
            )
            if content and isinstance(content[-1], markable):
                content[-1] = content[-1].model_copy(update={"prompt_cache_breakpoint": marker})
                messages[index] = message.model_copy(update={"content": content})
    return req.model_copy(update={"messages": messages, "tools": tools})


def _collect_system_indices(messages: list[Message]) -> list[int]:
    return [i for i, m in enumerate(messages) if isinstance(m, SystemMessage)]


def _collect_user_indices(messages: list[Message]) -> list[int]:
    return [i for i, m in enumerate(messages) if m.role == "user"]
