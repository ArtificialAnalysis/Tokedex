"""What an assistant message in a Chat request holds beside its answer.

A Chat client sends earlier answers back with the reasoning they carried. The gateway's own
``reasoning_details`` hold the state a provider needs to continue; bare text holds none. Other
state has no place in the canonical request, so it is refused rather than dropped. A field that
Chat Completions has no name for is listed, for the target to refuse or report.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence, Set
from typing import Any, NoReturn

from tokedex.codecs.request_issues import unknown_field_path
from tokedex.codecs.shared.tool_call_signature import (
    extract_tool_call_signature,
    tool_call_signature_extra,
)
from tokedex.core._internal.json import is_array, is_object

Json = dict[str, Any]

CHAT_INGRESS = "tokedex.chat-public"
REASONING_ORIGIN = "tokedex.reasoning-origin"
# A client sends back, as bare text, the reasoning a Chat response carried; Copilot also
# names the field it came in.
_ECHO_FIELDS = ("reasoning_text", "reasoning_content", "reasoning_wire_field")
# What a Chat host adds to its answer and a client sends back: reasoning, a signature over it, or
# part of the answer itself. The next turn can depend on it, so it is never left out as an unknown
# field is.
_STATE_FIELDS = frozenset(
    {
        "reasoning",
        *_ECHO_FIELDS,
        "reasoning_details",
        "reasoning_opaque",
        "thinking",
        "thinking_blocks",
        "signature",
        "thought_signature",
        "encrypted_content",
        "tool_plan",
        "extra_content",
        "provider_specific_fields",
        "annotations",
        "citations",
        "audio",
        "function_call",
    }
)
_ROLE_FIELDS = {"assistant": ("refusal", "tool_calls"), "tool": ("tool_call_id",)}
_PART_FIELDS = {
    "image_url": ("url", "detail"),
    "input_audio": ("data", "format"),
    "file": ("file_data", "file_id", "filename"),
}
_DETAIL_FIELDS = {
    "type",
    "id",
    "format",
    "index",
    "data",
    "text",
    "signature",
    "summary",
    "tokedex",
}
# The replay state each provider's `format` carries, as signed text and as redacted data.
_STATES = {
    "anthropic-claude-v1": ("anthropic.thinking", "anthropic.redacted_thinking"),
    "bedrock-converse-v1": ("bedrock.reasoning", "bedrock.redacted_reasoning"),
}


def _holds_nothing(value: Any) -> bool:
    # SDKs write out a null or an empty list for everything an answer did not have.
    return value is None or value == []


def _holds_state(node: Any) -> bool:
    return is_object(node) and any(
        key in _STATE_FIELDS and not _holds_nothing(value) for key, value in node.items()
    )


def _unrepresentable_call(call: Json, position: int) -> bool:
    own = {key: value for key, value in call.items() if key not in {"extra_content", "index"}}
    if any(_holds_state(node) for node in (own, call.get("function"), call.get("custom"))):
        return True
    function = call.get("type") == "function"
    if function and "extra_content" in call:
        signature = extract_tool_call_signature(call["extra_content"])
        if signature is None or call["extra_content"] != tool_call_signature_extra(signature):
            return True
    if "index" not in call:
        return False
    # A streamed call's index is redundant only at the same position.
    return not function or isinstance(call["index"], bool) or call["index"] != position


def _unrepresentable(message: Json) -> bool:
    content = message.get("content")
    # The decoder has checked that the annotations only repeat the answer's own citations.
    return (
        _holds_state({key: value for key, value in message.items() if key != "annotations"})
        or is_array(content)
        and any(_holds_state(part) for part in content)
        or any(
            _unrepresentable_call(call, position)
            for position, call in enumerate(message.get("tool_calls") or [])
        )
    )


def unknown_conversation_fields(messages: Sequence[Json]) -> list[str]:
    """The path of each field in the conversation that Chat Completions has no name for."""
    paths: dict[str, None] = {}

    def listed(node: Json, path: str, known: Sequence[str], state: Set[str]) -> None:
        for key, value in node.items():
            if key not in known and key not in state and not _holds_nothing(value):
                paths[unknown_field_path(path, key)] = None

    for index, message in enumerate(messages):
        role, content = message["role"], message.get("content")
        answered = role == "assistant"
        state = _STATE_FIELDS if answered else frozenset[str]()
        path = f"$.messages[{index}]"
        own = ("role", "content", "name", "cache_control", *_ROLE_FIELDS.get(role, ()))
        listed(message, path, own, state)
        for position, part in enumerate(content if is_array(content) else []):
            kind, at = part["type"], f"{path}.content[{position}]"
            listed(part, at, ("type", "cache_control", kind), state)
            if kind in _PART_FIELDS:
                listed(part[kind], f"{at}.{kind}", _PART_FIELDS[kind], state)
        calls: list[Json] = (message.get("tool_calls") or []) if answered else []
        for position, call in enumerate(calls):
            at = f"{path}.tool_calls[{position}]"
            kind, given = (
                ("custom", "input") if call.get("type") == "custom" else ("function", "arguments")
            )
            listed(call, at, ("id", "type", "index", kind), state)
            listed(call[kind], f"{at}.{kind}", ("name", given), state)
    return list(paths)


def assistant_history_ingress(messages: Sequence[Json]) -> Json | None:
    """What the canonical request can't show of the assistant history a Chat caller sent.

    Reasoning text echoed back has no signature: a Group replays it only where its target
    takes plain reasoning text. It is replayable when it came only in ``reasoning_content``.
    """
    ingress: Json = {}
    for message in messages:
        if message["role"] != "assistant":
            continue
        carried = has_router_details(message)
        echoed = [field for field in _ECHO_FIELDS if isinstance(message.get(field), str)]
        dropped = {*echoed, "reasoning_details"} if carried else set(echoed)
        rest = {key: value for key, value in message.items() if key not in dropped}
        if _unrepresentable(rest):
            return {"unrepresentableAssistantFields": True}
        # The gateway's details take the place of any visible echo beside them.
        if echoed and not carried:
            ingress["unsignedReasoningEcho"] = True
            ingress["replayable"] = ingress.get("replayable", True) and echoed == [
                "reasoning_content"
            ]
    return ingress or None


def has_router_details(message: Mapping[str, Any]) -> bool:
    """Whether an assistant message holds ``reasoning_details`` with the router's own tag."""
    details = message.get("reasoning_details")
    return is_array(details) and any(is_object(entry) and "tokedex" in entry for entry in details)


def _bad(path: str, message: str) -> NoReturn:
    raise ValueError(f"{path}: {message}")


def _text(entry: Json, key: str, path: str, *, filled: bool = False) -> str:
    value = entry.get(key)
    if not isinstance(value, str) or filled and not value:
        _bad(f"{path}.{key}", "expected a non-empty string" if filled else "expected a string")
    return value


def _origin(tag: Any, path: str) -> Json:
    fields = {
        "provider": "provider",
        "continuation_domain": "continuationDomain",
        "model": "model",
    }
    if (
        not is_object(tag)
        or set(tag) != set(fields)
        or any(not isinstance(value, str) or not value for value in tag.values())
    ):
        _bad(path + ".tokedex", "invalid router reasoning origin")
    return {name: tag[key] for key, name in fields.items()}


def reasoning_detail_items(details: Sequence[Any], path: str, assistant: str) -> list[Json]:
    """The reasoning items the router's own ``reasoning_details`` carry, each with its origin."""
    items: list[Json] = []
    origin: Json | None = None
    opened: str | None = None
    parts: dict[str, list[Json]] = {"summary": [], "content": []}

    def item(state: Json, **fields: Any) -> Json:
        return {
            "type": "reasoning",
            "assistantMessageId": assistant,
            "content": [],
            "summary": [],
            **fields,
            "providerState": [state],
            "extensions": {REASONING_ORIGIN: origin},
        }

    for index, entry in enumerate(details):
        at = f"{path}[{index}]"
        if not is_object(entry):
            _bad(at, "expected an object")
        for key in entry:
            if key not in _DETAIL_FIELDS:
                _bad(f"{at}.{key}", "unsupported reasoning detail field")
        own = _origin(entry.get("tokedex"), at)
        origin = origin or own
        if own != origin:
            _bad(at + ".tokedex", "reasoning details name more than one origin")
        position = entry.get("index", 0)
        if type(position) is not int or position < 0:
            _bad(at + ".index", "expected a non-negative integer")
        kind, form = entry.get("type"), entry.get("format")
        identity = _text(entry, "id", at, filled=True) if form == "openai-responses-v1" else None
        if opened not in {None, identity}:
            _bad(path, f"reasoning {opened} has no encrypted entry")
        if identity is not None:
            opened = identity
            if kind == "reasoning.summary":
                text = _text(entry, "summary", at)
                parts["summary"].append({"type": "summary_text", "text": text})
            elif kind == "reasoning.text" and "signature" not in entry:
                text = _text(entry, "text", at)
                parts["content"].append({"type": "reasoning_text", "text": text})
            elif kind == "reasoning.encrypted":
                encrypted = _text(entry, "data", at, filled=True)
                state = {
                    "type": "openai.reasoning",
                    "itemId": identity,
                    "encryptedContent": encrypted,
                }
                items.append(item(state, id=identity, encryptedContent=encrypted, **parts))
                opened, parts = None, {"summary": [], "content": []}
            else:
                _bad(at + ".type", "unsupported reasoning detail type for its format")
            continue
        if not isinstance(form, str) or form not in _STATES:
            _bad(at + ".format", "unsupported reasoning detail format")
        if "id" in entry:
            _bad(at + ".id", "unsupported reasoning detail field")
        signed, redacted = _STATES[form]
        if kind == "reasoning.text":
            state = {"type": signed, "signature": _text(entry, "signature", at, filled=True)}
            text = _text(entry, "text", at)
            items.append(item(state, content=[{"type": "reasoning_text", "text": text}]))
        elif kind == "reasoning.encrypted":
            items.append(item({"type": redacted, "data": _text(entry, "data", at, filled=True)}))
        else:
            _bad(at + ".type", "unsupported reasoning detail type for its format")
    if opened is not None:
        _bad(path, f"reasoning {opened} has no encrypted entry")
    return items
