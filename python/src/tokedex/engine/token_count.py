"""Shared token estimates for counting and context-window selection."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from typing import Any, cast

from tokedex.core._internal.json import is_array, is_object


def _without_state(node: dict[str, Any]) -> bool:
    return "providerState" not in node and "extensions" not in node


def _text_parts(parts: Any, types: tuple[str, ...]) -> bool:
    return is_array(parts) and all(
        is_object(part) and part.get("type") in types and _without_state(part) for part in parts
    )


def _text(content: Any) -> bool:
    return isinstance(content, str) or _text_parts(content, ("input_text", "output_text"))


def _text_item(item: Any) -> bool:
    # Messages, function calls and their text results, and reasoning without
    # encrypted or replay state; the estimator skips opaque state and not media.
    if not is_object(item) or not _without_state(item):
        return False
    kind = item.get("type")
    if kind == "message":
        return _text(item.get("content"))
    if kind == "function_call_output":
        return _text(item.get("output"))
    if kind == "reasoning":
        return (
            item.get("encryptedContent") is None
            and _text_parts(item.get("content"), ("reasoning_text",))
            and _text_parts(item.get("summary"), ("summary_text",))
        )
    return kind == "function_call"


def _plain_text(value: Any) -> bool:
    return (
        value is None or isinstance(value, str) or is_array(value) and all(map(_text_item, value))
    )


def prefer_context_fits(
    request: Mapping[str, Any],
    members: list[dict[str, Any]],
    admits: Callable[[dict[str, Any]], bool],
) -> None:
    """Keep only the eligible members a self-contained text request fits, in order.

    Tool-call history counts as text. A request that fits none, or whose size
    cannot be estimated, keeps every member.
    """
    windows = {member["limits"].get("contextWindowTokens") for member in members}
    if len(windows - {None}) < 2:
        return
    if (
        any(
            request.get(key) is not None
            for key in (
                "previousResponseId",
                "conversation",
                "prompt",
                "contextManagement",
            )
        )
        or "providerOptions" in request
        or "extensions" in request
        or not _plain_text(request.get("input"))
        or not _plain_text(request.get("instructions"))
        or any(
            tool.get("type") != "function" or "extensions" in tool
            for tool in request.get("tools") or ()
        )
    ):
        return
    required = estimate_input_tokens(request) + (request.get("maxOutputTokens") or 0)
    # An unknown window suppresses the filter only if that member can serve the request.
    if None in windows and any(
        admits(member) for member in members if "contextWindowTokens" not in member["limits"]
    ):
        return
    # Only a member that also admits the request counts as a fit, as TypeScript
    # and Rust filter after admission: a fitting member that would refuse must
    # not displace an eligible one the text does not fit.
    fits = [
        member
        for member in members
        if member["limits"].get("contextWindowTokens", 0) >= required and admits(member)
    ]
    if fits:
        members[:] = fits


def estimate_input_tokens(
    request: Mapping[str, Any], *, drop_cache_breakpoints: bool = False
) -> int:
    """Count UTF-16 text units, excluding opaque replay state and bounding inline media."""
    characters = 0
    media = 0

    def visit(value: Any, drop_markers: bool) -> None:
        nonlocal characters, media
        if isinstance(value, str):
            if value.startswith("data:"):
                media += 1
            else:
                characters += len(value.encode("utf-16-le", errors="surrogatepass")) // 2
        elif isinstance(value, list):
            for child in cast(list[Any], value):
                visit(child, drop_markers)
        elif isinstance(value, dict):
            mapping = cast(dict[str, Any], value)
            if mapping.get("type") == "base64":
                media += 1
                return
            for key, child in mapping.items():
                if key == "promptCacheBreakpoint" and drop_markers:
                    continue
                if re.search("signature|encrypted", key, re.IGNORECASE):
                    continue
                characters += len(key.encode("utf-16-le", errors="surrogatepass")) // 2
                visit(child, drop_markers and key not in {"parameters", "arguments"})

    for field in ("instructions", "input", "tools"):
        visit(request.get(field), drop_cache_breakpoints)
    return (characters + 3) // 4 + media * 1600
