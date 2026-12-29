"""Our field names and the wire's, for the fields an object itself has."""

from __future__ import annotations

import copy
import re
from collections.abc import Mapping
from typing import Any

from tokedex.core._internal.json import is_array, is_object

Json = dict[str, Any]

# What Tokedex keeps on an item, a content part or a tool beside the fields it was sent.
OURS = {
    "argumentsMalformed",
    "assistantMessageId",
    "callIdSource",
    "extensions",
    "idSource",
    "promptCacheBreakpoint",
    "providerState",
}

# A configured tool's settings that the API names. Any other is its owner's, and keeps its name.
_CONFIG_NAMES = (
    "server_label",
    "container_id",
    "approval_request_id",
    "pending_safety_checks",
    "acknowledged_safety_checks",
    "max_output_length",
    "created_by",
    "vector_store_ids",
    "max_num_results",
    "ranking_options",
    "user_location",
    "search_context_size",
    "display_width",
    "display_height",
    "output_format",
    "output_compression",
    "input_fidelity",
    "server_url",
    "connector_id",
    "file_ids",
    "encrypted_content",
    "allowed_tools",
    "require_approval",
)
_CONFIG_FROM_WIRE = {
    name: re.sub(r"_([a-z])", lambda match: match[1].upper(), name) for name in _CONFIG_NAMES
}
_CONFIG_TO_WIRE = {ours: name for name, ours in _CONFIG_FROM_WIRE.items()}


def wire_name(name: str) -> str:
    """A name's wire spelling. One with an underscore has it already."""
    if "_" in name:
        return name
    return re.sub(r"[A-Z]", lambda match: "_" + match[0].lower(), name)


def own_fields_to_wire(value: Mapping[str, Any]) -> Json:
    """An object's own fields under their wire names.

    What a field holds is copied as it is: a schema, a shell action or an environment is
    spelled by whoever made it.
    """
    return {wire_name(name): copy.deepcopy(child) for name, child in value.items()}


#: The Messages fields that hold JSON in the caller's own names, under their wire names.
_CALLER_JSON = frozenset({"input", "input_schema", "input_examples", "schema", "configs"})


#: The Messages settings that hold names the API defines, at every depth but in that JSON.
_MESSAGES_SETTINGS = frozenset(
    {
        "system",
        "tools",
        "tool_choice",
        "thinking",
        "output_config",
        "metadata",
        "context_management",
        "cache_control",
        "container",
        "mcp_servers",
        "fallbacks",
    }
)


def _setting_to_wire(value: Any) -> Any:
    if is_array(value):
        return [_setting_to_wire(child) for child in value]
    if not is_object(value):
        return value
    return {
        name: child if name in _CALLER_JSON else _setting_to_wire(child)
        for name, child in own_fields_to_wire(value).items()
    }


def messages_fields_to_wire(value: Mapping[str, Any]) -> Json:
    """Raw Messages fields under their wire names.

    What one the API doesn't define holds is copied as it is.
    """
    return {
        name: _setting_to_wire(child) if name in _MESSAGES_SETTINGS else child
        for name, child in own_fields_to_wire(value).items()
    }


def write_item(item: Mapping[str, Any]) -> Json:
    """The fields of an item, a content part or a tool that a Responses API knows."""
    return own_fields_to_wire({name: child for name, child in item.items() if name not in OURS})


def to_wire(value: Any) -> Any:
    """Renames at every depth, so only for a value whose every name the API defines."""
    if is_array(value):
        return [to_wire(child) for child in value]
    if is_object(value):
        return {wire_name(name): to_wire(child) for name, child in value.items()}
    return value


def configured_tool_from_wire(config: Mapping[str, Any]) -> Json:
    return {
        _CONFIG_FROM_WIRE.get(name, name): copy.deepcopy(child) for name, child in config.items()
    }


def configured_tool_to_wire(config: Mapping[str, Any]) -> Json:
    return {_CONFIG_TO_WIRE.get(name, name): copy.deepcopy(child) for name, child in config.items()}
