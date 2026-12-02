"""Responses cache markers require a selected compiled operation's policy."""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any, NoReturn

from tokedex.core._internal.json import is_array, is_object
from tokedex.core.ir import FidelityError, FidelityIssue

Json = dict[str, Any]


def _tools(values: Any, path: str, depth: int = 0) -> Iterator[tuple[Json, str]]:
    if not is_array(values):
        return
    if depth >= 8:
        raise FidelityError(
            [
                FidelityIssue(
                    path=path,
                    feature="nested Responses tool declaration exceeds the codec depth limit",
                )
            ],
            "request",
        )
    for index, tool in enumerate(values):
        if is_object(tool):
            at = f"{path}[{index}]"
            yield tool, at
            if tool.get("type") in {"namespace", "tool_search", "deferred"}:
                yield from _tools(
                    tool.get("config", {}).get("tools"), at + ".config.tools", depth + 1
                )


def foreign_breakpoints(request: Json, *, parts: bool = True) -> bool:
    def marked(value: Any) -> bool:
        return is_object(value) and "promptCacheBreakpoint" in value

    for field in ("instructions", "input"):
        values = request.get(field)
        for item in values if is_array(values) else list[Json]():
            if item.get("type") in {"additional_tools", "tool_search_output"} and any(
                marked(tool) for tool, _ in _tools(item.get("tools"), "$." + field)
            ):
                return True
            if item.get("type") == "function_call_output" and marked(item):
                return True
            content = item.get("content") if item.get("type") == "message" else item.get("output")
            if parts and is_array(content) and any(marked(part) for part in content):
                return True
    return any(marked(tool) for tool, _ in _tools(request.get("tools"), "$.tools"))


def assert_cache_breakpoints(request: Json, policy: Json | None) -> None:
    def refuse(path: str, feature: str) -> NoReturn:
        raise FidelityError([FidelityIssue(path=path, feature=feature)], "request")

    def extensions(value: Json, path: str) -> None:
        extension = (value.get("extensions") or Json()).get("openai.responses")
        if is_object(extension):
            for key in (
                "prompt_cache_breakpoint",
                "prompt_cache_key",
                "prompt_cache_retention",
                "prompt_cache_options",
            ):
                if key in extension:
                    refuse(
                        path + ".extensions.openai.responses." + key,
                        "raw Responses cache extension",
                    )

    def tools(values: Any, path: str) -> None:
        for tool, at in _tools(values, path):
            extensions(tool, at)

    extensions(request, "$")
    tools(request.get("tools"), "$.tools")
    count = 0
    for index, item in enumerate(
        request.get("input", []) if is_array(request.get("input")) else []
    ):
        path = f"$.input[{index}]"
        extensions(item, path)
        if item.get("type") in {"additional_tools", "tool_search_output"}:
            tools(item.get("tools"), path + ".tools")
        carrier = "content" if item.get("type") == "message" else "output"
        for at, part in enumerate(item.get(carrier, []) if is_array(item.get(carrier)) else []):
            if not is_object(part):
                continue
            location = f"{path}.{carrier}[{at}]"
            extensions(part, location)
            if "promptCacheBreakpoint" not in part or policy is None:
                continue
            marker = part["promptCacheBreakpoint"]
            if (
                not is_object(marker)
                or marker.get("type") != "prompt_cache_breakpoint"
                or set(marker) - {"type", "ttl"}
            ):
                refuse(location + ".promptCacheBreakpoint", "malformed Responses cache breakpoint")
            kind = part.get("type")
            if kind == "input_file" and str(
                part.get("source", {}).get("mediaType", "")
            ).strip().lower().startswith("image/"):
                kind = "input_image"
            placement = (
                "message." + str(kind)
                if item.get("type") == "message" and item.get("role") != "assistant"
                else "function_call_output.input_text"
                if item.get("type") == "function_call_output" and kind == "input_text"
                else "unsupported"
            )
            if placement not in policy["placements"]:
                refuse(
                    location + ".promptCacheBreakpoint",
                    "unadmitted Responses cache breakpoint placement",
                )
            if "ttl" in marker:
                refuse(location + ".promptCacheBreakpoint.ttl", "per-part Responses cache TTL")
            count += 1
    if policy is None:
        return
    if count > policy["maxBreakpoints"]:
        refuse("$.input", "too many Responses cache breakpoints")
    cache: Json = request.get("promptCache") or Json()
    if count or any(key in cache for key in ("mode", "ttl")):
        if cache.get("mode") != policy["mode"] or cache.get("ttl") != policy["ttl"]:
            refuse("$.promptCache", "unadmitted Responses cache controls")
