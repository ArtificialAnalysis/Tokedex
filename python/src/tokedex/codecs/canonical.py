"""Canonical/native codecs used by both compiled and caller-routed execution."""

from __future__ import annotations

import base64
import copy
import html
import json
import math
import re
import time
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from functools import cache
from typing import Any, Literal, NoReturn

from pydantic_core import PydanticUndefinedType, from_json

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import gemini, search_results
from tokedex.codecs.anthropic.history import place_system_messages
from tokedex.codecs.anthropic.thinking_origin import native_thinking_origin
from tokedex.codecs.conversation_details import (
    carried_conversation,
    conversation_places,
    native_search,
)
from tokedex.codecs.custom_tools import (
    WholeCustomToolStreamProjection,
    custom_tools_as_functions,
    restore_custom_calls,
    sends_custom_tools_as_functions,
)
from tokedex.codecs.gemini_search import GeminiSearchCalls
from tokedex.codecs.hosted_search import MESSAGES_SEARCH_TOOL, messages_search_options
from tokedex.codecs.instruction_items import (
    at_written_paths,
    stored_instruction_item_issues,
    with_instruction_items_in_input,
)
from tokedex.codecs.openai_chat.assistant_history import CHAT_INGRESS
from tokedex.codecs.openai_chat.tool_attachments import ToolAttachmentNoun
from tokedex.codecs.request_fields import asks_for, without_null_settings
from tokedex.codecs.request_issues import (
    encrypted_reasoning_requested,
    failed_result_text,
    holds_call_metadata,
    holds_only_a_name,
    names_caller,
    omits_message_name,
    refuse_call_metadata,
    takes_caller,
    takes_item_status,
    text_follows_attachment,
    uncarried_request_issues,
)
from tokedex.codecs.responses_cache import (
    compiled_cache_controls,
    foreign_breakpoints,
    without_breakpoint_parts,
)
from tokedex.codecs.responses_items import (
    in_assistant_message,
    opening_call,
    output_item_types,
    read_event,
    read_item,
    response_events,
)
from tokedex.codecs.shared.errors import known_anthropic_error_type
from tokedex.codecs.shared.termination import MESSAGES_STOP_REASONS, named_reason
from tokedex.codecs.shared.unknown_event import carries_content, leave_out_event
from tokedex.codecs.shared.unknown_members import (
    CHAT_PLACES,
    CHAT_SEARCH_PLACES,
    GEMINI_PLACES,
    MESSAGES_PLACES,
    RESPONSES_DELTA_PLACES,
    RESPONSES_PLACES,
    Place,
    UnknownMembers,
)
from tokedex.codecs.shared.wire import (
    configured_tool_to_wire,
    messages_fields_to_wire,
    own_fields_to_wire,
    to_wire,
    wire_name,
    write_item,
)
from tokedex.codecs.xai import (
    DocumentToolStream,
    caller_output,
    xai_reasoning_origin,
)
from tokedex.core._internal.json import array_value, is_array, is_object, object_value
from tokedex.core._internal.schema_failure import can_leave_call_open
from tokedex.core.account_rows import VERTEX_CHAT_IMPLEMENTATION
from tokedex.core.ir import (
    CanonicalResponse,
    FidelityError,
    FidelityIssue,
    ModelInvocationResult,
    ModelStreamEvent,
    apply_provider_degradations,
    canonical_item_id_kind,
    canonical_value,
    create_canonical_id_generator,
    evaluate_provider_degradations,
    normalize_provider_usage,
    output_text,
)
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse, ToolCallDelta, Usage

Json = dict[str, Any]
CHAT = "openai.chat-completions"
COHERE = "cohere.chat"
RESPONSES = "openai.responses"
MESSAGES = "anthropic.messages"
GOOGLE = "google.generate-content"
CONVERSE = "bedrock.converse"
_ids = create_canonical_id_generator()


@cache
def _reviewed_chat_implementations() -> frozenset[str]:
    # Vertex's Chat row is an account row, not a host row, served by the same reviewed lane.
    return frozenset({VERTEX_CHAT_IMPLEMENTATION}) | frozenset(
        f"{host['providerId']}.openai-compatible"
        for host in load_provider_facts()["openAiCompatibleHosts"]
    )


def reviewed_chat_implementation(deployment: Json) -> bool:
    """Only installed reviewed Chat factories confer plain-envelope custody."""
    return deployment.get("trustedImplementationId") in _reviewed_chat_implementations()


# The host row keys that give a reviewed host its own Chat wire. Each carries secondary rules too:
# requestFields refuses an inline PDF, non-text system content, assistant refusals and tool-call
# providerState, and is sent no message name; thinkingChunks keeps an explicit empty answer;
# reasoningReplayField "thinking-chunk" keeps a thinking-only list beside tool_calls.
CHAT_WIRE_CONVENTIONS = (
    "webSearchTool",
    "instructionsRole",
    "seedField",
    "omitStreamOptions",
    "stringMessageContent",
    "thinkingChunks",
    "nativeFinishReasons",
    "objectCallArguments",
    "requestFields",
    "namedToolChoiceAsRequired",
    "systemMessages",
)
OMITTED_STREAM_OPTIONS = "this host is sent no stream_options"
STRING_CONTENT_REASON = "this host takes message content as a string only"


def _string_content_refusal(path: str) -> FidelityError:
    return FidelityError(
        [
            FidelityIssue(
                code="provider.request.unsupported",
                path=path,
                feature="non-text message content",
                reason=STRING_CONTENT_REASON,
            )
        ],
        "request",
    )


def _host_content(encoded: str | list[Json], path: str, host: Json) -> str | list[Json]:
    """A message's encoded content as one string on a host that takes no content list
    (Sarvam's): its text parts are joined, and any other part is refused."""
    if host.get("stringMessageContent") is not True or isinstance(encoded, str):
        return encoded
    if any(part.get("type") != "text" for part in encoded):
        raise _string_content_refusal(path)
    return "".join(str(part["text"]) for part in encoded)


def _text_parts(content: str | list[Json]) -> list[Json]:
    return [{"type": "text", "text": content}] if isinstance(content, str) else list(content)


def _joined_content(contents: list[Any]) -> str | list[Json]:
    """Message contents as one: strings joined by a blank line, otherwise their parts in order."""
    if all(isinstance(content, str) for content in contents):
        return "\n\n".join(contents)
    return [part for content in contents for part in _text_parts(content)]


def _plain_text(content: str | list[Json]) -> str | list[Json]:
    """Content whose parts are all bare text as one string, the parts joined by a blank line."""
    if isinstance(content, str) or not all(
        set(part) == {"type", "text"} and part["type"] == "text" for part in content
    ):
        return content
    return "\n\n".join(part["text"] for part in content)


def _without_blank_text(content: str | list[Json]) -> str | list[Json] | None:
    if isinstance(content, str):
        return None if not content.strip() else content
    parts = [
        part
        for part in content
        if not (
            part.get("type") == "text"
            and isinstance(part.get("text"), str)
            and not part["text"].strip()
        )
    ]
    return parts or None


def _own_chat_wire(row: Json) -> bool:
    return row.get("reasoningReplayField") == "thinking-chunk" or any(
        key in row for key in CHAT_WIRE_CONVENTIONS
    )


KIMI_TOOL_CALL_IDS = "behavior.chat.kimi-tool-call-ids.v1"
TOOL_CALL_FORMAT_INSTRUCTION = "behavior.chat.tool-call-format-instruction.v1"
UNFENCED_TOOL_CALLS = "behavior.chat.unfenced-tool-calls.v1"
TOOL_MESSAGE_TEXT = "behavior.chat.tool-message-text.v1"
JSON_TOOL_CALL_FORMAT_INSTRUCTION = "behavior.chat.json-tool-call-format-instruction.v1"
SINGLE_CALL_TURNS = "behavior.chat.single-call-turns.v1"
LEADING_SYSTEM_MESSAGE = "behavior.chat.leading-system-message.v1"
ORIGINAL_IMAGE_DETAIL = "behavior.chat.original-image-detail.v1"
# Llama 4's chat template keeps only a one-line call-format note under a caller's own system prompt.
TOOL_CALL_FORMAT_SENTENCE = (
    "To call a function, respond with only the function call(s) in the format "
    "[func_name1(...), …] and no other text. After you get the results, call more functions "
    "or answer the user."
)

UNFENCED_TOOL_CALL_INSTRUCTION = (
    "When using a function, emit the bare tool-call syntax. Markdown code fences, backticks, "
    "explanations, and an example tool call prevent execution. Output only the call, then wait "
    "for the tool result."
)


# Llama 3.3 reads its tools in the first user turn, and the host drops a call in another form.
JSON_TOOL_CALL_FORMAT_SENTENCE = (
    'To call a function, respond with only the function call in the format {"name": function '
    'name, "parameters": dictionary of argument name and its value} and no other text. After '
    "you get the results, call more functions or answer the user."
)


def bound_chat_conventions(deployment: Json) -> Json:
    """The Chat wire conventions a deployment's operation binds, over its host's own."""
    bound = {
        binding["behaviorContractId"]
        for binding in deployment["operation"].get("effectiveBehaviorBindings", [])
    }
    conventions: Json = {}
    if "behavior.chat.omit-blank-tool-reasoning.v1" in bound:
        conventions["omitBlankToolReasoning"] = True
    if "behavior.chat.explicit-function-strict-default.v1" in bound:
        conventions["explicitFunctionStrictDefault"] = True
    if KIMI_TOOL_CALL_IDS in bound:
        conventions["kimiToolCallIds"] = True
    if TOOL_CALL_FORMAT_INSTRUCTION in bound:
        conventions["toolCallFormatInstruction"] = True
    if TOOL_MESSAGE_TEXT in bound:
        conventions["toolMessageText"] = True
    if UNFENCED_TOOL_CALLS in bound:
        conventions["unfencedToolCalls"] = True
    if JSON_TOOL_CALL_FORMAT_INSTRUCTION in bound:
        conventions["jsonToolCallFormatInstruction"] = True
    if "behavior.chat.reasoning-off-by-default.v1" in bound:
        conventions["reasoningOffByDefault"] = True
    if "behavior.chat.disable-thinking-switch.v1" in bound:
        conventions["disableThinkingSwitch"] = True
    if SINGLE_CALL_TURNS in bound:
        conventions["singleCallTurns"] = True
    if LEADING_SYSTEM_MESSAGE in bound:
        conventions["systemMessages"] = "leading-only"
    if ORIGINAL_IMAGE_DETAIL in bound:
        conventions["imageDetailOriginal"] = True
    return conventions


# OpenAI's own Chat API is no compatible host, so it has no row of its own.
_OPENAI_CHAT: Json = {"mediaInput": {"audio": "input-audio"}}


def chat_conventions(deployment: Json, facts: Json, chat_host: Json | None) -> Json:
    """The conventions a Chat body is written with: its host's, then what its deployment binds."""
    # A host's own Chat wire follows its reviewed host, never a client merely named after it.
    host: Json = (
        chat_host
        if chat_host is not None
        else next(
            (
                row
                for row in facts["openAiCompatibleHosts"]
                if row["providerId"] == deployment["providerId"] and not _own_chat_wire(row)
            ),
            _OPENAI_CHAT if deployment["providerId"] == "openai" else Json(),
        )
    )
    return {**host, **bound_chat_conventions(deployment)}


def _kimi_tool_call_ids(positioned: list[tuple[Json, str]]) -> list[tuple[Json, str]]:
    """Each replayed call under Kimi's own id, `functions.<name>:<n>` with `n` counting calls
    from 0 in history order, and its results under the same id. A result with no earlier
    call keeps its id. The model copies the id form it sees in the history, and the host's
    tool parser drops a call in any other form."""
    renamed: dict[str, str] = {}
    calls = 0
    result: list[tuple[Json, str]] = []
    for item, path in positioned:
        kind = item["type"]
        if kind in {"function_call", "custom_tool_call"}:
            call_id = f"functions.{item['name']}:{calls}"
            calls += 1
            renamed[item["callId"]] = call_id
            item = {**item, "callId": call_id}
        elif kind in {"function_call_output", "custom_tool_call_output"} and (
            item["callId"] in renamed
        ):
            item = {**item, "callId": renamed[item["callId"]]}
        result.append((item, path))
    return result


def _single_call_turns(messages: list[Json]) -> list[Json]:
    """Each turn of several calls as one assistant message a call, followed by that call's
    results, for a model whose chat template takes one tool call in an assistant message."""
    turns: list[Json] = []
    index = 0
    while index < len(messages):
        message = messages[index]
        index += 1
        calls: list[Json] = message.get("tool_calls") or []
        if len(calls) < 2:
            turns.append(message)
            continue
        results: list[Json] = []
        while index < len(messages) and messages[index]["role"] == "tool":
            results.append(messages[index])
            index += 1
        for position, call in enumerate(calls):
            turns.append(
                {**message, "tool_calls": [call]}
                if position == 0
                else {"role": "assistant", "content": None, "tool_calls": [call]}
            )
            turns.extend(result for result in results if result["tool_call_id"] == call["id"])
    return turns


def chat_wire_host(facts: Json, provider: str) -> Json | None:
    """The provider's reviewed host row when it declares its own Chat wire conventions."""
    return next(
        (
            row
            for row in facts.get("openAiCompatibleHosts", [])
            if row["providerId"] == provider and _own_chat_wire(row)
        ),
        None,
    )


def _closed_schema_issue(host: Json, path: str, feature: str) -> FidelityIssue:
    return FidelityIssue(
        code="provider.request.unsupported",
        path=path,
        feature=feature,
        reason=f"{host['displayName']}'s Chat Completions has no field for this"
        " and refuses unknown ones",
    )


def _refuse_closed_schema(host: Json, path: str, feature: str) -> NoReturn:
    raise FidelityError([_closed_schema_issue(host, path, feature)], "request")


def refuse_closed_schema_defaults(defaults: Json, host: Json | None, namespace: str) -> None:
    """Refuse native factory defaults a closed request schema has no property for.

    They are checked as the raw options they are, before any is lifted into a canonical control.
    """
    fields: list[str] | None = (host or Json()).get("requestFields")
    if fields is None or host is None:
        return
    issues = [
        _closed_schema_issue(
            host, f"$.providerOptions.other.{namespace}.{key}", f"request field {key}"
        )
        for key in defaults
        if key not in fields
    ]
    if issues:
        raise FidelityError(issues, "request")


def check_chat_body(body: Json, host: Json | None) -> None:
    """Hold a final Chat body to its host's closed request schema and stream_options omission."""
    host = host or Json()
    fields: list[str] | None = host.get("requestFields")
    stray = [key for key in body if key not in fields] if fields is not None else []
    if stray:
        raise FidelityError(
            [_closed_schema_issue(host, "$", f"request field {key}") for key in stray], "request"
        )
    if host.get("omitStreamOptions") is True and "stream_options" in body:
        raise FidelityError(
            [
                FidelityIssue(
                    code="provider.request.unsupported",
                    path="$",
                    feature="request field stream_options",
                    reason=OMITTED_STREAM_OPTIONS,
                )
            ],
            "request",
        )


def _js_type(chunk: Json) -> str:
    return json.dumps(chunk["type"]) if "type" in chunk else "undefined"


def _text_chunk(chunk: Json, path: str) -> str:
    if not isinstance(chunk.get("text"), str):
        raise ValueError(f"{path}.text: expected string")
    return chunk["text"]


def chunk_lanes(content: list[Any], path: str) -> list[tuple[str, str, bool]]:
    """Assistant content chunks (Mistral's) as (lane, text, open) fragments, in order.

    Anything but text, and thinking made of text, fails the turn rather than
    reading as an empty one. Buffered and streamed content both read through
    this, so consecutive fragments of one lane join and an empty thinking
    chunk splits nothing. Empty text is dropped; a thinking chunk with no text
    stays as one empty fragment, which only says whether the reasoning before
    it is still open, as a closing chunk does.
    """
    fragments: list[tuple[str, str, bool]] = []
    for index, raw in enumerate(content):
        at = f"{path}[{index}]"
        if not is_object(raw):
            raise ValueError(f"{at}: expected object")
        chunk: Json = raw
        if chunk.get("type") == "text":
            fragments.append(("text", _text_chunk(chunk, at), False))
            continue
        if chunk.get("type") != "thinking":
            raise ValueError(f"{at}.type: unsupported Mistral content chunk {_js_type(chunk)}")
        if "closed" in chunk and not isinstance(chunk["closed"], bool):
            raise ValueError(f"{at}.closed: expected a boolean")
        # The canonical reasoning item has no carrier Mistral's signature could be replayed from.
        if chunk.get("signature") not in (None, ""):
            raise ValueError(
                f"{at}.signature: a signed Mistral thinking chunk cannot be replayed,"
                " so it is refused"
            )
        thinking = chunk.get("thinking")
        if not is_array(thinking):
            raise ValueError(f"{at}.thinking: expected a chunk list")
        open_chunk = chunk.get("closed") is False
        texts: list[str] = []
        for inner_index, inner in enumerate(thinking):
            inner_at = f"{at}.thinking[{inner_index}]"
            if not is_object(inner):
                raise ValueError(f"{inner_at}: expected object")
            if inner.get("type") in {"reference", "tool_reference"}:
                raise ValueError(
                    f"{inner_at}.type: a {inner['type']} chunk comes from a Mistral built-in tool"
                    " this adapter does not offer"
                )
            if inner.get("type") != "text":
                raise ValueError(
                    f"{inner_at}.type: unsupported Mistral thinking chunk {_js_type(inner)}"
                )
            if text := _text_chunk(inner, inner_at):
                texts.append(text)
        fragments.extend(("reasoning", text, open_chunk) for text in texts or [""])
    return [fragment for fragment in fragments if fragment[1] or fragment[0] == "reasoning"]


def _refuse_chunk_logprobs(logprobs: Any, path: str) -> None:
    # A token logprob stream has no single text part to sit on once content is a chunk list.
    if is_object(logprobs):
        raise ValueError(f"{path}: token logprobs beside Mistral content chunks cannot be placed")


def _call_arguments(value: Any, object_arguments: bool, path: str) -> Any:
    """A host may send a call's arguments as the object itself (Mistral); anything else but a
    string is malformed there. Other hosts keep the value as sent."""
    if not object_arguments or isinstance(value, str):
        return value
    if is_object(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    raise ValueError(f"{path}: expected a string or an object")


def has_summary_text(item: Json) -> bool:
    """Whether a reasoning item's summary says anything: Kimi Code replays an empty one."""
    summary: list[Json] = item.get("summary") or []
    return any(part.get("text") != "" for part in summary)


def chat_reasoning_replay(item: Json, include_requested: bool) -> Json | Literal["mismatch"] | None:
    """Replay only visible text or an exactly echoed canonical plain-text envelope."""
    if item.get("type") != "reasoning" or any(
        "providerState" in part for part in item.get("content", [])
    ):
        return None
    states = item.get("providerState")
    if states is not None and (
        len(states) != 1
        or states[0]["type"] != "openai.reasoning"
        or states[0]["itemId"] != item.get("id")
        or states[0].get("encryptedContent") != item.get("encryptedContent")
    ):
        return None
    visible = "".join(part["text"] for part in item["content"])
    # OpenCode echoes the envelope's text as its summary, Grok Build as summary and content.
    summary_parts: list[Json] = item.get("summary") or []
    summary = "".join(part["text"] for part in summary_parts) if has_summary_text(item) else None
    encrypted = item.get("encryptedContent")
    if encrypted is None:
        return {"text": visible} if summary is None and item["content"] else None
    prefix = "tokedex.plain-reasoning.v1:"
    if not include_requested or not isinstance(encrypted, str) or not encrypted.startswith(prefix):
        return None
    try:
        text = base64.b64decode(encrypted[len(prefix) :], validate=True).decode("utf-8-sig")
    except (ValueError, UnicodeError):
        return None
    if prefix + base64.b64encode(text.encode("utf-8")).decode("ascii") != encrypted:
        return None
    if summary is not None and summary != text:
        return None
    return "mismatch" if item["content"] and visible != text else {"text": text}


def _is_chat_echo(item: Json) -> bool:
    """Whether a reasoning item is the bare text a Chat client sent back."""
    return bool(item.get("extensions", {}).get(CHAT_INGRESS, {}).get("reasoningContentEcho"))


def chat_echo_issues(request: Json, deployment: Json) -> list[FidelityIssue]:
    """A note, since both policies serve a history whose plain reasoning has nowhere to go."""
    if (
        deployment["operation"]["providerDialectId"] != CHAT
        or reviewed_chat_implementation(deployment)
        or not any(_is_chat_echo(item) for item in items(request))
    ):
        return []
    return [
        FidelityIssue(
            code="provider.openai.reasoning_echo_omitted",
            path="$.input",
            feature="unsigned assistant reasoning echo",
            fidelity="native",
            reason=(
                "This Chat Completions host takes no reasoning text back, so the assistant "
                "answer is sent without it."
            ),
        )
    ]


def named_choice_as_required(request: Json, host: Json) -> str | None:
    """The tool a named choice forces on a host that takes it only as ``required``.

    A choice naming no declared tool is sent as it came, for the host to refuse.
    """
    choice = request.get("toolChoice")
    if host.get("namedToolChoiceAsRequired") is not True or not is_object(choice):
        return None
    if choice.get("type") != "function" and not (
        choice.get("type") == "custom" and host.get("customToolsAsStringFunctions") is True
    ):
        return None
    name = choice.get("name")
    tools: list[Json] = request.get("tools") or []
    declared = any(
        tool.get("type") in {"function", "custom"} and tool.get("name") == name for tool in tools
    )
    return name if declared and isinstance(name, str) else None


def chat_named_choice_issues(request: Json, dialect: str, host: Json) -> list[FidelityIssue]:
    if dialect != CHAT or named_choice_as_required(request, host) is None:
        return []
    return [
        FidelityIssue(
            code="provider.openai_compatible.named_tool_choice_as_required",
            path="$.toolChoice",
            feature="named tool choice",
            fidelity="lossless_transform",
            reason=(
                'This host refuses a named tool_choice, so the choice is sent as "required" '
                "with the named tool the only one declared."
            ),
        )
    ]


def google_reasoning_include_issues(
    request: Json, request_contract: str | None
) -> list[FidelityIssue]:
    if (
        request_contract != "google.generate-content.request.v2"
        or not encrypted_reasoning_requested(request)
    ):
        return []
    return [
        FidelityIssue(
            code="provider.google.reasoning_state_in_thought_signatures",
            path="$.include",
            feature="encrypted reasoning request",
            fidelity="native",
            reason=(
                "Gemini returns no encrypted reasoning item; its reasoning state travels as "
                "thought signatures, which the response and the continuation ledger keep. "
                "A thought with no state of its own carries the empty no-replay-state marker, "
                "so a stateless client can pass it back."
            ),
        )
    ]


def chat_file_issues(request: Json, dialect: str) -> list[FidelityIssue]:
    from tokedex.codecs.input_sources import source_parts

    if dialect != CHAT:
        return []
    paths = [path for part, path in source_parts(request) if chat_inlined_text_file(part)]
    if not paths:
        return []
    sent = "one text file is" if len(paths) == 1 else f"{len(paths)} text files are"
    return [
        FidelityIssue(
            code="provider.openai.text_file_inlined",
            path=paths[0],
            feature="text file",
            fidelity="lossless_transform",
            reason=(
                f"Chat Completions has no text-file part, so {sent} sent as text "
                "inside a <file> tag."
            ),
        )
    ]


def chat_tool_attachment_issues(request: Json, dialect: str) -> list[FidelityIssue]:
    if dialect != CHAT:
        return []
    paths = [
        f"{path}.output[{index}]"
        for item, path in positioned_items(request)
        if item["type"] in {"function_call_output", "custom_tool_call_output"}
        and is_array(item.get("output"))
        for index, part in enumerate(item["output"])
        if part["type"] != "input_text"
    ]
    if not paths:
        return []
    count = (
        "one tool-result attachment is"
        if len(paths) == 1
        else f"{len(paths)} tool-result attachments are"
    )
    return [
        FidelityIssue(
            code="provider.openai.tool_attachments_relocated",
            path=paths[0],
            feature="tool-result attachments",
            fidelity="lossless_transform",
            reason=(
                f"Chat Completions tool messages take text only, so {count} sent "
                "in a user message after the tool messages."
            ),
        )
    ]


def file_name_issues(request: Json, dialect: str) -> list[FidelityIssue]:
    if dialect == RESPONSES:
        code = "provider.openai.file_name_omitted"
        reason = (
            "The Responses API takes a file name only beside inline bytes, "
            "and sends an image file as an image"
        )
    elif dialect == CHAT:
        code = "provider.openai.file_name_omitted"
        reason = (
            "Chat Completions takes a file name only beside inline document bytes, "
            "and sends an image, audio or video file in that medium's own part"
        )
    elif dialect == MESSAGES:
        code = "provider.anthropic.file_name_omitted"
        reason = "Anthropic sends an image file as an image block, which has no title"
    elif dialect == GOOGLE:
        code = "provider.google.file_name_omitted"
        reason = "Gemini file parts have no name field"
    else:
        return []
    paths: list[str] = []
    for field in ("instructions", "input"):
        value = request.get(field)
        for index, item in enumerate(value if is_array(value) else []):
            if item["type"] == "message":
                carrier = "content"
            elif item["type"] in {"function_call_output", "custom_tool_call_output"}:
                carrier = "output"
            else:
                continue
            content = item.get(carrier)
            for part_index, part in enumerate(content if is_array(content) else []):
                if part["type"] != "input_file" or not part.get("filename"):
                    continue
                source: Json = part["source"]
                image = (source.get("mediaType") or "").strip().lower().startswith("image/")
                omitted = (
                    source["type"] != "base64" or image
                    if dialect == RESPONSES
                    else dialect == GOOGLE
                    or image
                    or (
                        dialect == CHAT
                        and (
                            source["type"] == "file_id"
                            or str(source.get("mediaType", ""))
                            .strip()
                            .lower()
                            .startswith(("audio/", "video/"))
                        )
                    )
                )
                if omitted:
                    paths.append(f"$.{field}[{index}].{carrier}[{part_index}].filename")
    if not paths:
        return []
    sent = (
        "one file is sent without its name"
        if len(paths) == 1
        else f"{len(paths)} files are sent without their names"
    )
    return [
        FidelityIssue(
            code=code,
            path=paths[0],
            feature="file name",
            fidelity="native",
            reason=f"{reason}, so {sent}.",
        )
    ]


def chat_reasoning_text(carrier: Json, path: str, *, exact: bool) -> str | None:
    """A Chat host's reasoning, sent as ``reasoning`` or ``reasoning_content``, read as TS does.

    ``reasoning`` is taken when both are present. On the compiled OpenAI-compatible lane
    (``exact``), the two must also agree, since taking either of two different values would
    drop or duplicate reasoning; the refusal names only the field pair, never the text.
    """
    reasoning = carrier.get("reasoning")
    content = carrier.get("reasoning_content")
    reasoning = reasoning if isinstance(reasoning, str) else None
    content = content if isinstance(content, str) else None
    if exact and reasoning is not None and content is not None and reasoning != content:
        raise ValueError(f"{path}: reasoning and reasoning_content disagree")
    return reasoning if reasoning is not None else content


def refuse(path: str, feature: str, code: str = "provider.request.unsupported") -> NoReturn:
    raise FidelityError([FidelityIssue(code=code, path=path, feature=feature)], "request")


def refuse_output(path: str, feature: str) -> NoReturn:
    raise FidelityError([FidelityIssue(path=path, feature=feature)])


def positioned_items(request: Json) -> list[tuple[Json, str]]:
    result: list[tuple[Json, str]] = []
    for field in ("instructions", "input"):
        value = request.get(field)
        if is_object(value):
            refuse("$." + field, "this protocol cannot carry token IDs or prompt batches")
        if isinstance(value, str):
            if field == "input" or value:
                role = "developer" if field == "instructions" else "user"
                result.append(({"type": "message", "role": role, "content": value}, "$." + field))
        else:
            result.extend(
                (item, f"$.{field}[{index}]") for index, item in enumerate(array_value(value))
            )
    return result


def items(request: Json) -> list[Json]:
    return [item for item, _path in positioned_items(request)]


def _located_parts(parts: Sequence[Json], path: str) -> Iterator[tuple[str, Json]]:
    """Each content part with its path, a document's context first as text."""
    for index, part in _with_document_context(parts):
        yield f"{path}[{index}]", part


def _attached_parts(output: list[Json], path: str, *, whole: bool) -> list[tuple[str, Json]]:
    """What a tool result holds beside its text, or all of it in order."""
    return [
        located
        for index, part in enumerate(output)
        if whole or part["type"] != "input_text"
        for located in ((f"{path}[{index}]", child) for _, child in _with_document_context([part]))
    ]


def compaction_marker(item: Json) -> bool:
    """A checkpoint that holds no state, only the place where a client compacted its history."""
    return item["type"] == "context_compaction" and "encryptedContent" not in item


def _refuse_item(item: Json, path: str, feature: str) -> None:
    # A checkpoint with no state is a gap in the history, not an entry that could be mended.
    refuse("$.input" if compaction_marker(item) else path, feature)


def text_parts(value: Any) -> str:
    if isinstance(value, str):
        return value
    return "".join(
        str(part.get("text", part.get("refusal", "")))
        for part in (value or list[Any]())
        if part.get("type")
        in {"input_text", "output_text", "reasoning_text", "summary_text", "refusal", "text"}
    )


def _source(source: Json, path: str) -> str:
    if source["type"] == "url":
        return source["url"]
    if source["type"] == "base64":
        return f"data:{source['mediaType']};base64,{source['data']}"
    refuse(path, "this protocol cannot carry a file reference")
    raise AssertionError("unreachable")


def _output_records(response: CanonicalResponse) -> Sequence[Mapping[str, Any]]:
    # Event projection reads the validated dictionaries without serializing or
    # copying them; only the assembled event payloads are mutable JSON records.
    return response.output


def _chat_tool_call(item: Mapping[str, Any]) -> Json:
    try:
        arguments = json.loads(item["arguments"] or "{}")
    except ValueError:
        arguments = item["arguments"]
    return {
        "id": item["callId"],
        "name": item["name"],
        "arguments": arguments,
        **(
            {"signature": item["providerState"][0]["signature"]}
            if item.get("providerState", [{}])[0].get("type") == "google.thought_signature"
            else {}
        ),
    }


def _chat_reasoning(items: Sequence[Mapping[str, Any]]) -> str:
    return "".join(
        text_parts(item.get("content")) or text_parts(item.get("summary")) for item in items
    )


def _chat_reasoning_signature(items: Sequence[Mapping[str, Any]]) -> str | None:
    signatures = [
        state["signature"]
        for item in items
        for state in array_value(item.get("providerState"))
        if state["type"] in {"anthropic.thinking", "minimax.thinking"}
    ]
    return signatures[0] if len(signatures) == 1 else None


def _json_views_equal(left: Any, right: Any) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return left is right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return left == right
    if is_object(left) and is_object(right):
        return left.keys() == right.keys() and all(
            _json_views_equal(left[key], right[key]) for key in left
        )
    if is_array(left) and is_array(right):
        return len(left) == len(right) and all(
            _json_views_equal(a, b) for a, b in zip(left, right, strict=True)
        )
    return type(left) is type(right) and left == right


def _assistant_replay_items(message: Json) -> list[Json]:
    def fail(path: str, feature: str, reason: str | None = None) -> NoReturn:
        details: Json = {"reason": reason} if reason is not None else {}
        raise FidelityError(
            [FidelityIssue(path=path, feature=feature, **details)],
            "request",
        )

    replay = message["replay"]
    replay_items = replay.get("items")
    if (
        replay.get("schemaVersion") != 1
        or isinstance(replay.get("schemaVersion"), bool)
        or not is_array(replay_items)
        or not replay_items
    ):
        fail("$.messages[].replay", "assistant replay", "invalid replay envelope")
    identities: set[str] = set()
    for item in replay_items:
        if not is_object(item) or item.get("type") not in {"message", "reasoning", "function_call"}:
            fail("$.messages[].replay.items", "unsupported replay item")
        if item.get("assistantMessageId") != replay.get("assistantMessageId"):
            fail("$.messages[].replay.items", "assistant replay grouping")
        if item["type"] == "message" and item.get("role") != "assistant":
            fail("$.messages[].replay.items", "non-assistant replay message")
        if "status" in item and item["status"] != "completed":
            fail("$.messages[].replay.items", "incomplete assistant replay")
        identity = item.get("id")
        if isinstance(identity, str):
            if identity in identities:
                fail("$.messages[].replay.items", "duplicate replay identity")
            identities.add(identity)
    if text_parts(message["content"]) != output_text({"output": replay_items}):
        fail(
            "$.messages[].content",
            "assistant replay convenience view",
            "content contradicts replay",
        )
    calls = [
        _chat_tool_call(item)
        for item in replay_items
        if item["type"] == "function_call" and "id" in item
    ]
    if "toolCalls" in message and not _json_views_equal(message["toolCalls"], calls):
        fail(
            "$.messages[].toolCalls",
            "assistant replay convenience view",
            "toolCalls contradict replay",
        )
    reasoning = [item for item in replay_items if item["type"] == "reasoning"]
    if "reasoning" in message and message["reasoning"] != _chat_reasoning(reasoning):
        fail(
            "$.messages[].reasoning",
            "assistant replay convenience view",
            "reasoning contradicts replay",
        )
    signatures = [
        state["signature"]
        for item in reasoning
        for part in array_value(item.get("content"))
        for state in array_value(part.get("providerState"))
        if state["type"] == "google.thought_signature"
    ]
    if (
        "reasoningSignature" in message
        and message["reasoningSignature"] != _chat_reasoning_signature(reasoning)
        and message["reasoningSignature"] not in signatures
    ):
        fail(
            "$.messages[].reasoningSignature",
            "assistant replay convenience view",
            "reasoningSignature contradicts replay",
        )
    return replay_items


def _chat_message_items(message: Json) -> list[Json]:
    role = message["role"]
    assistant_id = message.get("id") or "msg_" + uuid.uuid4().hex if role == "assistant" else None
    if role == "assistant" and "replay" in message:
        return copy.deepcopy(_assistant_replay_items(message))
    if role == "tool":
        return [
            {
                "type": "function_call_output",
                "callId": message["toolCallId"],
                "output": _chat_content(message["content"]),
                **({"isError": message["isError"]} if message.get("isError") is not None else {}),
                **(
                    {"promptCacheBreakpoint": message["promptCacheBreakpoint"]}
                    if "promptCacheBreakpoint" in message
                    else {}
                ),
            }
        ]
    result: list[Json] = []
    content = message.get("content", "")
    if role == "assistant" and message.get("reasoning"):
        reasoning: Json = {
            "type": "reasoning",
            "assistantMessageId": assistant_id,
            "content": [{"type": "reasoning_text", "text": message["reasoning"]}],
            "summary": [],
        }
        if message.get("reasoningSignature"):
            reasoning["providerState"] = [
                {"type": "anthropic.thinking", "signature": message["reasoningSignature"]}
            ]
        result.append(reasoning)
    if content or role != "assistant" or "refusal" in message:
        canonical_content = _chat_content(content, role == "assistant")
        if role == "system" and "promptCacheBreakpoint" in message:
            canonical_content = [
                {
                    "type": "input_text",
                    "text": content,
                    "promptCacheBreakpoint": message["promptCacheBreakpoint"],
                }
            ]
        if role == "assistant" and "refusal" in message:
            canonical_content.append({"type": "refusal", "refusal": message["refusal"]})
        result.append(
            {
                "type": "message",
                "role": role,
                **({"assistantMessageId": assistant_id} if assistant_id is not None else {}),
                "content": canonical_content,
            }
        )
    for call in message.get("toolCalls", []):
        item: Json = {
            "type": "function_call",
            "assistantMessageId": assistant_id,
            "callId": call["id"],
            "callIdSource": "provider",
            "name": call["name"],
            "arguments": call["arguments"]
            if isinstance(call["arguments"], str)
            else json.dumps(call["arguments"], ensure_ascii=False, separators=(",", ":")),
        }
        if call.get("signature"):
            item["providerState"] = [
                {
                    "type": "google.thought_signature",
                    "signature": call["signature"],
                    "encoding": "base64",
                }
            ]
        result.append(item)
    return result


def chat_request(
    request: ChatRequest, with_wire_fields: Callable[[int, list[Json]], list[Json]] | None = None
) -> Json:
    """Decode the flat convenience view without discarding authoritative replay.

    ``with_wire_fields`` takes each message's index and items, and puts back what the flat
    message has no field for.
    """
    raw = request.model_dump(by_alias=True, exclude_none=True, exclude={"tools"})
    if request.reasoning is not None and "display" in request.reasoning.model_fields_set:
        raw.setdefault("reasoning", {})["display"] = request.reasoning.display
    result: Json = {"model": request.model, "input": []}
    for index, message in enumerate(raw.pop("messages")):
        own = _chat_message_items(message)
        result["input"].extend(own if with_wire_fields is None else with_wire_fields(index, own))
    for key in (
        "temperature",
        "topP",
        "maxOutputTokens",
        "reasoning",
        "parallelToolCalls",
        "seed",
        "stream",
        "streamOptions",
    ):
        if key in raw:
            result[key] = raw[key]
    if "logprobs" in raw:
        result["logprobs"] = {
            "enabled": raw["logprobs"],
            **(
                {"topLogprobs": raw["topLogprobs"]}
                if raw["logprobs"] and "topLogprobs" in raw
                else {}
            ),
        }
    merged: Json = copy.deepcopy(raw.get("providerOptions") or Json())
    for namespace, extra in (raw.get("extra") or Json()).items():
        merged[namespace] = {**merged.get(namespace, {}), **extra}
    typed: Json = {}
    other: Json = {}
    for namespace, source in merged.items():
        values: Json = dict(source)
        selected: Json = {}
        aliases = {
            "openai": {
                "prediction": "prediction",
                "moderation": "moderation",
                "safety_identifier": "safetyIdentifier",
                "safetyIdentifier": "safetyIdentifier",
            },
            "anthropic": {
                "betas": "betas",
                "container": "container",
                "output_config": "outputConfig",
                "outputConfig": "outputConfig",
            },
            "google": {"safetySettings": "safetySettings", "cachedContent": "cachedContent"},
        }.get(namespace, {})
        for source_key, target_key in aliases.items():
            if source_key in values:
                value = values.pop(source_key)
                if target_key in selected and selected[target_key] != value:
                    refuse("$.providerOptions." + namespace, "provider option aliases disagree")
                selected[target_key] = value
        if selected:
            typed[namespace] = selected
        if namespace == "openai":
            cache: Json = {}
            for source_key, target_key in {
                "promptCacheKey": "key",
                "prompt_cache_key": "key",
                "promptCacheRetention": "retention",
                "prompt_cache_retention": "retention",
            }.items():
                if source_key in values:
                    value = values.pop(source_key)
                    if target_key in cache and cache[target_key] != value:
                        refuse("$.promptCache", "prompt cache aliases disagree")
                    cache[target_key] = value
            for source_key in ("promptCacheOptions", "prompt_cache_options"):
                if source_key in values:
                    options: Json = values.pop(source_key)
                    for key in ("mode", "ttl"):
                        if key in options:
                            cache[key] = options[key]
                    residual = {
                        key: value for key, value in options.items() if key not in {"mode", "ttl"}
                    }
                    if residual:
                        values[source_key] = residual
            if cache:
                result["promptCache"] = cache
        # Once its options are canonical fields, an empty bag asks for nothing. A host's own is
        # kept all the same: even empty, it keeps the host off `openai`'s.
        if values or not aliases:
            other[namespace] = values
    if other:
        typed["other"] = other
    if typed:
        result["providerOptions"] = typed
    if "stopSequences" in raw:
        result["stop"] = raw["stopSequences"]
    if request.tools:
        result["tools"] = [
            {
                "type": "function",
                "name": tool.name,
                "description": tool.description,
                **(
                    {"parameters": tool.json_schema}
                    if not isinstance(tool.json_schema, PydanticUndefinedType)
                    else {}
                ),
                **(
                    {"strict": tool.strict_compatible} if tool.strict_compatible is not None else {}
                ),
                **(
                    {"promptCacheBreakpoint": canonical_value(tool.prompt_cache_breakpoint)}
                    if tool.prompt_cache_breakpoint is not None
                    else {}
                ),
            }
            for tool in request.tools
        ]
    if "toolChoice" in raw:
        choice = raw["toolChoice"]
        result["toolChoice"] = (
            {"type": "function", "name": choice["name"]} if is_object(choice) else choice
        )
    if request.response_format is not None:
        response_format = request.response_format
        fmt = raw["responseFormat"]
        if isinstance(response_format, str):
            result["text"] = {"format": {"type": "json_object" if fmt == "json" else "text"}}
        else:
            if "strict" in response_format.model_fields_set:
                fmt["strict"] = response_format.strict
            result["text"] = {
                "format": {
                    "type": "json_schema",
                    "name": fmt.get("name", "response"),
                    "schema": fmt["jsonSchema"],
                    **({"strict": fmt["strict"]} if "strict" in fmt else {}),
                    **({"description": fmt["description"]} if "description" in fmt else {}),
                }
            }
    return result


def _chat_content(content: Any, assistant: bool = False) -> Any:
    if isinstance(content, str):
        if not assistant:
            return content
        return [{"type": "output_text", "text": content, "annotations": []}] if content else []
    result: list[Json] = []
    for part in content:
        part = copy.deepcopy(part)
        kind = part["type"]
        if kind == "text":
            part["type"] = "output_text" if assistant else "input_text"
            if assistant:
                part["annotations"] = []
        else:
            part["type"] = "input_" + kind
            if kind == "video" and "videoMetadata" in part:
                part["extensions"] = {"google.gemini": {"videoMetadata": part.pop("videoMetadata")}}
            source = part["source"]
            if source["type"] == "bytes":
                source["type"] = "base64"
                source["data"] = base64.b64encode(bytes(source["data"])).decode()
        result.append(part)
    return result


def check_chat_call(item: Mapping[str, object], path: str) -> None:
    """Refuse a call that names what made it, or its namespace: Chat has no field for either."""
    if holds_call_metadata(item):
        kind = "custom" if item["type"] == "custom_tool_call" else "function"
        refuse_output(path, f"{kind} call metadata")


def to_chat(response: CanonicalResponse, model: str | None = None) -> ChatResponse:
    for index, item in enumerate(response.output):
        path = f"$.output[{index}]"
        if item["type"] == "function_call":
            check_chat_call(item, path)
        if item["type"] in {"reasoning", "function_call"}:
            continue
        if item["type"] != "message":
            refuse_output(path, "response has no Chat projection")
        parts = array_value(item.get("content"))
        kinds = {part["type"] for part in parts}
        if kinds - {"output_text", "refusal"} or len(kinds) > 1:
            refuse_output(path + ".content", "content cannot be represented on Chat")
        for part_index, part in enumerate(parts):
            if part.get("annotations"):
                refuse_output(
                    f"{path}.content[{part_index}].annotations", "annotations have no Chat carrier"
                )
            if (
                part.get("logprobs")
                and not is_object(part.get("extensions", {}).get("openai.chat", {}).get("logprobs"))
                and chat_logprobs_from_tokens(part["logprobs"]) is None
            ):
                refuse_output(
                    f"{path}.content[{part_index}].logprobs", "logprobs have no Chat carrier"
                )

    calls = [_chat_tool_call(item) for item in response.output if item["type"] == "function_call"]
    reasoning_items = [item for item in response.output if item["type"] == "reasoning"]
    reasoning = _chat_reasoning(reasoning_items)
    usage = response.usage or {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}
    flat_usage: Json = {
        key: usage[key] for key in ("inputTokens", "outputTokens", "totalTokens") if key in usage
    }
    for section, fields in (
        (
            "inputTokensDetails",
            {"cachedTokens": "cachedInputTokens", "cacheWriteTokens": "cacheCreationInputTokens"},
        ),
        ("outputTokensDetails", {"reasoningTokens": "reasoningOutputTokens"}),
    ):
        details = object_value(usage.get(section))
        flat_usage.update({flat: details[key] for key, flat in fields.items() if key in details})
    reason = (response.termination or Json()).get(
        "reason", "tool_calls" if calls else "length" if response.status == "incomplete" else "stop"
    )
    if reason in {"unknown", "tool_calls"} and response.termination:
        reason = named_reason(response.termination, response.status, response.output)
    elif reason == "pause":
        reason = "tool_calls" if calls else "stop"
    elif reason == "cancelled":
        reason = "error"
    text = output_text(response)
    refusal = "".join(
        part["refusal"]
        for item in response.output
        if item["type"] == "message"
        for part in array_value(item.get("content"))
        if part["type"] == "refusal"
    )
    signature = _chat_reasoning_signature(reasoning_items)
    text_parts = [
        part
        for item in response.output
        if item["type"] == "message"
        for part in array_value(item.get("content"))
        if part["type"] == "output_text"
    ]
    logprobs = next(
        (
            part.get("extensions", {}).get("openai.chat", {}).get("logprobs")
            for part in text_parts
            if is_object(part.get("extensions", {}).get("openai.chat", {}).get("logprobs"))
        ),
        None,
    )
    tokens = [token for part in text_parts for token in array_value(part.get("logprobs"))]
    if logprobs is None and tokens:
        # Another API's tokens: Chat's one choice carries every text part's tokens in order.
        logprobs = chat_logprobs_from_tokens(tokens)
    assistant: Json = {
        "role": "assistant",
        "content": text,
        "toolCalls": calls,
        "replay": {
            "schemaVersion": 1,
            "assistantMessageId": response.output[0].get("assistantMessageId")
            if response.output
            else "msg_" + uuid.uuid4().hex,
            "items": copy.deepcopy(response.output),
        },
    }
    if reasoning:
        assistant["reasoning"] = reasoning
    if signature is not None:
        assistant["reasoningSignature"] = signature
    if refusal:
        assistant["refusal"] = refusal
    replay_items = assistant["replay"]["items"]
    for item in replay_items:
        if (
            response.provider == "google"
            and item["type"] == "function_call"
            and "providerState" not in item
        ):
            item.setdefault("extensions", {}).setdefault("google.gemini", {})[
                "returnedUnsigned"
            ] = response.model
        if item["type"] == "message":
            for part in array_value(item.get("content")):
                part.pop("logprobs", None)
                extensions: Json = part.get("extensions") or Json()
                chat: Json = extensions.get("openai.chat") or Json()
                chat.pop("logprobs", None)
                if not chat:
                    extensions.pop("openai.chat", None)
                if not extensions:
                    part.pop("extensions", None)
    replayable = (
        response.status == "completed"
        and bool(response.output)
        and all(
            item["type"] in {"message", "reasoning", "function_call"}
            and item.get("assistantMessageId") == assistant["replay"]["assistantMessageId"]
            and item.get("status", "completed") == "completed"
            for item in response.output
        )
    )
    return ChatResponse.model_validate(
        {
            "id": response.provider_response_id or response.id,
            "provider": response.provider or "tokedex",
            "model": response.model or model,
            "text": text,
            **({"reasoning": reasoning} if reasoning else {}),
            "assistant": assistant if replayable else None,
            **({"reasoningSignature": signature} if signature is not None else {}),
            **({"refusal": refusal} if refusal else {}),
            **({"logprobs": logprobs} if logprobs is not None else {}),
            "toolCalls": calls,
            "finishReason": reason,
            "usage": flat_usage,
            **(
                {"fidelity": getattr(response, "_fidelity")}
                if getattr(response, "_fidelity", None) is not None
                else {}
            ),
            **(
                {"raw": getattr(response, "_raw")}
                if getattr(response, "_raw", None) is not None
                else {}
            ),
        }
    )


def _assistant_history_issue(request: Json, dialect: str) -> FidelityIssue | None:
    if request.get("extensions", {}).get(CHAT_INGRESS, {}).get("unrepresentableAssistantFields"):
        return FidelityIssue(
            path="$.messages",
            feature="assistant reasoning or signed replay state on a Chat cross-dialect Group",
            reason=(
                "the public Chat wire has no verified carrier for target-specific reasoning replay"
            ),
        )
    if dialect not in {CHAT, MESSAGES, GOOGLE}:
        return None
    for field in ("instructions", "input"):
        history = request.get(field)
        if not is_array(history):
            continue
        for index, item in enumerate(history):
            if item.get("type") != "message" or item.get("role") != "assistant":
                continue
            content = item.get("content")
            if not is_array(content):
                continue
            for part_index, part in enumerate(content):
                path = f"$.{field}[{index}].content[{part_index}]"
                if dialect == CHAT and "providerState" in part:
                    return FidelityIssue(
                        path=path + ".providerState", feature="signed content part"
                    )
                if part["type"] == "refusal" and dialect != CHAT:
                    return FidelityIssue(path=path, feature="refusal")
                if part["type"] != "output_text":
                    continue
                foreign = next(
                    (
                        entry
                        for entry in part.get("annotations", [])
                        if entry["type"] != "provider_citation" or entry["dialect"] != MESSAGES
                    ),
                    None,
                )
                if dialect == MESSAGES:
                    if "logprobs" in part:
                        return FidelityIssue(path=path + ".logprobs", feature="logprobs")
                    if foreign is not None:
                        return FidelityIssue(path=path + ".annotations", feature=foreign["type"])
                elif foreign is not None or "logprobs" in part:
                    return FidelityIssue(
                        path=path,
                        feature="annotations/logprobs in replay"
                        if dialect == CHAT
                        else "annotations/logprobs",
                    )
    return None


def _with_document_context(parts: Sequence[Json]) -> Iterator[tuple[int, Json]]:
    for index, part in enumerate(parts):
        if part["type"] in {"input_file", "input_image"}:
            context = part.get("extensions", {}).get(MESSAGES, {}).get("context")
            if isinstance(context, str):
                yield index, {"type": "input_text", "text": context}
        yield index, part


def _responses_body(
    request: Json,
    deployment: Json,
    facts: Json,
    fidelity: str,
    cache_policy: Json | None,
    public_replay: Callable[[Json], Json] | None,
) -> Json:
    xai = deployment.get("providerId") == "xai"
    if cache_policy is not None:
        request, _ = compiled_cache_controls(request, cache_policy, fidelity)
    elif fidelity == "strict" and foreign_breakpoints(request):
        profile = facts["protocolProfiles"]["xai.responses" if xai else RESPONSES]
        rule = next(
            rule
            for rule in profile["degradations"]
            if "prompt_cache.breakpoint" in rule["when"].get("all", [])
        )
        raise FidelityError(
            [
                FidelityIssue.model_validate(
                    {
                        **{key: rule[key] for key in ("code", "path", "feature", "reason")},
                        "providerProfileId": profile["id"],
                    }
                )
            ],
            "request",
        )
    return _responses_request(
        request,
        deployment.get("providerId", "openai"),
        facts,
        fidelity,
        cache_policy,
        public_replay,
    )


def _protocol_body(
    request: Json,
    deployment: Json,
    facts: Json,
    fidelity: str,
    *,
    responses_cache_policy: Json | None,
    public_responses_replay: Callable[[Json], Json] | None,
    chat_host: Json | None,
) -> Json:
    dialect: str = deployment["operation"]["providerDialectId"]
    if dialect == RESPONSES:
        sent = with_instruction_items_in_input(request)
        try:
            return _responses_body(
                sent, deployment, facts, fidelity, responses_cache_policy, public_responses_replay
            )
        except FidelityError as error:
            if sent is request:
                raise
            issues = at_written_paths(error.issues, request, sent)
            raise FidelityError(issues, "request") from error
    if dialect == CHAT:
        return _chat_request(request, deployment, facts, chat_host=chat_host)
    if dialect == MESSAGES:
        return _messages_request(custom_tools_as_functions(request), deployment, facts, fidelity)
    if dialect == GOOGLE:
        return _google_request(request, deployment, facts, fidelity)
    refuse("$.model", f"uninstalled provider dialect {dialect}")


# Raw fields that add blocks to an answer the Messages stream decoder does not read.
_UNREAD_MESSAGES_STREAMS = {
    "fallbacks": "streamed Anthropic server-side fallback",
    "fallback_credit_token": "streamed Anthropic server-side fallback",
}


def encode_request(
    request: Json,
    deployment: Json,
    facts: Json,
    *,
    stream: bool = False,
    chat_lane: bool = False,
    passthrough_wins: bool = False,
    option_namespace: str | None = None,
    prompt_cache_placement: str | None = None,
    fidelity: str = "strict",
    responses_cache_policy: Json | None = None,
    chat_host: Json | None = None,
    public_responses_replay: Callable[[Json], Json] | None = None,
) -> Json:
    from tokedex.codecs.input_sources import (
        assert_file_reference_carriers,
        assert_source_carriers,
        inline_data_urls,
    )

    # Decoder context stays on the admitted request. It is neither a provider
    # control nor a serializable field of the Responses body.
    custom_names = frozenset(request.get("_customToolNames", ()))
    if "_customToolNames" in request:
        request = {key: value for key, value in request.items() if key != "_customToolNames"}
    request = inline_data_urls(request)
    dialect = deployment["operation"]["providerDialectId"]
    if dialect == MESSAGES and prompt_cache_placement != "caller":
        request = _with_messages_breakpoints(request, custom_names)
    if public_responses_replay is None:
        # Another gateway is sent the conversation whole, to judge it against the provider it
        # selects.
        host = chat_conventions(deployment, facts, chat_host) if dialect == CHAT else Json()
        places = conversation_places(
            dialect,
            deployment.get("providerId", "openai"),
            closed_chat_schema=host.get("requestFields") is not None,
        )
        request = carried_conversation(request, fidelity, places)
    if issue := _assistant_history_issue(request, dialect):
        raise FidelityError([issue], "request")
    if dialect == CONVERSE:
        # Converse owns its own body: no model or stream field, and only its own refusals.
        from tokedex.codecs import bedrock_converse
        from tokedex.providers.bedrock_converse import converse_wire

        wire = converse_wire(deployment.get("native"))
        if wire is None:
            refuse("$.model", "a Converse deployment without its reviewed wire record")
        return bedrock_converse.encode(request, wire, flat_chat=chat_lane)
    if dialect == COHERE:
        # Cohere owns its body and its refusals, as its TypeScript codec does.
        from tokedex.codecs import cohere

        refused = [
            FidelityIssue.model_validate(issue)
            for issue in cohere.analyze(request)
            if issue["fidelity"] == "unsupported"
        ]
        if refused:
            raise FidelityError(refused, "request")
        model = deployment.get("wireModelId", deployment["upstreamModelId"])
        if not any(
            binding["behaviorContractId"] == cohere.REASONING_CONTRACT
            for binding in deployment["operation"].get("effectiveBehaviorBindings", [])
        ):
            request = cohere.with_reasoning_as_tool_plan(request)
        return cohere.encode({**request, "model": model}, stream=stream)
    if dialect == MESSAGES and stream:
        provider = option_namespace or deployment.get("providerId", "openai")
        for location, name, bag in raw_bags(request, dialect, provider):
            for field, feature in _UNREAD_MESSAGES_STREAMS.items():
                if field in bag:
                    refuse(f"$.{location}.{name}.{field}", feature)
    assert_source_carriers(request, dialect)
    assert_file_reference_carriers(request, deployment.get("providerId", "openai"), dialect)
    if request.get("candidateCount") not in (None, 1) and dialect in {RESPONSES, MESSAGES}:
        refuse("$.candidateCount", "provider protocol supports one candidate per invocation")
    uncarried = uncarried_request_issues(
        without_null_settings(request),
        dialect,
        option_namespace or deployment.get("providerId", "openai"),
        custom_names,
        to_gateway=public_responses_replay is not None,
    )
    try:
        body = _protocol_body(
            request,
            deployment,
            facts,
            fidelity,
            responses_cache_policy=responses_cache_policy,
            public_responses_replay=public_responses_replay,
            chat_host=chat_host,
        )
    except FidelityError as error:
        # The controls are named beside what the encoder refuses.
        if not uncarried:
            raise
        raise FidelityError([*uncarried, *error.issues], "request") from error
    if uncarried:
        raise FidelityError(uncarried, "request")
    body["model"] = deployment.get("wireModelId", deployment["upstreamModelId"])
    if dialect == GOOGLE:
        body.pop("model")
    else:
        body["stream"] = stream
    wire = (chat_host or Json()) if dialect == CHAT else Json()
    if stream and dialect == CHAT and wire.get("omitStreamOptions") is not True:
        body["stream_options"] = {
            "include_usage": (request.get("streamOptions") or Json()).get("includeUsage", True)
        }
    options = request.get("providerOptions") or Json()
    namespace = {CHAT: "openai", RESPONSES: "openai", MESSAGES: "anthropic", GOOGLE: "google"}[
        dialect
    ]
    # Its raw fields have been refused, but for the ones that ask for nothing.
    selected = {k: v for k, v in (options.get(namespace) or Json()).items() if k != "extensions"}
    # Provider-specific options are addressed to their protocol. Each uses the
    # provider's wire spellings after typed SDK fields have been normalized.
    if dialect == MESSAGES:
        anthropic_request_betas(request)
        settings = selected
        selected = Json()
        # An effort or a format that differs from the request's own has been refused.
        output = own_fields_to_wire(object_value(settings.get("outputConfig")))
        output.update(body.get("output_config") or {})
        if output:
            body["output_config"] = output
        if settings.get("container") is not None:
            body["container"] = to_wire(settings["container"])
        if settings.get("mcpServers") is not None:
            body["mcp_servers"] = [
                {
                    **write_item({k: v for k, v in server.items() if k != "toolConfiguration"}),
                    **(
                        {"tool_configuration": to_wire(server["toolConfiguration"])}
                        if server.get("toolConfiguration") is not None
                        else {}
                    ),
                }
                for server in settings["mcpServers"]
            ]
    raw = object_value(object_value(request.get("extensions")).get(RESPONSES))
    for field, value in selected.items():
        # A null option is one left unset.
        if value is None:
            continue
        key = field if dialect == GOOGLE else wire_name(field)
        if dialect == RESPONSES and key in raw:
            refuse(f"$.extensions.{RESPONSES}.{key}", "canonical field override")
        _merge_raw_field(body, key, value, f"$.providerOptions.{namespace}.{field}")
    own: str = option_namespace or deployment.get("providerId", "openai")
    for location, name, bag in raw_bags(request, dialect, own):
        for key, value in bag.items():
            if overrides_stream(location, key, stream=stream, dialect=dialect):
                # The call says how the answer is delivered.
                if value and fidelity != "best_effort":
                    refuse(f"$.{location}.{name}.{key}", "raw stream field")
            elif passthrough_wins:
                body[key] = copy.deepcopy(value)
            else:
                _merge_raw_field(body, key, value, f"$.{location}.{name}.{key}")
    if dialect == MESSAGES:
        set_thinking_budget_field(
            body, object_value(object_value(deployment.get("native")).get("messagesWire"))
        )
    if dialect == GOOGLE:
        # Gemini generationConfig fields with no canonical home, as the native
        # GenerateContent decoder writes an OpenAPI responseSchema or a media
        # resolution, fill in the generationConfig written above; a field
        # already there is refused rather than overwritten.
        extras = (request.get("extensions") or Json()).get(gemini.GENERATION_CONFIG_EXTENSION)
        if extras is not None:
            config: Json = body.setdefault("generationConfig", {})
            for key, value in extras.items():
                if key in config:
                    refuse(
                        f'$.extensions["{gemini.GENERATION_CONFIG_EXTENSION}"].{key}',
                        "canonical field override",
                    )
                config[key] = copy.deepcopy(value)
    if dialect != GOOGLE:
        body["stream"] = stream
    # The request refusals name what they can; this holds the rest of the body to the schema too.
    check_chat_body(body, wire)
    return body


def anthropic_request_betas(request: Json) -> list[str]:
    from tokedex.codecs.input_sources import file_references

    betas: list[str] = (
        (request.get("providerOptions") or Json()).get("anthropic", {}).get("betas", [])
    )
    for index, beta in enumerate(betas):
        if not re.fullmatch(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+", beta):
            refuse(f"$.providerOptions.anthropic.betas[{index}]", "invalid Anthropic beta token")
    if any(ref["carrier"] == "file_id" for ref in file_references(request)):
        betas = [*betas, "files-api-2025-04-14"]
    return list(dict.fromkeys(betas))


def raw_bags(request: Json, dialect: str, provider: str) -> list[tuple[str, str, Json]]:
    """The raw provider fields beside the canonical request, in the order they are sent."""
    if dialect in {CHAT, GOOGLE}:
        from tokedex.codecs.chat_scope import chat_passthrough_bags

        return chat_passthrough_bags(request, dialect, provider)
    other = object_value(object_value(request.get("providerOptions")).get("other"))
    # Every Messages host reads the protocol's bag alone.
    name = "anthropic" if dialect == MESSAGES else provider
    bags = [("providerOptions.other", name, other.get(name))]
    if dialect == MESSAGES:
        extensions = object_value(request.get("extensions"))
        bags.append(("extensions", MESSAGES, extensions.get(MESSAGES)))
    return [
        (location, name, messages_fields_to_wire(bag) if dialect == MESSAGES else bag)
        for location, name, bag in bags
        if is_object(bag)
    ]


def overrides_stream(location: str, key: str, *, stream: bool, dialect: str) -> bool:
    """Whether a raw field is a ``stream`` beside a call whose answer isn't streamed."""
    return (
        key == "stream"
        and not stream
        and location == "providerOptions.other"
        and dialect in {CHAT, MESSAGES}
    )


def raw_stream_notes(
    request: Json, dialect: str, provider: str, policy: str
) -> list[FidelityIssue]:
    """The raw ``stream`` that best effort leaves out because the call isn't streamed."""
    if policy != "best_effort":
        return []
    family = "anthropic" if dialect == MESSAGES else "openai"
    return [
        FidelityIssue(
            code=f"provider.{family}.raw_stream_omitted",
            path=f"$.{location}.{name}.{key}",
            feature="raw stream field",
            fidelity="lossless_transform",
            reason=(
                "The call sets how the answer is delivered: use the streaming method, or "
                "`stream` on the request."
            ),
        )
        for location, name, bag in raw_bags(request, dialect, provider)
        for key, value in bag.items()
        if value
        and overrides_stream(location, key, stream=request.get("stream") is True, dialect=dialect)
    ]


def _merge_raw_field(body: Json, key: str, value: Any, path: str) -> None:
    """Send a raw provider field, or refuse by name one that would replace what is there."""
    if key in body:
        refuse(path, "canonical field override")
    body[key] = copy.deepcopy(value)


def responses_tool(tool: Json, path: str, depth: int = 0) -> Json:
    if tool["type"] not in {"namespace", "tool_search", "deferred"}:
        native = write_item(tool)
        if tool["type"] == "code_interpreter" and is_object(tool["container"]):
            native["container"] = own_fields_to_wire(tool["container"])
        _merge_responses_fields(native, tool, path)
        return native
    if depth >= 8:
        refuse(path, "nested tool declaration exceeds the codec depth limit")
    config = object_value(tool.get("config"))
    if "type" in config:
        refuse(f"{path}.config.type", "canonical field override")
    nested = config.get("tools")
    if nested is not None and not is_array(nested):
        refuse(f"{path}.config.tools", "configured tools must be an array")
    native = {
        "type": tool["type"],
        **configured_tool_to_wire({key: value for key, value in config.items() if key != "tools"}),
        **(
            {"tools": responses_tools(nested, f"{path}.config.tools", depth + 1)}
            if nested is not None
            else {}
        ),
    }
    _merge_responses_fields(native, tool, path)
    return native


def responses_tools(tools: list[Json], path: str, depth: int = 0) -> list[Json]:
    return [responses_tool(tool, f"{path}[{index}]", depth) for index, tool in enumerate(tools)]


# Bedrock serves the Responses wire, but answers 400 to a metadata value outside this
# grammar, such as the JSON Claude Code sends as its user id.
_BEDROCK_METADATA_VALUE = re.compile(r"[a-zA-Z0-9\s:_@$#=/+,.-]{0,256}")


def carries_refused_metadata(request: Json, provider: str) -> bool:
    metadata: Json = request.get("metadata") or Json()
    return provider == "amazon-bedrock" and any(
        _BEDROCK_METADATA_VALUE.fullmatch(value) is None for value in metadata.values()
    )


_NO_RESPONSES_CARRIER = (
    "stop",
    "topK",
    "frequencyPenalty",
    "presencePenalty",
    "logitBias",
    "seed",
    "bestOf",
    "echo",
    "suffix",
)


def _responses_request(
    request: Json,
    provider: str = "openai",
    facts: Json | None = None,
    fidelity: str = "strict",
    cache_policy: Json | None = None,
    public_replay: Callable[[Json], Json] | None = None,
) -> Json:
    if provider == "xai":
        from tokedex.codecs.xai import prepare_xai_request

        profile: Json = (facts or load_provider_facts())["protocolProfiles"]["xai.responses"]
        request, features, issues = prepare_xai_request(request, profile, fidelity)
        report = apply_provider_degradations(
            profile, features, issues, "best_effort" if fidelity == "best_effort" else "strict"
        )
        failures: list[FidelityIssue] = [
            issue for issue in report["issues"] if issue.fidelity == "unsupported"
        ]
        if failures:
            raise FidelityError(failures, "request")
    else:
        profile = (facts or load_provider_facts())["protocolProfiles"][RESPONSES]
        reasoning: Json = request.get("reasoning") or Json()
        issues: list[FidelityIssue] = []
        features: set[str] = set()
        for key, feature in (
            ("budgetTokens", "reasoning token budget"),
            ("includeThoughts", "Google thought-summary inclusion"),
        ):
            if reasoning.get(key) is not None:
                issues.append(FidelityIssue(path="$.reasoning." + key, feature=feature))
        if reasoning.get("mode") not in (None, "standard", "pro"):
            issues.append(FidelityIssue(path="$.reasoning.mode", feature="manual thinking mode"))
        extension: Json = reasoning.get("extensions", {}).get(RESPONSES) or Json()
        if "budget_tokens" in extension:
            issues.append(
                FidelityIssue(
                    path="$.reasoning.extensions.openai.responses.budget_tokens",
                    feature="reasoning token budget",
                )
            )
        if reasoning.get("display") is not None:
            features.add(
                "reasoning.display_omitted"
                if reasoning["display"] == "omitted"
                else "reasoning.display"
            )
        context = request.get("contextManagement")
        foreign_context = context is not None and any(
            edit.get("type") != "compaction" for edit in context
        )
        if foreign_context:
            features.add("request.context_management")
        input_items = request.get("input")
        marker = is_array(input_items) and any(compaction_marker(item) for item in input_items)
        if marker:
            features.add("responses.context_compaction_marker")
        refused_metadata = carries_refused_metadata(request, provider)
        if refused_metadata:
            features.add("request.metadata")
        issues.extend(
            FidelityIssue.model_validate(
                {
                    "code": loss.code,
                    "path": loss.path,
                    "feature": loss.feature,
                    "reason": loss.reason,
                }
            )
            for loss in evaluate_provider_degradations(profile, features, "best_effort")
        )
        report = apply_provider_degradations(
            profile, features, issues, "best_effort" if fidelity == "best_effort" else "strict"
        )
        failures = [issue for issue in report["issues"] if issue.fidelity == "unsupported"]
        if failures:
            raise FidelityError(failures, "request")
        if foreign_context or marker or refused_metadata:
            request = copy.deepcopy(request)
            if refused_metadata:
                request.pop("metadata", None)
            if foreign_context:
                request.pop("contextManagement", None)
            if marker:
                request["input"] = [
                    item for item in array_value(input_items) if not compaction_marker(item)
                ]
    for control in _NO_RESPONSES_CARRIER:
        if asks_for(request, control):
            refuse("$." + control, "Responses has no native carrier for this control")
    input_issues = stored_instruction_item_issues(request)
    probabilities: Json = request.get("logprobs") or Json()
    include = list(request.get("include") or list[str]())
    if probabilities.get("enabled") is False and "message.output_text.logprobs" in include:
        refuse("$.include", "logprobs requested while disabled")
    if probabilities.get("enabled") is True and "message.output_text.logprobs" not in include:
        include.append("message.output_text.logprobs")
    body = {
        key: copy.deepcopy(value)
        for key, value in request.items()
        if key
        not in {
            "model",
            "input",
            "providerOptions",
            "fidelity",
            "extensions",
            "extra",
            "continuation",
            "promptCache",
            "candidateCount",
            "logprobs",
            "include",
            "streamOptions",
            *_NO_RESPONSES_CARRIER,
        }
        and value is not None
    }
    body = own_fields_to_wire(body)
    for field in ("text", "prompt"):
        if is_object(body.get(field)):
            body[field] = write_item(body[field])
    if is_object(body.get("tool_choice")):
        # Every name in it is the API's.
        body["tool_choice"] = to_wire(body["tool_choice"])
    if is_object(request.get("reasoning")):
        body["reasoning"] = {
            key: copy.deepcopy(value)
            for key, value in request["reasoning"].items()
            if key in {"mode", "effort", "summary", "context"}
        }
    if request.get("tools") is not None:
        body["tools"] = responses_tools(request["tools"], "$.tools")
    if include:
        body["include"] = include
    if probabilities.get("topLogprobs") is not None:
        body["top_logprobs"] = probabilities["topLogprobs"]
    stream_options: Json = request.get("streamOptions") or Json()
    if stream_options.get("includeObfuscation") is not None:
        body["stream_options"] = {"include_obfuscation": stream_options["includeObfuscation"]}
    if provider == "xai":
        body["store"] = False
        include = body.setdefault("include", [])
        if "reasoning.encrypted_content" not in include:
            include.append("reasoning.encrypted_content")
    cache: Json = request.get("promptCache") or Json()
    if "key" in cache:
        body["prompt_cache_key"] = cache["key"]
    if provider != "xai" and "retention" in cache:
        body["prompt_cache_retention"] = cache["retention"]
    if provider != "xai":
        options = {key: cache[key] for key in ("mode", "ttl") if cache.get(key) is not None}
        _merge_responses_fields(options, cache, "$.promptCache")
        if options:
            body["prompt_cache_options"] = options
    if isinstance(request["input"], str):
        if input_issues:
            raise FidelityError(input_issues, "request")
        body["input"] = request["input"]
        return _responses_extensions(body, request)
    if is_object(request["input"]):
        refuse("$.input", request["input"]["type"])
    body["input"] = list[Any]()
    for index, original in enumerate(array_value(request["input"])):
        path = f"$.input[{index}]"
        try:
            if original["type"] == "opaque":
                if original["dialect"] != RESPONSES:
                    refuse(path, "opaque item belongs to another provider dialect")
                body["input"].append(copy.deepcopy(original["data"]))
                continue
            if (
                original["type"] == "reasoning"
                and ("id" not in original or original.get("idSource") == "router")
                and not original.get("summary")
                and all(part["text"] == "" for part in original.get("content", []))
                and original.get("encryptedContent") is None
                and not original.get("providerState")
            ):
                continue
            if public_replay is not None and original["type"] in {"reasoning", "item_reference"}:
                # The gateway admits this public history against the provider it selects.
                replay = public_replay(original)
                if original["type"] == "reasoning" and original.get("idSource") == "router":
                    replay.pop("id", None)
                body["input"].append(replay)
                continue
            # Another gateway takes a name, to judge it against the provider it selects.
            if public_replay is None and holds_only_a_name(original):
                continue
            item: Json = write_item(original)
            if not takes_caller(provider) and not names_caller(original):
                item.pop("caller", None)
            # Another gateway takes the error flag too.
            failed = public_replay is None and item.pop("is_error", None) is True
            if original["type"] in {
                "function_call_output",
                "custom_tool_call_output",
                "computer_call_output",
            }:
                item.pop("created_by", None)
            if original["type"] in {"additional_tools", "tool_search_output"}:
                item["tools"] = responses_tools(original["tools"], path + ".tools")
            if original["type"] in {"additional_tools", "computer_call_output"}:
                item.pop("status", None)
            if original["type"] == "computer_call_output":
                item["output"] = computer_screenshot(original["output"]["source"], path)
            if original["type"] in {"compaction", "context_compaction"}:
                item = {"type": "compaction", "encrypted_content": original["encryptedContent"]}
            if original["type"] == "compaction_trigger":
                if "type" in original["payload"]:
                    refuse(
                        path + ".payload.type", "compaction payload cannot replace the item type"
                    )
                item = {"type": "compaction_trigger", **copy.deepcopy(original["payload"])}
            original_id = original.get("id", "")
            if (
                provider != "xai"
                and xai_reasoning_origin(original)
                and original.get("providerState", [{}])[0].get("type") != "xai.reasoning"
            ):
                raise FidelityError(
                    [
                        FidelityIssue(
                            code="provider.fidelity.openai.foreign_reasoning_state",
                            path=path,
                            feature="xAI reasoning reference",
                            reason=(
                                "The item refers to reasoning xAI returned; "
                                "OpenAI Responses is never sent its id."
                            ),
                        )
                    ],
                    "request",
                )
            if original["type"] == "function_call" and original.get("providerState"):
                (state, *more) = original["providerState"]
                if (
                    public_replay is not None
                    and not more
                    and state["type"] == "google.thought_signature"
                ):
                    # Another gateway takes the signature.
                    item["extra_content"] = {"google": {"thought_signature": state["signature"]}}
                elif fidelity != "best_effort":
                    refuse(path + ".providerState", "signed tool call")
            if original["type"] == "reasoning":
                state = original.get("providerState", [{}])[0]
                if provider == "xai" and state.get("type") == "xai.reasoning":
                    item["encrypted_content"] = state["encryptedContent"]
                elif provider != "xai" and state.get("type") == "openai.reasoning":
                    pass
                elif provider != "xai" and state.get("type") == "xai.reasoning":
                    raise FidelityError(
                        [
                            FidelityIssue(
                                code="provider.fidelity.openai.foreign_reasoning_state",
                                path=path + ".providerState",
                                feature="xAI encrypted reasoning",
                                reason=(
                                    "The item carries xAI encrypted reasoning, "
                                    "which only xAI can read; OpenAI Responses is never sent it."
                                ),
                            )
                        ],
                        "request",
                    )
                elif state.get("type") in {"bedrock.reasoning", "bedrock.redacted_reasoning"}:
                    raise FidelityError(
                        [
                            FidelityIssue(
                                code="provider.fidelity.openai.foreign_reasoning_state",
                                path=path + ".providerState",
                                feature="Bedrock signed reasoning",
                                reason=(
                                    "OpenAI Responses cannot interpret or replay Bedrock "
                                    "Converse signed reasoning."
                                ),
                            )
                        ],
                        "request",
                    )
                elif state and (
                    fidelity != "best_effort" or state.get("type") == "minimax.thinking"
                ):
                    refuse(path + ".providerState", "reasoning state belongs to another provider")
                if not item.get("content"):
                    item.pop("content", None)
                if item.get("encrypted_content") is None:
                    item.pop("encrypted_content", None)
                if provider == "xai" and state.get("type") != "xai.reasoning":
                    item.pop("encrypted_content", None)
                    if str(original_id).startswith("rs_xai_"):
                        item.pop("id", None)
            # An item is taken as completed unless it says otherwise.
            if original["type"] in {"reasoning", "function_call", "function_call_output"} and (
                item.get("status") == "completed"
                or not takes_item_status(original["type"], provider)
            ):
                item.pop("status", None)
            if (
                public_replay is None
                and original["type"] in {"function_call_output", "custom_tool_call_output"}
                and "namespace" not in item
            ):
                item.pop("name", None)
            if item["type"] == "message":
                if public_replay is None:
                    item.pop("name", None)
                content = original.get("content", "")
                item["content"] = (
                    content
                    if isinstance(content, str)
                    else [
                        responses_part(part, at, xai=provider == "xai", cache_policy=cache_policy)
                        for at, part in _located_parts(content, path + ".content")
                    ]
                )
            if provider == "xai" and str(item.get("id", "")).startswith("rs_xai_"):
                item["id"] = re.sub(r"_seg[0-9]+$", "", item["id"][len("rs_xai_") :])
            if original.get("idSource") == "router":
                item.pop("id", None)
            if item["type"] in {"function_call_output", "custom_tool_call_output"} and isinstance(
                item.get("output"), list
            ):
                item["output"] = [
                    responses_part(part, at, xai=provider == "xai", cache_policy=cache_policy)
                    for at, part in _located_parts(original["output"], path + ".output")
                ]
            if failed and isinstance(item["output"], str):
                item["output"] = failed_result_text(item["output"])
            elif failed:
                item["output"] = [{"type": "input_text", "text": "Error:"}, *item["output"]]
            if original["type"] == "reasoning":
                for field in ("content", "summary"):
                    for at, part in enumerate(array_value(item.get(field))):
                        item[field][at] = write_item(part)
                        _merge_responses_fields(item[field][at], part, f"{path}.{field}[{at}]")
            _merge_responses_fields(item, original, path)
            body["input"].append(item)
        except FidelityError as error:
            if provider == "xai":
                raise
            input_issues.extend(error.issues)
    if input_issues:
        raise FidelityError(input_issues, "request")
    return _responses_extensions(body, request)


def _merge_responses_fields(target: Json, source: Json, path: str) -> None:
    raw = object_value(object_value(source.get("extensions")).get(RESPONSES))
    for key, value in raw.items():
        _merge_raw_field(target, key, value, f"{path}.extensions.{RESPONSES}.{key}")


def _responses_extensions(body: Json, request: Json) -> Json:
    for field in ("reasoning", "text", "prompt"):
        if is_object(request.get(field)):
            _merge_responses_fields(body.setdefault(field, {}), request[field], "$." + field)
    # The call sets these itself, after the rest of the body.
    if "stream" in object_value(object_value(request.get("extensions")).get(RESPONSES)):
        refuse(f"$.extensions.{RESPONSES}.stream", "raw stream field")
    for field in ("model", "stream"):
        body.setdefault(field, request.get(field))
    _merge_responses_fields(body, request, "$")
    return body


def computer_screenshot(source: Json, path: str) -> Json:
    if source["type"] == "file_id":
        return {"type": "computer_screenshot", "file_id": source["fileId"]}
    return {"type": "computer_screenshot", "image_url": _source(source, path)}


def responses_part(
    part: Json, path: str, *, xai: bool = False, cache_policy: Json | None = None
) -> Json:
    result = _responses_part_body(part, path, xai=xai, cache_policy=cache_policy)
    _merge_responses_fields(result, part, path)
    return result


def _responses_part_body(part: Json, path: str, *, xai: bool, cache_policy: Json | None) -> Json:
    kind = part["type"]
    marker = (
        {"prompt_cache_breakpoint": {"mode": cache_policy["mode"]}}
        if "promptCacheBreakpoint" in part and cache_policy is not None
        else {}
    )
    if kind == "output_text":
        from tokedex.codecs.public import responses_history_text

        return {**responses_history_text(part), **marker}
    if kind in {"input_text", "refusal", "reasoning_text"}:
        return {**write_item(part), **marker}
    if kind == "output_audio":
        return {name: value for name, value in write_item(part).items() if value is not None}
    source = part.get("source", {})
    if kind == "input_file" and str(source.get("mediaType", "")).strip().lower().startswith(
        "image/"
    ):
        return _responses_part_body(
            {
                "type": "input_image",
                "source": source,
                **({"detail": part["detail"]} if part.get("detail") is not None else {}),
                **(
                    {"promptCacheBreakpoint": part["promptCacheBreakpoint"]}
                    if "promptCacheBreakpoint" in part
                    else {}
                ),
            },
            path,
            xai=xai,
            cache_policy=cache_policy,
        )
    if kind == "input_image":
        return {
            "type": kind,
            **(
                {"file_id": source["fileId"]}
                if source.get("type") == "file_id"
                else {"image_url": _source(source, path)}
            ),
            **({"detail": part["detail"]} if part.get("detail") else Json()),
            **marker,
        }
    if kind == "input_file":
        if source.get("type") == "url":
            return {"type": kind, "file_url": source["url"]}
        if source.get("type") == "file_id":
            return {"type": kind, "file_id": source["fileId"]}
        return {
            "type": kind,
            "filename": part.get("filename") or "file",
            "file_data": source["data"]
            if xai or source.get("mediaType") == "application/octet-stream"
            else _source(source, path),
            **({"mime_type": source["mediaType"]} if xai else {}),
            **({"detail": part["detail"]} if part.get("detail") is not None else {}),
        }
    if kind == "input_audio":
        if source.get("type") != "base64":
            refuse(path, "non-base64 input audio")
        media_type = source.get("mediaType", "")
        audio_format = part.get("format") or {"audio/wav": "wav", "audio/mpeg": "mp3"}.get(
            str(media_type).strip().lower(), media_type
        )
        return {"type": kind, "input_audio": {"data": source["data"], "format": audio_format}}
    refuse(path, kind)
    raise AssertionError("unreachable")


def _chat_request(
    request: Json,
    deployment: Json,
    facts: Json,
    *,
    chat_host: Json | None,
) -> Json:
    host = chat_conventions(deployment, facts, chat_host)
    if host.get("requestFields") is not None:
        _refuse_closed_schema_request(request, host, deployment["providerId"])
    thinking_chunk_replay = host.get("reasoningReplayField") == "thinking-chunk"
    choice = request.get("toolChoice")
    if (
        host.get("requiredToolChoiceRequiresReasoningOff") is True
        and choice == "required"
        and (request.get("reasoning") or Json()).get("effort") != "none"
    ):
        raise FidelityError(
            [
                FidelityIssue(
                    code="provider.constraint.openai_compatible.required_tool_choice_while_thinking",
                    path="$.toolChoice",
                    related_paths=["$.reasoning.effort"],
                    feature="required tool choice while thinking",
                    reason=(
                        "This host does not honour a required tool_choice while it thinks; "
                        'set reasoning effort "none" to force a tool call.'
                    ),
                )
            ],
            "request",
        )
    if host.get("stopRefused") is True and request.get("stop") is not None:
        raise FidelityError(
            [
                FidelityIssue(
                    code="provider.constraint.openai_compatible.stop_refused",
                    path="$.stop",
                    feature="stop sequences",
                    reason="This host refuses stop sequences.",
                )
            ],
            "request",
        )
    if host.get("noneToolChoiceRefused") is True and choice == "none":
        raise FidelityError(
            [
                FidelityIssue(
                    code="provider.constraint.openai_compatible.none_tool_choice_refused",
                    path="$.toolChoice",
                    feature="none tool choice",
                    reason=(
                        'This host refuses a "none" tool_choice; '
                        "send the request without tools instead."
                    ),
                )
            ],
            "request",
        )
    from tokedex.codecs.chat_scope import refuse_host_refused_options, refuse_unbounded_max_tokens

    refuse_unbounded_max_tokens(request, deployment["providerId"], host)
    refuse_host_refused_options(request, deployment["providerId"], host)
    # Vertex can ignore response_format when it precedes model. Reserve the first
    # position here so applying the wire model in encode_request keeps it first.
    body: Json = {"model": deployment["upstreamModelId"], "messages": []}
    messages: list[Json] = body["messages"]
    pending: list[tuple[str, ToolAttachmentNoun, list[tuple[str, Json]]]] = []
    assistant_group: str | None = None
    turns_from = 0
    # A host whose chat template takes system messages only at the start gets one leading
    # system message. A later instruction waits for the next user turn; an assistant turn
    # first ends the turn before it, after any tool results.
    leading_only = host.get("systemMessages") == "leading-only"
    started = False
    hoisted: list[str | list[Json]] = []

    def flush_attachments(following: list[Json] | None = None) -> None:
        if not pending:
            return
        from tokedex.codecs.openai_chat.tool_attachments import (
            tool_attachment_label,
            tool_content_end,
        )

        relocated: list[Json] = []
        for call_id, noun, parts in pending:
            relocated.append({"type": "text", "text": tool_attachment_label(call_id, noun)})
            relocated.extend(_chat_part(part, at, host) for at, part in parts)
            if noun == "content part":
                relocated.append({"type": "text", "text": tool_content_end(call_id)})
        messages.append({"role": "user", "content": [*relocated, *(following or [])]})
        pending.clear()

    def assistant_turn(group: str | None) -> Json:
        nonlocal assistant_group
        if (
            len(messages) == turns_from
            or messages[-1]["role"] != "assistant"
            or assistant_group != group
        ):
            messages.append({"role": "assistant", "content": None})
        assistant_group = group
        return messages[-1]

    def place_before_assistant() -> None:
        if not hoisted:
            return
        if pending:
            flush_attachments(_text_parts(_joined_content(hoisted)))
        elif messages and messages[-1]["role"] == "user":
            messages[-1]["content"] = _joined_content([messages[-1]["content"], *hoisted])
        elif messages and messages[-1]["role"] == "tool":
            messages.append({"role": "user", "content": _joined_content(hoisted)})
        else:
            return
        hoisted.clear()

    def message_content(item: Json, path: str) -> str | list[Json]:
        content = item["content"]
        if item["role"] != "user":
            content = without_breakpoint_parts(content)
        encoded = _host_content(
            content
            if isinstance(content, str)
            else [
                _chat_part(part, at, host)
                for at, part in _located_parts(content, path + ".content")
            ],
            path + ".content",
            host,
        )
        if host.get("requestFields") is not None:
            # A closed schema's system message (Mistral's) takes text chunks only.
            if (
                item["role"] != "user"
                and isinstance(encoded, list)
                and any(chunk.get("type") != "text" for chunk in encoded)
            ):
                _refuse_closed_schema(host, path + ".content", "non-text system content")
        return encoded

    positioned = positioned_items(request)
    if host.get("kimiToolCallIds") is True:
        positioned = _kimi_tool_call_ids(positioned)
    in_input = False
    for item, path in positioned:
        if not in_input and path.startswith("$.input"):
            # Instructions are a history of their own, so what one of their tool results
            # attached goes before the input rather than into its first user message.
            in_input = True
            place_before_assistant()
            flush_attachments()
            turns_from = len(messages)
        kind = item["type"]
        instruction = kind == "message" and item["role"] in {"system", "developer"}
        if leading_only:
            if instruction and started:
                hoist = _without_blank_text(message_content(item, path))
                if hoist is not None:
                    hoisted.append(hoist)
                continue
            started = started or (not instruction and not compaction_marker(item))
            if (
                not instruction
                and not (kind == "message" and item["role"] == "user")
                and kind not in {"function_call_output", "custom_tool_call_output"}
            ):
                place_before_assistant()
        sent_name = (
            item.get("name") if kind == "message" and not omits_message_name(item, host) else None
        )
        if sent_name is None and holds_only_a_name(item):
            continue
        if kind != "function_call_output" and pending:
            if kind == "message" and item["role"] == "user" and sent_name is None:
                content = item["content"]
                flush_attachments(
                    _text_parts(
                        _joined_content(
                            [
                                *hoisted,
                                content
                                if isinstance(content, str)
                                else [
                                    _chat_part(part, at, host)
                                    for at, part in _located_parts(content, path + ".content")
                                ],
                            ]
                        )
                    )
                )
                hoisted.clear()
                assistant_group = None
                continue
            flush_attachments()
        group = item.get("assistantMessageId")
        if kind == "message":
            content = item["content"]
            if item["role"] == "assistant":
                target = assistant_turn(group)
                if host.get("requestFields") is not None:
                    _refuse_closed_schema_assistant(host, item, path)
                if thinking_chunk_replay:
                    _chunk_assistant_text(target, item, path + ".content")
                elif isinstance(content, str):
                    target["content"] = (target.get("content") or "") + content
                else:
                    for at, part in _located_parts(content, path + ".content"):
                        if part["type"] == "output_text":
                            target["content"] = (target.get("content") or "") + part["text"]
                        elif part["type"] == "refusal":
                            if part["refusal"]:
                                target["refusal"] = target.get("refusal", "") + part["refusal"]
                        else:
                            refuse(at, "assistant content has no Chat representation")
                if sent_name is not None:
                    if target.get("name") not in (None, sent_name):
                        refuse(path + ".name", "conflicting assistant names in one group")
                    target["name"] = sent_name
                    # A turn with neither text nor calls was sent as empty text.
                    if holds_only_a_name(item) and not any(
                        other["type"] != "message" and other.get("assistantMessageId") == group
                        for other, _ in positioned
                    ):
                        target["content"] = ""
            else:
                encoded = message_content(item, path)
                role = item["role"]
                if role == "user" and hoisted:
                    encoded = _joined_content([*hoisted, encoded])
                    hoisted.clear()
                if role == "developer":
                    role = host.get("instructionsRole", "developer")
                message: Json = {"role": role, "content": encoded}
                if sent_name is not None:
                    message["name"] = sent_name
                messages.append(message)
                assistant_group = None
        elif kind == "function_call":
            refuse_call_metadata(item, path, "function call metadata/replay state")
            # A closed schema's tool call (Mistral's) has no field for a Gemini thought signature.
            if host.get("requestFields") is not None and item.get("providerState"):
                refuse(path, "function call metadata/replay state")
            call = {
                "id": item["callId"],
                "type": "function",
                "function": {"name": item["name"], "arguments": item["arguments"]},
            }
            state = array_value(item.get("providerState"))
            signature = next(
                (
                    entry["signature"]
                    for entry in state
                    if entry["type"] == "google.thought_signature"
                ),
                None,
            )
            if signature is not None:
                from tokedex.codecs.shared.tool_call_signature import tool_call_signature_extra

                call["extra_content"] = tool_call_signature_extra(signature)
            assistant_turn(group).setdefault("tool_calls", []).append(call)
        elif kind == "function_call_output":
            refuse_call_metadata(item, path, "tool result metadata")
            output = item["output"]
            if isinstance(output, str):
                text = output
            else:
                from tokedex.codecs.openai_chat.tool_attachments import tool_message_text

                text = "".join(part["text"] for part in output if part["type"] == "input_text")
                whole = text_follows_attachment(output)
                attached = (
                    output if whole else [part for part in output if part["type"] != "input_text"]
                )
                if attached and host.get("stringMessageContent") is True:
                    # A tool result's attachments go as content parts, which this host can't take.
                    raise _string_content_refusal(f"{path}.output[{output.index(attached[0])}]")
                if attached:
                    noun: ToolAttachmentNoun = (
                        "content part"
                        if whole
                        else "image"
                        if all(
                            part["type"] == "input_image"
                            or (
                                part["type"] == "input_file"
                                and str(part.get("source", {}).get("mediaType", "")).startswith(
                                    "image/"
                                )
                            )
                            for part in attached
                        )
                        else "attachment"
                    )
                    text = tool_message_text("" if whole else text, len(attached), noun)
                    located = _attached_parts(output, path + ".output", whole=whole)
                    pending.append((item["callId"], noun, located))
            if item.get("isError"):
                text = failed_result_text(text)
            messages.append({"role": "tool", "tool_call_id": item["callId"], "content": text})
            assistant_group = None
        elif kind == "reasoning":
            if _is_chat_echo(item) and not reviewed_chat_implementation(deployment):
                continue
            replay = (
                chat_reasoning_replay(item, encrypted_reasoning_requested(request))
                if host or reviewed_chat_implementation(deployment)
                else None
            )
            feature = None
            if replay == "mismatch":
                path += ".encryptedContent"
                feature = "reasoning encrypted content mismatch"
            elif replay is None and (
                has_summary_text(item) or item.get("encryptedContent") is not None
            ):
                feature = "reasoning summary/encrypted content"
            elif replay is None and (
                "providerState" in item or any("providerState" in part for part in item["content"])
            ):
                path += ".providerState"
                feature = "signed reasoning state"
            if feature is not None:
                raise FidelityError([FidelityIssue(path=path, feature=feature)], "request")
            text = replay["text"] if isinstance(replay, dict) else text_parts(item["content"])
            # An empty or blank thinking chunk replays nothing: Mirror echoes a lone space.
            if thinking_chunk_replay and not text.strip(" \t\n\r"):
                continue
            target = assistant_turn(group)
            if thinking_chunk_replay:
                _append_chunk(
                    target, {"type": "thinking", "thinking": [{"type": "text", "text": text}]}
                )
            else:
                field = host.get("reasoningReplayField", "reasoning_content")
                target[field] = target.get(field, "") + text
        else:
            raise FidelityError(
                [
                    FidelityIssue(
                        path=path, feature=kind, reason="Chat has no exact item representation"
                    )
                ],
                "request",
            )
    place_before_assistant()
    flush_attachments()
    # A merge-leading host reads each leading instruction as its own system turn.
    leading = next(
        (
            index
            for index, message in enumerate(messages)
            if message["role"] not in {"system", "developer"} or message.get("name") is not None
        ),
        len(messages),
    )
    if leading_only or (host.get("systemMessages") == "merge-leading" and leading > 1):
        contents = [message["content"] for message in messages[:leading]] + hoisted
        if contents:
            # Parasail's Llama 4 template reads only a system message's first part.
            joined = _plain_text(_joined_content(contents))
            messages[:leading] = [{"role": "system", "content": joined}]
    if host.get("toolCallFormatInstruction") is True and request.get("tools") and choice != "none":
        instruction = TOOL_CALL_FORMAT_SENTENCE
        if host.get("unfencedToolCalls") is True:
            instruction += "\n\n" + UNFENCED_TOOL_CALL_INSTRUCTION
        first = messages[0] if messages else None
        if first is not None and first["role"] in {"system", "developer"}:
            content = first["content"]
            first["content"] = (
                f"{content}\n\n{instruction}"
                if isinstance(content, str)
                else [*content, {"type": "text", "text": instruction}]
            )
        else:
            role = "system" if leading_only else host.get("instructionsRole", "developer")
            messages.insert(0, {"role": role, "content": instruction})
    if (
        host.get("jsonToolCallFormatInstruction") is True
        and request.get("tools")
        and choice != "none"
    ):
        turn = next((message for message in messages if message["role"] == "user"), None)
        if turn is not None:
            content = turn["content"]
            turn["content"] = (
                f"{JSON_TOOL_CALL_FORMAT_SENTENCE}\n\n{content}"
                if isinstance(content, str)
                else [{"type": "text", "text": JSON_TOOL_CALL_FORMAT_SENTENCE}, *content]
            )
    if host.get("omitBlankToolReasoning") is True:
        for message in messages:
            reasoning = message.get("reasoning_content")
            if (
                is_array(message.get("tool_calls"))
                and isinstance(reasoning, str)
                and not reasoning.strip(" \t\n\r")
            ):
                del message["reasoning_content"]
    if host.get("singleCallTurns") is True:
        messages[:] = _single_call_turns(messages)
    if host.get("toolMessageText") is True:
        for message in messages:
            if (
                message["role"] == "assistant"
                and message.get("content") is None
                and is_array(message.get("tool_calls"))
            ):
                message["content"] = ""
            elif request.get("tools"):
                content = message.get("content")
                if is_array(content) and len(content) > 1:
                    message["content"] = _plain_text(content)
    if thinking_chunk_replay:
        # An assistant turn without a thinking chunk goes as its text, or null.
        for message in messages:
            if message["role"] != "assistant" or not is_array(message.get("content")):
                continue
            chunks: list[Json] = message["content"]
            if not any(chunk["type"] == "thinking" for chunk in chunks):
                message["content"] = "".join(chunk["text"] for chunk in chunks) if chunks else None
    _generation(
        request,
        body,
        {
            "topP": "top_p",
            "maxOutputTokens": "max_completion_tokens",
            "parallelToolCalls": "parallel_tool_calls",
            "topLogprobs": "top_logprobs",
            "frequencyPenalty": "frequency_penalty",
            "presencePenalty": "presence_penalty",
            "logitBias": "logit_bias",
            "stop": "stop",
            "seed": host.get("seedField", "seed"),
            "logprobs": "logprobs",
        },
    )
    if request.get("user") is not None:
        body["user"] = request["user"]
    if request.get("tools") is None:
        body.pop("parallel_tool_calls", None)
    effort = (request.get("reasoning") or Json()).get("effort")
    if effort == "none" and host.get("disableThinkingSwitch"):
        body["enable_thinking"] = False
    elif effort is not None and not (effort == "none" and host.get("reasoningOffByDefault")):
        body["reasoning_effort"] = effort
    forced = named_choice_as_required(request, host)
    explicit_function_strict_default = host.get("explicitFunctionStrictDefault") is True
    hosts: list[Json] = facts.get("openAiCompatibleHosts", [])
    host: Json = next(
        (row for row in hosts if row.get("id", row.get("providerId")) == deployment["providerId"]),
        Json(),
    )
    if host.get("separateReasoningField"):
        body[host["separateReasoningField"]] = True
    cache_hints = request.get("promptCache") or Json()
    if deployment["providerId"] == "openai" or host.get("openAiRequestOptions") is True:
        if cache_hints.get("key") is not None:
            body["prompt_cache_key"] = cache_hints["key"]
        if cache_hints.get("retention") is not None:
            body["prompt_cache_retention"] = cache_hints["retention"]
    # A custom model on a reviewed host's server records that host's cap field.
    output_field = host.get("maxTokensField") or deployment.get("_maxTokensField")
    if output_field and "max_completion_tokens" in body:
        body[output_field] = body.pop("max_completion_tokens")
    if request.get("candidateCount") is not None:
        body["n"] = request["candidateCount"]
    if request.get("tools") is not None:
        wire_tools: list[Json] = []
        for tool_index, tool in enumerate(request["tools"]):
            if tool == {"type": "web_search"} and host.get("webSearchTool") in (
                "deepseek_web_search",
                "orchestrated",
                "web_search",
            ):
                wire_tools.append(
                    {
                        "type": "web_search"
                        if host["webSearchTool"] == "orchestrated"
                        else host["webSearchTool"]
                    }
                )
                continue
            if tool["type"] != "function":
                refuse(f"$.tools[{tool_index}]", "Chat Completions accepts only function tools")
            function: Json = {
                key: tool[key]
                for key in ("name", "description", "parameters", "strict")
                if key in tool
            }
            if explicit_function_strict_default and function.get("strict") is None:
                function["strict"] = False
            wire_tools.append({"type": "function", "function": function})
        body["tools"] = wire_tools
    choice = request.get("toolChoice")
    if choice is not None:
        if is_object(choice) and (
            not isinstance(choice.get("name"), str)
            or choice["type"] != "function"
            and not (choice["type"] == "custom" and host.get("customToolsAsStringFunctions"))
        ):
            refuse("$.toolChoice", choice["type"])
        body["tool_choice"] = (
            {"type": "function", "function": {"name": choice["name"]}}
            if is_object(choice)
            else choice
        )
    if forced is not None:
        selected = [tool for tool in body.get("tools", []) if tool["function"]["name"] == forced]
        if selected:
            body["tools"] = selected
            body["tool_choice"] = "required"
    fmt = (request.get("text") or Json()).get("format")
    if fmt:
        if fmt["type"] not in {"text", "json_object", "json_schema"}:
            refuse("$.text.format", f"Chat Completions has no {fmt['type']} output format")
        body["response_format"] = {"type": fmt["type"]}
        if fmt["type"] == "json_schema":
            body["response_format"]["json_schema"] = {
                key: value for key, value in fmt.items() if key != "type"
            }
    return body


def _refuse_closed_schema_request(request: Json, host: Json, provider: str) -> None:
    """Refuse the canonical fields and raw options a closed request schema has no property for."""
    from tokedex.codecs.chat_scope import chat_passthrough_bags

    fields: list[str] = host["requestFields"]
    issues = [
        *(
            [_closed_schema_issue(host, "$.user", "end-user identifier")]
            if request.get("user") is not None
            else []
        ),
        *(
            [_closed_schema_issue(host, "$.logitBias", "logit bias")]
            if request.get("logitBias") is not None
            else []
        ),
        *(
            _closed_schema_issue(host, f"$.{location}.{namespace}.{key}", f"request field {key}")
            for location, namespace, bag in chat_passthrough_bags(request, CHAT, provider)
            for key in bag
            if key not in fields
        ),
    ]
    if issues:
        raise FidelityError(issues, "request")


def _append_chunk(message: Json, chunk: Json) -> None:
    content = message.get("content")
    message["content"] = [*(content if isinstance(content, list) else []), chunk]


def _refuse_closed_schema_assistant(host: Json, item: Json, path: str) -> None:
    content = item["content"]
    parts: list[Json] = [] if isinstance(content, str) else content
    if any(part["type"] == "refusal" for part in parts):
        _refuse_closed_schema(host, path + ".content", "assistant refusal")


def _chunk_assistant_text(target: Json, item: Json, path: str) -> None:
    """Add an assistant message's text to its turn as one text chunk, beside any thinking."""
    content = item["content"]
    parts: list[Json] = [] if isinstance(content, str) else content
    text: str | None = content if isinstance(content, str) else None
    for at, part in _located_parts(parts, path):
        if part["type"] == "refusal":
            target["refusal"] = target.get("refusal", "") + part["refusal"]
            continue
        if part["type"] != "output_text":
            refuse(at, "assistant content has no Chat representation")
        text = (text or "") + part["text"]
    if text is not None:
        _append_chunk(target, {"type": "text", "text": text})


def _chat_part(part: Json, path: str, host: Json | None = None) -> Json:
    kind = part["type"]
    if kind in {"input_text", "output_text"}:
        return {"type": "text", "text": part["text"]}
    source: Json = part.get("source") or Json()
    media_type = str(source.get("mediaType", "")).strip().lower()
    medium = next((name for name in ("audio", "video") if media_type.startswith(name + "/")), None)
    if kind in {"input_audio", "input_video"} or kind == "input_file" and medium is not None:
        medium = medium or kind.removeprefix("input_")
        shape = (host or Json()).get("mediaInput", {}).get(medium)
        if shape is None or source.get("type") != "base64":
            refuse(path, "unreviewed or non-inline " + medium + " input")
        data_url = _source(source, path)
        if shape == "input-audio":
            audio_format = part.get("format") or {"audio/wav": "wav", "audio/mpeg": "mp3"}.get(
                media_type
            )
            expected = {"wav": "audio/wav", "mp3": "audio/mpeg"}.get(str(audio_format))
            if expected is None or expected != media_type:
                refuse(path, "unsupported or mismatched audio format")
            return {
                "type": "input_audio",
                "input_audio": {"data": source["data"], "format": audio_format},
            }
        if shape == "input-audio-data-url":
            return {"type": "input_audio", "input_audio": {"data": data_url}}
        if shape not in {"audio-url", "video-url"}:
            refuse(path, "unreviewed media input convention")
        field = "audio_url" if shape == "audio-url" else "video_url"
        return {"type": field, field: {"url": data_url}}
    if kind == "input_image" or (kind == "input_file" and media_type.startswith("image/")):
        return {
            "type": "image_url",
            "image_url": {
                "url": _source(source, path),
                **({"detail": part["detail"]} if part.get("detail") is not None else {}),
            },
        }
    if kind == "input_file":
        if source.get("type") == "file_id":
            return {"type": "file", "file": {"file_id": source["fileId"]}}
        if source.get("type") == "base64" and media_type == "application/pdf":
            # A closed schema's file chunk (Mistral's) names a file in the host's own store;
            # it takes no inline bytes.
            if host is not None and host.get("requestFields") is not None:
                _refuse_closed_schema(host, path, "inline PDF")
            return {
                "type": "file",
                "file": {
                    "filename": part.get("filename") or "file",
                    "file_data": _source(source, path),
                },
            }
        if chat_inlined_text_file(part):
            text = _text_file_content(source["data"], path)
            name = html.escape(part.get("filename") or "file", quote=True).replace("&#x27;", "'")
            return {"type": "text", "text": f'<file name="{name}">\n{text}\n</file>'}
        refuse(path, "Chat file input supports inline PDF data and UTF-8 text files only")
    if kind == "refusal":
        refuse(path, "a refusal cannot be replayed as ordinary text")
    refuse(path, f"Chat Completions cannot carry {kind}")
    raise AssertionError("unreachable")


def _text_file_content(data: str, path: str) -> str:
    # Match the gateway's atob and UTF-8 TextDecoder.
    encoded = re.sub(r"[\t\n\f\r ]", "", data)
    if "=" not in encoded:
        encoded += "=" * (-len(encoded) % 4)
    elif len(encoded) % 4 or encoded.endswith("==="):
        refuse(path, "file data is not base64 UTF-8 text")
    try:
        return base64.b64decode(encoded, validate=True).decode("utf-8-sig")
    except ValueError:
        refuse(path, "file data is not base64 UTF-8 text")


def chat_inlined_text_file(part: Json) -> bool:
    source: Json = part.get("source") or Json()
    if part.get("type") != "input_file" or source.get("type") != "base64":
        return False
    essence, *parameters = str(source.get("mediaType", "")).lower().split(";")
    return bool(
        re.fullmatch(
            r"(?:text/[^/\s]+|application/(?:[a-z0-9_.-]+\+)?(?:json|xml|yaml)|application/(?:x-)?(?:yaml|ndjson|jsonl|javascript|ecmascript|typescript|sql|toml|csv|sh))",
            essence.strip(),
        )
    ) and all(
        not parameter.strip().startswith("charset=")
        or bool(re.fullmatch(r'charset="?(?:utf-8|us-ascii)"?', parameter.strip()))
        for parameter in parameters
    )


def project_flat_chat_body(body: Json, dialect: str) -> Json:
    """Use Messages' text shortcut on the caller-routed Chat convenience view."""
    if dialect != MESSAGES:
        return body
    body = copy.deepcopy(body)
    messages: list[Json] = []
    for message in body.get("messages", []):
        content = message.get("content")
        if message.get("role") == "user" and is_array(content):
            boundary = next(
                (index for index, part in enumerate(content) if part["type"] != "tool_result"), 0
            )
            if boundary:
                messages.append({**message, "content": content[:boundary]})
                message = {**message, "content": content[boundary:]}
        messages.append(message)
    body["messages"] = messages
    for message in messages:
        content = message.get("content")
        if (
            is_array(content)
            and len(content) == 1
            and set(content[0]) == {"type", "text"}
            and content[0]["type"] == "text"
        ):
            message["content"] = content[0]["text"]
    return body


def _generation(request: Json, body: Json, mapping: dict[str, str]) -> None:
    for key in {"temperature": "temperature", **mapping}:
        if key in request and request[key] is not None and key != "topLogprobs":
            value = request[key]
            if key == "logprobs" and is_object(value):
                value = value.get("enabled", False)
                if value and request[key].get("topLogprobs") is not None:
                    body[mapping["topLogprobs"]] = request[key]["topLogprobs"]
            elif key == "stop" and isinstance(value, str) and mapping[key] != "stop":
                # Only Chat Completions takes one sequence without a list.
                value = [value]
            body[mapping.get(key, key)] = value


# Controls a model's reviewed wire takes but ignores: the wire field, the signal its profile's
# forward-unhonoured degradation answers, the report code the Chat hosts use for the same loss,
# the canonical path and the feature named in the refusal. An ignored forced tool choice is not
# one: `_messages_request` refuses it under either policy.
_IGNORED_WIRE_CONTROLS: tuple[tuple[str, str, str, str, str], ...] = (
    (
        "parallelToolUse",
        "tools.parallel_false_ignored",
        "provider.degradation.tools.parallel_false_unhonoured",
        "$.parallelToolCalls",
        "disabled parallel tool use",
    ),
    (
        "stopSequences",
        "output.stop_sequences_ignored",
        "provider.degradation.output.stop_sequences_unhonoured",
        "$.stop",
        "stop sequences",
    ),
    (
        "thinkingBudget",
        "reasoning.thinking_budget_ignored",
        "provider.degradation.reasoning.thinking_budget_unhonoured",
        "$.reasoning.budgetTokens",
        "a manual thinking budget",
    ),
    (
        "reasoningEffort",
        "reasoning.effort_ignored",
        "provider.degradation.reasoning.effort_unhonoured",
        "$.reasoning.effort",
        "a named reasoning effort",
    ),
)


def ignored_messages_controls(request: Json, wire: Json) -> list[tuple[str, FidelityIssue]]:
    """The requested controls a Messages wire takes but ignores, each with the signal that
    admits it unhonoured at best effort and the issue that refuses it under strict."""
    stop = request.get("stop")
    reasoning: Json = request.get("reasoning") or {}
    options: Json = (request.get("providerOptions") or Json()).get("anthropic") or Json()
    output_effort = (options.get("outputConfig") or Json()).get("effort")
    requested = {
        "tools.parallel_false_ignored": request.get("parallelToolCalls") is False
        and bool(request.get("tools")),
        "output.stop_sequences_ignored": bool(stop),
        "reasoning.thinking_budget_ignored": reasoning.get("budgetTokens") is not None,
        "reasoning.effort_ignored": any(
            effort not in (None, "none") for effort in (reasoning.get("effort"), output_effort)
        ),
    }
    return [
        (
            signal,
            FidelityIssue(
                code=code,
                path=path,
                feature=feature,
                fidelity="unsupported",
                reason=f'"{request.get("model")}" takes {feature} on the wire but does not '
                "honour it; best effort sends it unchanged.",
            ),
        )
        for field, signal, code, path, feature in _IGNORED_WIRE_CONTROLS
        if wire.get(field) in ("ignored", "absent") and requested[signal]
    ]


def _messages_output_effort(request: Json) -> str | None:
    # Native Messages keeps the effort beside a manual budget in the provider options.
    effort = (request.get("reasoning") or Json()).get("effort")
    if effort is None:
        options: Json = (request.get("providerOptions") or Json()).get("anthropic") or Json()
        effort = (options.get("outputConfig") or Json()).get("effort")
    return effort if isinstance(effort, str) and effort != "none" else None


def thinking_budget_omitted(request: Json, wire: Json) -> bool:
    """Whether a host refusing a thinking budget beside an effort gets adaptive thinking."""
    if wire.get("budgetWithEffort") != "refused":
        return False
    reasoning = request.get("reasoning") or Json()
    paired = ((reasoning.get("extensions") or Json()).get(MESSAGES) or Json()).get("budget_tokens")
    if (
        reasoning.get("mode") == "adaptive"
        and isinstance(paired, (int, float))
        and not isinstance(paired, bool)
    ):
        return True
    return (
        reasoning.get("budgetTokens") is not None and _messages_output_effort(request) is not None
    )


def _messages_prompt(request: Json, deployment: Json, fidelity: str) -> Json:
    body: Json = {"messages": []}
    closed_assistant_groups: set[str] = set()
    for index, item in enumerate(items(request)):
        path = f"$.input[{index}]"
        kind = item["type"]
        # The request analysis reports a marker left out.
        if holds_only_a_name(item) or (fidelity == "best_effort" and compaction_marker(item)):
            continue
        if kind == "message":
            content = item["content"]
            parts = (
                [{"type": "text", "text": content}]
                if isinstance(content, str)
                else [
                    _anthropic_part(part, f"{path}.content[{part_index}]")
                    for part_index, part in enumerate(content)
                ]
            )
            if parts and item.get("promptCacheBreakpoint") is not None:
                parts[-1].update(_cache_control(item["promptCacheBreakpoint"]))
            if item["role"] in {"system", "developer"}:
                if body["messages"]:
                    body["messages"].append({"role": "system", "content": parts})
                elif parts:
                    body.setdefault("system", []).extend(parts)
            else:
                _append_message(
                    body["messages"],
                    item["role"],
                    parts,
                    item.get("assistantMessageId"),
                    closed_assistant_groups=closed_assistant_groups,
                )
        elif kind in {"function_call", "custom_tool_call"}:
            if holds_call_metadata(item) or "providerState" in item:
                raise FidelityError(
                    [FidelityIssue(path=path, feature="function call metadata/replay state")],
                    "request",
                )
            _append_message(
                body["messages"],
                "assistant",
                [
                    {
                        "type": "tool_use",
                        "id": item["callId"],
                        "name": item["name"],
                        "input": {"input": item["input"]}
                        if kind == "custom_tool_call"
                        else json.loads(item["arguments"]),
                        **_cache_control(item.get("promptCacheBreakpoint")),
                    }
                ],
                item.get("assistantMessageId"),
                closed_assistant_groups=closed_assistant_groups,
            )
        elif kind in {"function_call_output", "custom_tool_call_output"}:
            refuse_call_metadata(item, path, "function result metadata")
            output = item["output"]
            output = (
                output
                if isinstance(output, str)
                else [
                    _anthropic_part(part, f"{path}.output[{part_index}]")
                    for part_index, part in enumerate(output)
                ]
            )
            _append_message(
                body["messages"],
                "user",
                [
                    {
                        "type": "tool_result",
                        "tool_use_id": item["callId"],
                        "content": output,
                        **_cache_control(item.get("promptCacheBreakpoint")),
                        **(
                            {"is_error": item["isError"]} if item.get("isError") is not None else {}
                        ),
                    }
                ],
                closed_assistant_groups=closed_assistant_groups,
            )
        elif kind == "reasoning":
            state = item.get("providerState", [{}])[0]
            origin = native_thinking_origin(deployment.get("trustedImplementationId"))
            encrypted = item.get("encryptedContent") is not None
            if state.get("type") == "openai.reasoning" or encrypted:
                raise FidelityError(
                    [
                        FidelityIssue(
                            code="provider.fidelity.anthropic.encrypted_reasoning_replay",
                            path=path
                            + (
                                ".providerState" if "providerState" in item else ".encryptedContent"
                            ),
                            related_paths=[path + ".id"],
                            feature="OpenAI encrypted reasoning or compaction replay state",
                            reason=(
                                "Anthropic cannot interpret or replay OpenAI encrypted "
                                "reasoning or compaction state."
                            ),
                        )
                    ],
                    "request",
                )
            if state.get("type") == "xai.reasoning":
                raise FidelityError(
                    [
                        FidelityIssue(
                            code="provider.fidelity.anthropic.encrypted_reasoning_replay",
                            path=path + ".providerState",
                            related_paths=[path + ".id"],
                            feature="xAI encrypted reasoning replay state",
                            reason="Anthropic cannot interpret or replay xAI encrypted reasoning.",
                        )
                    ],
                    "request",
                )
            if (
                state
                and state.get("type") != origin + ".thinking"
                and not (
                    origin == "anthropic" and state.get("type") == "anthropic.redacted_thinking"
                )
            ):
                raise FidelityError(
                    [
                        FidelityIssue(
                            path=path + ".providerState", feature="foreign signed reasoning state"
                        )
                    ],
                    "request",
                )
            if not state and item.get("summary"):
                raise FidelityError(
                    [
                        FidelityIssue(
                            code="provider.fidelity.anthropic.reasoning_summary_replay",
                            path=path + ".summary",
                            related_paths=[path + ".id"],
                            feature="OpenAI reasoning-summary replay",
                            reason=(
                                "Anthropic cannot replay an OpenAI Responses reasoning-summary "
                                "item as native history."
                            ),
                        )
                    ],
                    "request",
                )
            if any("providerState" in part for part in item.get("content", [])):
                raise FidelityError(
                    [
                        FidelityIssue(
                            path=path + ".content",
                            feature="content-level replay state on Anthropic reasoning",
                        )
                    ],
                    "request",
                )
            if not state:
                block = {"type": "thinking", "thinking": text_parts(item.get("content"))}
            elif origin == "anthropic" and state.get("type") == "anthropic.redacted_thinking":
                if item["content"]:
                    raise FidelityError(
                        [
                            FidelityIssue(
                                path=path + ".content",
                                feature="redacted Anthropic thinking with ordinary content",
                            )
                        ],
                        "request",
                    )
                block = {"type": "redacted_thinking", "data": state["data"]}
            elif state.get("type") == origin + ".thinking":
                if len(item["content"]) > 1:
                    raise FidelityError(
                        [
                            FidelityIssue(
                                path=path + ".content",
                                feature="signed Anthropic thinking block shape",
                            )
                        ],
                        "request",
                    )
                block = {
                    "type": "thinking",
                    "thinking": text_parts(item.get("content") or item.get("summary")),
                    "signature": state["signature"],
                }
            else:
                refuse(
                    path + ".providerState",
                    "Anthropic replay requires its original signed thinking state",
                )
                raise AssertionError("unreachable")
            _append_message(
                body["messages"],
                "assistant",
                [block],
                item.get("assistantMessageId"),
                closed_assistant_groups=closed_assistant_groups,
            )
        elif kind == "web_search_call":
            pair = native_search(item)
            if pair is None:
                refuse(path, "missing native web search result")
            _append_message(
                body["messages"],
                "assistant",
                [copy.deepcopy(block) for block in pair],
                item.get("assistantMessageId"),
                closed_assistant_groups=closed_assistant_groups,
            )
        elif kind == "opaque":
            if item["dialect"] != MESSAGES or not item.get("assistantMessageId"):
                refuse(path, "opaque item has no matching Anthropic assistant carrier")
            _append_message(
                body["messages"],
                "assistant",
                [copy.deepcopy(item["data"])],
                item.get("assistantMessageId"),
                closed_assistant_groups=closed_assistant_groups,
            )
        else:
            _refuse_item(item, path, f"Anthropic Messages cannot carry {kind}")
    for message in body["messages"]:
        message.pop("assistantMessageId", None)
    metadata: Json = request.get("metadata") or {}
    if metadata.keys() - {"user_id"}:
        refuse("$.metadata", "Anthropic metadata keys other than user_id")
    user = request.get("user")
    if "user_id" in metadata and user is not None and metadata["user_id"] != user:
        refuse("$.user", "conflicting Anthropic metadata.user_id")
    user = metadata.get("user_id") if user is None else user
    if user is not None:
        body["metadata"] = {"user_id": user}
    if "contextManagement" in request:
        edits = request["contextManagement"]
        body["context_management"] = (
            None if edits is None else {"edits": [own_fields_to_wire(edit) for edit in edits]}
        )
    _generation(
        request,
        body,
        {
            "topP": "top_p",
            "topK": "top_k",
            "stop": "stop_sequences",
            "serviceTier": "service_tier",
        },
    )
    return body


def messages_thinking(request: Json, deployment: Json, facts: Json) -> Json:
    """Project thinking and its output ceiling for both admission and encoding."""
    body: Json = {}
    if request.get("maxOutputTokens") is not None:
        body["max_tokens"] = request["maxOutputTokens"]
    else:
        ceiling = deployment.get("limits", {}).get("maxOutputTokens")
        if ceiling is not None:
            body["max_tokens"] = ceiling
        elif not deployment.get("_countTokens"):
            refuse("$.maxOutputTokens", "Anthropic requires a configured output ceiling")
    max_tokens: int | float | None = body.get("max_tokens")
    reasoning = request.get("reasoning") or Json()
    wire = deployment.get("native", {}).get("messagesWire", {})
    effort = reasoning.get("effort")
    budget = reasoning.get("budgetTokens")
    extension = (reasoning.get("extensions") or Json()).get(MESSAGES)
    paired_budget = (extension or Json()).get("budget_tokens")
    if (
        reasoning.get("mode") == "adaptive"
        and isinstance(paired_budget, (int, float))
        and not isinstance(paired_budget, bool)
    ):
        reasoning = copy.deepcopy(reasoning)
        extension = copy.deepcopy(extension)
        assert extension is not None
        extension.pop("budget_tokens")
        if wire.get("adaptiveThinking", "accepted") != "accepted":
            reasoning["mode"] = "manual"
            budget = paired_budget
            if wire.get("outputEffort", "accepted") == "absent":
                effort = None
    if budget is not None and thinking_budget_omitted(request, wire):
        # The host refuses the pair, so it gets adaptive thinking at the effort.
        if wire.get("adaptiveThinking", "accepted") != "accepted":
            refuse(
                "$.reasoning.budgetTokens",
                "a thinking budget beside an output effort, on a host that takes neither"
                " the pair nor adaptive thinking",
            )
        reasoning = {key: value for key, value in reasoning.items() if key != "budgetTokens"}
        reasoning["mode"] = "adaptive"
        budget = None
    if effort == "none":
        if reasoning.get("mode") is not None:
            refuse("$.reasoning.mode", "thinking mode with reasoning effort none")
        if budget is not None:
            refuse("$.reasoning.budgetTokens", "thinking budget with reasoning effort none")
        # The shared rule names each raw Responses field.
        if (reasoning.get("extensions") or Json()).keys() - {RESPONSES}:
            refuse("$.reasoning.extensions", "reasoning extension with reasoning effort none")
    if reasoning.get("mode") == "adaptive" and budget is not None:
        refuse("$.reasoning", "adaptive thinking with a manual token budget")
    if reasoning.get("mode") == "manual" and budget is None:
        refuse("$.reasoning.budgetTokens", "manual thinking without a token budget")
    output_effort = _messages_output_effort(request)
    if (
        output_effort is not None
        and output_effort == wire.get("refusedEffortWithThinking")
        and (reasoning.get("mode") == "adaptive" or budget is not None)
    ):
        refuse("$.reasoning.effort", f'output effort "{output_effort}" alongside a thinking block')
    if effort == "none" or reasoning.get("mode") == "disabled":
        body["thinking"] = {"type": "disabled"}
    elif budget is not None:
        if budget < 1024 or (max_tokens is not None and budget >= max_tokens):
            refuse(
                "$.reasoning.budgetTokens",
                "Anthropic thinking budget must be at least 1024 and below maxOutputTokens",
            )
        minimum = wire.get("minimumThinkingBudgetWithoutEffort")
        if minimum is not None and budget < minimum and output_effort is None:
            refuse(
                "$.reasoning.budgetTokens",
                f"thinking budget without an output effort must be at least {minimum}",
            )
        body["thinking"] = {"type": "enabled", "budget_tokens": budget}
    elif reasoning.get("mode") == "adaptive" or (
        effort and wire.get("outputEffort", "accepted") != "accepted"
    ):
        if (
            reasoning.get("mode") == "adaptive"
            and wire.get("adaptiveThinking", "accepted") == "accepted"
        ):
            body["thinking"] = {"type": "adaptive"}
        else:
            reviewed: Json = facts.get("anthropic") or load_provider_facts()["anthropic"]
            ladder: Json = reviewed["manualEffortBudgetTokens"]
            selected_effort = effort or reviewed["adaptiveDefaultEffort"]
            tier = ladder.get(selected_effort)
            if tier is None:
                # Above the manual ladder the wire must still carry the exact
                # output effort. Only the adaptive budget uses the top tier.
                if (
                    not isinstance(effort, str)
                    or wire.get("outputEffort") != "accepted"
                    or wire.get("adaptiveThinking") != "absent"
                    or wire.get("thinkingBlock") != "accepted"
                ):
                    refuse(
                        "$.reasoning.effort", "effort exceeds this model's manual-thinking domain"
                    )
                tier = max(ladder.values())
            ceiling = tier if max_tokens is None else min(tier, max_tokens - 1)
            available = [number for number in ladder.values() if number <= ceiling]
            if not available:
                refuse("$.maxOutputTokens", "output maximum leaves no room for thinking")
            body["thinking"] = {"type": "enabled", "budget_tokens": max(available)}
    if "display" in reasoning:
        if body.get("thinking", {}).get("type", "disabled") != "disabled":
            body["thinking"]["display"] = reasoning["display"]
        elif reasoning["display"] is not None:
            refuse("$.reasoning.display", "Anthropic thinking display without a thinking mode")
    if (
        "thinking" not in body
        and wire.get("omittedReasoning") == "adaptive"
        and effort != "none"
        and extension is None
    ):
        body["thinking"] = {"type": "adaptive"}
        if "display" in reasoning:
            body["thinking"] |= {"display": None}
    if extension is not None:
        if "thinking" not in body:
            refuse(
                "$.reasoning.extensions.anthropic.messages",
                "reasoning extension without an Anthropic thinking mode",
            )
        for key, value in extension.items():
            if key in body["thinking"]:
                refuse(
                    "$.reasoning.extensions.anthropic.messages." + key,
                    "canonical field override",
                )
            body["thinking"][key] = copy.deepcopy(value)
    if effort not in (None, "none") and wire.get("outputEffort", "accepted") == "accepted":
        # Claude has no `minimal`, and `low` is its lowest.
        body["output_config"] = {"effort": "low" if effort == "minimal" else effort}
    set_thinking_budget_field(body, wire)
    return body


def _messages_tool(tool: Json, path: str) -> Json:
    # Claude has one search tool, whichever of the two names a caller asks for it by.
    if tool["type"] in {"web_search", "web_search_preview"}:
        options = messages_search_options(tool)
        if options is None:
            refuse(path, "unsupported web search controls")
        return {"type": MESSAGES_SEARCH_TOOL, "name": "web_search", **options}
    if tool["type"] != "function":
        refuse(path, "unsupported Anthropic hosted tool")
    return {
        "name": tool["name"],
        **({"description": tool["description"]} if tool.get("description") is not None else {}),
        "input_schema": tool.get("parameters", {"type": "object"}),
        **({"strict": tool["strict"]} if tool.get("strict") is not None else {}),
        **_cache_control(tool.get("promptCacheBreakpoint")),
    }


def set_thinking_budget_field(body: Json, wire: Json) -> None:
    thinking: Json = body.get("thinking") or {}
    budget = thinking.get("budget_tokens")
    if (
        wire.get("thinkingBudgetField") == "extra_params.thinking_token_budget"
        and thinking.get("type") == "enabled"
        and budget is not None
    ):
        body["extra_params"] = {
            "thinking_token_budget": budget,
            **(body.get("extra_params") or {}),
        }


def _messages_request(
    request: Json,
    deployment: Json,
    facts: Json,
    fidelity: str,
) -> Json:
    body = _messages_prompt(request, deployment, fidelity)
    body.update(messages_thinking(request, deployment, facts))
    wire = deployment.get("native", {}).get("messagesWire", {})
    if request.get("tools") is not None:
        body["tools"] = [
            _messages_tool(tool, f"$.tools[{index}]") for index, tool in enumerate(request["tools"])
        ]
    choice = request.get("toolChoice")
    if wire.get("webSearchClient") == "cli":
        for tool_index, tool in enumerate(body.get("tools", [])):
            if tool.get("type") != MESSAGES_SEARCH_TOOL:
                continue
            if (
                choice not in (None, "auto")
                or "allowed_domains" in tool
                or "blocked_domains" in tool
            ):
                refuse(
                    f"$.tools[{tool_index}]",
                    "web search with domain filters or non-automatic tool choice",
                )
            system = body.setdefault("system", [])
            text = "x-anthropic-billing-header: cc_entrypoint=cli;"
            if not system or system[0].get("text") != text:
                system.insert(0, {"type": "text", "text": text})
    if choice is not None:
        if choice == {"type": "web_search"}:
            if wire.get("toolChoice") is not None or not any(
                t["type"] == "web_search" for t in array_value(request.get("tools"))
            ):
                refuse("$.toolChoice", "named web search requires an honoured choice")
            choice = {"type": "function", "name": "web_search"}
        if is_object(choice) and (
            choice["type"] not in {"function", "custom"} or not isinstance(choice.get("name"), str)
        ):
            refuse("$.toolChoice", choice["type"])
        tool_choice_support = wire.get("toolChoice")
        # An ignored forced choice is refused too: a text answer cannot stand in for the call.
        if tool_choice_support in ("ignored", "refused", "unsupported") and (
            is_object(choice) or choice == "required"
        ):
            refuse(
                "$.toolChoice",
                "a forced tool choice, which this model refuses"
                if tool_choice_support == "refused"
                else "a forced tool choice, which this model does not honour"
                if tool_choice_support == "ignored"
                else "a forced tool choice outside the reviewed Messages contract",
            )
        body["tool_choice"] = (
            {"type": "tool", "name": choice["name"]}
            if is_object(choice)
            else {"type": "any" if choice == "required" else choice}
        )
    if request.get("parallelToolCalls") is not None and request.get("tools"):
        selected_choice = body.setdefault("tool_choice", {"type": "auto"})
        if selected_choice["type"] != "none":
            selected_choice["disable_parallel_tool_use"] = not request["parallelToolCalls"]
    body.pop("parallelToolCalls", None)
    fmt = (request.get("text") or Json()).get("format")
    if fmt and fmt["type"] not in {"text", "json_schema"}:
        refuse("$.text.format", "Anthropic requires a JSON schema for structured output")
    if fmt and fmt["type"] == "json_schema":
        body.setdefault("output_config", {})["format"] = {
            "type": "json_schema",
            "schema": fmt["schema"],
        }
    hint = request.get("promptCache")
    place_system_messages(body)
    verbosity = (request.get("text") or Json()).get("verbosity")
    if verbosity is not None:
        instruction = {
            "low": "Keep the response concise.",
            "medium": "Use a moderate level of detail.",
            "high": "Provide a detailed response.",
        }[verbosity]
        body.setdefault("system", []).append({"type": "text", "text": instruction})
    if hint is not None and (target := _messages_cache_target(body)) is not None:
        target["cache_control"] = _messages_cache_hint_control(hint)
    return body


def _cache_control(breakpoint: Json | None) -> Json:
    if breakpoint is None:
        return {}
    return {
        "cache_control": {
            **object_value(object_value(breakpoint.get("extensions")).get(MESSAGES)),
            "type": "ephemeral",
            **({"ttl": breakpoint["ttl"]} if "ttl" in breakpoint else {}),
        }
    }


def _messages_cache_target(body: Json) -> Json | None:
    messages = array_value(body.get("messages"))
    system = array_value(body.get("system"))
    target = (
        messages[-1]["content"][-1]
        if messages and messages[-1]["content"]
        else system[-1]
        if system
        else None
    )
    return target if is_object(target) else None


def _messages_cache_hint_control(hint: Json) -> Json:
    # Transport hints supply a TTL, not the extensible native breakpoint carrier.
    return {
        "type": "ephemeral",
        **({"ttl": hint["ttl"]} if hint.get("ttl") is not None else {}),
    }


def messages_cache_hint_mapped(hint: Json, body: Json) -> bool:
    """Check explicit native cache placement, including the empty-input no-op."""
    target = _messages_cache_target(body)
    return target is None or target.get("cache_control") == _messages_cache_hint_control(hint)


def _with_messages_breakpoints(request: Json, custom_names: frozenset[str]) -> Json:
    """The request with the breakpoints Claude needs to cache a conversation at all.

    Claude caches only up to a breakpoint, and other client APIs have nowhere to put one. They go
    on the last leading instruction, the last function tool and the end of the two user turns
    before the newest one. A tool result is part of a user turn, so an agent loop reads back
    everything up to its last round. A request with any caching wish of its own is left alone.

    The turns are the caller's own, so this runs before anything is left out of the conversation.
    """
    lanes = [
        object_value(object_value(object_value(request.get("providerOptions")).get("other"))),
        object_value(request.get("extensions")),
    ]
    if (
        request.get("promptCache") is not None
        or foreign_breakpoints(request)
        or any(
            {"cache_control", "cacheControl"} & object_value(lane.get(name)).keys()
            for lane, name in zip(lanes, ("anthropic", MESSAGES), strict=True)
        )
    ):
        return request
    history = positioned_items(request)
    last_system: int | None = None
    for index, (item, _path) in enumerate(history):
        if _instructs(item):
            last_system = index
        elif item["type"] != "context_compaction":
            break
    # A custom tool's result starts no turn of its own to mark, though it ends the one before.
    runs: list[int] = []
    open_run = False
    for index, (item, _path) in enumerate(history):
        if item["type"] == "context_compaction" or _instructs(item):
            continue
        user = item.get("role") == "user" or item["type"] == "function_call_output"
        if user and open_run:
            runs[-1] = index
        elif user:
            runs.append(index)
        open_run = user
    marked = {index for index in runs[:-1][-2:] if _markable(history[index][0])}
    if last_system is not None and _markable(history[last_system][0], text_only=True):
        marked.add(last_system)
    request = dict(request)
    for index in marked:
        item, path = history[index]
        item = _with_breakpoint(item)
        field, _, position = path.removeprefix("$.").partition("[")
        if position:
            request[field] = [*request[field]]
            request[field][int(position.removesuffix("]"))] = item
        else:
            request[field] = [item]
    tools = array_value(request.get("tools"))
    for index in reversed(range(len(tools))):
        # A custom tool sent as a function is not one of the caller's own functions.
        if tools[index]["type"] == "function" and tools[index]["name"] not in custom_names:
            request["tools"] = [*tools]
            request["tools"][index] = {**tools[index], "promptCacheBreakpoint": _BREAKPOINT}
            break
    return request


_BREAKPOINT = {"type": "prompt_cache_breakpoint"}


def _instructs(item: Json) -> bool:
    return item["type"] == "message" and item["role"] in {"system", "developer"}


def _markable(item: Json, *, text_only: bool = False) -> bool:
    content = item.get("output") if item["type"] == "function_call_output" else item["content"]
    if not content or isinstance(content, str) or item["type"] == "function_call_output":
        return bool(content)
    # Claude refuses a breakpoint on an empty text block.
    last = content[-1]
    if last["type"] == "input_text":
        return bool(last["text"])
    return not text_only and last["type"] in {"input_image", "input_file"}


def _with_breakpoint(item: Json) -> Json:
    if item["type"] == "function_call_output":
        return {**item, "promptCacheBreakpoint": _BREAKPOINT}
    content = item["content"]
    if isinstance(content, str):
        content = [{"type": "input_text", "text": content}]
    return {
        **item,
        "content": [*content[:-1], {**content[-1], "promptCacheBreakpoint": _BREAKPOINT}],
    }


def _append_message(
    messages: list[Json],
    role: str,
    parts: list[Json],
    assistant_message_id: str | None = None,
    *,
    closed_assistant_groups: set[str],
) -> None:
    if (
        messages
        and messages[-1]["role"] == role
        and (role != "assistant" or messages[-1].get("assistantMessageId") == assistant_message_id)
    ):
        messages[-1]["content"].extend(parts)
    else:
        if role == "assistant" and assistant_message_id in closed_assistant_groups:
            raise FidelityError(
                [FidelityIssue(path="$.input", feature="split assistantMessageId group")], "request"
            )
        if messages and messages[-1]["role"] == "assistant":
            previous = messages[-1].get("assistantMessageId")
            if previous is not None:
                closed_assistant_groups.add(previous)
        messages.append(
            {
                "role": role,
                "content": parts,
                **(
                    {"assistantMessageId": assistant_message_id}
                    if role == "assistant" and assistant_message_id is not None
                    else {}
                ),
            }
        )


def _anthropic_part(part: Json, path: str) -> Json:
    if part["type"] in {"input_text", "output_text"}:
        result = {"type": "text", "text": part["text"]}
        if part.get("annotations"):
            result["citations"] = [annotation["citation"] for annotation in part["annotations"]]
    elif part["type"] in {"input_image", "input_file"}:
        source = part["source"]
        image = part["type"] == "input_image" or (
            (source.get("mediaType") or "").strip().lower().startswith("image/")
        )
        if source["type"] == "file_id":
            native_source: Json = {"type": "file", "file_id": source["fileId"]}
        elif source["type"] == "url":
            native_source = {"type": "url", "url": source["url"]}
        elif not image and source["mediaType"].strip().lower() != "application/pdf":
            if not chat_inlined_text_file(part):
                refuse(path, "Anthropic documents accept PDF or UTF-8 text")
            native_source = {
                "type": "text",
                "media_type": "text/plain",
                "data": _text_file_content(source["data"], path),
            }
        else:
            native_source = {
                "type": "base64",
                "media_type": source["mediaType"],
                "data": source["data"],
            }
        result = {
            "type": "image" if image else "document",
            "source": native_source,
        }
        if not image and part.get("filename"):
            result["title"] = part["filename"]
    else:
        refuse(path, f"Anthropic cannot carry {part['type']}")
        raise AssertionError("unreachable")
    result.update(_cache_control(part.get("promptCacheBreakpoint")))
    return result


def prepare_anthropic_chat_structured(
    request: ChatRequest, canonical: Json
) -> tuple[Json, str | None]:
    """Express the Anthropic Chat convenience schema through its public tool contract."""
    response_format = request.model_dump(by_alias=True, exclude_none=True).get("responseFormat")
    if not is_object(response_format):
        return canonical, None
    if request.tools:
        refuse("$.tools", "Anthropic Chat structured output cannot be combined with tools")
    name = response_format.get("name", "extract_structured_output")
    prepared = copy.deepcopy(canonical)
    prepared.pop("text", None)
    prepared["tools"] = [
        {
            "type": "function",
            "name": name,
            "description": response_format.get(
                "description",
                "Use this tool to emit a response that matches the provided JSON schema.",
            ),
            "parameters": response_format["jsonSchema"],
            **(
                {"strict": response_format["strict"]}
                if response_format.get("strict") is not None
                else {}
            ),
        }
    ]
    prepared["toolChoice"] = {"type": "function", "name": name}
    prepared["parallelToolCalls"] = False
    return prepared, name


def project_anthropic_chat_structured(response: ChatResponse, name: str | None) -> ChatResponse:
    if name is None:
        return response
    matching = next((call for call in response.tool_calls if call.name == name), None)
    if matching is None:
        matching = next(iter(response.tool_calls), None)
    if matching is None:
        raise FidelityError(
            [FidelityIssue(path="$.output", feature="missing structured-output tool call")]
        )
    return response.model_copy(
        update={
            "text": json.dumps(matching.arguments, ensure_ascii=False, separators=(",", ":")),
            "tool_calls": [],
            "finish_reason": "stop",
        }
    )


def google_unsigned_replayed_calls(request: Json, model: str | None = None) -> set[str]:
    """A turn is proven by its first call, or its same-model unsigned replay marker."""
    seen: set[str] = set()
    unsigned: set[str] = set()
    names: set[str] = set()
    target = (model or request["model"]).removeprefix("models/")
    for item in items(request):
        if (
            item["type"] == "function_call_output"
            and item.get("name") is None
            and item["callId"] not in names
        ):
            break
        if item["type"] != "function_call":
            continue
        try:
            _google_arguments(item, "$.input")
            _google_signature(item, "$.input")
        except FidelityError:
            break
        names.add(item["callId"])
        group = item.get("assistantMessageId", "")
        if group in seen:
            continue
        seen.add(group)
        state = array_value(item.get("providerState"))
        if any(
            entry.get("type") == "google.thought_signature" and entry.get("signature")
            for entry in state
        ):
            continue
        returned = item.get("extensions", {}).get("google.gemini", {}).get("returnedUnsigned")
        if isinstance(returned, str):
            returned = returned.removeprefix("models/")
            if returned == target or (
                returned.startswith(target) and re.fullmatch(r"-\d+", returned[len(target) :])
            ):
                continue
        unsigned.add(group)
    return unsigned


def _google_arguments(item: Json, path: str) -> Json:
    try:
        args = json.loads(item["arguments"] or "{}")
        # Overflowed JSON numbers are non-finite too.
        json.dumps(args, allow_nan=False)
    except ValueError:
        raise FidelityError(
            [
                FidelityIssue(
                    path=path + ".arguments", feature="malformed/non-finite function arguments"
                )
            ],
            "request",
        ) from None
    if not is_object(args):
        raise FidelityError(
            [FidelityIssue(path=path + ".arguments", feature="non-object function arguments")],
            "request",
        )
    return args


def _google_signature(item: Json, path: str, *, owner_path: str | None = None) -> str | None:
    states = item.get("providerState")
    if states is None:
        return None
    owner_path = owner_path or path
    reason = "Google requires exactly one thoughtSignature replay state"
    if len(states) == 1:
        state = states[0]
        if (
            state.get("type") == "google.thought_signature"
            and isinstance(state.get("signature"), str)
            and state["signature"] != ""
            and state.get("encoding") == "base64"
        ):
            return str(state["signature"])
        reason = "the replay state is not a valid Google thoughtSignature carrier"
    raise FidelityError(
        [
            FidelityIssue(
                code="provider.fidelity.google.thought_signature_replay",
                path=path + ".providerState",
                related_paths=[owner_path + ".assistantMessageId", owner_path + ".id"],
                feature="Google thought-signature replay",
                reason=reason,
            )
        ],
        "request",
    )


def _refuse_google_generation_controls(request: Json, deployment: Json, facts: Json) -> None:
    """Refuse the generation controls the catalogue reviews the Gemini model as refusing."""
    model = deployment.get("upstreamModelId") or request.get("model")
    refused = dict(facts.get("google", {}).get("refusedControls", [])).get(model, [])

    def issue(path: str, feature: str, reason: str) -> FidelityIssue:
        return FidelityIssue(
            code="provider.google.generation_control_refused",
            path=path,
            feature=feature,
            reason=reason,
        )

    issues: list[FidelityIssue] = []
    if "penalties" in refused:
        for field, feature in (
            ("presencePenalty", "presence penalty"),
            ("frequencyPenalty", "frequency penalty"),
        ):
            # Zero is no penalty, and the encoder leaves it out.
            if request.get(field):
                issues.append(
                    issue(
                        f"$.{field}",
                        feature,
                        "This Gemini model refuses presence and frequency penalties.",
                    )
                )
    logprobs = request.get("logprobs")
    # Turning logprobs off asks for nothing the model refuses.
    if (
        "logprobs" in refused
        and is_object(logprobs)
        and (logprobs.get("enabled") is True or logprobs.get("topLogprobs") is not None)
    ):
        issues.append(
            issue("$.logprobs", "logprobs", "This Gemini model refuses log probabilities.")
        )
    if issues:
        raise FidelityError(issues, "request")


def holds_anthropic_reasoning(item: Json) -> bool:
    states = array_value(item.get("providerState")) or [{}]
    return item["type"] == "reasoning" and states[0].get("type") in {
        "anthropic.thinking",
        "anthropic.redacted_thinking",
    }


def _summary_repeats_reasoning(item: Json) -> bool:
    summary = "".join(part.get("text", "") for part in item.get("summary", []))
    return summary == "".join(part.get("text", "") for part in item.get("content", []))


GOOGLE_REQUEST_V1 = "google.generate-content.request.v1"
SERIAL_TOOL_INSTRUCTION = "Call at most one function before receiving its result."


def _google_request(request: Json, deployment: Json, facts: Json, fidelity: str = "strict") -> Json:
    body: Json = {"contents": [], "generationConfig": {}}
    unsigned = google_unsigned_replayed_calls(request, deployment.get("upstreamModelId"))
    names: dict[str, str] = {}
    provider_call_ids: set[str] = set()
    anthropic_replay_issue = (
        "provider.fidelity.google.foreign_reasoning_replay",
        "Anthropic signed reasoning replay state",
        "Gemini cannot interpret or replay an Anthropic thinking block "
        "echoed through the Responses dialect.",
    )
    openai_replay_issue = (
        "provider.fidelity.google.encrypted_reasoning_replay",
        "OpenAI encrypted reasoning or compaction replay state",
        "Gemini cannot interpret or replay OpenAI encrypted reasoning or compaction state.",
    )
    replay_issues = {
        "minimax.thinking": (
            "provider.fidelity.google.foreign_reasoning_replay",
            "MiniMax signed reasoning replay state",
            "Gemini cannot interpret or replay MiniMax signed thinking.",
        ),
        "anthropic.thinking": anthropic_replay_issue,
        "anthropic.redacted_thinking": anthropic_replay_issue,
        "xai.reasoning": (
            "provider.fidelity.google.encrypted_reasoning_replay",
            "xAI encrypted reasoning replay state",
            "Gemini cannot interpret or replay xAI encrypted reasoning.",
        ),
        "openai.reasoning": openai_replay_issue,
        **dict.fromkeys(
            ("bedrock.reasoning", "bedrock.redacted_reasoning"),
            (
                "provider.fidelity.google.foreign_reasoning_replay",
                "Bedrock signed reasoning replay state",
                "Gemini cannot interpret or replay Bedrock Converse signed reasoning.",
            ),
        ),
    }
    if request.get("candidateCount") is not None:
        body["generationConfig"]["candidateCount"] = request["candidateCount"]
    for index, item in enumerate(items(request)):
        path = f"$.input[{index}]"
        kind = item["type"]
        # The request analysis reports a marker left out.
        if holds_only_a_name(item) or (fidelity == "best_effort" and compaction_marker(item)):
            continue
        if kind == "message":
            content = item["content"]
            parts = (
                [{"text": content}]
                if isinstance(content, str)
                else [
                    _google_part(part, at, owner_path=path)
                    for at, part in _located_parts(content, path + ".content")
                ]
            )
            if item["role"] in {"system", "developer"}:
                body.setdefault("systemInstruction", {"parts": []})["parts"].extend(parts)
            else:
                _append_google(
                    body["contents"],
                    "model" if item["role"] == "assistant" else "user",
                    parts,
                    assistant_message_id=item.get("assistantMessageId"),
                )
        elif kind == "function_call":
            refuse_call_metadata(item, path, "function call namespace/caller")
            names[item["callId"]] = item["name"]
            part: Json = {
                "functionCall": {"name": item["name"], "args": _google_arguments(item, path)}
            }
            if item.get("callIdSource") == "provider":
                part["functionCall"]["id"] = item["callId"]
                provider_call_ids.add(item["callId"])
            signature = _google_signature(item, path)
            if signature is not None:
                part["thoughtSignature"] = signature
            elif item.get("assistantMessageId", "") in unsigned:
                if fidelity == "strict":
                    raise FidelityError(
                        [
                            FidelityIssue(
                                code="provider.fidelity.google.thought_signature_replay",
                                path=path + ".providerState",
                                related_paths=[path + ".assistantMessageId", path + ".id"],
                                feature="Google thought-signature replay",
                                reason=(
                                    "Google requires the original thoughtSignature "
                                    "on replayed model output"
                                ),
                            )
                        ],
                        "request",
                    )
                part["thoughtSignature"] = base64.b64encode(
                    b"skip_thought_signature_validator"
                ).decode()
            _append_google(
                body["contents"],
                "model",
                [part],
                assistant_message_id=item.get("assistantMessageId"),
            )
        elif kind == "function_call_output":
            refuse_call_metadata(item, path, "function result metadata")
            name = names.get(item["callId"], item.get("name"))
            if name is None:
                raise FidelityError(
                    [FidelityIssue(path=path, feature="unresolved function result name")], "request"
                )
            output = item["output"]
            attached: list[tuple[str, Json]] = []
            if is_array(output):
                whole = text_follows_attachment(output)
                attached = _attached_parts(output, path + ".output", whole=whole)
                output = (
                    f"[tool returned {len(output)} content part(s); they follow in order]"
                    if whole
                    else "".join(part["text"] for part in output if part["type"] == "input_text")
                )
            extension = item.get("extensions", {}).get("google.gemini", {})
            native = extension.get("functionResponse")
            include_id = extension.get(
                "functionResponseIdPresent", item["callId"] in provider_call_ids
            )
            response = {
                "name": name,
                **({"id": item["callId"]} if include_id else {}),
                "response": native
                if is_object(native)
                else {"error" if item.get("isError") else "result": output},
            }
            _append_google(
                body["contents"],
                "user",
                [
                    {"functionResponse": response},
                    *(_google_part(part, at) for at, part in attached),
                ],
                coalesce=True,
            )
        elif kind == "reasoning":
            state = item.get("providerState", [{}])[0]
            replay_issue = replay_issues.get(state.get("type"))
            if fidelity != "strict" and holds_anthropic_reasoning(item):
                # The request analysis reports it.
                continue
            if replay_issue is None and item.get("encryptedContent") is not None:
                replay_issue = openai_replay_issue
            if replay_issue is not None:
                code, feature, reason = replay_issue
                raise FidelityError(
                    [
                        FidelityIssue(
                            code=code,
                            path=path
                            + (
                                ".providerState" if "providerState" in item else ".encryptedContent"
                            ),
                            related_paths=[path + ".id"],
                            feature=feature,
                            reason=reason,
                        )
                    ],
                    "request",
                )
            # A summary that only repeats the item's own reasoning text is dropped.
            if item.get("summary") and not _summary_repeats_reasoning(item):
                raise FidelityError(
                    [
                        FidelityIssue(
                            code="provider.fidelity.google.reasoning_summary_replay",
                            path=path + ".summary",
                            related_paths=[path + ".id"],
                            feature="OpenAI reasoning-summary replay",
                            reason=(
                                "Gemini cannot replay an OpenAI Responses reasoning-summary "
                                "item as native history."
                            ),
                        )
                    ],
                    "request",
                )
            parts: list[Json] = []
            for content_index, content in enumerate(item.get("content", [])):
                part = {"thought": True, "text": content.get("text", "")}
                state = content.get("providerState", item.get("providerState", [{}]))[0]
                if state.get("type") == "google.thought_signature":
                    _google_signature(content, f"{path}.content[{content_index}]", owner_path=path)
                    part["thoughtSignature"] = state["signature"]
                elif state:
                    refuse(
                        path + ".providerState",
                        "Google cannot replay another provider's reasoning state",
                    )
                parts.append(part)
            _append_google(
                body["contents"],
                "model",
                parts,
                assistant_message_id=item.get("assistantMessageId"),
            )
        elif gemini.server_tool_kind(item) is not None:
            _append_google(
                body["contents"],
                "model",
                [copy.deepcopy(item["data"])],
                assistant_message_id=item.get("assistantMessageId"),
            )
        else:
            _refuse_item(item, path, f"Google cannot carry {kind}")
    _refuse_google_generation_controls(request, deployment, facts)
    config = body["generationConfig"]
    _generation(
        request,
        config,
        {
            "topP": "topP",
            "topK": "topK",
            "maxOutputTokens": "maxOutputTokens",
            "stop": "stopSequences",
            "frequencyPenalty": "frequencyPenalty",
            "presencePenalty": "presencePenalty",
            "seed": "seed",
            "logprobs": "responseLogprobs",
            "topLogprobs": "logprobs",
        },
    )
    for field in ("frequencyPenalty", "presencePenalty"):
        if config.get(field) == 0:
            del config[field]
    config.pop("parallelToolCalls", None)
    reasoning = request.get("reasoning") or Json()
    first_contract = (
        object_value(deployment.get("operation")).get("requestContractId", GOOGLE_REQUEST_V1)
        == GOOGLE_REQUEST_V1
    )
    if reasoning:
        thinking: Json = {}
        if reasoning.get("budgetTokens") is not None:
            thinking["thinkingBudget"] = reasoning["budgetTokens"]
        elif reasoning.get("effort") is not None:
            level = reasoning["effort"]
            if level == "none":
                refuse("$.reasoning.effort", "thinking turned off, which no Gemini level does")
            thinking["thinkingLevel"] = str(level).upper() if first_contract else level
        # The first contract has no setting for thoughts, so thinking brings them.
        if thinking and first_contract:
            thinking["includeThoughts"] = True
        if reasoning.get("includeThoughts") is not None:
            thinking["includeThoughts"] = reasoning["includeThoughts"]
        if thinking:
            config["thinkingConfig"] = thinking
    tools: list[Json] = request.get("tools") or []
    own_search: Json = {"type": "web_search", "extensions": {GOOGLE: {"googleSearch": {}}}}
    native_search = own_search in tools
    search_index = next(
        (index for index, tool in enumerate(tools) if tool in ({"type": "web_search"}, own_search)),
        None,
    )
    search = search_index is not None
    if search and not native_search:
        from tokedex.codecs.chat_scope import chat_passthrough_bags

        options = (request.get("providerOptions") or Json()).get("google") or Json()
        if (
            fidelity != "best_effort"
            or deployment["operation"].get("requestContractId")
            != "google.generate-content.request.v2"
            or request.get("toolChoice") not in (None, "auto")
            or "google.gemini.built-in-tools" in (request.get("extensions") or {})
            or {"tools", "toolConfig"} & options.keys()
            or any(
                {"tools", "toolConfig"} & bag.keys()
                for _, _, bag in chat_passthrough_bags(request, GOOGLE, deployment["providerId"])
            )
        ):
            refuse(f"$.tools[{search_index}]", "unsupported Google search controls")
    declarations: list[Json] = []
    if request.get("tools"):
        declarations = [
            {
                "name": tool["name"],
                **(
                    {"description": tool["description"]}
                    if tool.get("description") is not None
                    else {}
                ),
                **(
                    {
                        (
                            "parameters"
                            if tool.get("extensions", {})
                            .get("google.gemini", {})
                            .get("functionParametersField")
                            == "parameters"
                            else "parametersJsonSchema"
                        ): tool["parameters"]
                    }
                    if "parameters" in tool
                    else {}
                ),
            }
            for tool in request["tools"]
            if tool["type"] == "function"
        ]
        for tool_index, tool in enumerate(tools):
            if tool["type"] != "function" and tool_index != search_index:
                refuse(f"$.tools[{tool_index}]", "unsupported Google hosted tool")
        if declarations:
            body["tools"] = [{"functionDeclarations": declarations}]
    choice = request.get("toolChoice")
    if choice is not None and body.get("tools"):
        config_choice: Json = {
            "mode": "ANY" if is_object(choice) or choice == "required" else str(choice).upper()
        }
        if is_object(choice) and choice["type"] == "allowed_tools":
            config_choice["allowedFunctionNames"] = [
                target.get("name") for target in choice["tools"]
            ]
        elif is_object(choice):
            config_choice["allowedFunctionNames"] = [choice["name"]]
        body["toolConfig"] = {"functionCallingConfig": config_choice}
    if search:
        body.setdefault("tools", []).append({"googleSearch": {}})
        if not native_search:
            body.setdefault("toolConfig", {})["includeServerSideToolInvocations"] = True
    fmt = (request.get("text") or Json()).get("format")
    if fmt and fmt["type"] != "text":
        if fmt["type"] not in {"json_object", "json_schema"}:
            refuse("$.text.format", f"Gemini has no {fmt['type']} output format")
        config["responseMimeType"] = "application/json"
        if fmt["type"] == "json_schema":
            config["responseJsonSchema"] = fmt["schema"]
    if not config:
        body.pop("generationConfig")
    for content in body["contents"]:
        content.pop("_assistantGroup", None)
    if fidelity == "best_effort" and request.get("parallelToolCalls") is False and declarations:
        # Gemini has no switch for this. The request analysis reports the instruction.
        system = body.setdefault("systemInstruction", {"parts": []})
        system["parts"].append({"text": SERIAL_TOOL_INSTRUCTION})
    return body


def _append_google(
    contents: list[Json],
    role: str,
    parts: list[Json],
    *,
    coalesce: bool = False,
    assistant_message_id: str | None = None,
) -> None:
    if (
        contents
        and contents[-1]["role"] == role
        and (
            (role == "model" and contents[-1].get("_assistantGroup") == assistant_message_id)
            or coalesce
        )
    ):
        contents[-1]["parts"].extend(parts)
    else:
        contents.append(
            {
                "role": role,
                "parts": parts,
                **({"_assistantGroup": assistant_message_id} if role == "model" else {}),
            }
        )


def _google_part(part: Json, path: str, *, owner_path: str | None = None) -> Json:
    kind = part["type"]
    if kind in {"input_text", "output_text", "reasoning_text"}:
        thought = kind == "reasoning_text"
        text: Json = {"text": part["text"], **({"thought": True} if thought else {})}
        states = array_value(part.get("providerState"))
        if states:
            if len(states) != 1 or states[0].get("type") != "google.thought_signature":
                refuse(path + ".providerState", "Google cannot replay this signed text state")
            if kind != "input_text":
                _google_signature(part, path, owner_path=owner_path)
            text["thoughtSignature"] = states[0]["signature"]
        return text
    source = part.get("source", {})
    if kind == "output_media" and source["type"] == "file_id":
        refuse(path, "file_id output media")
    if kind in {"input_image", "input_file", "input_audio", "input_video", "output_media"}:
        if source.get("type") == "url":
            audio_format = str(part.get("format", ""))
            fallback_mime = {
                "input_image": "image/*",
                "input_audio": {"mp3": "audio/mpeg", "wav": "audio/wav"}.get(
                    audio_format, audio_format if "/" in audio_format else "audio/*"
                ),
                "input_video": "video/*",
                "output_media": f"{part.get('modality')}/*",
            }.get(kind, "application/octet-stream")
            result = {
                "fileData": {
                    "fileUri": source["url"],
                    "mimeType": source.get("mediaType") or fallback_mime,
                }
            }
        elif source.get("type") == "base64":
            result = {"inlineData": {"mimeType": source["mediaType"], "data": source["data"]}}
        else:
            refuse(path, "Google cannot read this file reference")
            raise AssertionError("unreachable")
        extension = part.get("extensions", {}).get("google.gemini", {})
        controls = extension.get("videoMetadata")
        if controls:
            result["videoMetadata"] = controls
        if "mediaResolution" in extension:
            result["mediaResolution"] = extension["mediaResolution"]
        return result
    refuse(path, f"Google cannot carry {kind}")
    raise AssertionError("unreachable")


def _chat_token_logprob(token: Json, alternative: bool) -> Json | None:
    if token.get("extensions") or (alternative and token.get("topLogprobs")):
        return None
    top = (
        []
        if alternative
        else [_chat_token_logprob(entry, True) for entry in array_value(token.get("topLogprobs"))]
    )
    if any(entry is None for entry in top):
        return None
    return {
        "token": token["token"],
        "logprob": token["logprob"],
        "bytes": token.get("bytes"),
        **({} if alternative else {"top_logprobs": top}),
    }


def chat_logprobs_from_tokens(tokens: Sequence[Json]) -> Json | None:
    """Canonical tokens as Chat's choice logprobs, or None when Chat has no field for one."""
    content = [_chat_token_logprob(token, False) for token in tokens]
    return (
        None if any(entry is None for entry in content) else {"content": content, "refusal": None}
    )


def _chat_token_logprobs(entries: list[Any]) -> list[Json]:
    return [
        {
            "token": entry["token"],
            "logprob": entry["logprob"],
            **(
                {"bytes": [byte for byte in entry["bytes"] if type(byte) in (int, float)]}
                if is_array(entry.get("bytes"))
                else {}
            ),
        }
        for entry in entries
        if is_object(entry)
        and isinstance(entry.get("token"), str)
        and type(entry.get("logprob")) in (int, float)
    ]


_RESPONSES_INCOMPLETE_REASONS = {
    "max_output_tokens": "length",
    "content_filter": "content_filter",
}
_MESSAGES_EVENTS = {
    "message_start",
    "content_block_start",
    "content_block_delta",
    "content_block_stop",
    "message_delta",
    "message_stop",
    "ping",
    "error",
}


def _answer_places(dialect: str, chat_host: Json | None) -> Sequence[Place]:
    """Where a provider's answer is searched for members nobody has named."""
    if dialect == CHAT:
        return CHAT_SEARCH_PLACES if (chat_host or Json()).get("webSearchTool") else CHAT_PLACES
    if dialect == RESPONSES:
        return RESPONSES_PLACES
    return GEMINI_PLACES if dialect == GOOGLE else MESSAGES_PLACES


def decode_response(
    raw: Json,
    dialect: str,
    provider: str,
    model: str,
    *,
    identities: dict[str, str] | None = None,
    output_offset: int = 0,
    chat_host: Json | None = None,
    exact_reasoning_aliases: bool = False,
    translate_search: bool = False,
    search_id: Callable[[Json, Json], str] | None = None,
    partial: bool = False,
    streaming: bool = False,
    orchestrated: search_results.OrchestratedSearch | None = None,
) -> CanonicalResponse:
    if dialect == CONVERSE:
        from tokedex.codecs import bedrock_converse

        return bedrock_converse.decode_response(raw, provider, model)
    if dialect == COHERE:
        from tokedex.codecs import cohere

        return cohere.decode_response(raw, provider, model)
    # A stream notes its own events as they arrive.
    unknown = UnknownMembers()
    if dialect == GOOGLE:
        raw = gemini.known_metadata(raw)
    if not streaming:
        unknown.note(raw, _answer_places(dialect, chat_host))
    identities = identities if identities is not None else {}
    response_id = str(
        raw.get("responseId", "response") if dialect == GOOGLE else raw.get("id", "response")
    )
    assistant_id = identities.setdefault("assistant", "msg_" + uuid.uuid4().hex)
    output: list[Json] = []
    native_reason: str | None = None
    usage: Json | None
    status = "completed"
    extensions: Json | None = None
    wire = (chat_host or Json()) if dialect == CHAT else Json()
    if dialect == RESPONSES:
        items = raw.get("output", [])
        if provider == "xai":
            items, extensions = caller_output(items)
        for index, raw_item in enumerate(items):
            # A hosted call opens before it has said what it does. Keep its
            # original fields until the complete item can be validated.
            opening = opening_call(raw_item, partial=partial or raw.get("status") == "incomplete")
            if opening or raw_item.get("type") not in output_item_types():
                output.append(
                    {
                        "type": "opaque",
                        "id": raw_item.get("id") or "item_" + uuid.uuid4().hex,
                        "dialect": RESPONSES,
                        "nativeType": raw_item.get("type", "unknown"),
                        "data": copy.deepcopy(raw_item),
                    }
                )
                continue
            item = read_item(raw_item)
            if is_array(raw_item.get("content")):
                for part, raw_part in zip(item["content"], raw_item["content"], strict=True):
                    _decode_responses_part(part, raw_part)
            if item["type"] == "reasoning" and provider == "xai":
                _xai_reasoning(item, index + output_offset, identities)
            output.append(item)
        status = raw.get("status", "completed")
        native_reason = (raw.get("incomplete_details") or Json()).get("reason")
        usage = _usage(raw.get("usage"), dialect, provider)
    elif dialect == CHAT:
        choices = raw.get("choices", [])
        if not is_array(choices) or len(choices) != 1:
            refuse("$.choices", "one model candidate is required")
        choice = choices[0] if choices else Json()
        message = choice.get("message", {})
        if not is_object(message) or message.get("role", "assistant") != "assistant":
            refuse("$.choices.message.role", "provider must return an assistant message")
        # Some hosts send an empty string for no reason.
        native_reason = choice.get("finish_reason") or None
        reasoning_text = chat_reasoning_text(
            message, "$.choices[0].message", exact=exact_reasoning_aliases
        )
        if reasoning_text is not None:
            output.append(
                {
                    "type": "reasoning",
                    "content": [
                        {
                            "type": "reasoning_text",
                            "text": reasoning_text,
                        }
                    ],
                    "summary": [],
                }
            )
        if wire.get("thinkingChunks") is True and is_array(message.get("content")):
            _refuse_chunk_logprobs(choice.get("logprobs"), "$.choices[0].logprobs")
            if message.get("refusal") is not None:
                raise ValueError(
                    "$.choices[0].message.refusal: Mistral content chunks carry no refusal"
                )
            # Each run of one lane is one item with one part, in order, as the stream reads it.
            runs: list[tuple[str, str, bool]] = []
            for lane, text, open_chunk in chunk_lanes(
                message["content"], "$.choices[0].message.content"
            ):
                # The latest thinking chunk of a run says whether it is still open.
                if runs and runs[-1][0] == lane:
                    runs[-1] = (lane, runs[-1][1] + text, open_chunk)
                elif text:
                    runs.append((lane, text, open_chunk))
            output.extend(
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": text, "annotations": []}],
                }
                if lane == "text"
                else {
                    "type": "reasoning",
                    "content": [{"type": "reasoning_text", "text": text}],
                    "summary": [],
                    # A finished response holding a thinking chunk left open has unfinished
                    # reasoning.
                    **({"status": "incomplete"} if open_chunk else {}),
                }
                for lane, text, open_chunk in runs
            )
        elif message.get("content") is not None or message.get("refusal"):
            content = message.get("content")
            parts: list[Json] = (
                [{"type": "output_text", "text": content, "annotations": []}]
                if isinstance(content, str)
                else (content or list[Any]())
            )
            if parts and is_object(choice.get("logprobs")):
                parts[0]["extensions"] = {
                    "openai.chat": {"logprobs": copy.deepcopy(choice["logprobs"])}
                }
                if is_array(choice["logprobs"].get("content")):
                    parts[0]["logprobs"] = _chat_token_logprobs(choice["logprobs"]["content"])
            if message.get("refusal"):
                parts.append({"type": "refusal", "refusal": message["refusal"]})
            output.append({"type": "message", "role": "assistant", "content": parts})
        for call_index, call in enumerate(array_value(message.get("tool_calls"))):
            if call.get("type", "function") != "function":
                refuse("$.choices.message.tool_calls", "Chat tool call must be a function")
            from tokedex.codecs.shared.tool_call_signature import read_tool_call_signature

            signature = read_tool_call_signature(call)
            output.append(
                {
                    "type": "function_call",
                    "callId": call["id"],
                    "callIdSource": "provider",
                    "name": call["function"]["name"],
                    "arguments": _call_arguments(
                        call["function"]["arguments"],
                        wire.get("objectCallArguments") is True,
                        f"$.choices[0].message.tool_calls[{call_index}].function.arguments",
                    ),
                    **(
                        {
                            "providerState": [
                                {
                                    "type": "google.thought_signature",
                                    "signature": signature,
                                    "encoding": "base64",
                                }
                            ]
                        }
                        if signature is not None
                        else {}
                    ),
                }
            )
        if orchestrated:
            orchestrated.project(message, output, partial=partial)
        elif translate_search and wire.get("webSearchTool"):
            # Late search summaries must not change the indices of text already streamed.
            search_results.chat_evidence(
                message, wire["webSearchTool"], output, streaming=streaming
            )
        current_usage: Json = raw.get("usage") or {}
        usage = _usage(
            orchestrated.total_usage(current_usage) if orchestrated else current_usage,
            dialect,
            provider,
        )
        extras = {
            key: value
            for key, value in {
                "provider": raw.get("provider"),
                "native_finish_reason": choice.get("native_finish_reason"),
                **{
                    key: object_value(raw.get("usage")).get(key)
                    for key in ("cost", "cost_details", "is_byok")
                },
            }.items()
            if value is not None
        }
        if extras:
            extensions = {"openai.chat": {"provider_extras": extras}}
    elif dialect == MESSAGES:
        if not is_array(raw.get("content")):
            raise ValueError("Messages response must contain a content array")
        native_reason = raw.get("stop_reason")
        blocks = raw["content"]
        if translate_search:
            blocks = search_results.message_evidence(blocks, partial, search_id=search_id)
        completed_search = False
        for block in blocks:
            kind = block.get("type")
            if translate_search and kind == "web_search_call":
                output.append(block)
                completed_search |= block["status"] == "completed"
            elif kind == "text":
                # Messages splits the answer at citation boundaries. Offsets
                # belong to each part of the same assistant message.
                text_part: Json = {
                    "type": "output_text",
                    "text": block["text"],
                    "annotations": [
                        search_results.message_annotation(citation, block["text"], translate_search)
                        for citation in array_value(block.get("citations"))
                    ],
                }
                if completed_search and output[-1]["type"] == "message":
                    output[-1]["content"].append(text_part)
                else:
                    output.append({"type": "message", "role": "assistant", "content": [text_part]})
            elif kind == "tool_use":
                output.append(
                    {
                        "type": "function_call",
                        "callId": block["id"],
                        "callIdSource": "provider",
                        "name": block["name"],
                        "arguments": block.get(
                            "_arguments",
                            json.dumps(
                                block.get("input", {}), ensure_ascii=False, separators=(",", ":")
                            ),
                        ),
                    }
                )
            elif kind == "thinking":
                output.append(
                    {
                        "type": "reasoning",
                        "content": [{"type": "reasoning_text", "text": block.get("thinking", "")}],
                        "summary": [],
                        **(
                            {
                                "providerState": [
                                    {
                                        "type": "minimax.thinking"
                                        if provider == "minimax"
                                        else "anthropic.thinking",
                                        "signature": block["signature"],
                                    }
                                ]
                            }
                            # Unsigned thinking (no key, null or "") has no replay state.
                            if isinstance(block.get("signature"), str) and block["signature"]
                            else Json()
                        ),
                    }
                )
            elif kind == "redacted_thinking":
                if provider == "minimax":
                    raise ValueError("MiniMax returns no sealed thinking block")
                output.append(
                    {
                        "type": "reasoning",
                        "content": [],
                        "summary": [],
                        "providerState": [
                            {"type": "anthropic.redacted_thinking", "data": block["data"]}
                        ],
                    }
                )
            else:
                output.append(
                    {
                        "type": "opaque",
                        "dialect": MESSAGES,
                        "nativeType": kind,
                        "data": copy.deepcopy(block),
                    }
                )
        usage = _usage(raw.get("usage"), dialect, provider)
        metadata: Json = {}
        if isinstance(raw.get("stop_sequence"), str):
            metadata["stopSequence"] = raw["stop_sequence"]
        native_usage = {
            key: value
            for key, value in object_value(raw.get("usage")).items()
            if key in {"iterations", "fallback_credit"}
        }
        if native_usage:
            metadata["usage"] = {"effective": copy.deepcopy(native_usage)}
        extensions = {"anthropic.messages": metadata}
    else:
        candidates = raw.get("candidates", [])
        if len(candidates) > 1:
            refuse("$.candidates", "one model candidate is required")
        candidate = candidates[0] if candidates else Json()
        native_reason = candidate.get("finishReason") or object_value(
            raw.get("promptFeedback")
        ).get("blockReason")
        call_ids: set[str] = set()
        searches = (
            GeminiSearchCalls(candidate.get("groundingMetadata")) if translate_search else None
        )
        open_text: Json | None = None
        for index, part in enumerate(
            gemini.candidate_parts(candidate, unknown, translate_search=translate_search)
        ):
            if searches and ("toolCall" in part or "toolResponse" in part):
                open_text = None
                searches.accept(part, output)
                continue
            if (
                part.get("text") == ""
                and not part.get("thought")
                and (searches or "thoughtSignature" not in part)
            ):
                continue
            if server_tool := gemini.server_tool_part(part):
                open_text = None
                output.append(gemini.server_tool_item(server_tool, part))
                continue
            state = (
                [
                    {
                        "type": "google.thought_signature",
                        "signature": part["thoughtSignature"],
                        "encoding": "base64",
                    }
                ]
                if part.get("thoughtSignature")
                else None
            )
            if part.get("thought") or state or "text" not in part:
                open_text = None
            if "functionCall" in part:
                call = part["functionCall"]
                if "id" in call:
                    if call["id"] in call_ids:
                        raise ValueError("Gemini turn repeats a function call id")
                    call_ids.add(call["id"])
                output.append(
                    {
                        "type": "function_call",
                        "callId": call.get("id")
                        or identities.setdefault(f"call:{index}", "call_" + uuid.uuid4().hex),
                        "callIdSource": "provider" if call.get("id") else "router",
                        "name": call["name"],
                        "arguments": json.dumps(
                            call.get("args", {}), ensure_ascii=False, separators=(",", ":")
                        ),
                        **({"providerState": state} if state else Json()),
                    }
                )
            elif part.get("thought"):
                output.append(
                    {
                        "type": "reasoning",
                        "content": [
                            {
                                "type": "reasoning_text",
                                "text": part.get("text", ""),
                                **({"providerState": state} if state else Json()),
                            }
                        ],
                        "summary": [],
                    }
                )
            elif "text" in part:
                text_part: Json = {"type": "output_text", "text": part["text"], "annotations": []}
                if searches:
                    if open_text is not None:
                        offset = len(open_text["text"].encode("utf-16-le")) // 2
                        open_text["annotations"].extend(
                            searches.annotations(part["text"], index, offset)
                        )
                        open_text["text"] += part["text"]
                        continue
                    text_part["annotations"] = searches.annotations(part["text"], index, 0)
                    if not state:
                        open_text = text_part
                if state:
                    text_part["providerState"] = state
                output.append({"type": "message", "role": "assistant", "content": [text_part]})
            else:
                inline = "inlineData" in part
                media = part["inlineData" if inline else "fileData"]
                media_type = media.get("mimeType")
                if not isinstance(media_type, str):
                    media_type = "application/octet-stream"
                family, _, _subtype = media_type.partition("/")
                payload = media.get("data" if inline else "fileUri")
                source = {
                    "type": "base64" if inline else "url",
                    "mediaType": media_type,
                    "data" if inline else "url": payload if isinstance(payload, str) else "",
                }
                output.append(
                    {
                        "type": "message",
                        "role": "assistant",
                        "content": [
                            {
                                "type": "output_media",
                                "modality": family
                                if "/" in media_type and family in {"image", "audio", "video"}
                                else "file",
                                "source": source,
                            }
                        ],
                    }
                )
        if searches and not partial:
            searches.finish()
        usage = _usage(raw.get("usageMetadata"), dialect, provider)
        metadata = {
            key: copy.deepcopy(candidate[key])
            for key in gemini.CANDIDATE_METADATA_FIELDS
            if key in candidate
        }
        metadata.update(
            {
                key: copy.deepcopy(raw[key])
                for key in ("usageMetadata", "modelStatus", "modelVersion")
                if key in raw and (key != "modelVersion" or isinstance(raw[key], str))
            }
        )
        extensions = {"google.gemini": metadata}
    # Only provider-reported call counts are usage. One aggregate may cover many searches.
    if dialect == RESPONSES or (dialect == CHAT and wire.get("webSearchTool") == "web_search"):
        counters = (
            [
                object_value(object_value(raw.get("tool_usage")).get("web_search")).get(
                    "num_requests"
                ),
                object_value(
                    object_value(raw.get("usage")).get("server_side_tool_usage_details")
                ).get("web_search_calls"),
            ]
            if dialect == RESPONSES
            else [
                object_value(object_value(raw.get("usage")).get("web_search_usage")).get(
                    "tool_usage"
                )
            ]
        )
        for count in counters:
            if type(count) is int and 0 <= count <= 2**53 - 1:
                extensions = {**(extensions or Json()), "tokedex.usage": {"web_search": count}}
                break
    reason = _finish(native_reason)
    if dialect == CHAT:
        if native_reason == "function_call":
            reason = "tool_calls"
        elif native_reason not in {None, "stop", "length", "tool_calls", "content_filter"}:
            reason = "unknown"
    elif dialect == GOOGLE and reason == "stop" and native_reason != "STOP":
        reason = "unknown"
    if dialect == MESSAGES:
        reason = MESSAGES_STOP_REASONS.get(
            native_reason or "", "stop" if native_reason is None else "unknown"
        )
    # Mistral ends a turn at the model's own context limit with `model_length`, and a failed one
    # with `error`.
    documented: Json = wire.get("nativeFinishReasons") or Json()
    if isinstance(native_reason, str) and native_reason in documented:
        reason = documented[native_reason]
    if reason in {"length", "content_filter"}:
        status = "incomplete"
    if reason == "error" and "error" in documented.values():
        status = "failed"
    if dialect == GOOGLE and reason == "error":
        status = "failed"
    if (
        status == "completed"
        and reason == "stop"
        and (dialect != MESSAGES or native_reason is None)
        and any(item["type"] == "function_call" for item in output)
    ):
        reason = "tool_calls"
    for index, item in enumerate(output):
        item.setdefault(
            "id",
            identities.setdefault(f"item:{index}", _ids.next(canonical_item_id_kind(item["type"]))),
        )
        if dialect != RESPONSES and item["type"] != "opaque":
            item.setdefault("idSource", "router")
        if in_assistant_message(item):
            # A tool's result closes the message before it, so what follows is a later one.
            results = sum(
                1
                for key in identities
                if key.startswith("result:") and int(key[7:]) < index + output_offset
            )
            item.setdefault(
                "assistantMessageId", f"{assistant_id}_{results}" if results else assistant_id
            )
        else:
            identities[f"result:{index + output_offset}"] = item["type"]
        if dialect != RESPONSES and item["type"] != "opaque":
            item.setdefault("status", "completed")
    termination: Json | None = {
        "reason": reason,
        **({"nativeReason": native_reason} if native_reason else Json()),
    }
    if dialect == MESSAGES and is_object(raw.get("stop_details")):
        # The details of a reason nobody has named are its own. They are kept as sent.
        details: Json = raw["stop_details"]
        termination["details"] = (
            copy.deepcopy(details) if reason == "unknown" else _canonical_keys(details)
        )
    if dialect == RESPONSES:
        if status in {"in_progress", "queued"}:
            termination = None
        elif status == "failed":
            termination = {"reason": "error"}
        elif status == "cancelled":
            termination = {"reason": "cancelled"}
        elif status == "incomplete":
            termination = {
                "reason": _RESPONSES_INCOMPLETE_REASONS.get(native_reason or "", "unknown"),
                **({"nativeReason": native_reason} if native_reason else {}),
            }
            if raw.get("incomplete_details") is not None:
                termination["details"] = copy.deepcopy(raw["incomplete_details"])
    values: Json = {
        "object": "response",
        "id": identities.setdefault("response", "resp_" + uuid.uuid4().hex),
        "model": raw.get("modelVersion", raw.get("model")) or model,
        "provider": provider,
        "status": status,
        "output": output,
        "createdAt": _integer_value(raw.get("created_at", raw.get("created", int(time.time())))),
    }
    if "id" in raw or isinstance(raw.get("responseId"), str):
        values["providerResponseId"] = response_id
    if usage is not None:
        values["usage"] = usage
    if termination is not None:
        values["termination"] = termination
    if paths := unknown.extension():
        extensions = {**(extensions or Json()), **paths}
    if extensions is not None:
        values["extensions"] = extensions
    if dialect in {MESSAGES, GOOGLE}:
        values["completedAt"] = int(time.time())
    elif dialect == RESPONSES:
        for native, canonical in (
            ("completed_at", "completedAt"),
            ("incomplete_details", "incompleteDetails"),
            ("previous_response_id", "previousResponseId"),
            ("prompt", "prompt"),
            ("user", "user"),
        ):
            # Responses distinguishes an explicit null incomplete_details
            # from an omitted field. Optional string identities do not carry
            # state when their provider value is null.
            if native != "incomplete_details" and raw.get(native) is None:
                continue
            if native == "prompt":
                values["prompt"] = {
                    key: copy.deepcopy(child)
                    for key, child in raw["prompt"].items()
                    if key in {"id", "version", "variables"} and child is not None
                }
            elif native in raw:
                values[canonical] = (
                    _integer_value(raw[native])
                    if native == "completed_at"
                    else copy.deepcopy(raw[native])
                )
        if raw.get("error") is not None:
            values["error"] = {
                key: child for key, child in raw["error"].items() if key in {"code", "message"}
            }
    return CanonicalResponse.model_validate(values)


def _xai_reasoning(item: Json, index: int, identities: dict[str, str]) -> None:
    native_id = item.get("id")
    if isinstance(native_id, str):
        key = f"xai-item:{index}"
        if key not in identities:
            count_key = f"xai-segment:{native_id}"
            segment = int(identities.get(count_key, "0")) + 1
            identities[count_key] = str(segment)
            marked = native_id if native_id.startswith("rs_xai_") else f"rs_xai_{native_id}"
            identities[key] = marked if segment == 1 else f"{marked}_seg{segment}"
        item["id"] = identities[key]
    encrypted = item.pop("encryptedContent", None)
    if isinstance(encrypted, str) and encrypted:
        item["providerState"] = [{"type": "xai.reasoning", "encryptedContent": encrypted}]


def _canonical_keys(value: Any) -> Any:
    if is_array(value):
        return [_canonical_keys(child) for child in value]
    if is_object(value):
        return {
            re.sub(r"_([a-z])", lambda match: match[1].upper(), key): (
                copy.deepcopy(child)
                if key
                in {
                    "arguments",
                    "parameters",
                    "schema",
                    "metadata",
                    "data",
                    "variables",
                    "extensions",
                }
                else _canonical_keys(child)
            )
            for key, child in value.items()
        }
    return value


def _integer_value(value: Any) -> Any:
    # JSON permits decimal and exponent spellings for an integer-valued field.
    return int(value) if isinstance(value, float) and value.is_integer() else value


@cache
def _usage_facts() -> Json:
    # Keep a private copy of the installed definitions. Recopying the entire
    # catalogue on each reply or stream snapshot dominates short requests.
    return load_provider_facts()


def _messages_stream_usage(raw: Any, provider: str) -> Json:
    if not is_object(raw):
        raise ValueError("provider usage must be an object")
    for name in (
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
    ):
        tokens = raw.get(name)
        if tokens is not None and (not _integral(tokens) or tokens < 0):
            raise ValueError("Messages token counts must be nonnegative integers")
    details = raw.get("output_tokens_details")
    if details is None:
        return raw
    field = _usage_facts()["anthropic"]["streamReasoningTokenFields"].get(provider)
    if not is_object(details):
        raise ValueError("invalid Messages reasoning token details")
    if field and not details:
        return raw
    count = details.get("thinking_tokens")
    if field and field in details:
        if "thinking_tokens" in details and (not _integral(count) or count != details[field]):
            raise ValueError("conflicting Messages reasoning token counts")
        count = details[field]
    output = raw.get("output_tokens")
    if count is None or not _integral(count) or count < 0:
        raise ValueError("invalid Messages reasoning token count")
    if output is not None and _integral(output) and count > output:
        raise ValueError("Messages reasoning token count exceeds output tokens")
    return {**raw, "output_tokens_details": {**details, "thinking_tokens": count}}


def _usage(raw: Json | None, dialect: str, provider: str) -> Json | None:
    # An empty report says no more than a missing one.
    if raw is None or raw == {} or not raw and dialect != MESSAGES:
        return None
    if not is_object(raw):
        raise ValueError("provider usage must be an object")
    # Hosted endpoints sometimes send counters from multiple APIs. Read
    # only the fields defined by the wire we decoded, including real zeros.
    inp = raw.get(
        "promptTokenCount"
        if dialect == GOOGLE
        else "prompt_tokens"
        if dialect == CHAT
        else "input_tokens"
    )
    out = raw.get(
        "candidatesTokenCount"
        if dialect == GOOGLE
        else "completion_tokens"
        if dialect == CHAT
        else "output_tokens"
    )
    total = raw.get("totalTokenCount" if dialect == GOOGLE else "total_tokens")
    input_details = object_value(
        raw.get("prompt_tokens_details" if dialect == CHAT else "input_tokens_details")
    )
    details = object_value(
        raw.get("completion_tokens_details" if dialect == CHAT else "output_tokens_details")
    )
    if dialect == GOOGLE:
        cached = raw.get("cachedContentTokenCount")
        written = None
        reasoning = raw.get("thoughtsTokenCount")
    elif dialect == MESSAGES:
        cached = raw.get("cache_read_input_tokens")
        written = raw.get("cache_creation_input_tokens")
        reasoning = details.get("thinking_tokens")
    else:
        cached = input_details.get("cached_tokens")
        written = input_details.get("cache_write_tokens")
        reasoning = details.get("reasoning_tokens")
    tool_use = raw.get("toolUsePromptTokenCount") if dialect == GOOGLE else None
    if dialect == GOOGLE:
        inp = None if inp is None else inp + (tool_use or 0)
        known_output = None if out is None else out + (reasoning or 0)
        if total is not None:
            if total < (inp or tool_use or 0) + (known_output or reasoning or 0):
                raise ValueError("Google total token usage is below known counters")
            if inp is not None and known_output is None:
                out = total - inp - (reasoning or 0)
            elif inp is None and known_output is not None:
                inp = total - known_output
            elif (
                inp is None and known_output is None and total == (tool_use or 0) + (reasoning or 0)
            ):
                inp, out = tool_use or 0, 0
    if inp is None or out is None:
        if dialect == MESSAGES:
            raise ValueError("Messages usage must count both input and output tokens")
        return None
    normalized: Json = {"inputTokens": inp, "outputTokens": out}
    if total is not None:
        normalized["totalTokens"] = total
    if cached is not None:
        normalized["cachedTokens"] = cached
    if written is not None:
        normalized["cacheWriteTokens"] = written
    if reasoning is not None:
        normalized["reasoningTokens"] = reasoning
    if tool_use is not None:
        normalized["toolUseTokens"] = tool_use
    facts = _usage_facts()
    hosts: list[Json] = facts["openAiCompatibleHosts"]
    host: Json = next((row for row in hosts if row["providerId"] == provider), Json())
    for wire, canonical in (
        ("accepted_prediction_tokens", "acceptedPredictionTokens"),
        ("rejected_prediction_tokens", "rejectedPredictionTokens"),
    ):
        if (
            dialect == RESPONSES
            or (dialect == CHAT and not host.get("predictionTokensNotPredictedOutputs"))
        ) and details.get(wire) is not None:
            normalized[canonical] = details[wire]
    return normalize_provider_usage(
        {key: _integer_value(value) for key, value in normalized.items()},
        facts["protocolProfiles"][dialect],
    )


def _finish(reason: str | None) -> str:
    if reason in {"length", "max_tokens", "MAX_TOKENS", "max_output_tokens"}:
        return "length"
    if reason in {"tool_calls", "tool_use"}:
        return "tool_calls"
    if reason in {
        "content_filter",
        "SAFETY",
        "SPII",
        "RECITATION",
        "BLOCKLIST",
        "PROHIBITED_CONTENT",
        "IMAGE_SAFETY",
        "IMAGE_PROHIBITED_CONTENT",
        "IMAGE_RECITATION",
        "LANGUAGE",
    }:
        return "content_filter"
    if reason in {"pause_turn"}:
        return "pause"
    if reason in {
        "MALFORMED_FUNCTION_CALL",
        "FINISH_REASON_UNSPECIFIED",
        "OTHER",
        "MISSING_THOUGHT_SIGNATURE",
        "MALFORMED_RESPONSE",
        "UNEXPECTED_TOOL_CALL",
        "TOO_MANY_TOOL_CALLS",
        "NO_IMAGE",
        "IMAGE_OTHER",
        "ESCALATION",
    }:
        return "error"
    return "stop"


def _candidate_packets(raw: Json, dialect: str) -> list[tuple[int, Json]]:
    field = "choices" if dialect == CHAT else "candidates"
    seen: set[int] = set()
    result: list[tuple[int, Json]] = []
    for position, candidate in enumerate(array_value(raw.get(field))):
        index = _integer_value(candidate.get("index", position))
        if type(index) is not int or index < 0 or index in seen:
            refuse(f"$.{field}.index", "candidate indexes must be unique nonnegative integers")
        seen.add(index)
        result.append(
            (index, {**raw, field: [{**candidate, **({"index": 0} if dialect == CHAT else {})}]})
        )
    return result


def decode_invocation(
    raw: Json,
    dialect: str,
    provider: str,
    model: str,
    *,
    custom_names: set[str] | None = None,
    chat_host: Json | None = None,
    exact_reasoning_aliases: bool = False,
    translate_search: bool = False,
) -> ModelInvocationResult:
    if dialect not in {CHAT, GOOGLE}:
        response = decode_response(raw, dialect, provider, model, translate_search=translate_search)
        if custom_names and sends_custom_tools_as_functions(dialect, provider):
            response = restore_custom_calls(response, {"_customToolNames": custom_names})
        return ModelInvocationResult(
            responses=[response],
            coordinates=[{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
        )
    if dialect == GOOGLE:
        raw = gemini.known_metadata(raw)
    packets = _candidate_packets(raw, dialect)
    multi = len(packets) > 1
    usage = _usage(raw.get("usage" if dialect == CHAT else "usageMetadata"), dialect, provider)
    responses: list[CanonicalResponse] = []
    for _, packet in packets:
        response = decode_response(
            packet,
            dialect,
            provider,
            model,
            chat_host=chat_host,
            exact_reasoning_aliases=exact_reasoning_aliases,
            translate_search=translate_search,
        )
        if multi:
            value = response.model_dump(by_alias=True, exclude_unset=True)
            value.pop("usage", None)
            response = CanonicalResponse.model_validate(value)
        responses.append(response)
    values: Json = {
        "responses": responses,
        "coordinates": [
            {"responseIndex": position, "inputIndex": 0, "candidateIndex": index}
            for position, (index, _) in enumerate(packets)
        ],
    }
    if multi or not packets:
        if not packets and (
            dialect != GOOGLE or not object_value(raw.get("promptFeedback")).get("blockReason")
        ):
            refuse("$.candidates", "provider returned no candidates or prompt-level refusal")
        values["invocation"] = {
            "id": responses[0].id if responses else "resp_" + uuid.uuid4().hex,
            **(
                {"providerInvocationId": raw.get("id", raw.get("responseId"))}
                if raw.get("id", raw.get("responseId"))
                else {}
            ),
            **(
                {"model": raw.get("model", raw.get("modelVersion"))}
                if raw.get("model", raw.get("modelVersion"))
                else {}
            ),
            **({"createdAt": _integer_value(raw["created"])} if "created" in raw else {}),
            **({"usage": usage} if usage is not None else {}),
        }
    if dialect == GOOGLE:
        values["extensions"] = {
            "google.gemini": {
                key: copy.deepcopy(raw[key])
                for key in (
                    "promptFeedback",
                    "modelStatus",
                    *(("usageMetadata",) if multi or not packets else ()),
                )
                if key in raw
            }
        }
    return ModelInvocationResult.model_validate(values)


class NativeModelStream:
    """Demultiplex native candidates without assigning shared usage twice."""

    def __init__(
        self,
        dialect: str,
        provider: str,
        model: str,
        expected_candidates: int | None = None,
        *,
        custom_names: set[str] | None = None,
        chat_host: Json | None = None,
        exact_reasoning_aliases: bool = False,
        translate_search: bool = False,
    ) -> None:
        self.translate_search = translate_search
        self.dialect, self.provider, self.model = dialect, provider, model
        self.chat_host = chat_host
        self.exact_reasoning_aliases = exact_reasoning_aliases
        self.expected_candidates = expected_candidates or 1
        self.decoders: dict[int, NativeStream] = {}
        self.ids: dict[int, str] = {}
        if dialect not in {CHAT, GOOGLE}:
            self.decoders[0] = NativeStream(
                dialect, provider, model, translate_search=translate_search
            )
            self.ids[0] = "resp_" + uuid.uuid4().hex
        self.raw: Json = {}
        self.early: list[Json] = []
        self.usage: Json | None = None
        self.custom = (
            WholeCustomToolStreamProjection(custom_names)
            if custom_names and sends_custom_tools_as_functions(dialect, provider)
            else None
        )

    def _wrap(self, candidate: int, event: Json) -> ModelStreamEvent:
        value = copy.deepcopy(event)
        value["responseId"] = self.ids[candidate]
        if "response" in value:
            value["response"]["id"] = self.ids[candidate]
            if self.expected_candidates > 1 or len(self.decoders) > 1:
                value["response"].pop("usage", None)
        return ModelStreamEvent.model_validate(
            {
                "responseIndex": list(self.decoders).index(candidate),
                "inputIndex": 0,
                "candidateIndex": candidate,
                "event": value,
            }
        )

    def feed(self, packet: Json, event: str | None = None) -> list[ModelStreamEvent]:
        if self.dialect not in {CHAT, GOOGLE}:
            events = self.decoders[0].feed(packet, event)
            if self.custom is not None:
                events = [projected for value in events for projected in self.custom.project(value)]
            return [self._wrap(0, value) for value in events]
        if self.dialect == GOOGLE:
            packet = gemini.known_metadata(packet)
        if "usageMetadata" in packet:
            packet["usageMetadata"] = gemini.update_usage(
                self.raw.get("usageMetadata", {}), packet["usageMetadata"]
            )
        if self.dialect == CHAT and _unknown_chat_event(packet) is not None:
            # It belongs to no choice, so the first one carries it.
            if not self.decoders:
                self.early.append(packet)
                return []
            first, decoder = next(iter(self.decoders.items()))
            return [self._wrap(first, value) for value in decoder.feed(packet, event)]
        self.raw.update(copy.deepcopy(packet))
        raw_usage = packet.get("usage" if self.dialect == CHAT else "usageMetadata")
        if raw_usage:
            self.usage = _usage(raw_usage, self.dialect, self.provider)
        packets = _candidate_packets(packet, self.dialect)
        if not packets:
            for decoder in self.decoders.values():
                decoder.feed(packet, event)
            return []
        result: list[ModelStreamEvent] = []
        for candidate, native in packets:
            if candidate not in self.decoders:
                self.decoders[candidate] = NativeStream(
                    self.dialect,
                    self.provider,
                    self.model,
                    chat_host=self.chat_host,
                    exact_reasoning_aliases=self.exact_reasoning_aliases,
                    translate_search=self.translate_search,
                )
                self.ids[candidate] = "resp_" + uuid.uuid4().hex
                for held in self.early:
                    self.decoders[candidate].feed(held, event)
                self.early.clear()
            result.extend(
                self._wrap(candidate, value)
                for value in self.decoders[candidate].feed(native, event)
            )
        return result

    def finish(self) -> list[ModelStreamEvent]:
        if not self.decoders:
            prompt_result = decode_invocation(self.raw, self.dialect, self.provider, self.model)
            return [
                ModelStreamEvent.model_validate(
                    {
                        "event": {
                            "type": "invocation.completed",
                            "sequenceNumber": 0,
                            "result": prompt_result,
                        }
                    }
                )
            ]
        result: list[ModelStreamEvent] = []
        multi = self.expected_candidates > 1 or len(self.decoders) > 1
        invocation: Json = {
            "id": next(iter(self.ids.values())),
            **(
                {"providerInvocationId": self.raw.get("id", self.raw.get("responseId"))}
                if self.raw.get("id", self.raw.get("responseId"))
                else {}
            ),
            **(
                {"model": self.raw.get("model", self.raw.get("modelVersion"))}
                if self.raw.get("model", self.raw.get("modelVersion"))
                else {}
            ),
            **({"createdAt": self.raw["created"]} if "created" in self.raw else {}),
            **({"usage": self.usage} if self.usage is not None else {}),
        }
        attached = False
        for candidate, decoder in self.decoders.items():
            for value in decoder.finish():
                wrapped = self._wrap(candidate, value)
                if (
                    multi
                    and not attached
                    and value["type"]
                    in {"response.completed", "response.incomplete", "response.failed"}
                ):
                    wrapped = wrapped.model_copy(update={"invocation": invocation})
                    attached = True
                result.append(wrapped)
        return result


# Each Anthropic content delta's carrier item, canonical event and payload field.
_MESSAGES_DELTAS: dict[str, tuple[str, str, str]] = {
    "text_delta": ("message", "response.output_text.delta", "text"),
    "thinking_delta": ("reasoning", "response.reasoning_text.delta", "thinking"),
    "input_json_delta": ("function_call", "response.function_call_arguments.delta", "partial_json"),
}


def _unknown_chat_event(frame: Json) -> str | None:
    """The name of a frame that is no chunk of the answer, such as a host's own progress event.

    None for one without choices that is, such as the usage.
    """
    if (
        is_array(frame.get("choices"))
        or frame.get("usage") is not None
        or frame.get("error") is not None
        or frame.get("object") == "chat.completion.chunk"
        or not frame
    ):
        return None
    names = [frame.get("type"), frame.get("object")]
    return next((name for name in names if isinstance(name, str) and name), "unnamed")


class NativeStream:
    """Accumulate native deltas while projecting ordered canonical events live."""

    def __init__(
        self,
        dialect: str,
        provider: str,
        model: str,
        *,
        serving_google: bool = False,
        translate_search: bool = False,
        search_id: Callable[[Json, Json], str] | None = None,
        chat_host: Json | None = None,
        native_observer: Callable[[Json], None] | None = None,
        exact_reasoning_aliases: bool = False,
    ) -> None:
        self.exact_reasoning_aliases = exact_reasoning_aliases
        self.translate_search = translate_search
        self.search_id = search_id
        # Translated searches coalesce text in the decoder. Keep all items
        # open for grounding metadata, which may arrive on the last frame.
        self.serving_google = serving_google and dialect == GOOGLE and not translate_search
        self.dialect = dialect
        self.provider = provider
        self.model = model
        self.native_observer = native_observer
        self.cohere: Any = None
        if dialect == COHERE:
            from tokedex.codecs.cohere import CohereStream

            self.cohere = CohereStream(provider, model)
            # Cohere may close with [DONE], accepted after message-end only.
            self.terminate = self.cohere.terminate
        self.raw: Json = {
            "id": "stream",
            "choices": [{"message": {}, "finish_reason": None}],
            "content": [],
            "candidates": [{"content": {"parts": []}}],
        }
        self.previous: Sequence[Mapping[str, Any]] = []
        self.terminal = False
        self.errored = False
        self.finish_seen = False
        self.sequence = 0
        self.started = False
        self.response: CanonicalResponse | None = None
        self.identities: dict[str, str] = {}
        self.held_input: dict[int, str] = {}
        self.document_tools = (
            DocumentToolStream() if provider == "xai" and dialect == RESPONSES else None
        )
        self.chat_output: list[Json] = []
        self.chat_active: int | None = None
        self.chat_updates: list[tuple[int, bool]] = []
        self.chat_tools: dict[int, int] = {}
        self.chat_call_slots: dict[int, int] = {}
        self.response_functions: dict[tuple[int, str], tuple[str, str]] = {}
        # Set only by a client on a reviewed host, never by its name.
        self.chat_host: Json = (chat_host or Json()) if dialect == CHAT else Json()
        self.orchestrated = (
            search_results.OrchestratedSearch()
            if translate_search and self.chat_host.get("webSearchTool") == "orchestrated"
            else None
        )
        # How each call's object-or-string arguments have arrived so far: "fragments" or "object".
        self.argument_shapes: dict[int, str] = {}
        # A chunk list and a refusal are refused together, in one delta or in separate ones.
        self.chunk_list_seen = False
        self.refusal_seen = False
        self.converse: Any = None
        if dialect == CONVERSE:
            from tokedex.codecs.bedrock_converse import ConverseStream

            self.converse = ConverseStream(provider, model)
        self.unknown = UnknownMembers()
        # Events nobody has named that came before the answer opened.
        self.early: list[tuple[str, Json]] = []
        # What Messages has counted so far. One event can hold part of it.
        self.counts: Json = {}
        # Whether it said what the whole turn used, not only what it had used at the start.
        self.usage_is_final = False
        # Messages content blocks already closed at their content_block_stop.
        self.closed_blocks: set[int] = set()
        self.open_calls: set[int] = set()

    def _response_function_event(self, native: Json, event: Json) -> None:
        kind = event["type"]
        item = object_value(event.get("item"))
        if kind == "response.output_item.added" and item.get("type") == "function_call":
            key = (event["outputIndex"], item["id"])
            if any(
                index == key[0] or identity == key[1] for index, identity in self.response_functions
            ):
                raise ValueError("duplicate active Responses function call")
            self.response_functions[key] = (item["callId"], item["name"])
        elif kind in {
            "response.function_call_arguments.delta",
            "response.function_call_arguments.done",
        }:
            key = (event["outputIndex"], event["itemId"])
            carrier = self.response_functions.get(key)
            if carrier is None:
                raise ValueError("Responses arguments event has no matching active function call")
            call_id, name = carrier
            if ("call_id" in native and native["call_id"] != call_id) or (
                "name" in native and native["name"] != name
            ):
                raise ValueError("Responses arguments event contradicts its active function call")
            event.pop("call_id", None)
            if kind == "response.function_call_arguments.done":
                event.setdefault("name", name)
            else:
                event.pop("name", None)
        elif kind == "response.output_item.done" and item.get("type") == "function_call":
            key = (event["outputIndex"], item["id"])
            if self.response_functions.pop(key, None) != (item["callId"], item["name"]):
                raise ValueError("Responses completed item contradicts its active function call")
        if self.terminal or kind == "error":
            self.response_functions.clear()

    def _unknown_event(self, kind: str, value: Json) -> list[Json]:
        """An event nobody has named, once the answer that a client reads first has opened."""
        if carries_content(self.dialect, kind):
            raise ValueError(f"unsupported provider content event {json.dumps(kind)}")
        if not self.started:
            self.early.append((kind, value))
            return []
        opaque: Json = {
            "type": "opaque",
            "responseId": self.identities.setdefault("response", "resp_" + uuid.uuid4().hex),
            "sequenceNumber": self.sequence,
            "dialect": self.dialect,
            "nativeType": kind,
            "data": copy.deepcopy(value),
        }
        self.sequence += 1
        return [opaque]

    def _opened(self, events: list[Json]) -> list[Json]:
        """``events`` and, once the answer has opened, those nobody has named that came before."""
        if not self.started or not self.early:
            return events
        early, self.early = self.early, []
        return [
            *events,
            *(row for kind, value in early for row in self._unknown_event(kind, value)),
        ]

    def feed(self, value: Json, event: str | None = None) -> list[Json]:
        if self.native_observer is not None:
            self.native_observer(value)
        if self.converse is not None:
            return [_event_value(item) for item in self.converse.feed(value, event)]
        if self.cohere is not None:
            return [_event_value(item) for item in self.cohere.feed(value, event)]
        if self.dialect == MESSAGES and self.terminal:
            return []
        if self.dialect == RESPONSES:
            if self.document_tools is not None:
                accepted = self.document_tools.accept(value)
                if accepted is None:
                    return []
                value = accepted
            kind = value.get("type", event)
            if "response" in value:
                self.raw = value["response"]
            if kind in {"response.completed", "response.incomplete", "response.failed"}:
                self.raw = value["response"]
                self.terminal = True
                self.response = decode_response(
                    self.raw,
                    self.dialect,
                    self.provider,
                    self.model,
                    identities=self.identities,
                    streaming=True,
                )
            result = _canonical_response_event(value, self.provider, self.model, self.identities)
            # An event nobody has named, and a hosted tool's progress, are kept whole.
            if result["type"] not in {"opaque", "response.hosted_tool.progress"}:
                named_item = isinstance(value.get("item_id"), str)
                self.unknown.note(value, RESPONSES_DELTA_PLACES if named_item else RESPONSES_PLACES)
            if kind in {"response.completed", "response.incomplete"} and (
                paths := self.unknown.extension()
            ):
                response: Json = result["response"]
                response["extensions"] = {**(response.get("extensions") or Json()), **paths}
            self._response_function_event(value, result)
            result["responseId"] = self.identities.setdefault(
                "response", "resp_" + uuid.uuid4().hex
            )
            result["sequenceNumber"] = self.sequence
            self.sequence += 1
            return [result]
        if self.dialect == CHAT:
            if (chat_event := _unknown_chat_event(value)) is not None:
                return self._unknown_event(chat_event, value)
            self.unknown.note(value, _answer_places(CHAT, self.chat_host))
            self.raw["id"] = value.get("id", self.raw["id"])
            # The first chunk with a choice names the response's model and creation time; a
            # host that restamps later chunks (Groq, Moonshot) changes neither, and a choice-free
            # preamble (Azure's content filter: no model, created 0) sets neither.
            if array_value(value.get("choices")):
                for key in ("model", "created"):
                    if key in value and key not in self.raw:
                        self.raw[key] = value[key]
            self.raw["usage"] = value.get("usage", self.raw.get("usage", {}))
            for choice in array_value(value.get("choices")):
                if choice.get("index", 0) != 0:
                    refuse("$.choices", "one stream candidate is required")
                state = self.raw["choices"][0]
                logprobs = choice.get("logprobs")
                delta = object_value(choice.get("delta"))
                if self.orchestrated:
                    if self.orchestrated.awaiting:
                        self.orchestrated.resume(
                            [dict(item) for item in self._decode(partial=False).output],
                            self.raw.pop("usage", {}) or {},
                        )
                    delta = self.orchestrated.observe(
                        delta, choice.get("finish_reason"), state["message"]
                    )
                if choice.get("finish_reason") and not (
                    self.orchestrated and self.orchestrated.awaiting
                ):
                    self.finish_seen = True
                    state["finish_reason"] = choice["finish_reason"]
                # Mistral streams thinking as chunk lists, often marked closed mid-thought or
                # with no closed key, and may send the answer in the same list or as strings.
                # Only closed: false keeps the reasoning open.
                lanes = (
                    chunk_lanes(delta["content"], "$.choices[].delta.content")
                    if self.chat_host.get("thinkingChunks") is True
                    and is_array(delta.get("content"))
                    else None
                )
                refusal = delta.get("refusal") is not None
                if lanes is not None:
                    _refuse_chunk_logprobs(logprobs, "$.choices[].logprobs")
                    self.chunk_list_seen = True
                if self.chunk_list_seen and (refusal or self.refusal_seen):
                    raise ValueError(
                        "$.choices[].delta.refusal: Mistral content chunks carry no refusal"
                    )
                self.refusal_seen = self.refusal_seen or refusal
                # Some hosts send an empty call list beside each text delta.
                if delta.get("tool_calls") == []:
                    delta = {key: part for key, part in delta.items() if key != "tool_calls"}
                if is_array(delta.get("tool_calls")):
                    delta = {
                        **delta,
                        "tool_calls": [self._chat_call_slot(call) for call in delta["tool_calls"]],
                    }
                for key, fragment in delta.items():
                    if key == "content" and lanes is not None:
                        state["message"]["content"] = state["message"].get("content", "") + "".join(
                            text for lane, text, _ in lanes if lane == "text"
                        )
                    elif key == "tool_calls":
                        calls = state["message"].setdefault("tool_calls", [])
                        for call in array_value(fragment):
                            index = call.get("index", 0)
                            while len(calls) <= index:
                                calls.append({"id": "", "function": {"name": "", "arguments": ""}})
                            # A continuation delta may send an empty or null id or
                            # name; neither replaces the value already accumulated.
                            if call.get("id"):
                                calls[index]["id"] = call["id"]
                            function: Json = call.get("function") or {}
                            for name in ("name", "arguments"):
                                if name not in function:
                                    continue
                                text = function[name]
                                if (
                                    name == "arguments"
                                    and self.chat_host.get("objectCallArguments") is True
                                ):
                                    text = self._streamed_arguments(index, text)
                                if text is not None:
                                    calls[index]["function"][name] = (
                                        calls[index]["function"].get(name, "") + text
                                    )
                            if "extra_content" in call:
                                calls[index]["extra_content"] = copy.deepcopy(call["extra_content"])
                    elif (
                        self.translate_search
                        and key in ("annotations", "server_tool_calls")
                        and is_array(fragment)
                    ):
                        state["message"].setdefault(key, []).extend(fragment)
                    elif key == "role" and fragment is not None:
                        state["message"][key] = fragment
                    elif fragment is not None:
                        state["message"][key] = (
                            state["message"].get(key, "") + fragment
                            if isinstance(fragment, str)
                            else fragment
                        )
                self._chat_delta(delta, lanes)
        elif self.dialect == MESSAGES:
            kind = value.get("type", event)
            if isinstance(kind, str) and kind not in _MESSAGES_EVENTS:
                return self._unknown_event(kind, value)
            if kind in {"content_block_start", "content_block_delta"}:
                self.unknown.note(value, MESSAGES_PLACES)
            if kind == "message_start":
                self.raw.update(value["message"])
                if (usage := self.raw.pop("usage", None)) is not None:
                    self._count_messages(usage)
            elif kind == "content_block_start":
                index = value["index"]
                while len(self.raw["content"]) <= index:
                    self.raw["content"].append({})
                self.raw["content"][index] = value["content_block"]
                if value["content_block"].get("type") == "tool_use":
                    self.raw["content"][index]["_arguments"] = ""
                    self.open_calls.add(index)
                return self._messages_block_events(kind, index)
            elif kind == "content_block_delta":
                block = self.raw["content"][value["index"]]
                delta = value["delta"]
                for key in ("text", "thinking", "signature"):
                    if key in delta:
                        block[key] = block.get(key, "") + delta[key]
                if "partial_json" in delta:
                    written: str = delta["partial_json"]
                    if block["type"] == "tool_use":
                        block["_arguments"] = block.get("_arguments", "") + written
                    else:
                        # A server tool's call goes back to Claude as it came, so its input is
                        # written once its block stops.
                        index = value["index"]
                        self.held_input[index] = self.held_input.get(index, "") + written
                if delta.get("type") == "citations_delta":
                    # A citation may precede its text. Publish the span once
                    # the provider has finished the block.
                    field = "_pending_citations" if self.translate_search else "citations"
                    block.setdefault(field, []).append(copy.deepcopy(delta["citation"]))
                return self._messages_block_events(kind, value["index"], delta)
            elif kind == "content_block_stop":
                self.open_calls.discard(value["index"])
                block = self.raw["content"][value["index"]]
                if text := self.held_input.pop(value["index"], ""):
                    try:
                        block["input"] = json.loads(text)
                    except ValueError as error:
                        raise ValueError(
                            f"Anthropic tool {block['type']} call input is not JSON"
                        ) from error
                if self.translate_search:
                    if citations := block.pop("_pending_citations", []):
                        block.setdefault("citations", []).extend(citations)
                return self._messages_block_events(kind, value["index"])
            elif kind == "message_delta":
                delta = value.get("delta", {})
                stop = delta.get("stop_reason")
                if stop is not None and (not isinstance(stop, str) or not stop):
                    raise ValueError("Anthropic stream stop reason is malformed")
                if self.open_calls and delta.get("stop_reason"):
                    self._drop_interrupted_call(delta["stop_reason"])
                self.raw.update(delta)
                self.finish_seen = bool(self.raw.get("stop_reason"))
                # An empty report counts nothing, so it reads as no report.
                if (usage := value.get("usage")) is not None and usage != {}:
                    self._count_messages(usage)
                    self.usage_is_final = True
                    if usage.get("output_tokens") is None:
                        raise ValueError("Messages usage must count both input and output tokens")
                # No more counts can come. Those in message_start are only what the turn had used
                # by then.
                if self.finish_seen and not self.usage_is_final:
                    self.raw.pop("usage", None)
                elif self.finish_seen and "usage" not in self.raw:
                    raise ValueError("Messages usage must count both input and output tokens")
            elif kind == "message_stop":
                self.terminal = True
            elif kind == "error":
                error = object_value(value.get("error"))
                if not isinstance(error.get("type"), str) or not isinstance(
                    error.get("message"), str
                ):
                    raise ValueError("malformed Anthropic error event")
                self.terminal = self.errored = True
                result: Json = {
                    "type": "error",
                    "sequenceNumber": self.sequence,
                    "responseId": self.identities.setdefault(
                        "response", "resp_" + uuid.uuid4().hex
                    ),
                    "error": {
                        "code": known_anthropic_error_type(error["type"]) or "provider_error",
                        "message": "anthropic: provider response failed",
                    },
                }
                self.sequence += 1
                return [result]
        else:
            value = gemini.known_metadata(value)
            self.unknown.note(value, GEMINI_PLACES)
            google_events: list[Json] = []
            self.raw["responseId"] = value.get("responseId", self.raw.get("responseId", "stream"))
            for key in ("modelVersion", "modelStatus"):
                if key in value:
                    self.raw[key] = value[key]
            if "usageMetadata" in value:
                self.raw["usageMetadata"] = gemini.update_usage(
                    self.raw.get("usageMetadata", {}), value["usageMetadata"]
                )
            if "promptFeedback" in value:
                self.raw["promptFeedback"] = value["promptFeedback"]
            for candidate in value.get("candidates", []):
                current = self.raw["candidates"][0]
                current.update({key: child for key, child in candidate.items() if key != "content"})
                incoming = gemini.candidate_parts(
                    candidate, self.unknown, translate_search=self.translate_search
                )
                for at, part in enumerate(incoming):
                    carrier = part.get("text") == "" and part.get("thought") is not True
                    if carrier and "thoughtSignature" not in part:
                        continue
                    if self.finish_seen and not carrier:
                        raise ValueError("Gemini candidate continued after its finish reason")
                    parts = current["content"]["parts"]
                    if (
                        "text" in part
                        and (not self.translate_search or at == 0)
                        and "thoughtSignature" not in part
                        and parts
                        and "text" in parts[-1]
                        and "thoughtSignature" not in parts[-1]
                        and bool(part.get("thought")) == bool(parts[-1].get("thought"))
                    ):
                        parts[-1]["text"] += part["text"]
                    else:
                        parts.append(copy.deepcopy(part))
                    google_events.extend(self._diff(self._decode()))
                if candidate.get("finishReason"):
                    current["finishReason"] = candidate["finishReason"]
                    self.finish_seen = True
            return google_events or self._diff(self._decode())
        snapshot = self._decode()
        events = self._opened(self._diff(snapshot))
        if self.dialect == CHAT:
            packet_choices = array_value(value.get("choices"))
            raw_logprobs = packet_choices[0].get("logprobs") if packet_choices else None
            if is_object(raw_logprobs):
                for projected in events:
                    if projected["type"] == "response.output_text.delta":
                        projected["extensions"] = {
                            "openai.chat": {"logprobs": copy.deepcopy(raw_logprobs)}
                        }
        return events

    def _streamed_arguments(self, index: int, value: Any) -> str:
        # An object is a call's whole arguments, so it can neither follow nor precede fragments.
        path = "$.choices[].delta.tool_calls[].function.arguments"
        text = _call_arguments(value, True, path)
        if value == "":
            return text
        shape = "fragments" if isinstance(value, str) else "object"
        seen = self.argument_shapes.get(index)
        if seen == "object" or (shape == "object" and seen == "fragments"):
            raise ValueError(f"{path}: object arguments must carry the whole call in one delta")
        self.argument_shapes[index] = shape
        return text

    def _chat_delta(self, delta: Json, lanes: list[tuple[str, str, bool]] | None = None) -> None:
        # Text, reasoning and tools may alternate. Each arrival owns its output
        # address rather than inheriting the buffered decoder's family ordering.
        reasoning = chat_reasoning_text(
            delta, "$.choices[].delta", exact=self.exact_reasoning_aliases
        )
        content: list[tuple[str, Any, bool | None]] = (
            [("output_text", delta.get("content"), None)]
            if lanes is None
            else [
                ("output_text", text, None)
                if lane == "text"
                else ("reasoning_text", text, open_chunk)
                for lane, text, open_chunk in lanes
            ]
        )
        for family, text, open_chunk in (
            ("reasoning_text", reasoning, None),
            *content,
            ("refusal", delta.get("refusal"), None),
        ):
            if not isinstance(text, str) or not text:
                self._mark_open(open_chunk)
                continue
            active = self.chat_output[self.chat_active] if self.chat_active is not None else None
            if active is None or active["content"][0]["type"] != family:
                self._close_chat_content()
                reasoning_item = family == "reasoning_text"
                part: Json = {
                    "type": family,
                    "refusal" if family == "refusal" else "text": "",
                    **({"annotations": []} if family == "output_text" else {}),
                }
                active = {
                    "type": "reasoning" if reasoning_item else "message",
                    "id": _ids.next("reasoning" if reasoning_item else "item"),
                    "idSource": "router",
                    "assistantMessageId": self.identities.setdefault(
                        "assistant", "msg_" + uuid.uuid4().hex
                    ),
                    "status": "completed",
                    "content": [part],
                    **({"summary": []} if reasoning_item else {"role": "assistant"}),
                }
                self.chat_active = len(self.chat_output)
                self.chat_output.append(active)
            assert self.chat_active is not None
            self.chat_updates.append((self.chat_active, False))
            part = object_value(active["content"][0])
            part["refusal" if family == "refusal" else "text"] += text
            self._mark_open(open_chunk)
        if is_array(delta.get("tool_calls")):
            self._close_chat_content()
            for call in delta["tool_calls"]:
                index = call.get("index", 0)
                if index not in self.chat_tools:
                    self.chat_tools[index] = len(self.chat_output)
                    self.chat_output.append(
                        {"type": "function_call", "id": "item_" + uuid.uuid4().hex}
                    )
                self.chat_updates.append((self.chat_tools[index], False))

    def _chat_call_slot(self, call: Json) -> Json:
        """A named delta with a new id at a used index is a new call, as some hosts send."""
        wire = call.get("index")
        index = wire if isinstance(wire, int) else 0
        slot = self.chat_call_slots.get(index, index)
        calls = self.raw["choices"][0]["message"].get("tool_calls", [])
        named = bool(object_value(call.get("function")).get("name"))
        if (
            named
            and call.get("id")
            and slot < len(calls)
            and calls[slot]["id"] not in ("", call["id"])
        ):
            slot = len(calls)
            self.chat_call_slots[index] = slot
        elif calls and slot >= len(calls) and not named and not call.get("id"):
            # vLLM can number a call's last fragment one too high: with neither id nor
            # name it continues the latest call.
            slot = len(calls) - 1
            self.chat_call_slots[index] = slot
        return call if slot == index else {**call, "index": slot}

    def _close_chat_content(self) -> None:
        if self.chat_active is not None:
            self.chat_updates.append((self.chat_active, True))
            self.chat_active = None

    def _mark_open(self, open_chunk: bool | None) -> None:
        # Reasoning whose latest thinking chunk was left open ends unfinished, as buffered.
        active = self.chat_output[self.chat_active] if self.chat_active is not None else None
        if open_chunk is not None and active is not None and active["type"] == "reasoning":
            active["status"] = "incomplete" if open_chunk else "completed"

    def _drop_interrupted_call(self, stop_reason: Any) -> None:
        last = len(self.raw["content"]) - 1
        if self.open_calls != {last} or not can_leave_call_open(stop_reason):
            raise ValueError("Anthropic message_delta arrived before its tool_use block stopped")
        # Anthropic leaves an interrupted call out of a buffered reply, so the final response
        # does too, and nothing reads its unfinished arguments.
        self.raw["content"].pop()
        self.open_calls.clear()

    def _messages_block_events(
        self, kind: str, index: int, delta: Json | None = None
    ) -> list[Json]:
        """Project one Anthropic content-block event as it arrives, as TypeScript does.

        Each native delta is one canonical delta, an empty one included (a tool_use block
        opens with an empty ``input_json_delta``), and a block's item closes at its
        ``content_block_stop``, with its thinking signature as replay state.
        """
        response = self._decode()
        # A translated server search can collapse several blocks into one
        # item. Earlier thinking blocks still finish at their native stop.
        if self.translate_search and any(
            block["type"] in {"server_tool_use", "web_search_tool_result"}
            or block.get("citations")
            or block.get("_pending_citations")
            for block in self.raw["content"][: index + 1]
        ):
            return self._diff(response)
        output = _output_records(response)
        if not self.started or index >= len(output):
            return self._diff(response)
        item = output[index]
        common: Json = {"outputIndex": index, "itemId": item["id"]}
        states: list[Json] = item.get("providerState") or []
        thinking = (
            item["type"] == "reasoning"
            and bool(states)
            and states[0]["type"] in {"anthropic.thinking", "minimax.thinking"}
        )
        events: list[Json] = []
        if kind == "content_block_start":
            opening: Json = {**item, **({"status": "in_progress"} if "status" in item else {})}
            if item["type"] in {"message", "reasoning"}:
                opening["content"] = [self._empty_part(part) for part in item.get("content", [])]
            elif item["type"] == "function_call":
                opening["arguments"] = ""
            if thinking:
                # The signature arrives in deltas and is replay state once the block stops.
                opening.pop("providerState")
            events.append(
                {"type": "response.output_item.added", "item": opening, "outputIndex": index}
            )
            if item["type"] in {"message", "reasoning"} and item.get("content"):
                events.append(
                    {
                        "type": "response.content_part.added",
                        "part": self._empty_part(item["content"][0]),
                        "contentIndex": 0,
                        **common,
                    }
                )
        elif kind == "content_block_delta":
            delta = delta or Json()
            carrier, event_type, field = _MESSAGES_DELTAS.get(str(delta.get("type")), ("", "", ""))
            if item["type"] == carrier and isinstance(delta.get(field), str):
                events.append(
                    {
                        "type": event_type,
                        "delta": delta[field],
                        **({} if carrier == "function_call" else {"contentIndex": 0}),
                        **common,
                    }
                )
            elif item["type"] == "message" and delta.get("type") == "citations_delta":
                annotations: list[Json] = item["content"][0].get("annotations", [])
                events.append(
                    {
                        "type": "response.output_text.annotation.added",
                        "annotationIndex": len(annotations) - 1,
                        "annotation": annotations[-1],
                        "contentIndex": 0,
                        **common,
                    }
                )
        elif index not in self.closed_blocks:
            if thinking and states[0].get("signature"):
                events.append(
                    {
                        "type": "response.provider_replay_state.added",
                        "state": copy.deepcopy(states[0]),
                        **common,
                    }
                )
            events.extend(self._item_done(index, item))
            self.closed_blocks.add(index)
        self.previous = copy.deepcopy(output)
        for event in events:
            event["responseId"] = response.id
            event["sequenceNumber"] = self.sequence
            self.sequence += 1
        return events

    def _count_messages(self, usage: Any) -> None:
        # A null count keeps the one before it.
        for name, value in _messages_stream_usage(usage, self.provider).items():
            if value is not None or name not in self.counts:
                self.counts[name] = value
        if self.counts.get("input_tokens") is not None:
            output = self.counts.get("output_tokens")
            self.raw["usage"] = {**self.counts, "output_tokens": 0 if output is None else output}

    def _decode(self, *, partial: bool = True) -> CanonicalResponse:
        raw = self.raw
        if self.dialect == CHAT and raw["choices"][0]["message"].get("content") == "":
            # Empty opening deltas carry no output item. Reasoning may arrive
            # before text, so allocating the text slot now would change its kind.
            raw = copy.deepcopy(raw)
            raw["choices"][0]["message"].pop("content")
        response = decode_response(
            raw,
            self.dialect,
            self.provider,
            self.model,
            identities=self.identities,
            chat_host=self.chat_host,
            exact_reasoning_aliases=self.exact_reasoning_aliases,
            translate_search=self.translate_search,
            search_id=self.search_id,
            partial=partial,
            streaming=True,
            orchestrated=self.orchestrated,
        )
        if self.dialect == CHAT and not self.translate_search:
            output = copy.deepcopy(self.chat_output)
            calls = [item for item in response.output if item["type"] == "function_call"]
            for native_index, output_index in self.chat_tools.items():
                output[output_index] = {
                    **calls[native_index],
                    "id": output[output_index]["id"],
                }
            response = response.model_copy(update={"output": output})
        return response

    def _diff(self, response: CanonicalResponse) -> list[Json]:
        if self.serving_google:
            response = gemini.serving_response(response, streaming=True)
        output = _output_records(response)
        events: list[Json] = []
        if not self.started:
            self.started = True
            opening = response.model_copy(
                update={"status": "in_progress", "output": [], "termination": None}
            )
            opening_data = opening.model_dump(by_alias=True, exclude_none=True)
            opening_data.pop("completedAt", None)
            opening_data.pop("extensions", None)
            if self.dialect != MESSAGES:
                opening_data.pop("usage", None)
            events.append(
                {
                    "type": "response.created",
                    "responseId": response.id,
                    "response": opening_data,
                }
            )
        updates = (
            dict.fromkeys(self.chat_updates)
            if self.dialect == CHAT and not self.translate_search
            else ((index, False) for index in range(len(output)))
        )
        self.chat_updates.clear()
        for index, closing in updates:
            item = output[index]
            if closing:
                events.extend(self._item_done(index, item))
                continue
            previous = self.previous[index] if index < len(self.previous) else None
            common = {"outputIndex": index, "itemId": item["id"], "responseId": response.id}
            if previous is None:
                if self.serving_google and index:
                    events.extend(self._item_done(index - 1, output[index - 1]))
                elif (
                    self.dialect == CHAT
                    and self.translate_search
                    and index
                    and output[index - 1]["type"] == "reasoning"
                    and index - 1 not in self.closed_blocks
                ):
                    events.extend(self._item_done(index - 1, output[index - 1]))
                    self.closed_blocks.add(index - 1)
                opening_item = {**item, **({"status": "in_progress"} if "status" in item else {})}
                if item["type"] in {"message", "reasoning"}:
                    opening_item["content"] = [
                        self._empty_part(part) for part in item.get("content", [])
                    ]
                elif item["type"] == "function_call":
                    opening_item["arguments"] = ""
                events.append(
                    {
                        "type": "response.output_item.added",
                        "item": opening_item,
                        "outputIndex": index,
                        "responseId": response.id,
                    }
                )
            if self.dialect == MESSAGES and item["type"] == "web_search_call" and previous is None:
                # The native result completed the pair. Close it before later
                # text starts so Messages replay preserves the signed order.
                events.extend(self._item_done(index, item))
                self.closed_blocks.add(index)
            elif item["type"] == "function_call":
                old = previous.get("arguments", "") if previous else ""
                if item["arguments"] != old:
                    events.append(
                        {
                            "type": "response.function_call_arguments.delta",
                            "delta": item["arguments"][len(old) :],
                            **common,
                        }
                    )
                if self.dialect == GOOGLE and previous is None:
                    events.append(
                        {
                            "type": "response.function_call_arguments.done",
                            "value": item["arguments"],
                            "name": item["name"],
                            **common,
                        }
                    )
            elif item["type"] in {"message", "reasoning"}:
                for content_index, part in enumerate(item.get("content", [])):
                    old_parts = previous.get("content", []) if previous else list[Any]()
                    if content_index >= len(old_parts):
                        events.append(
                            {
                                "type": "response.content_part.added",
                                "part": self._empty_part(part),
                                "contentIndex": content_index,
                                **common,
                            }
                        )
                    new_google_part = self.dialect == GOOGLE and content_index >= len(old_parts)
                    if new_google_part:
                        for state in part.get("providerState", []):
                            events.append(
                                {
                                    "type": "response.provider_replay_state.added",
                                    "state": state,
                                    "contentIndex": content_index,
                                    **common,
                                }
                            )
                    old = (
                        old_parts[content_index].get(
                            "refusal" if part["type"] == "refusal" else "text", ""
                        )
                        if content_index < len(old_parts)
                        else ""
                    )
                    text = part.get("refusal" if part["type"] == "refusal" else "text", "")
                    if text != old or new_google_part and part["type"] == "reasoning_text":
                        events.append(
                            {
                                "type": "response."
                                + {
                                    "reasoning_text": "reasoning_text",
                                    "refusal": "refusal",
                                    "output_text": "output_text",
                                }[part["type"]]
                                + ".delta",
                                "delta": text[len(old) :],
                                "contentIndex": content_index,
                                **common,
                            }
                        )
                    if part["type"] == "output_text":
                        previous_annotations: list[Any] = (
                            old_parts[content_index].get("annotations", [])
                            if content_index < len(old_parts)
                            else []
                        )
                        annotations = part.get("annotations", [])
                        if annotations[: len(previous_annotations)] != previous_annotations:
                            raise ValueError("provider changed an emitted citation")
                        for annotation_index in range(len(previous_annotations), len(annotations)):
                            events.append(
                                {
                                    "type": "response.output_text.annotation.added",
                                    "annotationIndex": annotation_index,
                                    "annotation": annotations[annotation_index],
                                    "contentIndex": content_index,
                                    **common,
                                }
                            )
        self.previous = copy.deepcopy(output)
        for event in events:
            event.setdefault("responseId", response.id)
            event["sequenceNumber"] = self.sequence
            self.sequence += 1
        return events

    @staticmethod
    def _empty_part(part: Json) -> Json:
        result = copy.deepcopy(part)
        result.pop("providerState", None)
        if "annotations" in result:
            result["annotations"] = []
        field = "refusal" if part["type"] == "refusal" else "text"
        if field in part:
            result[field] = ""
        return result

    def finish(self) -> list[Json]:
        if self.converse is not None:
            from tokedex.codecs.bedrock_converse import StreamEndedEarly
            from tokedex.core.errors import NetworkError, NetworkErrorData

            try:
                return [_event_value(item) for item in self.converse.finish()]
            except StreamEndedEarly:
                # A clean close before the lifecycle ends is a lost connection, as TypeScript says.
                raise NetworkError(
                    NetworkErrorData(
                        subkind="Other",
                        provider=self.provider,
                        model=self.model,
                        message="bedrock converse stream: connection closed before its metadata",
                    )
                ) from None
        if self.errored:
            return []
        if self.cohere is not None:
            return [_event_value(item) for item in self.cohere.finish()]
        if self.dialect == RESPONSES:
            if not self.terminal:
                raise ValueError("Responses stream closed before its terminal response")
            return []
        if self.dialect == MESSAGES and not self.terminal:
            raise ValueError("Anthropic stream closed before message_stop")
        if not self.finish_seen:
            raise ValueError("provider stream closed before a finish reason")
        if self.orchestrated and self.orchestrated.awaiting:
            raise ValueError("Missing server search continuation")
        self.response = self._decode(partial=False)
        if paths := self.unknown.extension():
            extensions = {**(self.response.extensions or Json()), **paths}
            self.response = self.response.model_copy(update={"extensions": extensions})
        if self.dialect == CHAT:
            self.response = self.response.model_copy(update={"completed_at": int(time.time())})
            self._close_chat_content()
        events = self._diff(self.response)
        output = self.previous
        for index in range(max(0, len(output) - 1) if self.serving_google else 0, len(output)):
            if (
                self.dialect == CHAT
                and not self.translate_search
                and output[index]["type"] != "function_call"
            ):
                continue
            if index in self.closed_blocks:
                continue
            events.extend(self._item_done(index, output[index]))
        events.append(
            {
                "type": "response." + self.response.status,
                "response": self.response.model_dump(by_alias=True, exclude_none=True),
            }
        )
        for event in events:
            if "sequenceNumber" not in event:
                event["sequenceNumber"] = self.sequence
                self.sequence += 1
            event.setdefault("responseId", self.response.id)
        return events

    def _item_done(self, index: int, item: Mapping[str, Any]) -> list[Json]:
        events: list[Json] = []
        if item["type"] == "function_call" and self.dialect != GOOGLE:
            events.append(
                {
                    "type": "response.function_call_arguments.done",
                    "value": item["arguments"],
                    "outputIndex": index,
                    "itemId": item["id"],
                    "name": item["name"],
                }
            )
        for content_index, part in enumerate(item.get("content", [])):
            common = {"outputIndex": index, "itemId": item["id"], "contentIndex": content_index}
            family = {
                "output_text": "output_text",
                "reasoning_text": "reasoning_text",
                "refusal": "refusal",
            }.get(part["type"])
            if family is not None and self.dialect != MESSAGES:
                events.append(
                    {
                        "type": "response." + family + ".done",
                        "refusal" if family == "refusal" else "text": part.get(
                            "refusal" if family == "refusal" else "text", ""
                        ),
                        **common,
                    }
                )
            events.append({"type": "response.content_part.done", "part": part, **common})
        events.append({"type": "response.output_item.done", "item": item, "outputIndex": index})
        return events


def _response_annotation(value: Json) -> Json:
    kind = value["type"]
    if kind == "url_citation":
        return {
            "type": kind,
            "url": value["url"],
            "title": value.get("title", ""),
            "startIndex": value.get("start_index", 0),
            "endIndex": value.get("end_index", 0),
        }
    if kind == "file_citation":
        return {
            "type": kind,
            "fileId": value["file_id"],
            "filename": value.get("filename", ""),
            "index": value.get("index", 0),
        }
    return {"type": "provider_citation", "dialect": RESPONSES, "citation": copy.deepcopy(value)}


def _responses_token_logprobs(raw: list[Any], path: str) -> list[Json]:
    tokens: list[Json] = []
    for index, entry in enumerate(raw):
        at = f"{path}[{index}]"
        if not is_object(entry):
            raise ValueError(f"{at}: expected object")
        value: Json = entry
        raw_bytes = value.get("bytes")
        if raw_bytes is not None and (
            not is_array(raw_bytes) or not all(_integral(byte) for byte in raw_bytes)
        ):
            raise ValueError(f"{at}.bytes: expected an integer array or null")
        logprob = value.get("logprob")
        if (
            not isinstance(logprob, int | float)
            or isinstance(logprob, bool)
            or not math.isfinite(logprob)
        ):
            raise ValueError(f"{at}.logprob: expected number")
        if not isinstance(value.get("token"), str):
            raise ValueError(f"{at}.token: expected string")
        token: Json = {"token": value["token"], "logprob": logprob}
        if "bytes" in value:
            token["bytes"] = None if raw_bytes is None else [int(byte) for byte in raw_bytes]
        if is_array(value.get("top_logprobs")):
            token["topLogprobs"] = _responses_token_logprobs(
                value["top_logprobs"], f"{at}.top_logprobs"
            )
        tokens.append(token)
    return tokens


def _integral(value: Any) -> bool:
    return type(value) is int or (type(value) is float and value.is_integer())


def _decode_responses_part(part: Json, raw_part: Json) -> None:
    if part["type"] == "output_text":
        # OpenAI sends an empty list on every part; only requested tokens are kept.
        raw_logprobs = raw_part.get("logprobs")
        part.pop("logprobs", None)
        if is_array(raw_logprobs) and raw_logprobs:
            part["logprobs"] = _responses_token_logprobs(raw_logprobs, "$.content[].logprobs")
        part["annotations"] = [
            _response_annotation(annotation) for annotation in raw_part.get("annotations", [])
        ]


def _canonical_response_event(
    value: Json, provider: str, model: str, identities: dict[str, str]
) -> Json:
    kind = value["type"]
    if (
        kind == "error"
        # The SDKs type a stream error's code as string | null; an absent code stays invalid.
        and (isinstance(value.get("code"), str) or ("code" in value and value["code"] is None))
        and isinstance(value.get("message"), str)
        and (value.get("param") is None or isinstance(value["param"], str))
    ):
        # As TypeScript's responseErrorFromWire: the provider's wording stays private.
        return {
            "type": "error",
            "error": {"code": "provider_error", "message": "openai: provider response failed"},
        }
    events = response_events()
    if kind not in events:
        hosted = events["response.hosted_tool.progress"]["properties"]["family"]["enum"]
        family = next((family for family in hosted if kind.startswith(f"response.{family}.")), None)
        if family is not None:
            return {
                "type": "response.hosted_tool.progress",
                "itemId": value["item_id"],
                "outputIndex": value.get("output_index", 0),
                "family": family,
                "nativeEventType": kind,
                "status": kind.removeprefix(f"response.{family}."),
                "payload": copy.deepcopy(value),
            }
        return {
            "type": "opaque",
            "dialect": RESPONSES,
            "nativeType": kind,
            "data": copy.deepcopy(value),
        }
    result = read_event(value)
    if "logprobs" in result:
        result["logprobs"] = _canonical_keys(result["logprobs"])
    if kind == "response.output_text.annotation.added":
        result["annotation"] = _response_annotation(value["annotation"])
    if kind in {"response.content_part.added", "response.content_part.done"}:
        _decode_responses_part(result["part"], value["part"])
    if str(result.get("type", "")).startswith("response.reasoning_summary_text."):
        result.setdefault("contentIndex", result.get("summaryIndex", 0))
    if "response" in result:
        result["response"] = decode_response(
            result["response"], RESPONSES, provider, model, identities=identities, streaming=True
        ).model_dump(by_alias=True, exclude_unset=True)
    if "item" in result:
        item = decode_response(
            {"id": "stream", "output": [result["item"]]},
            RESPONSES,
            provider,
            model,
            identities=identities,
            output_offset=result.get("outputIndex", 0),
            partial=kind == "response.output_item.added",
            streaming=True,
        ).output[0]
        result["item"] = item
    if provider == "xai" and "itemId" in result:
        marked = identities.get(f"xai-item:{result.get('outputIndex', 0)}")
        if marked is not None:
            result["itemId"] = marked
    return result


class ChatStreamProjector:
    """Invocation-local projection keeps tool indexes independent of item order."""

    def __init__(self, *, initial_usage: bool = True) -> None:
        self.tools: dict[int, int] = {}
        self.opening_arguments: dict[int, tuple[str, int]] = {}
        self.signatures: set[str] = set()
        self.reasoning_parts: set[tuple[str, bool, int]] = set()
        self.initial_usage: Usage | None = None
        self.started = False
        self.report_initial_usage = initial_usage
        self.logprobs_sent: set[tuple[str, int]] = set()

    def _replayed_arguments(self, index: int, delta: str) -> bool:
        if not delta:
            return False
        opening, offset = self.opening_arguments.pop(index, ("", 0))
        if not opening.startswith(delta, offset):
            return False
        end = offset + len(delta)
        if end == len(opening):
            return True
        # Only a complete object can be replayed in pieces. A partial opening
        # like '{"x":' can legitimately continue with another '{'.
        if offset == 0:
            try:
                if not is_object(from_json(opening, allow_inf_nan=False, cache_strings=False)):
                    return False
            except ValueError:
                return False
        self.opening_arguments[index] = (opening, end)
        return True

    def project(self, event: Json) -> list[ChatDelta]:
        kind = event["type"]
        if kind == "response.created":
            response: Json = event.get("response") or Json()
            if self.report_initial_usage and response.get("usage") is not None:
                usage = to_chat(CanonicalResponse.model_validate(response)).usage
                self.initial_usage = usage if usage.input_tokens > 0 else None
            return []
        if kind == "opaque":
            leave_out_event(event)
            return []
        item: Json = event.get("item") or Json()
        if kind == "response.output_item.added" and (
            item.get("type") not in {"message", "reasoning", "function_call"}
            or (
                item.get("type") == "message"
                and any(
                    part["type"] not in {"output_text", "refusal"}
                    for part in array_value(item.get("content"))
                )
            )
        ):
            raise FidelityError(
                [FidelityIssue(path="$.output", feature="response has no Chat projection")]
            )
        if item.get("type") == "function_call":
            check_chat_call(item, f"$.output[{event['outputIndex']}]")
        deltas: list[ChatDelta] = []
        if kind == "response.output_item.added" and item.get("type") == "function_call":
            index = event["outputIndex"]
            self.tools.setdefault(index, len(self.tools))
            self.opening_arguments[index] = (item["arguments"], 0)
        elif kind == "response.function_call_arguments.delta":
            if self._replayed_arguments(event["outputIndex"], event["delta"]):
                return []
        elif kind == "response.function_call_arguments.done" or (
            kind == "response.output_item.done" and item.get("type") == "function_call"
        ):
            index = event["outputIndex"]
            arguments = event.get("value", item.get("arguments"))
            # A completion supplies the arguments only if no bytes have been sent.
            if self.opening_arguments.pop(index, None) == ("", 0) and arguments:
                call = ToolCallDelta(index=self.tools[index], arguments_chunk=arguments)
                deltas.append(ChatDelta(tool_call_delta=call))
        if kind in {"response.reasoning_text.delta", "response.reasoning_summary_text.delta"}:
            summary = kind == "response.reasoning_summary_text.delta"
            self.reasoning_parts.add(
                (event["itemId"], summary, event["summaryIndex" if summary else "contentIndex"])
            )
        if (
            kind in {"response.output_item.added", "response.output_item.done"}
            and item.get("type") == "reasoning"
        ):
            # A whole item can arrive without text events. The closing
            # snapshot also repeats all parts already sent as deltas.
            for summary, field in [(False, "content"), (True, "summary")]:
                for index, part in enumerate(array_value(item.get(field))):
                    key = (item["id"], summary, index)
                    if part.get("text") and key not in self.reasoning_parts:
                        self.reasoning_parts.add(key)
                        deltas.append(ChatDelta(reasoning=part["text"]))
            for state in array_value(item.get("providerState")):
                if (
                    state["type"] in {"anthropic.thinking", "minimax.thinking"}
                    and state["signature"] not in self.signatures
                ):
                    signature = state["signature"]
                    self.signatures.add(signature)
                    deltas.append(ChatDelta(reasoning_signature=signature))
        delta = event_chat_delta(event, self.logprobs_sent)
        if delta is not None:
            if delta.tool_call_delta is not None:
                native = delta.tool_call_delta.index
                if native not in self.tools:
                    refuse("$.stream.outputIndex", "tool delta has no matching tool item")
                delta = delta.model_copy(
                    update={
                        "tool_call_delta": delta.tool_call_delta.model_copy(
                            update={"index": self.tools[native]}
                        )
                    }
                )
            deltas.append(delta)
        if deltas:
            usage = self.take_initial_usage()
            if usage is not None and deltas[0].usage is None:
                deltas[0] = deltas[0].model_copy(update={"usage": usage})
        return deltas

    def take_initial_usage(self) -> Usage | None:
        """Attach any opening usage to the first public delta exactly once."""
        if self.started:
            return None
        self.started = True
        return self.initial_usage


def event_chat_delta(event: Json, logprobs_sent: set[tuple[str, int]]) -> ChatDelta | None:
    kind = event["type"]
    if kind in {"response.output_text.delta", "response.output_text.done"}:
        part = (str(event.get("itemId", "")), int(event.get("contentIndex", 0)))
        done = kind.endswith(".done")
        if done and part in logprobs_sent:
            return None
        raw = (event.get("extensions") or Json()).get("openai.chat", {}).get("logprobs")
        tokens = array_value(event.get("logprobs"))
        logprobs = (
            raw
            if is_object(raw) and not done
            else chat_logprobs_from_tokens(tokens)
            if tokens
            else None
        )
        if logprobs is None and tokens:
            raise FidelityError(
                [
                    FidelityIssue(
                        path="$.stream.logprobs",
                        feature="logprobs",
                        reason="These logprobs have no exact Chat carrier",
                    )
                ]
            )
        if logprobs is not None:
            logprobs_sent.add(part)
        if done:
            # The finished text repeats its deltas' tokens; they go only when no delta sent them.
            return None if logprobs is None else ChatDelta.model_validate({"logprobs": logprobs})
        return ChatDelta.model_validate(
            {
                "text": event.get("delta", ""),
                **({"logprobs": logprobs} if logprobs is not None else {}),
            }
        )
    if kind == "response.refusal.delta":
        return ChatDelta(refusal=event.get("delta", ""))
    if kind in {"response.reasoning_text.delta", "response.reasoning_summary_text.delta"}:
        return ChatDelta(reasoning=event.get("delta", ""))
    if kind == "response.output_item.added" and event["item"]["type"] == "function_call":
        item = event["item"]
        return ChatDelta.model_validate(
            {
                "toolCallDelta": {
                    "index": event.get("outputIndex", 0),
                    "id": item.get("callId"),
                    "name": item.get("name"),
                    "argumentsChunk": item["arguments"],
                    **(
                        {"signature": item["providerState"][0]["signature"]}
                        if item.get("providerState")
                        and item["providerState"][0]["type"] == "google.thought_signature"
                        else {}
                    ),
                }
            }
        )
    if kind == "response.output_item.done" and event["item"]["type"] == "function_call":
        item = event["item"]
        if (
            item.get("providerState")
            and item["providerState"][0]["type"] == "google.thought_signature"
        ):
            return ChatDelta.model_validate(
                {
                    "toolCallDelta": {
                        "index": event.get("outputIndex", 0),
                        "signature": item["providerState"][0]["signature"],
                    }
                }
            )
    if kind == "response.function_call_arguments.delta":
        return ChatDelta.model_validate(
            {
                "toolCallDelta": {
                    "index": event.get("outputIndex", 0),
                    "argumentsChunk": event.get("delta", ""),
                }
            }
        )
    if kind in {"response.completed", "response.incomplete", "response.failed"}:
        response = to_chat(CanonicalResponse.model_validate(event["response"]))
        return ChatDelta(
            finish_reason=response.finish_reason,
            usage=Usage.model_validate(response.usage),
            assistant=response.assistant,
        )
    return None


def _event_value(event: ModelStreamEvent) -> Json:
    value: Json = event.model_dump(by_alias=True, exclude_unset=True)["event"]
    return value
