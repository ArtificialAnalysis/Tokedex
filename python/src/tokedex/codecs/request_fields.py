"""The canonical fields each provider API sends, or answers for in a check of its own.

A field missing here is refused by name. A field added to the canonical request is refused
until a codec sends it, so no codec can leave it out unnoticed. The same goes for a raw field
beside the canonical ones, in the ``extensions`` of the API's own name: one on a setting is
refused here, and one in the conversation is reported with its unknown fields.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from typing import Any, NamedTuple

from tokedex.core._internal.json import array_value, is_array, is_object, object_value
from tokedex.core.ir import FidelityIssue

Json = dict[str, Any]

CHAT = "openai.chat-completions"
RESPONSES = "openai.responses"
MESSAGES = "anthropic.messages"
GOOGLE = "google.generate-content"
CONVERSE = "bedrock.converse"
COHERE = "cohere.chat"

# Where an item came from. None of it asks the provider for anything.
_PROVENANCE = frozenset(
    {
        "type",
        "id",
        "idSource",
        "status",
        "phase",
        "assistantMessageId",
        "callIdSource",
        "argumentsMalformed",
        "createdBy",
    }
)

_REQUEST = frozenset(
    {
        "model",
        "input",
        "instructions",
        "stream",
        "streamOptions",
        "tools",
        "toolChoice",
        "parallelToolCalls",
        "temperature",
        "topP",
        "maxOutputTokens",
        "stop",
        "text",
        "reasoning",
        "promptCache",
        "metadata",
        "contextManagement",
        "candidateCount",
        "providerOptions",
        "fidelity",
        "extensions",
    }
)
_SAMPLING = frozenset({"frequencyPenalty", "presencePenalty", "seed", "logprobs"})
_CONTROLS: dict[str, frozenset[str]] = {
    "reasoning": frozenset(
        {"mode", "effort", "summary", "context", "budgetTokens", "display", "includeThoughts"}
    ),
    "text": frozenset({"format", "verbosity"}),
    "promptCache": frozenset({"key", "retention", "mode", "ttl"}),
    "logprobs": frozenset({"enabled", "topLogprobs"}),
    "streamOptions": frozenset({"includeUsage", "includeObfuscation"}),
}
_FUNCTION = frozenset({"name", "description", "parameters", "strict", "promptCacheBreakpoint"})
_CALL = frozenset({"callId", "name", "namespace", "caller", "promptCacheBreakpoint"})
_ITEMS: dict[str, frozenset[str]] = {
    "message": frozenset({"role", "content", "name"}),
    "reasoning": frozenset({"content", "summary", "encryptedContent", "providerState"}),
    "function_call": _CALL | {"arguments", "providerState"},
    "function_call_output": _CALL | {"output", "isError"},
    "custom_tool_call": _CALL | {"input"},
    "custom_tool_call_output": _CALL | {"output"},
}
_PARTS: dict[str, frozenset[str]] = {
    "input_text": frozenset({"text", "promptCacheBreakpoint"}),
    "input_image": frozenset({"source", "detail", "promptCacheBreakpoint"}),
    "input_file": frozenset({"source", "filename", "detail", "promptCacheBreakpoint"}),
    "input_audio": frozenset({"source", "format"}),
    "input_video": frozenset({"source"}),
    "output_text": frozenset({"text", "annotations", "logprobs", "promptCacheBreakpoint"}),
    "refusal": frozenset({"refusal"}),
    "reasoning_text": frozenset({"text", "providerState"}),
    "summary_text": frozenset({"text"}),
}
_ITEM_FIELDS = {
    **{f"item {kind}": fields for kind, fields in _ITEMS.items()},
    **{f"part {kind}": fields for kind, fields in _PARTS.items()},
}

# By API, then by the part of the request. A tool, item or content part whose type is missing is
# one the codec refuses whole. Responses is missing where its codec sends every field it is given,
# and Converse and Cohere where they hold the top of the request to a list of their own.
_FIELDS: dict[str, dict[str, frozenset[str]]] = {
    CHAT: {
        "request": _REQUEST | _SAMPLING | {"logitBias", "user"},
        **_CONTROLS,
        "tool function": _FUNCTION,
        **_ITEM_FIELDS,
    },
    RESPONSES: {
        **_CONTROLS,
        "part input_image": _PARTS["input_image"],
        "part input_file": _PARTS["input_file"],
        "part input_audio": _PARTS["input_audio"],
    },
    MESSAGES: {
        "request": _REQUEST | {"topK", "serviceTier", "user"},
        **_CONTROLS,
        "tool function": _FUNCTION,
        "tool web_search": frozenset({"userLocation"}),
        **_ITEM_FIELDS,
    },
    GOOGLE: {
        "request": _REQUEST | _SAMPLING | {"topK"},
        **_CONTROLS,
        "tool function": _FUNCTION,
        **_ITEM_FIELDS,
        # Gemini signs text.
        "part output_text": _PARTS["output_text"] | {"providerState"},
    },
    CONVERSE: {**_CONTROLS, "tool function": _FUNCTION, **_ITEM_FIELDS},
    COHERE: {**_CONTROLS, "tool function": _FUNCTION, **_ITEM_FIELDS},
}

_DOCUMENT = frozenset({"context", "citations", "contentSource", "title"})
_UNSIGNED = frozenset({"returnedUnsigned"})
_RESULT = frozenset({"functionResponse", "functionResponseIdPresent"})
# The raw fields each API sends from below the top of the request, or answers for there (None for
# any), under the name its ``extensions`` go by. The top of the request has a merge of its own.
# The raw fields of a prompt cache hint are never here: where the hint is left out whole, so are
# they, and a codec that sends the hint says what it leaves out.
_RAW: dict[str, tuple[str, dict[str, frozenset[str] | None]]] = {
    CHAT: ("openai.chat", {"part output_text": frozenset({"logprobs"})}),
    RESPONSES: (
        RESPONSES,
        {
            "reasoning": None,
            "text": None,
            **dict.fromkeys(_ITEM_FIELDS),
        },
    ),
    MESSAGES: (
        MESSAGES,
        {
            "reasoning": None,
            "tool web_search": None,
            "part input_image": _DOCUMENT,
            "part input_file": _DOCUMENT,
        },
    ),
    GOOGLE: (
        "google.gemini",
        {
            "tool function": frozenset({"functionParametersField"}),
            "item message": _UNSIGNED,
            "item reasoning": _UNSIGNED,
            "item function_call": _UNSIGNED,
            "item custom_tool_call": _UNSIGNED,
            "item function_call_output": _RESULT,
            "item custom_tool_call_output": _RESULT,
            # Gemini's own check of an attachment says which of them it takes.
            **dict.fromkeys(
                ("part input_image", "part input_file", "part input_audio", "part input_video")
            ),
        },
    ),
    CONVERSE: (CONVERSE, {}),
    COHERE: (COHERE, {}),
}

_ENCRYPTED_REASONING = ["reasoning.encrypted_content"]

# What every API does anyway, so one with no field for the setting loses nothing.
_USUAL: dict[str, Callable[[Any], bool]] = {
    "background": lambda value: not value,
    "candidateCount": lambda value: value == 1,
    "contextManagement": lambda value: not value,
    "include": lambda value: not value,
    "logitBias": lambda value: not value,
    "logprobs": lambda value: value.get("enabled") is False,
    "modalities": lambda value: all(modality == "text" for modality in value),
    "store": lambda value: not value,
    "serviceTier": lambda value: value == "auto",
    "truncation": lambda value: value == "disabled",
}


def asks_for(request: Json, setting: str) -> bool:
    """Whether a setting asks for anything beyond what an API does without it."""
    value = request.get(setting)
    usual = _USUAL.get(setting)
    return value is not None and (usual is None or not usual(value))


_SETTINGS = ("reasoning", "text", "promptCache", "logprobs", "streamOptions", "providerOptions")
_OPTIONS = ("openai", "anthropic", "google")


def _stated(holder: Json, names: tuple[str, ...]) -> Json:
    """The settings of a holder without their null members, and without one that has no others."""
    result = holder
    for name in names:
        value = holder.get(name)
        if not is_object(value):
            continue
        kept = {key: member for key, member in value.items() if member is not None}
        if kept and len(kept) == len(value):
            continue
        result = {key: member for key, member in result.items() if key != name}
        if kept:
            result[name] = kept
    return result


def without_null_settings(request: Json) -> Json:
    """The request without the settings it leaves to the provider, which no API needs a field for.

    Null leaves a setting to the provider, as leaving it out does.
    """
    options = request.get("providerOptions")
    if is_object(options) and (stated := _stated(options, _OPTIONS)) is not options:
        request = {**request, "providerOptions": stated}
    return _stated(request, _SETTINGS)


class _Node(NamedTuple):
    """A part of the request that has fields of its own."""

    kind: str
    value: Json
    path: str
    #: Whether it is part of the conversation, where a raw field is reported with the unknown ones.
    conversation: bool = False


def _nodes(request: Json) -> Iterator[_Node]:
    yield _Node("request", request, "$")
    for field in _CONTROLS:
        if is_object(control := request.get(field)):
            yield _Node(field, control, f"$.{field}")
    for index, tool in enumerate(array_value(request.get("tools"))):
        yield _Node(f"tool {tool['type']}", tool, f"$.tools[{index}]")
    for field in ("instructions", "input"):
        history = request.get(field)
        for index, item in enumerate(history if is_array(history) else []):
            path = f"$.{field}[{index}]"
            conversation = item["type"] in _ITEMS
            yield _Node(f"item {item['type']}", item, path, conversation)
            for content in ("content", "summary", "output"):
                parts = item.get(content)
                for position, part in enumerate(parts if is_array(parts) else []):
                    if is_object(part) and "type" in part:
                        yield _Node(
                            f"part {part['type']}",
                            part,
                            f"{path}.{content}[{position}]",
                            conversation,
                        )


def unsent_raw_fields(holder: Json, kind: str, dialect: str) -> list[str]:
    """The raw fields in the API's own name that it is not sent from a part of the request. One
    set to null asks for nothing."""
    namespace, sent = _RAW[dialect]
    taken = sent.get(kind, frozenset[str]())
    raw = object_value(object_value(holder.get("extensions")).get(namespace))
    if kind == "tool web_search" and dialect == MESSAGES and holder.get("userLocation") is not None:
        # Claude is sent the canonical location, which would replace a raw one.
        return [field for field in ("user_location",) if raw.get(field) is not None]
    if taken is None or kind == "promptCache":
        return []
    return [field for field, value in raw.items() if value is not None and field not in taken]


def unsent_field_issues(request: Json, dialect: str) -> Iterator[FidelityIssue]:
    """Every field the caller set that the provider API neither gets nor has a check for."""
    known = _FIELDS[dialect]
    namespace, _ = _RAW[dialect]
    # A tool, item or part the codec refuses whole needs no second refusal here.
    judged = {*known, *_ITEM_FIELDS, *_CONTROLS} - {"request"}
    for kind, node, path, conversation in _nodes(request):
        if kind in judged and not conversation:
            for field in unsent_raw_fields(node, kind, dialect):
                yield FidelityIssue(
                    path=f"{path}.extensions.{namespace}.{field}",
                    feature=field,
                    reason="The provider API has no reviewed place for this raw field here.",
                )
        fields = known.get(kind)
        if fields is None:
            continue
        for field, value in node.items():
            if field in fields or field in _PROVENANCE or field == "extensions":
                continue
            # Encrypted reasoning alone is reported by its own rule or note.
            asked = (
                asks_for(request, field) and (field, value) != ("include", _ENCRYPTED_REASONING)
                if node is request
                else value is not None
            )
            if asked:
                yield FidelityIssue(path=f"{path}.{field}", feature=field)
