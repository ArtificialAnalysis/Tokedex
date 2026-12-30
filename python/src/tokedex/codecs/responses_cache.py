"""Responses cache markers require a selected compiled operation's policy."""

from __future__ import annotations

import copy
from collections.abc import Iterator
from typing import Any, NoReturn

from tokedex.codecs.request_issues import located_items
from tokedex.core._internal.json import array_value, is_array, is_object, object_value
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
            # A tool call or its result carries one itself, and an assistant's text one no
            # target but Messages has a place for.
            if marked(item):
                return True
            content = item.get("content") if item.get("type") == "message" else item.get("output")
            if (
                (parts or item.get("role") == "assistant")
                and is_array(content)
                and any(marked(part) for part in content)
            ):
                return True
    return any(marked(tool) for tool, _ in _tools(request.get("tools"), "$.tools"))


def without_breakpoint_parts(content: Any) -> Any:
    """Marked text parts as the plain string they were split from.

    Only a mark needs the parts, and a Chat host may take an instruction as a string only.
    """
    if (
        is_array(content)
        and any("promptCacheBreakpoint" in part for part in content)
        and all(part["type"] == "input_text" for part in content)
    ):
        return "".join(part["text"] for part in content)
    return content


def items_without_breakpoints(history: list[Json]) -> list[Json]:
    """The items as they would be had the caller placed no breakpoint.

    Text that was split only to hold one is in one piece again. The same list when none has one.
    """
    if not foreign_breakpoints({"input": history}):
        return history
    plain: list[Json] = []
    for item in history:
        field = "content" if item["type"] == "message" else "output"
        parts = item.get(field)
        row = {key: value for key, value in item.items() if key != "promptCacheBreakpoint"}
        if is_array(parts) and any("promptCacheBreakpoint" in part for part in parts):
            bare = [
                {key: value for key, value in part.items() if key != "promptCacheBreakpoint"}
                for part in parts
            ]
            if item.get("role") == "assistant":
                text = "".join(part["text"] for part in bare if part["type"] == "output_text")
                row[field] = [
                    *([{"type": "output_text", "text": text, "annotations": []}] if text else []),
                    *(part for part in bare if part["type"] != "output_text"),
                ]
            else:
                joined = parts if item.get("role") == "user" else without_breakpoint_parts(parts)
                row[field] = joined if isinstance(joined, str) else bare
        plain.append(row)
    return plain


def _breakpoint_carriers(request: Json) -> Iterator[tuple[Json, str]]:
    """What a Messages caller's breakpoints are kept on, and the field that holds each.

    The canonical request has a place for one wherever the Messages API takes one: a tool, an
    item or a content part. A web search keeps its own among its Messages fields.
    """
    history = request.get("input")
    items: list[Json] = history if is_array(history) else []
    for node in [*array_value(request.get("tools")), *items]:
        yield node, "promptCacheBreakpoint"
        fields: Json = (node.get("extensions") or Json()).get("anthropic.messages") or Json()
        for block in (fields, fields.get("call"), fields.get("result")):
            if is_object(block):
                yield block, "cache_control"
    for item in items:
        parts = item.get("content" if item["type"] == "message" else "output")
        for part in parts if is_array(parts) else []:
            yield part, "promptCacheBreakpoint"


def carried_breakpoints(request: Json) -> int:
    return sum(carrier.get(field) is not None for carrier, field in _breakpoint_carriers(request))


def drop_breakpoints(request: Json) -> None:
    """Leave the request a target without breakpoints is sent, as if none had been placed."""
    history = request.get("input")
    items: list[Json] = history if is_array(history) else []
    for item in items:
        if item["type"] == "function_call_output":
            item["output"] = without_breakpoint_parts(item["output"])
    for carrier, field in list(_breakpoint_carriers(request)):
        carrier.pop(field, None)
    for node in [*array_value(request.get("tools")), *items]:
        extensions = node.get("extensions")
        if extensions and extensions.get("anthropic.messages") == {}:
            del extensions["anthropic.messages"]
            if not extensions:
                del node["extensions"]


def without_cache_marks(request: Json) -> Json:
    """The request with no cache mark and no mode or TTL for one.

    An answer's text has no typed mark, so a caller's mark on one is a raw field of its part.
    """
    plain = copy.deepcopy(request)
    nodes = [tool for tool, _ in _tools(plain.get("tools"), "$.tools")]
    for item, path in located_items(plain):
        nodes.append(item)
        nodes.extend(tool for tool, _ in _tools(item.get("tools"), path + ".tools"))
        parts = item.get("content" if item["type"] == "message" else "output")
        for part in parts if is_array(parts) else []:
            nodes.append(part)
            if item.get("role") == "assistant":
                raw = object_value(part.get("extensions")).get("openai.responses")
                object_value(raw).pop("prompt_cache_breakpoint", None)
    for node in nodes:
        node.pop("promptCacheBreakpoint", None)
    cache = plain.get("promptCache")
    if is_object(cache):
        kept = {key: value for key, value in cache.items() if key not in {"mode", "ttl"}}
        if kept:
            plain["promptCache"] = kept
        else:
            del plain["promptCache"]
    return plain


def compiled_cache_controls(request: Json, policy: Json, fidelity: str) -> tuple[Json, bool]:
    """The request as a route with a reviewed cache policy takes it, and whether its marks went.

    A mark only asks for caching, so best effort sends a request whose marks this route refuses
    without any of them.
    """
    try:
        assert_cache_breakpoints(request, policy)
        return request, False
    except FidelityError:
        if fidelity != "best_effort":
            raise
    plain = without_cache_marks(request)
    # Whatever is still refused was no mark.
    assert_cache_breakpoints(plain, policy)
    return plain, True


def assert_cache_breakpoints(request: Json, policy: Json) -> None:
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
    for item, path in located_items(request):
        extensions(item, path)
        if item.get("type") in {"additional_tools", "tool_search_output"}:
            tools(item.get("tools"), path + ".tools")
        carrier = "content" if item.get("type") == "message" else "output"
        for at, part in enumerate(item.get(carrier, []) if is_array(item.get(carrier)) else []):
            if not is_object(part):
                continue
            location = f"{path}.{carrier}[{at}]"
            extensions(part, location)
            if "promptCacheBreakpoint" not in part:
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
    if count > policy["maxBreakpoints"]:
        refuse("$.input", "too many Responses cache breakpoints")
    cache: Json = request.get("promptCache") or Json()
    if count or any(cache.get(key) is not None for key in ("mode", "ttl")):
        if cache.get("mode") != policy["mode"] or cache.get("ttl") != policy["ttl"]:
            refuse("$.promptCache", "unadmitted Responses cache controls")
