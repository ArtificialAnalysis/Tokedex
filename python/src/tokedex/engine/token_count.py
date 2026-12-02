"""Shared token estimates for counting and context-window selection."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from typing import Any, cast

from tokedex.core._internal.json import is_array, is_object


def _plain_messages(value: Any) -> bool:
    def without_state(item: dict[str, Any]) -> bool:
        return "providerState" not in item and "extensions" not in item

    def plain_message(item: Any) -> bool:
        if not is_object(item) or item.get("type") != "message" or not without_state(item):
            return False
        content = item.get("content")
        return (
            isinstance(content, str)
            or is_array(content)
            and all(
                is_object(part)
                and part.get("type") in ("input_text", "output_text")
                and without_state(part)
                for part in content
            )
        )

    return (
        value is None
        or isinstance(value, str)
        or is_array(value)
        and all(map(plain_message, value))
    )


def prefer_context_fits(
    request: Mapping[str, Any],
    members: list[dict[str, Any]],
    admits: Callable[[dict[str, Any]], bool],
) -> None:
    """Keep only the eligible members a self-contained text request fits, in order.

    A request that fits none, or whose size cannot be estimated, keeps every member.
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
        or not _plain_messages(request.get("input"))
        or not _plain_messages(request.get("instructions"))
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
