"""Request fields that ask for what leaving them out gives.

Many clients send an API's own defaults with every request. Read as left out, such a field is
never refused or reported by a provider that has no place for it.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from tokedex.core._internal.json import is_array, is_object

Json = dict[str, Any]

#: For each request field, the values that ask for nothing.
InertFields = Mapping[str, Sequence[Any]]

_CHAT: InertFields = {
    "audio": [None],
    "frequency_penalty": [None, 0],
    "logit_bias": [None, {}],
    "metadata": [None, {}],
    "modalities": [None, ["text"]],
    "n": [None, 1],
    "prediction": [None],
    "presence_penalty": [None, 0],
    "safety_identifier": [None],
    "service_tier": [None, "auto"],
    "stop": [None],
    "store": [None, False],
    "user": [None],
    "verbosity": [None],
}
# `store: false` is not here: OpenAI stores a response unless told not to.
_RESPONSES: InertFields = {
    "background": [None, False],
    "context_management": [None, []],
    "include": [None, []],
    "metadata": [None, {}],
    "modalities": [None, ["text"]],
    "moderation": [None],
    "prompt_cache_key": [None],
    "prompt_cache_retention": [None],
    "reasoning": [None, {}],
    "safety_identifier": [None],
    "service_tier": [None, "auto"],
}
_MESSAGES: InertFields = {
    "cache_control": [None],
    "container": [None],
    "context_management": [None, {"edits": []}],
    "fallback_credit_token": [None],
    "fallbacks": [None, []],
    "inference_geo": [None],
    "mcp_servers": [[]],
    "metadata": [None, {}],
    "service_tier": [None, "auto"],
    "speed": [None, "standard"],
    "tools": [[]],
    "top_k": [None],
}


def _same(value: Any, idle: Any) -> bool:
    # Python reads false as 0 and true as 1; JSON does not.
    return isinstance(value, bool) == isinstance(idle, bool) and value == idle


def without_inert_fields(body: Mapping[str, Any], inert: InertFields) -> Json:
    """The body without the fields that ask for nothing."""
    return {
        name: value
        for name, value in body.items()
        if not any(_same(value, idle) for idle in inert.get(name, ()))
    }


def asked_chat_body(body: Mapping[str, Any]) -> Json:
    """What a Chat Completions body asks for. SDKs write a null for each field a message lacks."""
    asked = without_inert_fields(body, _CHAT)
    if is_array(messages := asked.get("messages")):
        # A null `content` or `tool_calls` is for the decoder to judge, as is a file named two
        # ways, one of them null.
        asked["messages"] = [
            {
                name: [_without_nulls(part, "file_id", "file_data") for part in member]
                if name == "content" and is_array(member)
                else member
                for name, member in _own_without_nulls(message, "content", "tool_calls").items()
            }
            if is_object(message)
            else message
            for message in messages
        ]
    if is_array(tools := asked.get("tools")):
        # A function with null `parameters` takes none, which is not the same as leaving them out.
        asked["tools"] = [_without_nulls(tool, "parameters") for tool in tools]
    if "response_format" in asked:
        asked["response_format"] = _without_nulls(asked["response_format"], "schema")
    return asked


def _without_nulls(node: Any, *kept: str) -> Any:
    """A part, a tool or a format without a null in it or in what it names, such as a function."""
    if not is_object(node):
        return node
    return {
        name: _own_without_nulls(member, *kept) if is_object(member) else member
        for name, member in _own_without_nulls(node).items()
    }


def _own_without_nulls(node: Mapping[str, Any], *kept: str) -> Json:
    return {name: value for name, value in node.items() if value is not None or name in kept}


def asked_responses_body(body: Mapping[str, Any]) -> Json:
    """What a Responses body asks for. A null member of ``reasoning`` asks for nothing too."""
    if is_object(reasoning := body.get("reasoning")):
        members = {name: member for name, member in reasoning.items() if member is not None}
        body = {**body, "reasoning": members}
    return without_inert_fields(body, _RESPONSES)


def asked_messages_body(body: Mapping[str, Any]) -> Json:
    """What a Messages body asks for, for the checks and translations that refuse a field.

    A Messages provider still gets the body as sent.
    """
    asked = without_inert_fields(body, _MESSAGES)
    for field in asked.keys() & {"system", "tools"}:
        asked[field] = _without_null_cache(asked[field])
    if is_array(messages := asked.get("messages")):
        asked["messages"] = [
            {**message, "content": _without_null_cache(message["content"])}
            if is_object(message) and "content" in message
            else message
            for message in messages
        ]
    return asked


def _without_null_cache(blocks: Any) -> Any:
    """Blocks or tools without a null ``cache_control``, which asks for no cache."""
    if not is_array(blocks):
        return blocks
    return [
        {
            key: _without_null_cache(child) if key == "content" else child
            for key, child in block.items()
            if key != "cache_control" or child is not None
        }
        if is_object(block)
        else block
        for block in blocks
    ]
