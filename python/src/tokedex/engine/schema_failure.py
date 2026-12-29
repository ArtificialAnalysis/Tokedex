"""Keeps a Messages turn that never matched its schema from callers on other APIs."""

from __future__ import annotations

from typing import Any, Generic, TypeVar

from tokedex.codecs.canonical import GOOGLE, MESSAGES, RESPONSES, refuse_output
from tokedex.core._internal.json import array_value, object_value
from tokedex.core.ir import CanonicalResponse, CanonicalStreamEvent, ModelStreamEvent
from tokedex.engine.state import MAX_BUFFERED_STREAM_BYTES

Json = dict[str, Any]
_Event = TypeVar("_Event", CanonicalStreamEvent, ModelStreamEvent)

_CALL_COMPLETED = frozenset(
    {"response.function_call_arguments.done", "response.custom_tool_call_input.done"}
)


class RefusedTurn(Exception):
    """Ends an attempt whose turn was served and billed, but that no caller may be given."""

    def __init__(self, response: CanonicalResponse) -> None:
        super().__init__("the turn never matched its schema")
        self.response = response


def _strict(tool: Json) -> bool:
    # A Messages member receives a namespace's functions as ordinary tools.
    if tool["type"] == "namespace":
        return any(_strict(child) for child in array_value(tool["config"].get("tools")))
    return tool["type"] == "function" and tool.get("strict") is True


def holds_completed_calls(client: str, request: Json, serving: str, *, chat_lane: bool) -> bool:
    """Whether a completed call could reach the caller before a schema failure discards its turn.

    Responses and Google send a call as final and cannot take it back; Chat makes its calls
    final only at the end. ``serving`` is the wire of the member serving this attempt: other
    wires never end this way, and their callers start tools as soon as a call arrives.
    """
    output_format = object_value(object_value(request.get("text")).get("format"))
    return (
        not chat_lane
        and serving == MESSAGES
        and client in {RESPONSES, GOOGLE}
        and (
            output_format.get("type") == "json_schema"
            or any(_strict(tool) for tool in array_value(request.get("tools")))
        )
    )


class CompletedCallHold(Generic[_Event]):
    """One attempt's events from its first completed call on, kept until the ending is known."""

    def __init__(self) -> None:
        self._held: list[_Event] | None = None
        self._bytes = 0

    def next(self, kind: str, event: _Event, *, holds: bool) -> list[_Event]:
        """The events the caller gets now."""
        if self._held is None:
            if not holds or kind not in _CALL_COMPLETED:
                return [event]
            self._held = []
        if kind in {"error", "response.failed"}:
            self._held = None
            return [event]
        if kind in {"response.completed", "response.incomplete"}:
            released, self._held = [*self._held, event], None
            return released
        self._bytes += len(event.model_dump_json().encode())
        if self._bytes > MAX_BUFFERED_STREAM_BYTES:
            refuse_output("$.stream", "held stream exceeds its bounded event capacity")
        self._held.append(event)
        return []
