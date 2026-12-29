"""Whose fault it is when a client API cannot hold a provider's answer."""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Mapping
from typing import Any, TypeVar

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


def _object(value: Any) -> Json:
    return value if is_object(value) else {}


def _objects(value: Any) -> list[Json]:
    return [item for item in value if is_object(item)] if is_array(value) else []


def _sends_raw_tools(request: Json) -> bool:
    """Whether raw fields enable tools of the provider's own, whose items cannot be told apart."""
    options = _object(request.get("providerOptions"))
    bags = [
        *_object(options.get("other")).values(),
        *_object(request.get("extensions")).values(),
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


def _unrequested(item: Mapping[str, object], declared: set[Any]) -> bool:
    kinds: set[Any] = {item.get("type")}
    if item.get("type") == "opaque":
        native = str(item.get("nativeType"))
        if item.get("dialect") == "anthropic.messages":
            # Claude's hosted tools have no canonical declaration: only raw fields enable them.
            return re.search(r"_tool_(?:use|result)$", native) is not None
        kinds = {native, _object(item.get("data")).get("type")}
    declarations = [_DECLARATIONS[kind] for kind in kinds if kind in _DECLARATIONS]
    return bool(declarations) and declared.isdisjoint(*declarations)


def answer_encoding_error(
    error: FidelityError,
    value: Json | CanonicalResponseRequest,
    output: Iterable[Mapping[str, object]],
    provider: str,
) -> Exception:
    """The error for an answer the client API could not hold.

    A tool run nobody asked for is the provider's doing, so it is an invalid provider response and
    never the caller's mistake. Any other loss keeps its own error.
    """
    request = request_dict(value)
    if _sends_raw_tools(request):
        return error
    declared = _declared(request)
    if not any(_unrequested(item, declared) for item in output):
        return error
    failure = ServerError(
        ProviderErrorData(
            subkind="ServerError",
            provider=provider,
            model=request["model"],
            message=f"{provider}: upstream response holds a tool run the request did not ask for",
            client_safe_detail="response holds a tool run the request did not ask for",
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
    return [] if inner.response is None else inner.response.output
