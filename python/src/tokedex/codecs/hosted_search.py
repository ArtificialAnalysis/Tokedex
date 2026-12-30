"""Recognize provider-owned search in native requests before any lossy projection."""

from __future__ import annotations

from typing import Any

from tokedex.core._internal.json import array_value, is_array, is_object
from tokedex.core.ir import FidelityError, FidelityIssue

MESSAGES_SEARCH_TOOL = "web_search_20250305"
UNSUPPORTED_SEARCH = (
    "This route cannot preserve the requested web search. Choose a compatible model or turn "
    "off web search in your client if it supports that option."
)


def messages_search_options(tool: dict[str, Any]) -> dict[str, Any] | None:
    """What Claude's search tool is sent beside its name, or None for a control it lacks.

    A domain filter or a limit is never dropped, which would search more than was asked. The check
    of every request field refuses ``filters`` and ``searchContextSize`` by name.
    """
    controls = tool.keys() - {"type", "userLocation", "filters", "searchContextSize"}
    options: dict[str, Any] = {}
    if controls:
        extensions = tool.get("extensions")
        if (
            tool["type"] != "web_search"
            or controls != {"extensions"}
            or not is_object(extensions)
            or extensions.keys() != {"anthropic.messages"}
            or not is_object(options := extensions["anthropic.messages"])
            or not _valid_messages_options(options)
        ):
            return None
    location = tool.get("userLocation")
    return {**options, **({} if location is None else {"user_location": location})}


def reads_search(request: dict[str, Any], dialect: str, policy: str) -> bool:
    """Whether a direct client reads the provider's own search as a canonical one."""
    searches = [
        tool
        for tool in array_value(request.get("tools"))
        if tool["type"] in {"web_search", "web_search_preview"}
    ]
    if dialect == "google.generate-content":
        return any(tool["type"] == "web_search" for tool in searches)
    return (
        dialect == "anthropic.messages"
        and policy == "best_effort"
        and len(searches) == 1
        and searches[0]["type"] == "web_search"
        and messages_search_options(searches[0]) is not None
    )


def _valid_messages_options(options: dict[str, Any]) -> bool:
    domains = [key for key in ("allowed_domains", "blocked_domains") if key in options]
    limit = options.get("max_uses", 1)
    return (
        bool(options)
        and options.keys() <= {"max_uses", "allowed_domains", "blocked_domains", "cache_control"}
        and len(domains) < 2
        and not isinstance(limit, bool)
        and isinstance(limit, (int, float))
        and float(limit).is_integer()
        and limit >= 1
        and all(
            is_array(options[key])
            and options[key]
            and all(
                isinstance(domain, str) and domain and not any(map(str.isspace, domain))
                for domain in options[key]
            )
            for key in domains
        )
    )


def _search_tool(tool: Any) -> bool:
    if not is_object(tool):
        return False
    kind = tool.get("type")
    # A client function named web_search and its parameters are application data.
    if isinstance(kind, str) and (
        kind in ("web_search", "googleSearch") or kind.startswith("web_search_")
    ):
        return True
    if any(
        key in tool
        for key in (
            "googleSearch",
            "google_search",
            "googleSearchRetrieval",
            "google_search_retrieval",
        )
    ):
        return True
    return has_nested_search(tool)


def has_nested_search(tool: dict[str, Any]) -> bool:
    """Inspect both member lists. An empty config must not hide a direct declaration."""
    if tool.get("type") not in ("namespace", "tool_search", "deferred", "allowed_tools"):
        return False
    return any(
        _search_tool(member)
        for container in (tool, tool.get("config"))
        if is_object(container) and is_array(container.get("tools"))
        for member in container["tools"]
    )


def hosted_search_path(body: dict[str, Any]) -> str | None:
    """Inspect only protocol-owned declarations, selectors and history."""
    if body.get("web_search_options") is not None:
        return "$.web_search_options"
    if is_array(body.get("tools")):
        for i, tool in enumerate(body["tools"]):
            if _search_tool(tool):
                return f"$.tools[{i}]"
    for field in ("tool_choice", "toolChoice"):
        if _search_tool(body.get(field)):
            return f"$.{field}"
    for field in ("input", "instructions", "messages"):
        if not is_array(body.get(field)):
            continue
        for i, item in enumerate(body[field]):
            if not is_object(item):
                continue
            if item.get("type") == "web_search_call":
                return f"$.{field}[{i}]"
            if item.get("type") in ("additional_tools", "tool_search_output") and is_array(
                item.get("tools")
            ):
                if any(_search_tool(tool) for tool in item["tools"]):
                    return f"$.{field}[{i}].tools"
            if field == "messages" and is_array(item.get("content")):
                for j, block in enumerate(item["content"]):
                    if is_object(block) and (
                        block.get("type") == "web_search_tool_result"
                        or block.get("type") == "server_tool_use"
                        and block.get("name") == "web_search"
                    ):
                        return f"$.messages[{i}].content[{j}]"
    return None


def refuse_hosted_search(body: dict[str, Any]) -> None:
    """Reject any hosted search left without a reviewed carrier."""
    path = hosted_search_path(body)
    if path is not None:
        raise FidelityError([FidelityIssue(path=path, feature=UNSUPPORTED_SEARCH)], "request")
