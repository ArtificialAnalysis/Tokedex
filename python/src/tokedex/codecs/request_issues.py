"""What a provider protocol cannot take from a canonical request, or takes in another form.

Port of the checks the TypeScript codecs share: a field or control with no place on the wire
is refused by name, and content sent in another form is reported.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping
from typing import Any

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.input_sources import source_parts
from tokedex.codecs.request_fields import unsent_field_issues, unsent_raw_fields
from tokedex.core._internal.json import array_value, is_array, is_object, object_value
from tokedex.core.ir import FidelityError, FidelityIssue

Json = dict[str, Any]

_CHAT = "openai.chat-completions"
_RESPONSES = "openai.responses"
_MESSAGES = "anthropic.messages"
_GOOGLE = "google.generate-content"
_CONVERSE = "bedrock.converse"
_COHERE = "cohere.chat"

MESSAGE_NAME_FEATURE = "input.message_name"
STRICT_TOOL_FEATURE = "tools.strict_schema"
UNKNOWN_FIELD_FEATURE = "input.unknown_field"
_NAMELESS = {
    _CHAT: ("openai", "This Chat Completions host"),
    _RESPONSES: ("openai", "OpenAI Responses"),
    _MESSAGES: ("anthropic", "Anthropic Messages"),
    _GOOGLE: ("google", "Gemini"),
    _CONVERSE: ("bedrock", "Converse"),
    _COHERE: ("cohere", "Cohere's Chat API"),
}

# The APIs that have no field for what only the Responses API takes.
_OTHER_APIS = {
    _CHAT: "Chat Completions",
    _MESSAGES: "Anthropic Messages",
    _GOOGLE: "Gemini",
    _CONVERSE: "Converse",
    _COHERE: "Cohere's Chat API",
}

# Where TypeScript's analysis reports a refusal or a loss, by how its feature starts, or its code,
# or its path if it has no code. One that no mark names comes before these.
_REPORT_ORDER: dict[str, tuple[str | tuple[str, ...], ...]] = {
    _CHAT: (
        ("$.input[", "$.instructions["),
        "original image detail",
        "PDF detail",
        ("raw Responses field", "unknown field"),
        ("$.toolChoice", "$.tools"),
        "$.text",
        ("$.reasoning", "provider.degradation.openai.reasoning_"),
        "$.streamOptions",
        # A closed schema refuses the fields of a raw option bag one by one.
        ("$.providerOptions.openai", "$.providerOptions.other."),
        "$.providerOptions.anthropic",
        "provider.degradation.openai.public_beta_omitted",
        "provider.degradation.openai.cache_control_omitted",
        "provider.degradation.openai.message_name_omitted",
        "provider.openai.tool_result_name_implied",
        "provider.degradation.openai.non_leading_instruction_hoisted",
        "$.providerOptions.google",
        "$.providerOptions.other",
    ),
    # xAI's own refusals and losses come first, ahead of what it shares with OpenAI.
    _RESPONSES: (
        "original image detail",
        "PDF detail",
        "custom tool grammar",
        "$.providerOptions.openai.prediction",
        "$.providerOptions.anthropic",
        "provider.degradation.openai.public_beta_omitted",
        "provider.degradation.openai.cache_control_omitted",
        "provider.degradation.openai.message_name_omitted",
        "provider.openai.tool_result_name_implied",
        "$.providerOptions.google",
        "$.providerOptions.other",
        "provider.degradation.openai.context_compaction_marker_omitted",
        "unknown field",
        "raw stream field",
        "$.input[",
        "provider.degradation.openai.context_management_noop",
        "provider.degradation.openai.request_metadata_omitted",
    ),
    _MESSAGES: (
        "$.providerOptions.openai",
        "$.providerOptions.google",
        "$.providerOptions.other",
        "$.input[",
        "$.tools",
        "tool name declared twice",
        "$.toolChoice",
        "$.metadata",
        "original image detail",
        "provider.degradation.anthropic.image_detail_omitted",
        "provider.degradation.anthropic.message_name_omitted",
        "provider.anthropic.tool_result_name_implied",
        "PDF detail",
        ("raw Responses field", "unknown field"),
        "a forced tool choice",
        # The controls a host takes and ignores.
        (
            "provider.degradation.output.",
            "provider.degradation.reasoning.",
            "provider.degradation.tools.",
            "$.headers.anthropic-beta",
        ),
    ),
    _GOOGLE: (
        "provider.degradation.google.non_leading_instruction_hoisted",
        "$.providerOptions",
        "provider.degradation.google.public_beta_omitted",
        "provider.degradation.google.cache_control_omitted",
        ("$.input[", "provider.fidelity.google."),
        "$.tools",
        "tool name declared twice",
        "$.toolChoice",
        "provider.degradation.google.message_name_omitted",
        "provider.google.tool_result_name_implied",
        "provider.degradation.google.strict_tool_schema_omitted",
        "provider.google.generation_control_refused",
        "original image detail",
        "provider.degradation.google.image_detail_omitted",
        ("raw Responses field", "unknown field"),
        "PDF detail",
        "provider.degradation.google.document_citations_omitted",
    ),
}
# What every protocol reports last.
_REPORTED_LAST = ("provider.reasoning_effort.", "provider.tool_schema.")
# The code of a refusal that has none in TypeScript.
_NO_CODE = "provider.request.unsupported"

_ENCRYPTED_REASONING = "reasoning.encrypted_content"


def _foreign_option_issues(request: Json, dialect: str, provider: str) -> Iterator[FidelityIssue]:
    options = object_value(request.get("providerOptions"))
    other = object_value(options.get("other"))
    # A reviewed rule drops Anthropic betas.
    anthropic = any(key != "betas" for key in object_value(options.get("anthropic")))
    google = options.get("google") is not None
    if dialect in {_CHAT, _RESPONSES}:
        target = "Chat-compatible" if dialect == _CHAT else "OpenAI Responses"
        if (
            dialect == _RESPONSES
            and object_value(options.get("openai")).get("prediction") is not None
        ):
            yield FidelityIssue(
                path="$.providerOptions.openai.prediction", feature="Chat prediction control"
            )
        if anthropic:
            yield FidelityIssue(
                path="$.providerOptions.anthropic", feature=f"Anthropic options on {target} target"
            )
        if google:
            yield FidelityIssue(
                path="$.providerOptions.google", feature=f"Google options on {target} target"
            )
        if dialect == _RESPONSES:
            # Responses reads no raw option bag, its own provider's included.
            if other:
                yield FidelityIssue(
                    path="$.providerOptions.other", feature="provider options for another dialect"
                )
        elif unmatched := [key for key in other if key not in {provider, "openai"}]:
            yield FidelityIssue(
                path="$.providerOptions.other",
                feature="unmatched provider options: " + ", ".join(unmatched),
            )
    elif dialect == _MESSAGES:
        if options.get("openai") is not None:
            yield FidelityIssue(
                path="$.providerOptions.openai", feature="OpenAI options on Anthropic target"
            )
        if google:
            yield FidelityIssue(
                path="$.providerOptions.google", feature="Google options on Anthropic target"
            )
        # Every Messages host reads the protocol's bag alone.
        if unmatched := [key for key in other if key != "anthropic"]:
            yield FidelityIssue(
                path="$.providerOptions.other",
                feature="provider options for another dialect: " + ", ".join(unmatched),
            )
    elif dialect == _GOOGLE and (
        options.get("openai") is not None or anthropic or other.keys() - {provider, "google"}
    ):
        yield FidelityIssue(
            path="$.providerOptions", feature="provider options for another dialect"
        )


def shared_tool_name_issues(
    request: Json, names: Collection[str] | None = None
) -> Iterator[FidelityIssue]:
    """The functions and custom tools whose name is taken, among ``names`` if given. A custom
    tool sent as a function has its calls come back as function calls, told apart by name."""
    taken: set[str] = set()
    for index, tool in enumerate(array_value(request.get("tools"))):
        if tool["type"] not in {"function", "custom"}:
            continue
        if names is not None and tool["name"] not in names:
            continue
        if tool["name"] in taken:
            yield FidelityIssue(path=f"$.tools[{index}].name", feature="tool name declared twice")
        taken.add(tool["name"])


def takes_caller(provider: str) -> bool:
    """Whether this host's Responses API takes back what made a tool call."""
    return provider in load_provider_facts()["responsesToolCallerProviders"]


def names_caller(item: Mapping[str, object]) -> bool:
    """Whether a call or result names anything but the model as what made it.

    OpenAI marks the model's own calls ``direct``, which asks nothing of a provider that has
    no field for it.
    """
    return item.get("caller") not in (None, {"type": "direct"})


def _caller_issues(request: Json, provider: str) -> Iterator[FidelityIssue]:
    """What made a replayed call, on a Responses host with no field for it.

    xAI's own preparation refuses it there, among its other refusals.
    """
    if takes_caller(provider) or provider == "xai":
        return
    for item, path in located_items(request):
        if names_caller(item):
            yield FidelityIssue(
                path=path + ".caller",
                feature="tool caller",
                reason="This host's Responses API has no field for what made a tool call.",
            )


def _message_reasoning_issues(request: Json) -> Iterator[FidelityIssue]:
    """Reasoning inside an assistant message, which OpenAI and xAI both answer with a 400."""
    for item, path in located_items(request):
        content = item.get("content")
        if item.get("type") != "message" or item.get("role") != "assistant":
            continue
        for index, part in enumerate(content if is_array(content) else []):
            if part.get("type") == "reasoning_text":
                yield FidelityIssue(
                    path=f"{path}.content[{index}]",
                    feature="reasoning in a message",
                    reason="The Responses API takes reasoning as an item of its own, "
                    "not as part of a message.",
                )


#: Where Chat ingress lists the unknown fields of a conversation. No target takes one, so it
#: keeps only their paths.
UNKNOWN_FIELDS = "tokedex.unknown-fields"
# A report travels in a header, so it names each kind of place once and few names.
_MAX_NAMED = 16
_PLAIN_NAME = re.compile(r"[\w.$-]{1,64}", re.ASCII)
_POSITION = re.compile(r"\[[0-9]+\]")


def unknown_field_path(owner: str, name: str) -> str:
    """The path of an unknown field with every position left open, so a field on each message is
    one entry."""
    return f"{_POSITION.sub('[*]', owner)}.{name if _PLAIN_NAME.fullmatch(name) else '?'}"


def _asked(holder: Json) -> list[str]:
    """The raw Responses fields here. One set to null asks for nothing."""
    return [key for key, value in _raw_fields(holder).items() if value is not None]


def _raw_settings(request: Json) -> Iterator[tuple[str, str]]:
    """Every raw Responses field of a setting, with the path of its holder, but for the ones that
    tools with checks of their own read or refuse."""
    # Codex labels its requests with `client_metadata`, which asks the model nothing.
    yield from (("$", key) for key in _asked(request) if key != "client_metadata")
    for name in ("text", "reasoning", "promptCache"):
        yield from (("$." + name, key) for key in _asked(object_value(request.get(name))))
    for index, tool in enumerate(array_value(request.get("tools"))):
        if tool["type"] in {"function", "custom"}:
            yield from ((f"$.tools[{index}]", key) for key in _asked(tool))


# The conversation items that keep a raw field, and where each keeps its parts.
_RAW_FIELD_ITEMS: dict[str, tuple[str, ...]] = {
    "message": ("content",),
    "reasoning": ("content", "summary"),
    "function_call": (),
    "custom_tool_call": (),
    "function_call_output": ("output",),
    "custom_tool_call_output": ("output",),
}


def _conversation(request: Json) -> Iterator[tuple[str, Json, str]]:
    """Each item and content part that keeps a raw field, with its kind and its path."""
    for item, path in located_items(request):
        fields = _RAW_FIELD_ITEMS.get(item["type"])
        if fields is None:
            continue
        yield f"item {item['type']}", item, path
        for name in fields:
            parts = item.get(name)
            for index, part in enumerate(parts if is_array(parts) else []):
                yield f"part {part.get('type')}", part, f"{path}.{name}[{index}]"


def raw_setting_issues(request: Json, dialect: str) -> list[FidelityIssue]:
    """The refusal of each raw Responses field on a setting, for a target that speaks another
    API.

    The router can't tell what such a field asks for. On a tool or the output format it may be
    a capability, so it is never left out.
    """
    return [
        FidelityIssue(
            path=f"{owner}.extensions.{_RESPONSES}.{key}",
            feature=f"raw Responses field {key}",
            reason=(
                f"Only the Responses API is sent this field. {_OTHER_APIS[dialect]} has none "
                "for it."
            ),
        )
        for owner, key in _raw_settings(request)
        # The other APIs leave out or refuse the whole cache hint. Claude is sent a form of it.
        if owner != "$.promptCache" or dialect == _MESSAGES
    ]


def unknown_field_issues(request: Json, dialect: str) -> list[FidelityIssue]:
    """The fields of the conversation that the router has no name for and the target is not sent.

    There such a field is mostly a client's own label, or a provider's field echoed back. Best
    effort sends the message without it and names it in the report, and strict refuses. A
    Responses host is sent what a Responses caller added. A raw field in the API's own name that
    it has no place for is one of them.
    """
    listed = object_value(object_value(request.get("extensions")).get(UNKNOWN_FIELDS))
    paths: list[str] = list(array_value(listed.get("paths")))
    if dialect != _RESPONSES:
        for kind, holder, path in _conversation(request):
            # An item's status has a note of its own.
            responses = [key for key in _asked(holder) if key != "status"]
            own = unsent_raw_fields(holder, kind, dialect)
            paths.extend(unknown_field_path(path, key) for key in [*responses, *own])
    paths = list(dict.fromkeys(paths))
    if not paths:
        return []
    named = paths[:_MAX_NAMED]
    more = f" and {len(paths) - _MAX_NAMED} more" if len(paths) > _MAX_NAMED else ""
    target = _OTHER_APIS.get(dialect, "The Responses API")
    return [
        FidelityIssue(
            code=f"provider.degradation.{_NAMELESS[dialect][0]}.unknown_field_omitted",
            path="$.input",
            related_paths=named,
            feature="unknown field",
            reason=f"{target} has no field for {', '.join(named)}{more}.",
        )
    ]


def unknown_field_rule(dialect: str) -> Json:
    """The reviewed rule that lets best effort leave those fields out."""
    return {
        "code": f"provider.degradation.{_NAMELESS[dialect][0]}.unknown_field_omitted",
        "when": {"all": [UNKNOWN_FIELD_FEATURE]},
        "path": "$.input",
        "namesRelatedPaths": True,
        "feature": "unknown field",
        "action": "omit",
        "semantic": "operational",
        "source": UNKNOWN_FIELD_FEATURE,
        "target": "provider_default",
        "reason": (
            f"{_OTHER_APIS[dialect]} has no field for this, so the conversation is sent without it."
        ),
    }


def _raw_fields(holder: Json) -> Json:
    return object_value(object_value(holder.get("extensions")).get(_RESPONSES))


def cache_field_issues(request: Json, dialect: str) -> list[FidelityIssue]:
    """The raw fields of a prompt cache hint, which becomes a plain cache marker on Messages."""
    hint = object_value(object_value(request.get("promptCache")).get("extensions"))
    return [
        FidelityIssue(
            code="provider.anthropic.cache_field_omitted",
            path=f"$.promptCache.extensions.{_MESSAGES}.{field}",
            feature="raw prompt cache field",
            fidelity="native",
            reason=(
                "The prompt cache hint becomes a plain cache marker, so it is sent without "
                "this field."
            ),
        )
        for field, value in object_value(hint.get(_MESSAGES)).items()
        if dialect == _MESSAGES and value is not None
    ]


def _raw_stream_issues(request: Json, dialect: str) -> Iterator[FidelityIssue]:
    """The call chooses how the answer is delivered, so a raw field can't."""
    if "stream" in object_value(object_value(request.get("extensions")).get(dialect)):
        yield FidelityIssue(
            path=f"$.extensions.{dialect}.stream",
            feature="raw stream field",
            reason=(
                "The call sets how the answer is delivered: use the streaming method, or "
                "`stream` on the request."
            ),
        )


# The settings whose own fields each API is sent one by one, so that no raw field of theirs is.
# An option of another provider is refused whole.
_UNREAD_EXTENSIONS: dict[str, tuple[tuple[str, ...], ...]] = {
    _RESPONSES: (("providerOptions",), ("providerOptions", "openai")),
    _MESSAGES: (("providerOptions",), ("providerOptions", "anthropic")),
    _CHAT: (("providerOptions",),),
    _GOOGLE: (("providerOptions",), ("providerOptions", "google")),
}


def _unread_field_issues(request: Json, dialect: str, provider: str) -> Iterator[FidelityIssue]:
    """The refusal of a raw field put where nothing reads it."""
    places = _UNREAD_EXTENSIONS.get(dialect, ())
    if dialect == _CHAT and provider == "openai":
        # The other hosts refuse OpenAI's options whole.
        places = (*places, ("providerOptions", "openai"))
    for place in places:
        holder = request
        for key in place:
            holder = object_value(holder.get(key))
        spaces = object_value(holder.get("extensions")).values()
        if any(value is not None for fields in spaces for value in object_value(fields).values()):
            yield FidelityIssue(
                path=f"$.{'.'.join(place)}.extensions",
                feature="raw fields nothing reads",
                reason=(
                    "Raw fields are sent only from the `extensions` of the request itself, or of "
                    "an item, a tool or a setting the API takes them on."
                ),
            )
    if dialect == _GOOGLE:
        yield from _gemini_part_issues(request)
    elif dialect == _CHAT:
        raw = object_value(object_value(request.get("extensions")).get("openai.chat"))
        for key, value in raw.items():
            if value is not None:
                yield FidelityIssue(
                    path=f"$.extensions.openai.chat.{key}",
                    feature=f"raw Chat Completions field {key}",
                    reason=(
                        "A Chat Completions host is sent the raw fields in "
                        "`providerOptions.other`, under its provider's name."
                    ),
                )


def _gemini_part_issues(request: Json) -> Iterator[FidelityIssue]:
    """The refusal of a raw field on an attachment that has no reviewed meaning on Gemini's Part."""
    for item, path in located_items(request):
        for name in ("content", "output"):
            parts = item.get(name)
            for index, part in enumerate(parts if is_array(parts) else []):
                kind = part["type"]
                if kind not in {"input_image", "input_file", "input_audio", "input_video"}:
                    continue
                video = kind == "input_video"
                for key in object_value(object_value(part.get("extensions")).get("google.gemini")):
                    if key != "mediaResolution" and not (video and key == "videoMetadata"):
                        yield FidelityIssue(
                            path=f"{path}.{name}[{index}].extensions.google.gemini.{key}",
                            feature=f"Gemini {'video' if video else 'media'} part field",
                        )
                        break


def takes_item_status(kind: str, provider: str) -> bool:
    """Whether this host's Responses API takes the status of a replayed item of this type.

    Every host takes a message's and a custom tool call's. The other items' goes only where the
    published contract takes it back.
    """
    return kind in {"message", "custom_tool_call", "custom_tool_call_output"} or takes_caller(
        provider
    )


def item_status_issues(
    items: Iterable[tuple[Json, str]], dialect: str, provider: str
) -> list[FidelityIssue]:
    """The note for each replayed item that says it is unfinished, where the target has no field
    for that.

    The model still reads all the item holds. An item is taken as finished unless it says
    otherwise, so ``completed`` needs no note.
    """
    # Cohere reads the request through the Chat codec, which names it.
    family = {_MESSAGES: "anthropic", _GOOGLE: "google", _CONVERSE: "bedrock"}.get(
        dialect, "openai"
    )
    target = _OTHER_APIS.get(dialect, "This host's Responses API")
    return [
        FidelityIssue(
            code=f"provider.{family}.item_status_omitted",
            path=path + ".status",
            feature="item status",
            fidelity="native",
            reason=(
                f"{target} has no field for the status of a replayed item, so the item is sent "
                "without it."
            ),
        )
        for item, path in items
        if item["type"] in _RAW_FIELD_ITEMS
        and not (dialect == _RESPONSES and takes_item_status(item["type"], provider))
        and item.get("status", _raw_fields(item).get("status")) not in (None, "completed")
    ]


def _output_config_issues(request: Json) -> Iterator[FidelityIssue]:
    """An effort or a format in Claude's own options that is not the one the request asks for."""
    options = object_value(object_value(request.get("providerOptions")).get("anthropic"))
    config = object_value(options.get("outputConfig"))
    asked = object_value(object_value(request.get("text")).get("format"))
    effort = object_value(request.get("reasoning")).get("effort")
    # Claude is sent its lowest effort for `minimal`, and none for `none`.
    sent = "low" if effort == "minimal" else None if effort == "none" else effort
    same: Json = {
        "effort": sent,
        "format": {"type": "json_schema", "schema": asked["schema"]}
        if asked.get("type") == "json_schema"
        else None,
    }
    for key, value in same.items():
        if value is not None and config.get(key) not in (None, value):
            yield FidelityIssue(
                path=f"$.providerOptions.anthropic.outputConfig.{key}",
                feature=f"conflicting output_config.{key}",
                reason=f"Messages takes one {key}, and the request asks for another.",
            )


def _google_tool_choice_issues(request: Json) -> Iterator[FidelityIssue]:
    """A choice among tools that is no forced call to functions, or one with no function to call.

    Gemini takes a choice only beside function declarations, so without one it would be lost.
    """
    choice = request.get("toolChoice")
    kind = choice.get("type") if is_object(choice) else choice
    if kind == "allowed_tools":
        targets = array_value(object_value(choice).get("tools"))
        if (
            object_value(choice).get("mode") != "required"
            or not targets
            or any(target["type"] != "function" for target in targets)
        ):
            yield FidelityIssue(
                path="$.toolChoice",
                feature="allowed tools other than required functions",
                reason="Gemini limits only a forced (ANY) call to a list of functions",
            )
    if kind in {"required", "function", "allowed_tools"} and not any(
        tool["type"] == "function" for tool in array_value(request.get("tools"))
    ):
        yield FidelityIssue(
            path="$.toolChoice", feature="tool choice without a function declaration"
        )


def uncarried_request_issues(
    request: Json,
    dialect: str,
    provider: str,
    custom_names: Collection[str] = (),
    *,
    to_gateway: bool = False,
) -> list[FidelityIssue]:
    """Every control the protocol has no place for, refused under both policies.

    Responses checks its other fields where it encodes them, and Converse and Cohere all of theirs.
    ``custom_names`` are the custom tools the request already declares as functions. Another
    Tokedex gateway judges a message's reasoning against the provider it selects.
    """
    issues = list(unsent_field_issues(request, dialect))
    if object_value(request.get("text")).get("verbosity") is not None:
        if dialect == _CHAT:
            issues.append(FidelityIssue(path="$.text.verbosity", feature="verbosity"))
        elif dialect == _GOOGLE:
            issues.append(FidelityIssue(path="$.text", feature="text format/verbosity"))
    issues.extend(_foreign_option_issues(request, dialect, provider))
    issues.extend(_unread_field_issues(request, dialect, provider))
    if dialect in {_RESPONSES, _MESSAGES}:
        issues.extend(_raw_stream_issues(request, dialect))
    if dialect == _RESPONSES:
        issues.extend(_caller_issues(request, provider))
        if not to_gateway:
            issues.extend(_message_reasoning_issues(request))
    else:
        issues.extend(raw_setting_issues(request, dialect))
    if dialect == _MESSAGES:
        issues.extend(shared_tool_name_issues(request))
        issues.extend(_output_config_issues(request))
        if object_value(request.get("reasoning")).get("effort") == "minimal":
            issues.append(
                FidelityIssue(
                    code="provider.fidelity.anthropic.reasoning_effort_raised",
                    path="$.reasoning.effort",
                    feature="minimal reasoning effort",
                    reason=(
                        "Anthropic output_config.effort names no tier below low, "
                        "so minimal is raised to it."
                    ),
                )
            )
    elif dialect == _GOOGLE:
        # Gemini accepts two functions with one name.
        issues.extend(shared_tool_name_issues(request, custom_names))
        issues.extend(_google_tool_choice_issues(request))
    if target := _detail_target(dialect, provider):
        issues.extend(_pdf_detail_issues(request, target))
    return issues


def _detail_target(dialect: str, provider: str) -> str | None:
    if dialect == _RESPONSES:
        return "xAI Responses" if provider == "xai" else None
    return _OTHER_APIS.get(dialect)


def asks_pdf_detail(part: Json) -> bool:
    """Whether the file asks for a PDF page resolution. Auto leaves it to the provider."""
    if part.get("type") != "input_file" or part.get("detail") not in {"low", "high"}:
        return False
    # A URL or file ID can name a PDF without declaring its type.
    media_type = str(part["source"].get("mediaType") or "").split(";", 1)[0].strip().lower()
    return media_type in {"", "application/pdf", "application/octet-stream"}


def _pdf_detail_issues(request: Json, target: str) -> Iterator[FidelityIssue]:
    for part, path in source_parts(request):
        if asks_pdf_detail(part):
            yield FidelityIssue(
                path=path + ".detail",
                feature="PDF detail",
                reason=f"{target} has no reviewed PDF detail control",
            )


def image_detail_paths(request: Json) -> list[str]:
    """The images that ask for low or high detail; auto leaves the choice to the provider."""
    return [
        path + ".detail"
        for part, path in source_parts(request)
        if part.get("type") == "input_image" and part.get("detail") in {"low", "high"}
    ]


def original_image_detail_issues(
    request: Json, dialect: str, provider: str, chat_host: Callable[[], Json] = dict
) -> list[FidelityIssue]:
    """The images asking for full resolution on a target not reviewed for it.

    OpenAI's own APIs take it, and so does a Chat deployment that binds it.
    """
    paths = [
        path + ".detail"
        for part, path in source_parts(request)
        if part.get("type") == "input_image" and part.get("detail") == "original"
    ]
    if not paths or (
        dialect in {_CHAT, _RESPONSES}
        and (provider == "openai" or chat_host().get("imageDetailOriginal") is True)
    ):
        return []
    target = {
        _RESPONSES: "xAI Responses" if provider == "xai" else None,
        _MESSAGES: "Anthropic Messages",
        _GOOGLE: "Gemini",
        _CONVERSE: "Converse",
    }.get(dialect, "This Chat Completions host")
    if target is None:
        return []
    return [
        FidelityIssue(
            path=path,
            feature="original image detail",
            reason=f'{target} is not reviewed for image detail "original"',
        )
        for path in paths
    ]


def holds_call_metadata(item: Mapping[str, object]) -> bool:
    """Whether a call or result names its caller or namespace, which only Responses has a field
    for."""
    return names_caller(item) or item.get("namespace") is not None


def refuse_call_metadata(item: Json, path: str, feature: str) -> None:
    if holds_call_metadata(item):
        raise FidelityError([FidelityIssue(path=path, feature=feature)], "request")


def _note(
    code: str, paths: list[str], feature: str, reason: Callable[[int], str]
) -> list[FidelityIssue]:
    """One note per request, at its first path with a count: a long conversation must not
    outgrow the fidelity report header."""
    if not paths:
        return []
    return [
        FidelityIssue(
            code=code,
            path=paths[0],
            feature=feature,
            fidelity="lossless_transform",
            reason=reason(len(paths)),
        )
    ]


def located_items(request: Json) -> Iterator[tuple[Json, str]]:
    for field in ("instructions", "input"):
        value = request.get(field)
        for index, item in enumerate(value if is_array(value) else []):
            yield item, f"$.{field}[{index}]"


def omits_message_name(item: Json, host: Json) -> bool:
    """Whether a Chat host is sent this message without its name.

    A closed schema has no name field, and an instruction merged into the leading system
    message has nowhere to keep one.
    """
    return host.get("requestFields") is not None or (
        host.get("systemMessages") == "leading-only" and item["role"] in {"system", "developer"}
    )


def holds_only_a_name(item: Json) -> bool:
    """An assistant message Chat ingress added to name a turn with no text.

    A target that takes no names is not sent it.
    """
    return (
        item["type"] == "message"
        and item["role"] == "assistant"
        and item.get("name") is not None
        and not item["content"]
    )


def items_without_message_names(history: list[Json]) -> list[Json]:
    """The items as they would be had the caller named no message. The same list when none is."""
    if not any(item["type"] == "message" and item.get("name") is not None for item in history):
        return history
    return [
        {key: value for key, value in item.items() if key != "name"}
        if item["type"] == "message"
        else item
        for item in history
        if not holds_only_a_name(item)
    ]


def _tool_result_names(request: Json) -> Iterator[tuple[Json, str, str | None]]:
    """Each named tool result, and the name of the function it answers.

    Chat clients name a result after the function that returned it. OpenAI documents no such
    field, and Gemini's own must repeat the call's name. A result in a namespace is sent with
    its name or refused for its namespace.
    """
    called: dict[str, str] = {}
    for item, path in located_items(request):
        if item["type"] in {"function_call", "custom_tool_call"}:
            called[item["callId"]] = item["name"]
        elif (
            item["type"] in {"function_call_output", "custom_tool_call_output"}
            and item.get("name") is not None
            and "namespace" not in item
        ):
            yield item, path, called.get(item["callId"])


def message_name_issues(
    request: Json, dialect: str, chat_host: Callable[[], Json] = dict
) -> list[FidelityIssue]:
    """The names the target is not sent: every message's, but for a Chat host only those it can't
    take, and each tool result's that its call does not already carry."""
    named = [
        (item, path)
        for item, path in located_items(request)
        if item["type"] == "message" and item.get("name") is not None
    ]
    if named and dialect == _CHAT:
        host = chat_host()
        named = [(item, path) for item, path in named if omits_message_name(item, host)]
    named += [
        (item, path)
        for item, path, called in _tool_result_names(request)
        # Gemini names a result, so it is sent the name of one whose call was left out.
        if called != item["name"] and not (called is None and dialect == _GOOGLE)
    ]
    if not named:
        return []
    family, target = _NAMELESS[dialect]
    return [
        FidelityIssue(
            code=f"provider.degradation.{family}.message_name_omitted",
            path="$.input",
            related_paths=[path + ".name" for _, path in named],
            feature="message name",
            reason=f"{target} takes no name on a message.",
        )
    ]


def in_report_order(issues: list[FidelityIssue], dialect: str) -> list[FidelityIssue]:
    """The request's issues in the order TypeScript reports them, whichever check found each.

    The notes on what is sent in another form come after the refusals and losses, but for Chat,
    which puts them first, xAI's own, which come with its losses, and the one on a tool result's
    name, which follows the names that are lost.
    """
    marks = _REPORT_ORDER.get(dialect, ())

    def rank(issue: FidelityIssue) -> int:
        subject = issue.path if issue.code in (None, _NO_CODE) else issue.code
        if subject.startswith(_REPORTED_LAST):
            return len(marks) + 2
        if issue.fidelity != "unsupported" and not subject.endswith(".tool_result_name_implied"):
            return 0 if dialect == _CHAT or subject.startswith("provider.xai.") else len(marks) + 1
        for text in (issue.feature, subject):
            for position, mark in enumerate(marks, 1):
                if text.startswith(mark):
                    return position
        return 0

    return sorted(issues, key=rank)


def _strict_tool_paths(request: Json) -> list[str]:
    return [
        f"$.tools[{index}].strict"
        for index, tool in enumerate(array_value(request.get("tools")))
        if tool["type"] == "function" and tool.get("strict") is True
    ]


# The targets that do not hold a call to its tool's schema, and what each is told.
_NO_STRICT_TOOLS = {
    _GOOGLE: (
        "Gemini does not promise that a tool call matches its schema, so check the arguments "
        "before use."
    ),
    _CONVERSE: (
        "Converse strict tool schemas are not carried in v1, so a call may not match the schema."
    ),
}


def strict_tool_issues(
    request: Json, dialect: str, *, flat_chat: bool = False
) -> list[FidelityIssue]:
    """The strict tools sent to a target that does not hold a call to its schema.

    In the flat Chat lane the flag only says that a schema fits a provider's strict mode. The
    ``tool()`` helper sets it from the schema, so no caller asked for it, nothing is lost and a
    note says so.
    """
    reason = _NO_STRICT_TOOLS.get(dialect)
    paths = _strict_tool_paths(request)
    if reason is None or not paths:
        return []
    if flat_chat:
        return [
            FidelityIssue(
                code="request.legacy_chat_shape",
                path="$.strictTools",
                feature="strict tool schema",
                fidelity="native",
                reason=reason,
            )
        ]
    return [
        FidelityIssue(
            code=f"provider.degradation.{_NAMELESS[dialect][0]}.strict_tool_schema_omitted",
            path="$.strictTools",
            related_paths=paths,
            feature="strict tool schema",
            reason=reason,
        )
    ]


def strict_tool_rule(dialect: str) -> Json:
    """The reviewed rule that lets best effort send such a tool without ``strict``."""
    return {
        "code": f"provider.degradation.{_NAMELESS[dialect][0]}.strict_tool_schema_omitted",
        "when": {"all": [STRICT_TOOL_FEATURE]},
        "path": "$.strictTools",
        "feature": "strict tool schema",
        "action": "omit",
        "semantic": "operational",
        "source": STRICT_TOOL_FEATURE,
        "target": "provider_default",
        "reason": _NO_STRICT_TOOLS[dialect],
    }


def implied_request_notes(request: Json, dialect: str) -> list[FidelityIssue]:
    """What the caller asks for in a field the protocol lacks, and gets without it.

    Nothing is lost, so strict serves these too.
    """
    notes: list[FidelityIssue] = []
    family, target = _NAMELESS[dialect]
    restated = [
        path + ".name"
        for item, path, called in _tool_result_names(request)
        # Gemini's own callers must name every result, so theirs is not worth a note.
        if called == item["name"] and "google.gemini" not in object_value(item.get("extensions"))
    ]
    if restated:
        notes.append(
            FidelityIssue(
                code=f"provider.{family}.tool_result_name_implied",
                path="$.input",
                related_paths=restated,
                feature="tool result name",
                fidelity="native",
                reason=(
                    "The call each tool result answers already names the function, so the name "
                    "on the result adds nothing."
                ),
            )
        )
    text_format = object_value(object_value(request.get("text")).get("format"))
    if (
        dialect in {_MESSAGES, _GOOGLE, _COHERE}
        and text_format.get("type") == "json_schema"
        and text_format.get("strict") is True
    ):
        notes.append(
            FidelityIssue(
                code=f"provider.{family}.json_schema_strict_implied",
                path="$.text.format.strict",
                feature="strict JSON schema",
                fidelity="native",
                reason=(
                    f"{target} has no strict field on a JSON schema: sending the schema already "
                    "asks for an answer that matches it."
                ),
            )
        )
    if dialect in {_MESSAGES, _CONVERSE} and _ENCRYPTED_REASONING in array_value(
        request.get("include")
    ):
        notes.append(
            FidelityIssue(
                code=f"provider.{family}.reasoning_state_in_signatures",
                path="$.include",
                feature="encrypted reasoning request",
                fidelity="native",
                reason=(
                    f"{target} returns no encrypted reasoning item; the signature on its "
                    "reasoning comes back as the encrypted content."
                ),
            )
        )
    return notes


def _document_fields(part: Json) -> Json:
    if part.get("type") not in {"input_file", "input_image"}:
        return {}
    return object_value(object_value(part.get("extensions")).get(_MESSAGES))


def requests_document_citations(request: Json) -> bool:
    return any(
        object_value(_document_fields(part).get("citations")).get("enabled") is True
        for part, _ in source_parts(request)
    )


def document_issues(request: Json, dialect: str) -> list[FidelityIssue]:
    """A Messages document's context, and Anthropic citations in history, on another protocol."""
    named = {
        _CHAT: ("openai", "Chat Completions"),
        _RESPONSES: ("openai", "The Responses API"),
        _GOOGLE: ("google", "Gemini"),
    }.get(dialect)
    if named is None:
        return []
    family, target = named
    contexts = [
        path + ".extensions.anthropic.messages.context"
        for part, path in source_parts(request)
        if isinstance(_document_fields(part).get("context"), str)
    ]
    cited = [
        f"{path}.content[{index}].annotations"
        for item, path in located_items(request)
        if item["type"] == "message" and item["role"] == "assistant" and is_array(item["content"])
        for index, part in enumerate(item["content"])
        if part["type"] == "output_text"
        and any(
            annotation["type"] == "provider_citation" and annotation.get("dialect") == _MESSAGES
            for annotation in array_value(part.get("annotations"))
        )
    ]
    return [
        *_note(
            f"provider.{family}.document_context_inlined",
            contexts,
            "document context",
            lambda count: (
                f"{target} has no document context field, so "
                + (
                    "one document's context is"
                    if count == 1
                    else f"{count} documents' contexts are"
                )
                + " sent as text just before the document."
            ),
        ),
        *_note(
            f"provider.{family}.replayed_citations_omitted",
            cited,
            "replayed citations",
            lambda count: (
                f"{target} takes no citations in history, so "
                + ("one cited text is" if count == 1 else f"{count} cited texts are")
                + " replayed without them."
            ),
        ),
    ]


def text_follows_attachment(output: Any) -> bool:
    """Whether some text in a tool result follows one of its attachments.

    Such a result is sent whole, in order, where its attachments go. Empty text carries
    nothing to misplace.
    """
    attachment = False
    for part in output if is_array(output) else []:
        if part["type"] != "input_text":
            attachment = True
        elif attachment and part.get("text"):
            return True
    return False


def _has_native_response(item: Json) -> bool:
    native = object_value(object_value(item.get("extensions")).get("google.gemini"))
    return is_object(native.get("functionResponse"))


# Reasoning state OpenAI made, or that is refused where the item is written.
_ANSWERED_REASONING = {
    "openai.reasoning",
    "xai.reasoning",
    "minimax.thinking",
    "bedrock.reasoning",
    "bedrock.redacted_reasoning",
}


def signature_issues(request: Json, dialect: str, *, items_sent: bool) -> list[FidelityIssue]:
    """Signed text, tool calls and reasoning sent to Responses without the signature another
    provider put on them. Strict refuses such a call or reasoning item instead."""
    if dialect != _RESPONSES:
        return []
    text: list[str] = []
    calls: list[str] = []
    reasoning: list[str] = []
    for item, path in located_items(request):
        if item["type"] == "message" and item.get("role") == "assistant":
            content = item.get("content")
            text.extend(
                f"{path}.content[{index}].providerState"
                for index, part in enumerate(content if is_array(content) else [])
                if part.get("providerState")
            )
        elif item["type"] == "function_call" and item.get("providerState"):
            calls.append(f"{path}.providerState")
        elif (
            item["type"] == "reasoning"
            and item.get("providerState")
            and item["providerState"][0]["type"] not in _ANSWERED_REASONING
        ):
            reasoning.append(f"{path}.providerState")

    def omitted(paths: list[str], kind: str, feature: str, noun: str) -> list[FidelityIssue]:
        return _note(
            f"provider.openai.{kind}_signature_omitted",
            paths,
            feature,
            lambda count: (
                "The Responses API has no field for another provider's signature, so "
                + (f"one signed {noun} is" if count == 1 else f"{count} signed {noun}s are")
                + " sent without it."
            ),
        )

    return [
        *omitted(text, "text", "signed text", "content part"),
        *omitted(calls if items_sent else [], "tool_call", "signed tool call", "tool call"),
        *omitted(
            reasoning if items_sent else [], "reasoning", "signed reasoning", "reasoning item"
        ),
    ]


def failed_result_text(text: str) -> str:
    """A failed tool result's text, for an API whose tool results have no error flag."""
    return f"Error: {text}" if text else "Error"


def tool_result_issues(request: Json, dialect: str) -> list[FidelityIssue]:
    """Tool results a protocol sends whole after its tool message, or with their error as text."""
    if dialect not in {_CHAT, _RESPONSES, _GOOGLE, _COHERE}:
        return []
    results = [
        (item, path)
        for item, path in located_items(request)
        if item["type"] == "function_call_output"
        or (item["type"] == "custom_tool_call_output" and dialect != _GOOGLE)
    ]
    whole = [
        path + ".output"
        for item, path in results
        if text_follows_attachment(item.get("output"))
        and not (dialect == _GOOGLE and _has_native_response(item))
    ]
    if dialect == _GOOGLE:
        return _note(
            "provider.google.tool_result_relocated",
            whole,
            "tool-result text",
            lambda count: (
                "A function response's text is read before the parts that follow it, so "
                + ("one tool result" if count == 1 else f"{count} tool results")
                + " with text after an attachment "
                + ("is" if count == 1 else "are")
                + " sent whole, in order, as parts after the response."
            ),
        )
    failed = [
        path + ".isError"
        for item, path in results
        if item["type"] == "function_call_output" and item.get("isError") is True
    ]
    no_flag = (
        "Responses tool results have"
        if dialect == _RESPONSES
        else "Chat Completions tool messages have"
    )
    inlined = _note(
        "provider.openai.tool_error_flag_inlined",
        failed,
        "tool-result error flag",
        lambda count: (
            f"{no_flag} no error flag, so "
            + ("one failed tool result is" if count == 1 else f"{count} failed tool results are")
            + ' sent with "Error: " before the result.'
        ),
    )
    if dialect == _RESPONSES:
        return inlined
    return [
        *_note(
            "provider.openai.tool_result_relocated",
            whole,
            "tool-result text",
            lambda count: (
                "A tool message's text is read before the attachments that follow it, so "
                + ("one tool result" if count == 1 else f"{count} tool results")
                + " with text after an attachment "
                + ("is" if count == 1 else "are")
                + " sent whole, in order, in the user message after the tool messages."
            ),
        ),
        *inlined,
    ]


def encrypted_reasoning_requested(request: Json) -> bool:
    return request.get("include") == ["reasoning.encrypted_content"]


def chat_reasoning_include_issues(request: Json, dialect: str) -> list[FidelityIssue]:
    if dialect not in {_CHAT, _COHERE} or not encrypted_reasoning_requested(request):
        return []
    return [
        FidelityIssue(
            code="provider.openai_compatible.reasoning_not_encrypted",
            path="$.include",
            feature="encrypted reasoning request",
            fidelity="native",
            reason="This route returns no encrypted reasoning item.",
        )
    ]
