"""The items and stream events of a Responses answer, read and written member by member.

The canonical schema says which members each has. Each one takes the provider's
name or ours, and what only the provider or the caller defines, such as a shell
action or a schema, keeps its own spelling.
"""

from __future__ import annotations

import copy
from collections.abc import Iterator
from functools import cache
from typing import Any

from tokedex.codecs.shared.wire import OURS, wire_name
from tokedex.core._internal.json import array_value, is_array, is_object
from tokedex.core._ir_validation import contract

Json = dict[str, Any]

_RUNNING = {"in_progress", "searching", "interpreting", "generating", "calling"}
# A hosted call opens with what identifies it. The rest arrives when it is known.
_IDENTITIES = {"id", "type", "status", "callId", "serverLabel", "name", "execution"}

# What an item says when it leaves out a member it has to have.
_EMPTY: Json = {
    "arguments": "",
    "content": [],
    "input": "",
    "maxOutputLength": None,
    "pendingSafetyChecks": [],
    "summary": [],
}


def _resolved(schema: Json) -> Json:
    while "$ref" in schema:
        schema = contract()["jsonSchema"]["$defs"][schema["$ref"].rsplit("/", 1)[1]]
    return schema


def _branches(schema: Json) -> Iterator[Json]:
    """The shapes a value may have, with every choice between choices opened up."""
    schema = _resolved(schema)
    choices = schema.get("oneOf") or schema.get("anyOf")
    if choices is None:
        yield schema
        return
    for choice in choices:
        yield from _branches(choice)


def _describes(schema: Json, value: Any) -> bool:
    if is_array(value):
        return schema.get("type") == "array"
    return schema.get("type") == "object" and all(
        value.get(name) == member["const"]
        for name, member in schema.get("properties", {}).items()
        if "const" in member
    )


@cache
def _items() -> dict[str, tuple[Json, ...]]:
    found: dict[str, tuple[Json, ...]] = {}
    for schema in _branches({"$ref": "#/$defs/OutputItemSchema"}):
        kind = schema["properties"]["type"]["const"]
        found[kind] = (*found.get(kind, ()), schema)
    return found


@cache
def response_events() -> dict[str, Json]:
    """The members of each stream event, by the event's type."""
    found: dict[str, Json] = {}
    for schema in _branches({"$ref": "#/$defs/CanonicalStreamEventSchema"}):
        kind = schema["properties"]["type"]
        found.update(dict.fromkeys(kind.get("enum") or [kind["const"]], schema))
    return found


def _item_schema(item: Json) -> Json:
    """The item's own members, which for some depend on whose turn it is in."""
    *others, assistant = _items()[item["type"]]
    return next(
        (each for each in others if item.get("role") in each["properties"]["role"]["enum"]),
        assistant,
    )


def output_item_types() -> frozenset[str]:
    return frozenset(_items())


def in_assistant_message(item: Json) -> bool:
    """Whether the item is part of an assistant message. A tool's result isn't."""
    return "assistantMessageId" in _item_schema(item)["properties"] and not (
        item["type"] == "tool_search_output" and item.get("execution") != "server"
    )


def _absent(value: Any, member: Json) -> bool:
    """Whether an optional member says nothing: a null or a word the item has no meaning for."""
    choices = list(_branches(member))
    if value is None:
        return all(choice.get("type") != "null" for choice in choices)
    return isinstance(value, str) and all(
        "enum" in choice and value not in choice["enum"] for choice in choices
    )


def read_members(value: Any, schema: Json) -> Any:
    """What a provider sent, with each member the schema has under our name for it."""
    if not is_array(value) and not is_object(value):
        return value
    schema = next((each for each in _branches(schema) if _describes(each, value)), Json())
    if is_array(value) and "items" in schema:
        return [read_members(child, schema["items"]) for child in value]
    if not is_object(value) or "properties" not in schema:
        return copy.deepcopy(value)
    required = schema.get("required", [])
    return {
        name: read_members(value[wire], member)
        for name, member in schema["properties"].items()
        if name not in OURS
        and (wire := wire_name(name)) in value
        and (name in required or not _absent(value[wire], member))
    }


def opening_call(raw: Json, *, partial: bool) -> bool:
    """Whether a hosted call has yet to say what it does, so only its own fields can show it."""
    schemas = _items().get(raw["type"], ())
    if not partial or raw.get("status", "in_progress") not in _RUNNING or len(schemas) != 1:
        return False
    required = set(schemas[0]["required"])
    return (
        "assistantMessageId" in required
        and not required & {"callIdSource", "content", "encryptedContent"}
        and any(wire_name(name) not in raw for name in required - _IDENTITIES - OURS)
    )


def read_item(raw: Json) -> Json:
    """One item of a Responses answer. Its text parts still need their annotations read."""
    # The public codec reads what a client may send too, and imports this module's callers.
    from tokedex.codecs.public import read_image_source, read_input_part, read_tool

    kind = raw["type"]
    schema = _item_schema(raw)
    item: Json = read_members(raw, schema)
    if "const" in schema["properties"].get("role", {}):
        item["role"] = "assistant"
    for name, empty in _EMPTY.items():
        if name in schema["required"] and kind != "tool_search_call" and item.get(name) is None:
            item[name] = copy.deepcopy(empty)
    if "callIdSource" in schema["properties"]:
        item["callIdSource"] = "provider"
    if kind == "local_shell_call_output":
        # OpenAI gives this result one ID, which is its call's.
        item.setdefault("callId", raw.get("id"))
    elif kind == "computer_call_output":
        item["output"] = {"source": read_image_source(raw["output"])}
    elif kind in {"function_call_output", "custom_tool_call_output"} and is_array(raw["output"]):
        item["output"] = [read_input_part(part, "$.output.output") for part in raw["output"]]
    elif kind in {"tool_search_output", "additional_tools"}:
        item["tools"] = [read_tool(tool) for tool in array_value(raw.get("tools"))]
    return item


def read_event(raw: Json) -> Json:
    """A stream event's own members. An item or a whole response in it is still the provider's."""
    members: Json = response_events()[raw["type"]]["properties"]
    event = {
        name: copy.deepcopy(raw[wire_name(name)]) for name in members if wire_name(name) in raw
    }
    if "part" in event:
        event["part"] = read_members(raw["part"], members["part"])
    if "value" in members:
        for said in ("arguments", "input", "code"):
            if said in raw:
                event["value"] = raw[said]
    return event
