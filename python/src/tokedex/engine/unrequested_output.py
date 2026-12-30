"""Whose fault it is when a client API cannot hold a provider's answer."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from typing import Any, TypeVar

from tokedex.codecs.canonical import GOOGLE, RESPONSES
from tokedex.codecs.gemini import server_tool_kind
from tokedex.codecs.request_issues import names_caller
from tokedex.core._internal.json import is_array, is_object
from tokedex.core.errors import ProviderErrorData, ServerError
from tokedex.core.ir import (
    CanonicalResponseRequest,
    CanonicalStreamEvent,
    FidelityError,
    ModelStreamEvent,
    request_dict,
)

Json = dict[str, Any]
E = TypeVar("E", CanonicalStreamEvent, ModelStreamEvent)

# What a request declares to get each kind of tool item that runs outside the conversation's own
# function and custom calls.
_DECLARATIONS = {
    item: declarations
    for items, declarations in (
        ("code_interpreter_call", ("code_interpreter",)),
        ("image_generation_call", ("image_generation",)),
        ("web_search_call", ("web_search", "web_search_preview")),
        ("file_search_call", ("file_search",)),
        ("computer_call computer_call_output", ("computer", "computer_use_preview")),
        ("mcp_call mcp_list_tools mcp_approval_request mcp_approval_response", ("mcp",)),
        ("local_shell_call local_shell_call_output", ("local_shell",)),
        ("shell_call shell_call_output", ("function_shell",)),
        ("apply_patch_call apply_patch_call_output", ("apply_patch",)),
        ("tool_search_call tool_search_output", ("tool_search",)),
        ("program program_output", ("programmatic",)),
    )
    for item in items.split()
}
# Any request may be answered with these.
_ALWAYS = frozenset({"reasoning", "output_text", "refusal", "reasoning_text"})
_BUILT_IN_TOOLS = "google.gemini.built-in-tools"
_BUILT_IN_TOOL_OF_TYPE = {
    "GOOGLE_SEARCH_WEB": "googleSearch",
    "URL_CONTEXT": "urlContext",
    "GOOGLE_MAPS": "googleMaps",
}


def _object(value: Any) -> Json:
    return value if is_object(value) else {}


def _objects(value: Any) -> list[Json]:
    return [item for item in value if is_object(item)] if is_array(value) else []


def _sends_raw_tools(request: Json) -> bool:
    """Whether raw fields enable tools of the provider's own, whose items cannot be told apart."""
    options = _object(request.get("providerOptions"))
    extensions = _object(request.get("extensions"))
    bags = [
        *_object(options.get("other")).values(),
        *(bag for name, bag in extensions.items() if name != _BUILT_IN_TOOLS),
    ]
    return bool(_object(options.get("anthropic")).get("mcpServers")) or any(
        name in _object(bag) for bag in bags for name in ("tools", "mcp_servers")
    )


def _declared(request: Json) -> set[Any]:
    """The type of every tool the request declares, wherever its list is."""
    listed = _objects(request.get("tools"))
    for item in _objects(request.get("input")):
        if item.get("type") in {"additional_tools", "tool_search_output"}:
            listed += _objects(item.get("tools"))
    for tool in [*listed]:
        if tool.get("type") == "namespace":
            listed += _objects(_object(tool.get("config")).get("tools"))
    return {tool.get("type") for tool in listed}


def _gemini_tools(request: Json) -> set[str]:
    """The tools of Gemini's own that the request enables."""
    listed = _objects(_object(_object(request.get("extensions")).get(_BUILT_IN_TOOLS)).get("tools"))
    for tool in _objects(request.get("tools")):
        listed.append(_object(_object(tool.get("extensions")).get(GOOGLE)))
    return {name for tool in listed for name in tool}


def _asked_of_gemini(item: Mapping[str, Any], part: str, request: Json) -> bool:
    enabled = _gemini_tools(request)
    if part in {"executableCode", "codeExecutionResult"}:
        return "codeExecution" in enabled
    kind = _object(_object(item.get("data")).get(part)).get("toolType")
    # A tool Gemini has not named yet is asked for where any of its tools is.
    return (
        _BUILT_IN_TOOL_OF_TYPE[kind] in enabled if kind in _BUILT_IN_TOOL_OF_TYPE else bool(enabled)
    )


def _requested(item: Mapping[str, Any], request: Json, declared: set[Any]) -> bool:
    """Whether the request asked for an item, or a part of one.

    Any may be answered with text, reasoning and calls to the caller's own tools.
    """
    kind = item.get("type")
    if kind in _ALWAYS:
        return True
    if kind == "output_audio":
        return "audio" in (request.get("modalities") or [])
    if kind == "message":
        content = item.get("content")
        return not is_array(content) or all(_requested(part, request, declared) for part in content)
    if kind in {"function_call", "custom_tool_call"}:
        # Only a tool in a namespace has its name, and only a program of the provider's own
        # is a call's caller.
        return (item.get("namespace") is None or "namespace" in declared) and (
            not names_caller(item) or "programmatic" in declared
        )
    if kind in {"compaction", "context_compaction"}:
        return bool(request.get("contextManagement"))
    kinds: set[Any] = {kind}
    if kind == "opaque":
        if (part := server_tool_kind(item)) is not None:
            return _asked_of_gemini(item, part, request)
        if item.get("dialect") == RESPONSES:
            kinds = {item.get("nativeType"), _object(item.get("data")).get("type")}
    return any(not declared.isdisjoint(_DECLARATIONS.get(kind, ())) for kind in kinds)


def answer_encoding_error(
    error: FidelityError,
    value: Json | CanonicalResponseRequest,
    output: Iterable[Mapping[str, object]],
    provider: str,
) -> Exception:
    """The error for an answer the client API could not hold.

    The caller is told of a limit of that API only for output the request asked for. Raw fields
    may ask for any. Whatever else the provider sent is the provider's doing, so the answer is an
    invalid provider response and never the caller's mistake.
    """
    request = request_dict(value)
    if _sends_raw_tools(request):
        return error
    declared = _declared(request)
    if all(_requested(item, request, declared) for item in output):
        return error
    failure = ServerError(
        ProviderErrorData(
            subkind="ServerError",
            provider=provider,
            model=request["model"],
            message=f"{provider}: upstream response holds output the request did not ask for",
            client_safe_detail="response holds output the request did not ask for",
            invalid_response=True,
        )
    )
    failure.__cause__ = error
    return failure


class StreamedAnswer:
    """A streamed answer on its way to the client.

    The engine sees the projection's own error, so an answer the client API cannot hold never
    starts another generation. The caller gets the one ``reported`` gives.
    """

    def __init__(self, request: Json | CanonicalResponseRequest) -> None:
        self._request = request
        self._undeliverable: tuple[FidelityError, Exception] | None = None

    def watch(
        self, projector: Callable[[], Callable[[E], list[Any]]]
    ) -> Callable[[str], Callable[[E], list[Any]]]:
        """The projector for each provider's answer, noting what it could not deliver."""

        def start(provider: str) -> Callable[[E], list[Any]]:
            project = projector()

            def watched(event: E) -> list[Any]:
                try:
                    return project(event)
                except FidelityError as error:
                    self._undeliverable = (
                        error,
                        answer_encoding_error(error, self._request, _output(event), provider),
                    )
                    raise

            return watched

        return start

    def reported(self, error: FidelityError) -> Exception:
        """The error the caller gets for one the stream ended with."""
        refused, reported = self._undeliverable or (None, error)
        return reported if refused is error else error


def _output(event: CanonicalStreamEvent | ModelStreamEvent) -> list[Any]:
    inner = event.event if isinstance(event, ModelStreamEvent) else event
    if not isinstance(inner, CanonicalStreamEvent):
        return []
    if inner.item is not None:
        return [inner.item]
    if inner.type == "response.content_part.added":
        return [inner.part]
    return [] if inner.response is None else inner.response.output
