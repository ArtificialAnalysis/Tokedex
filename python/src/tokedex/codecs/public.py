"""Gateway dialect ingress and egress over the canonical execution contract.

These projections are independent of HTTP framing and of provider selection.
Application JSON is opaque; only protocol-owned fields change spelling.
"""

from __future__ import annotations

import base64
import copy
import json
import math
import re
import time
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from typing import Any, NamedTuple

from pydantic import PrivateAttr

from tokedex.codecs import search_results
from tokedex.codecs.anthropic.fallback import validate_request as validate_fallback_request
from tokedex.codecs.anthropic.history import place_system_messages
from tokedex.codecs.anthropic.thinking_origin import (
    carried_thinking,
    label_thinking,
    public_redacted,
    redacted_data,
    thinking_label,
)
from tokedex.codecs.canonical import (
    MESSAGES,
    RESPONSES,
    ChatStreamProjector,
    chat_request,
    check_chat_call,
    computer_screenshot,
    refuse,
    refuse_output,
    responses_part,
    responses_tools,
    set_thinking_budget_field,
    to_chat,
)
from tokedex.codecs.native_wire import admit_native_request
from tokedex.codecs.openai_chat.assistant_history import (
    CHAT_INGRESS,
    assistant_history_ingress,
    has_router_details,
    reasoning_detail_items,
    unknown_conversation_fields,
)
from tokedex.codecs.openai_chat.decode_request import decode_request as decode_chat
from tokedex.codecs.openai_chat.decode_request import only_fields
from tokedex.codecs.openai_chat.encode import encode_response as encode_chat
from tokedex.codecs.openai_chat.encode import serialize_usage
from tokedex.codecs.request_issues import UNKNOWN_FIELDS, holds_call_metadata
from tokedex.codecs.responses_cache import carried_breakpoints
from tokedex.codecs.responses_items import output_item_types
from tokedex.codecs.shared.answer_report import reports_answer
from tokedex.codecs.shared.inert_fields import asked_messages_body
from tokedex.codecs.shared.termination import ended_unexplained, named_reason
from tokedex.codecs.shared.tool_call_signature import tool_call_signature_field
from tokedex.codecs.shared.unknown_event import leave_out_event
from tokedex.codecs.shared.wire import configured_tool_from_wire, write_item
from tokedex.core._internal.json import array_value, is_array, is_object
from tokedex.core._internal.schema_failure import can_leave_call_open, reports_failure
from tokedex.core.codec import EncodeMeta
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalResponseRequest,
    CanonicalStreamEvent,
    FidelityDecision,
    FidelityError,
    FidelityIssue,
    InvocationSecretRegistry,
    assert_json_structure_bounds,
    request_dict,
)

Json = dict[str, Any]
_OPAQUE = {
    "parameters",
    "schema",
    "metadata",
    "variables",
    "arguments",
    "input_schema",
    "filters",
    "data",
    "payload",
    "citation",
    "outputSchema",
    "output_schema",
}

_INTERNAL = {"idSource", "assistantMessageId", "callIdSource", "argumentsMalformed"}
_ENVELOPES = {
    "anthropic.thinking": "tokedex.anthropic-thinking.v1:",
    "minimax.thinking": "tokedex.minimax-thinking.v1:",
    "anthropic.redacted_thinking": "tokedex.anthropic-redacted-thinking.v1:",
    "xai.reasoning": "tokedex.xai-reasoning.v1:",
    "bedrock.reasoning": "tokedex.bedrock-reasoning.v1:",
    "bedrock.redacted_reasoning": "tokedex.bedrock-redacted-reasoning.v1:",
}
# A router-issued reasoning item with no replay state (a Gemini thought, a
# Cohere thinking block) has nothing to pass back; a stateless client that asked
# for encrypted reasoning gets this exact marker, which carries nothing and is
# dropped when it comes back.
_NO_REPLAY_STATE_MARKER = "tokedex.no-replay-state.v1:"
_ROUTER_REASONING_ID = r"rs_tokedex_[0-9a-f]{32}"
# A message, call or item id the router generated for a provider that issued
# none of its own. A provider that checks the ids it is sent (OpenAI Responses
# requires its own prefixes) must never receive one. Mirrors TypeScript's
# isRouterItemId.
_ROUTER_ITEM_ID = r"(?:msg|call|item)_[0-9a-f]{32}"
# Opaque encrypted content (OpenAI's, or any not in a router envelope) that
# looks like a router envelope rides in this escape and is decoded one layer,
# so no provider's bytes are read as another's state. Mirrors TypeScript's
# publicOpaqueEncryptedContent.
_OPAQUE_ENCRYPTED_CONTENT_ENVELOPE = "tokedex.opaque-encrypted-content.v1:"
_RESERVED_ENCRYPTED_CONTENT_NAMESPACES = tuple(
    prefix[: -len("v1:")]
    for prefix in (
        *_ENVELOPES.values(),
        _OPAQUE_ENCRYPTED_CONTENT_ENVELOPE,
        _NO_REPLAY_STATE_MARKER,
    )
)


def _public_opaque_encrypted_content(value: str) -> str:
    if value.startswith(_RESERVED_ENCRYPTED_CONTENT_NAMESPACES):
        return _OPAQUE_ENCRYPTED_CONTENT_ENVELOPE + json.dumps(
            value, ensure_ascii=False, separators=(",", ":")
        )
    return value


def _opaque_encrypted_content(value: str) -> str | None:
    """The provider bytes an opaque escape carries; None when it is no escape."""
    if not value.startswith(_OPAQUE_ENCRYPTED_CONTENT_ENVELOPE):
        return None
    try:
        raw: Any = json.loads(value[len(_OPAQUE_ENCRYPTED_CONTENT_ENVELOPE) :])
    except ValueError:
        raw = None
    if not isinstance(raw, str) or not raw:
        raise ValueError("$.encrypted_content: invalid opaque encrypted content envelope")
    return raw


# The field each enveloped state carries on the Responses wire.
_ENVELOPE_FIELDS = {
    "anthropic.thinking": "signature",
    "minimax.thinking": "signature",
    "anthropic.redacted_thinking": "data",
    "xai.reasoning": "encryptedContent",
    "bedrock.reasoning": "signature",
    "bedrock.redacted_reasoning": "data",
}
_ASSISTANT_ITEMS = {
    "reasoning",
    "function_call",
    "custom_tool_call",
    "file_search_call",
    "web_search_call",
    "computer_call",
    "code_interpreter_call",
    "image_generation_call",
    "mcp_call",
    "mcp_list_tools",
    "mcp_approval_request",
    "local_shell_call",
    "shell_call",
    "apply_patch_call",
    "tool_search_call",
    "program",
    "compaction",
    "context_compaction",
}

# The fields a Responses API gives a hosted tool's calls and results.
_HOSTED_ITEM_FIELDS = {
    "type",
    "id",
    "status",
    "role",
    "queries",
    "results",
    "action",
    "actions",
    "call_id",
    "output",
    "pending_safety_checks",
    "acknowledged_safety_checks",
    "container_id",
    "code",
    "outputs",
    "result",
    "server_label",
    "name",
    "arguments",
    "error",
    "approval_request_id",
    "approve",
    "reason",
    "operation",
    "environment",
    "caller",
    "created_by",
    "max_output_length",
    "execution",
    "tools",
    "fingerprint",
    "encrypted_content",
}
_WEB_SEARCH_FIELDS = {"type", "search_context_size", "user_location", "filters"}
_MCP_TOOL_FIELDS = {
    "type",
    "server_label",
    "server_url",
    "connector_id",
    "authorization",
    "headers",
    "allowed_tools",
    "require_approval",
}
_HOSTED_TOOL_FIELDS = {
    "type",
    "name",
    "description",
    "format",
    "search_context_size",
    "user_location",
    "filters",
    "vector_store_ids",
    "max_num_results",
    "ranking_options",
    "display_width",
    "display_height",
    "environment",
    "container",
    "model",
    "quality",
    "size",
    "output_format",
    "output_compression",
    "background",
    "input_fidelity",
    "moderation",
    "config",
    "tools",
}


_DIRECT = {
    "background",
    "store",
    "previous_response_id",
    "conversation",
    "prompt",
    "truncation",
    "context_management",
    "user",
    "parallel_tool_calls",
    "max_tool_calls",
    "temperature",
    "top_p",
    "max_output_tokens",
    "include",
    "metadata",
    "service_tier",
    "modalities",
    "audio",
    "seed",
}


# These are protocol field names, not a casing convention for arbitrary JSON.
_WIRE_KEYS = {
    "call_id",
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
    "file_id",
    "media_type",
    "top_logprobs",
    "text_offset",
    "start_index",
    "end_index",
    "output_schema",
    "allowed_callers",
    "defer_loading",
    "expires_at",
    "is_error",
    "tool_choice",
    "budget_tokens",
    "include_thoughts",
    "stream_options",
    "include_usage",
    "include_obfuscation",
    "safety_identifier",
    "output_config",
    "prompt_cache_breakpoint",
    "created_at",
    "completed_at",
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "input_tokens_details",
    "output_tokens_details",
    "cached_tokens",
    "cache_write_tokens",
    "reasoning_tokens",
    "answer_tokens",
    "incomplete_details",
    "sequence_number",
    "response_id",
    "item_id",
    "output_index",
    "content_index",
    "summary_index",
    "annotation_index",
    "native_event_type",
    "native_type",
    "native_reason",
    "stop_sequence",
    "extra_content",
    "thought_signature",
    "original_comparator",
    "authorization_token",
    "tool_configuration",
    "allowed_tools",
} | _DIRECT
_TO_CANONICAL = {
    key: re.sub(r"_([a-z])", lambda match: match[1].upper(), key) for key in _WIRE_KEYS
}
_TO_WIRE = {canonical: wire for wire, canonical in _TO_CANONICAL.items()}


def _camel(key: str) -> str:
    return _TO_CANONICAL.get(key, key)


def _snake(key: str) -> str:
    return _TO_WIRE.get(key, key)


def _extension(value: Json, raw: Json, known: set[str]) -> Json:
    residual = {key: copy.deepcopy(child) for key, child in raw.items() if key not in known}
    if residual:
        value["extensions"] = {RESPONSES: residual}
    return value


def _keys(value: Any, *, wire: bool = False) -> Any:
    if is_array(value):
        return [_keys(child, wire=wire) for child in value]
    if not is_object(value):
        return value
    result: Json = {}
    for key, child in value.items():
        if wire and (key in _INTERNAL or key in {"extensions", "providerState"}):
            continue
        if wire and key == "annotations" and value.get("type") == "output_text":
            result[key] = [_responses_annotation_to_wire(annotation) for annotation in child]
            continue
        result[_snake(key) if wire else _camel(key)] = (
            copy.deepcopy(child) if key in _OPAQUE else _keys(child, wire=wire)
        )
    if wire:
        for key, child in value.get("extensions", {}).get(RESPONSES, {}).items():
            if key in result and result[key] != child:
                refuse("$.extensions", "extension overrides a public protocol field")
            result[key] = copy.deepcopy(child)
    return result


def _own_keys(value: Json) -> Json:
    """An object's own fields under our names. What each holds is copied as it is."""
    return {_camel(key): copy.deepcopy(child) for key, child in value.items()}


def read_image_source(value: Json) -> Json:
    return _source(value, "image")


def _source(value: Json, family: str) -> Json:
    if "file_id" in value:
        return {
            "type": "file_id",
            "fileId": value["file_id"],
            **({"mediaType": value["media_type"]} if "media_type" in value else {}),
        }
    url = value.get("image_url" if family == "image" else "file_url")
    if isinstance(url, str) and not url.startswith("data:"):
        return {
            "type": "url",
            "url": url,
            **({"mediaType": value["media_type"]} if "media_type" in value else {}),
        }
    data = url if url is not None else value.get("file_data")
    if not isinstance(data, str):
        raise ValueError(f"input_{family}: expected a URL, file ID, or base64 payload")
    if data.startswith("data:"):
        match = re.fullmatch(r"data:([^;,]+);base64,(.*)", data, re.DOTALL)
        if match is None:
            raise ValueError("expected a base64 data URL")
        return {"type": "base64", "mediaType": match[1], "data": match[2]}
    return {
        "type": "base64",
        "mediaType": value.get("media_type", "application/octet-stream"),
        "data": data,
    }


def read_input_part(value: Json, path: str) -> Json:
    kind = value["type"]
    if kind in {"input_image", "input_file"}:
        result = {"type": kind, "source": _source(value, kind.removeprefix("input_"))}
        result.update({key: value[key] for key in ("detail", "filename") if key in value})
    elif kind == "input_audio":
        audio = value["input_audio"]
        for key, child in audio.items():
            if key not in {"data", "format"} and child is not None:
                raise ValueError(f"{path}.input_audio.{key}: unsupported field")
        result = {
            "type": kind,
            "format": audio["format"],
            "source": {
                "type": "base64",
                "data": audio["data"],
                "mediaType": "audio/" + audio["format"],
            },
        }
    else:
        result = _keys(value)
        if kind == "output_text":
            result.setdefault("annotations", [])
    if "prompt_cache_breakpoint" in value:
        if value["prompt_cache_breakpoint"] != {"mode": "explicit"}:
            raise ValueError("prompt_cache_breakpoint must be {mode: explicit}")
        result["promptCacheBreakpoint"] = {"type": "prompt_cache_breakpoint"}
    known = {
        "input_text": {"type", "text", "prompt_cache_breakpoint"},
        "input_image": {
            "type",
            "image_url",
            "file_id",
            "media_type",
            "detail",
            "prompt_cache_breakpoint",
        },
        "input_file": {
            "type",
            "file_url",
            "file_id",
            "file_data",
            "media_type",
            "filename",
            "detail",
        },
        "input_audio": {"type", "input_audio"},
        "output_text": {"type", "text", "annotations", "logprobs"},
        "reasoning_text": {"type", "text"},
        "refusal": {"type", "refusal"},
    }.get(kind)
    if known is not None:
        result = {
            key: child
            for key, child in result.items()
            if key in {_camel(k) for k in known} or key == "source"
        }
        return _extension(result, value, known)
    raise ValueError(f"unsupported Responses content part {kind}")


def _response_parts(values: Sequence[Json], path: str) -> list[Json]:
    return [read_input_part(value, f"{path}[{index}]") for index, value in enumerate(values)]


def _response_item(
    raw: Json, assistant: str, path: str, secrets: InvocationSecretRegistry | None = None
) -> Json:
    value = copy.deepcopy(raw)
    kind = value.get("type", "message" if "role" in value else None)
    value["type"] = kind
    known = {
        "message": {
            "type",
            "role",
            "content",
            "name",
            "phase",
            *({"id"} if value.get("id") is not None else set[str]()),
        },
        "reasoning": {"type", "id", "content", "summary", "encrypted_content", "status"},
        "function_call": {
            "type",
            "id",
            "call_id",
            "name",
            "arguments",
            "namespace",
            "caller",
            "status",
            "extra_content",
        },
        "custom_tool_call": {
            "type",
            "id",
            "call_id",
            "name",
            "input",
            "namespace",
            "caller",
            "status",
        },
        "function_call_output": {
            "type",
            "id",
            "call_id",
            "output",
            "is_error",
            "name",
            "namespace",
            "caller",
            "created_by",
            "status",
        },
        "custom_tool_call_output": {
            "type",
            "id",
            "call_id",
            "output",
            "is_error",
            "name",
            "namespace",
            "caller",
            "created_by",
            "status",
        },
        "item_reference": {"type", "id"},
        "additional_tools": {"type", "id", "role", "tools"},
    }.get(kind, _HOSTED_ITEM_FIELDS)
    item = _own_keys({key: child for key, child in value.items() if key in known})
    if kind == "additional_tools":
        item["tools"] = [read_tool(tool, secrets) for tool in value["tools"]]
    elif kind == "tool_search_output" and isinstance(value.get("tools"), list):
        item["tools"] = [read_tool(tool, secrets) for tool in value["tools"]]
    if kind == "opaque":
        raise ValueError("opaque is canonical-only; use the native Responses item type")
    if kind == "message":
        content = value.get("content", [])
        item["content"] = (
            content if isinstance(content, str) else _response_parts(content, path + ".content")
        )
        if value.get("role") == "assistant":
            item["assistantMessageId"] = assistant
    elif kind == "reasoning":
        for field in ("content", "summary"):
            item[field] = [
                _extension(
                    {key: part[key] for key in ("type", "text") if key in part},
                    part,
                    {"type", "text"},
                )
                for part in array_value(value.get(field))
            ]
        item["assistantMessageId"] = assistant
        encrypted = value.get("encrypted_content")
        if isinstance(encrypted, str) and encrypted.startswith("tokedex.no-replay-state."):
            # Dropped on the way in, never forwarded upstream.
            if encrypted != _NO_REPLAY_STATE_MARKER:
                raise ValueError("$.encrypted_content: malformed no-replay-state marker")
            item_id = value.get("id")
            if not isinstance(item_id, str) or not re.fullmatch(_ROUTER_REASONING_ID, item_id):
                raise ValueError(
                    "$.encrypted_content: no-replay-state marker on a reasoning item "
                    "the router did not issue"
                )
            item.pop("encryptedContent", None)
            encrypted = None
        escaped = _opaque_encrypted_content(encrypted) if isinstance(encrypted, str) else None
        if escaped is not None:
            encrypted = escaped
            item["encryptedContent"] = escaped
        for state, prefix in _ENVELOPES.items():
            if escaped is None and isinstance(encrypted, str) and encrypted.startswith(prefix):
                carried = encrypted[len(prefix) :]
                if state.startswith("bedrock.") and not carried:
                    raise ValueError(f"$.encrypted_content: empty {state} envelope")
                item["providerState"] = [{"type": state, _ENVELOPE_FIELDS[state]: carried}]
                item.pop("encryptedContent", None)
                break
        else:
            item_id = value.get("id")
            if isinstance(item_id, str) and (
                isinstance(encrypted, str) or not re.fullmatch(_ROUTER_REASONING_ID, item_id)
            ):
                item["providerState"] = [
                    {
                        "type": "openai.reasoning",
                        "itemId": value["id"],
                        **({"encryptedContent": encrypted} if isinstance(encrypted, str) else {}),
                    }
                ]
    elif kind in {"function_call", "custom_tool_call"}:
        item.update(assistantMessageId=assistant, callIdSource="provider")
        extra = value.get("extra_content")
        if extra is not None:
            signature = extra.get("google", {}).get("thought_signature")
            if (
                not isinstance(signature, str)
                or not signature
                or extra != {"google": {"thought_signature": signature}}
            ):
                refuse("$.input.extra_content", "function replay carrier")
            item.pop("extraContent", None)
            item["providerState"] = [
                {"type": "google.thought_signature", "signature": signature, "encoding": "base64"}
            ]
    elif kind in {"function_call_output", "custom_tool_call_output"}:
        if isinstance(value.get("output"), list):
            item["output"] = _response_parts(value["output"], path + ".output")
        if not isinstance(item.get("createdBy"), str):
            item.pop("createdBy", None)
    if item.get("caller", ...) is None:
        del item["caller"]
    if kind in _ASSISTANT_ITEMS or (
        kind == "tool_search_output" and value.get("execution") == "server"
    ):
        item["assistantMessageId"] = assistant
    if kind == "compaction_trigger":
        payload = {key: child for key, child in value.items() if key not in {"type", "id"}}
        return {
            "type": kind,
            **({"id": value["id"]} if "id" in value else {}),
            "payload": payload,
        }
    if kind not in output_item_types() and kind != "additional_tools":
        return {
            "type": "opaque",
            "dialect": RESPONSES,
            "nativeType": kind,
            "data": copy.deepcopy(value),
            **({"id": value["id"]} if "id" in value else {}),
        }
    return _extension(item, value, known)


def read_tool(raw: Json, secrets: InvocationSecretRegistry | None = None) -> Json:
    kind = raw["type"]
    if kind == "mcp" and ("authorization" in raw or "headers" in raw):
        if secrets is None:
            raise ValueError("Responses sensitive request fields require an invocation scope")
        raw = copy.deepcopy(raw)
        if "authorization" in raw:
            raw["authorization"] = secrets.store(raw["authorization"])
        if "headers" in raw:
            if not is_object(raw["headers"]):
                raise ValueError("MCP headers must be a string map")
            raw["headers"] = {key: secrets.store(value) for key, value in raw["headers"].items()}
    if kind in {"namespace", "tool_search", "deferred"}:
        if "config" in raw and set(raw) - {"type", "config"}:
            raise ValueError("cannot combine config with top-level configured-tool fields")
        config = copy.deepcopy(
            raw.get("config", {key: child for key, child in raw.items() if key != "type"})
        )
        nested = config.pop("tools", None)
        mapped = configured_tool_from_wire(config)
        if nested is not None:
            mapped["tools"] = [read_tool(child, secrets) for child in nested]
        return {"type": kind, "config": mapped}
    known = {
        "function": {
            "type",
            "name",
            "description",
            "parameters",
            "strict",
            "output_schema",
            "allowed_callers",
            "defer_loading",
        },
        "custom": {"type", "name", "description", "format"},
        "web_search": _WEB_SEARCH_FIELDS,
        "web_search_preview": _WEB_SEARCH_FIELDS,
        "mcp": _MCP_TOOL_FIELDS,
    }.get(kind, _HOSTED_TOOL_FIELDS)
    tool = _own_keys({key: child for key, child in raw.items() if key in known})
    if kind == "code_interpreter" and is_object(tool.get("container")):
        tool["container"] = _own_keys(tool["container"])
    return _extension(tool, raw, known)


def _router_identified(item: Json) -> Json:
    """A client that switches model mid-conversation echoes the ids the router
    minted for the previous provider. They identify nothing to the next one, so
    they go no further than the router."""
    item_id = item.get("id")
    if item.get("type") == "item_reference" or not isinstance(item_id, str):
        return item
    pattern = _ROUTER_ITEM_ID
    if item.get("type") == "reasoning":
        # One with encrypted content is known by its id, whoever made that.
        if item.get("providerState") is not None:
            return item
        pattern = _ROUTER_REASONING_ID
    return {**item, "idSource": "router"} if re.fullmatch(pattern, item_id) else item


def responses_request(body: Json, secrets: InvocationSecretRegistry | None = None) -> Json:
    """Decode the native Responses request without the flat Chat bridge."""
    assert_json_structure_bounds(body)
    body = dict(body)
    for field in ("input", "instructions"):
        value = body.get(field)
        if is_array(value):
            # The gateway treats every non-string, non-array message content as
            # empty, before validating individual content parts. Leave all other
            # item fields and application-owned JSON for their normal admission.
            body[field] = [
                {**item, "content": []}
                if is_object(item)
                and item.get("type", "message" if "role" in item else None) == "message"
                and not isinstance(item.get("content"), str | list)
                else item
                for item in value
            ]
    body = admit_native_request("ResponseRequest", body)
    known = _DIRECT | {
        "model",
        "input",
        "instructions",
        "stream",
        "stream_options",
        "tools",
        "text",
        "reasoning",
        "tool_choice",
        "top_logprobs",
        "prompt_cache_key",
        "prompt_cache_retention",
        "prompt_cache_options",
        "moderation",
        "safety_identifier",
    }
    result: Json = {"model": body["model"], "input": body.get("input", [])}
    for key in ("input", "instructions"):
        if key in body:
            value = body[key]
            if not is_array(value):
                result[key] = value
            else:
                result[key] = []
                assistant: str | None = None
                for index, item in enumerate(value):
                    is_assistant = (
                        item.get("role") == "assistant"
                        or item.get("type") in _ASSISTANT_ITEMS
                        or (
                            item.get("type") == "tool_search_output"
                            and item.get("execution") == "server"
                        )
                    )
                    if is_assistant and assistant is None:
                        assistant = "msg_" + uuid.uuid4().hex
                    elif not is_assistant:
                        assistant = None
                    result[key].append(
                        _router_identified(
                            _response_item(item, assistant or "", f"$.{key}[{index}]", secrets)
                        )
                    )
    for key in _DIRECT | {"stream", "text", "reasoning", "tool_choice"}:
        if key in {"text", "reasoning"} and is_object(body.get(key)):
            allowed = (
                {"format", "verbosity"}
                if key == "text"
                else {"mode", "budget_tokens", "context", "effort", "summary"}
            )
            native = body[key]
            result[key] = _extension(
                _keys({k: v for k, v in native.items() if k in allowed}), native, allowed
            )
        elif key in body:
            result[_camel(key)] = (
                _keys(body[key])
                if key in {"text", "reasoning", "tool_choice"}
                else copy.deepcopy(body[key])
            )
    if "stream_options" in body:
        options = body["stream_options"]
        if options is not None and set(options) - {"include_obfuscation", "include_usage"}:
            raise ValueError("unsupported Responses stream_options field")
        result["streamOptions"] = _keys(options)
    if "tools" in body:
        result["tools"] = (
            None if body["tools"] is None else [read_tool(t, secrets) for t in body["tools"]]
        )
    # A null top_logprobs is OpenAI's unset default: it asks for no logprobs.
    top_logprobs = body.get("top_logprobs")
    if top_logprobs is not None or "message.output_text.logprobs" in (body.get("include") or []):
        result["logprobs"] = {
            "enabled": True,
            **({"topLogprobs": top_logprobs} if top_logprobs is not None else {}),
        }
    cache: Json = {}
    for wire, name in (("prompt_cache_key", "key"), ("prompt_cache_retention", "retention")):
        if wire in body:
            cache[name] = body[wire]
    if "prompt_cache_options" in body:
        options = body["prompt_cache_options"]
        if not is_object(options):
            raise ValueError("prompt_cache_options must be an object")
        cache.update({key: options[key] for key in ("mode", "ttl") if key in options})
        residual = {key: child for key, child in options.items() if key not in {"mode", "ttl"}}
        if residual:
            cache["extensions"] = {RESPONSES: residual}
    if cache:
        result["promptCache"] = cache
    provider = {
        _camel(key): body[key] for key in ("moderation", "safety_identifier") if key in body
    }
    if provider:
        result["providerOptions"] = {"openai": provider}
    residual = {key: copy.deepcopy(value) for key, value in body.items() if key not in known}
    if residual:
        result["extensions"] = {RESPONSES: residual}
    return result


def _cache(block: Json) -> Json:
    cache = block.get("cache_control")
    if cache is None:
        return {}
    if (
        not is_object(cache)
        or cache.get("type") != "ephemeral"
        or (set(cache) - {"type", "ttl"})
        or ("ttl" in cache and not isinstance(cache["ttl"], str))
    ):
        raise ValueError("invalid Messages cache_control")
    return {
        "promptCacheBreakpoint": {
            "type": "prompt_cache_breakpoint",
            **({"ttl": cache["ttl"]} if "ttl" in cache else {}),
        }
    }


def _only(value: Json, allowed: set[str], path: str) -> None:
    unexpected = set(value) - allowed
    if unexpected:
        raise ValueError(
            f"{path}.{sorted(unexpected)[0]}: parameter is not installed on this gateway"
        )


def _thinking_state(signature: str) -> Json:
    for kind in ("anthropic.thinking", "minimax.thinking"):
        prefix = _ENVELOPES[kind]
        if signature.startswith(prefix):
            try:
                decoded: Any = json.loads(signature[len(prefix) :])
            except ValueError as error:
                raise ValueError("invalid Messages thinking origin envelope") from error
            if not isinstance(decoded, str) or not decoded:
                raise ValueError("invalid Messages thinking origin envelope")
            return {"type": kind, "signature": decoded}
    if signature.startswith(
        ("tokedex.anthropic-thinking.", "tokedex.minimax-thinking.", "tokedex.messages-thinking.")
    ):
        raise ValueError("invalid Messages thinking origin envelope")
    return {"type": "anthropic.thinking", "signature": signature}


def _thinking_signature(state: Json, origin: Json | None = None) -> str:
    if origin:
        return label_thinking(state, origin, "signature")
    signature = state["signature"]
    if state["type"] == "minimax.thinking" or signature.startswith(
        ("tokedex.anthropic-thinking.", "tokedex.minimax-thinking.", "tokedex.messages-thinking.")
    ):
        return _ENVELOPES[state["type"]] + json.dumps(
            signature, ensure_ascii=False, separators=(",", ":")
        )
    return signature


def _message_parts(block: Json) -> list[Json]:
    kind = block["type"]
    if kind == "text":
        _only(block, {"type", "text", "cache_control"}, "$.content")
        return [{"type": "input_text", "text": block["text"], **_cache(block)}]
    if kind not in {"image", "document"}:
        raise ValueError(f"unsupported Messages content block {kind}")
    _only(
        block,
        {"type", "source", "cache_control"}
        | ({"title", "context", "citations"} if kind == "document" else set[str]()),
        "$.content",
    )
    fields: Json = {}
    if block.get("context") is not None:
        if not isinstance(block["context"], str):
            raise ValueError("document.context must be a string")
        fields["context"] = block["context"]
    if block.get("citations") is not None:
        citations = block["citations"]
        _only(citations, {"enabled"}, "$.content.citations")
        if "enabled" in citations and not isinstance(citations["enabled"], bool):
            raise ValueError("document.citations.enabled must be a boolean")
        fields["citations"] = citations
    title = block.get("title")
    if title is not None and not isinstance(title, str):
        raise ValueError("document.title must be a string")
    raw_source = block["source"]
    if kind == "document" and raw_source["type"] == "content":
        _only(raw_source, {"type", "content"}, "$.content.source")
        content = raw_source["content"]
        if not isinstance(content, str) and (not is_array(content) or not content):
            raise ValueError("document source.content must be text or a non-empty block array")
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content
        parts: list[Json] = []
        for index, child in enumerate(blocks):
            place = {"block": index, "blocks": len(blocks)}
            if isinstance(content, str):
                place["text"] = True
            if child.get("type") == "text":
                _only(child, {"type", "text"}, "$.content.source.content")
                part: Json = {
                    "type": "input_file",
                    "source": _text_document_source(child["text"]),
                    **({"filename": title} if title is not None else {}),
                }
            elif child.get("type") == "image":
                _only(child, {"type", "source"}, "$.content.source.content")
                part = _message_parts(child)[0]
            else:
                raise ValueError("document source.content requires text or image blocks")
            part["extensions"] = {
                MESSAGES: {
                    "contentSource": place,
                    **(
                        {**fields, **({"title": title} if title is not None else {})}
                        if index == 0
                        else {}
                    ),
                }
            }
            if index == len(blocks) - 1:
                part.update(_cache(block))
            parts.append(part)
        return parts
    source = _keys(raw_source)
    if kind == "document" and source["type"] == "text":
        _only(raw_source, {"type", "media_type", "data"}, "$.content.source")
        if raw_source.get("media_type") != "text/plain":
            raise ValueError("text document source.media_type must be text/plain")
        source = _text_document_source(raw_source["data"])
    if source["type"] == "url" and kind == "document":
        source["mediaType"] = "application/pdf"
    if source["type"] == "file":
        source["type"] = "file_id"
        source["provider"] = "anthropic"
        if kind == "document":
            source["mediaType"] = "application/pdf"
    part = {
        "type": "input_image" if kind == "image" else "input_file",
        "source": source,
        **_cache(block),
    }
    if title is not None:
        part["filename"] = title
    if fields:
        part["extensions"] = {MESSAGES: fields}
    return [part]


def _text_document_source(text: Any) -> Json:
    if not isinstance(text, str):
        raise ValueError("text document content must be a string")
    return {
        "type": "base64",
        "mediaType": "text/plain",
        "data": base64.b64encode(text.encode()).decode(),
    }


_THINKING_DISPLAY_UPDATES_BETA = "thinking-display-updates-2026-08-18"


_NATIVE_OUTPUT_EFFORTS = frozenset({"low", "medium", "high", "xhigh", "max"})


def _stated_default_effort(expected: Json, actual: Json, body: Json) -> str | None:
    """The Group default effort admission gave a request that named no reasoning, if that is all."""
    reasoning: Json = actual.get("reasoning") or Json()
    effort = reasoning.get("effort")
    if (
        effort not in _NATIVE_OUTPUT_EFFORTS
        or "reasoning" in expected
        or actual["reasoning"] != {"effort": effort}
        or {key: child for key, child in actual.items() if key != "reasoning"} != expected
        or body.keys() & {"thinking", "fallbacks", "fallback_credit_token"}
        or not isinstance(body.get("output_config", {}), dict)
        or "effort" in body.get("output_config", {})
        or any("output_config" in message for message in body.get("messages", []))
    ):
        return None
    return str(effort)


def _omit_foreign_thinking(body: Json, expected: Json, admitted: Json) -> None:
    """Rebind only thinking blocks covered by the admitted history omission."""
    if body.get("fallback_credit_token") is not None:
        refuse("$.input", "reasoning omission changes a fallback-credit matched field")
    # The Messages decoder emits one reasoning item per thinking block,
    # in native order. All other fields must still match the admitted request.
    kept = {i["id"] for i in admitted["input"] if i["type"] == "reasoning"}
    slots: list[bool] = []
    retained: list[Json] = []
    for item in expected["input"]:
        if item["type"] == "reasoning":
            slots.append(item["id"] in kept)
            if not slots[-1]:
                continue
        retained.append(item)
    expected["input"] = retained
    messages: list[Json] = []
    position = 0
    for message in body["messages"]:
        content = message["content"]
        if message["role"] == "assistant" and isinstance(content, list) and content:
            blocks: list[Json] = []
            for block in array_value(content):
                if block["type"] in ("redacted_thinking", "thinking"):
                    if position >= len(slots):
                        refuse("$.input", "native reasoning rewrite integrity")
                    position += 1
                    if not slots[position - 1]:
                        continue
                blocks.append(block)
            if not blocks:
                continue
            message["content"] = blocks
        messages.append(message)
    if position != len(slots):
        refuse("$.input", "native reasoning rewrite integrity")
    body["messages"] = messages


def _omit_call_signatures(body: Json, expected: Json) -> None:
    """Leave out the signatures of past calls, which the admitted history no longer holds."""
    if body.get("fallback_credit_token") is not None:
        refuse("$.input", "signature omission changes a fallback-credit matched field")
    expected["input"] = [
        {key: child for key, child in item.items() if key != "providerState"}
        if item["type"] == "function_call"
        else item
        for item in expected["input"]
    ]
    for message in body["messages"]:
        content = message["content"]
        for block in array_value(content) if is_array(content) else []:
            if block["type"] == "tool_use":
                block.pop("signature", None)


class NativeMessagesControls(NamedTuple):
    """What a native Messages request asks for that its canonical form does not hold."""

    betas: tuple[str, ...] = ()
    #: The controls only a beta carries.
    beta_paths: tuple[str, ...] = ()
    #: Every ``cache_control`` the caller placed: canonical assistant text and calls have
    #: no place for one.
    cache_controls: tuple[str, ...] = ()


# The Messages fields the canonical request holds. Any other field reaches a provider only
# in the preserved native body.
_CANONICAL_FIELDS = frozenset(
    {
        "model",
        "system",
        "messages",
        "temperature",
        "top_p",
        "max_tokens",
        "stream",
        "stop_sequences",
        "tools",
        "tool_choice",
        "thinking",
        "output_config",
        "metadata",
        "context_management",
        "mcp_servers",
    }
)


def _shared_search_breakpoints(request: Json, body: Json) -> int:
    """The marked searches whose result is marked too, where one mark at the end stands for both."""
    pairs = [
        item["extensions"]["anthropic.messages"]
        for item in array_value(request["input"])
        if item["type"] == "web_search_call" and "extensions" in item
    ]
    joined = {pair["call"]["id"] for pair in pairs if "cache_control" not in pair["call"]}
    marked = [
        block
        for message in body["messages"]
        if is_array(message["content"])
        for block in message["content"]
        if block.get("cache_control") is not None
    ]
    results = {block.get("tool_use_id") for block in marked}
    return sum(
        block["type"] == "server_tool_use" and block["id"] in joined & results for block in marked
    )


def _cache_control_paths(value: Any, path: str) -> Iterator[str]:
    if is_array(value):
        for index, child in enumerate(value):
            yield from _cache_control_paths(child, f"{path}[{index}]")
    elif is_object(value):
        for key, child in value.items():
            if key == "cache_control":
                if child is not None:
                    yield path + ".cache_control"
            # Tool arguments and JSON schemas are the caller's data, whatever they name.
            elif key not in {"input", "input_schema", "schema"}:
                yield from _cache_control_paths(child, f"{path}.{key}")


class _MessagesRequest(CanonicalResponseRequest):
    """A request-local native snapshot, never a serialized canonical field."""

    _public_body: Json = PrivateAttr(default_factory=dict)
    #: The body without the fields that ask for nothing: what a check refuses is read here.
    _asked_body: Json = PrivateAttr(default_factory=dict)
    _public_canonical: Json = PrivateAttr(default_factory=dict)
    _betas: list[str] = PrivateAttr(default_factory=list)

    def retain(self, body: Json, headers: Mapping[str, str] | None) -> None:
        admitted_headers = {key.lower(): value for key, value in (headers or {}).items()}
        if admitted_headers.get("anthropic-version", "2023-06-01") != "2023-06-01":
            raise ValueError("unsupported anthropic-version on this gateway")
        if "anthropic-beta" in admitted_headers:
            betas = [beta.strip() for beta in admitted_headers["anthropic-beta"].split(",")]
            if len(betas) > 16 or any(
                len(beta) > 64 or not re.fullmatch(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+", beta)
                for beta in betas
            ):
                raise ValueError("anthropic-beta must contain bounded header tokens")
            self._betas = betas
        thinking: Json = body.get("thinking") or {}
        if thinking.get("display") == "updates":
            if _THINKING_DISPLAY_UPDATES_BETA not in self._betas:
                raise ValueError(
                    "$.thinking.display: updates requires anthropic-beta: "
                    + _THINKING_DISPLAY_UPDATES_BETA
                )
        self._public_body = copy.deepcopy(body)
        self._asked_body = asked_messages_body(self._public_body)
        self._public_canonical = request_dict(self)
        validate_fallback_request(body, self._betas)

    def admit(self, deployment: Json, capabilities: set[str]) -> None:
        if request_dict(self) != self._public_canonical:
            refuse("$", "native Messages request changed during admission")
        if deployment["operation"]["providerDialectId"] != MESSAGES:
            if self._asked_body.keys() & {"fallbacks", "fallback_credit_token"}:
                refuse("$.fallbacks", "provider-managed fallback requires native Messages")
            self._refuse_native_only()
        if self.has_message_effort and (
            deployment["operation"]["providerDialectId"] != MESSAGES
            or "reasoning.per-message-effort" not in capabilities
        ):
            refuse("$.messages.output_config", "per-message effort is not admitted by this target")
        # A provider-hosted model answers through the reviewed Messages projection, as a
        # catalogue model does; only a model on a server URL is held to the custom profile.
        if not deployment.get("_custom") or deployment.get("_providerHosted"):
            return
        if self._betas:
            refuse("$.headers.anthropic-beta", "custom Messages accepts no beta controls")
        body = self._asked_body
        _only(
            body,
            {
                "model",
                "system",
                "messages",
                "temperature",
                "top_p",
                "max_tokens",
                "stream",
                "stop_sequences",
                "tools",
                "tool_choice",
                "metadata",
                "thinking",
                "output_config",
            },
            "$",
        )
        if "output_config" in body:
            _only(body["output_config"], {"effort"}, "$.output_config")

        def content(value: Any) -> None:
            if value is None or isinstance(value, str):
                return
            for block in value:
                kind = block.get("type")
                _only(
                    block,
                    {
                        "text": {"type", "text"},
                        "tool_use": {"type", "id", "name", "input"},
                        "tool_result": {"type", "tool_use_id", "content", "is_error"},
                    }.get(kind, set()),
                    "$.content",
                )
                if kind == "tool_result":
                    content(block.get("content"))

        content(body.get("system"))
        for message in body["messages"]:
            content(message["content"])
        for tool in body.get("tools", []):
            _only(tool, {"name", "input_schema", "description", "strict"}, "$.tools")

    def _refuse_native_only(self) -> None:
        """Refuse what only the native body carries, for a request sent without it."""
        native = [
            FidelityIssue(
                path=f"$.{key}", feature=f"Anthropic {key} without a native Messages request"
            )
            for key in self._asked_body
            if key not in _CANONICAL_FIELDS
        ]
        eager = [
            FidelityIssue(
                path=f"$.tools[{index}].eager_input_streaming",
                feature="Anthropic eager input streaming on a cross-dialect Group",
            )
            for index, tool in enumerate(self._public_body.get("tools", []))
            if tool.get("eager_input_streaming") is True
        ]
        if native or eager:
            raise FidelityError([*native, *eager], "request")

    def admit_rewrite(self) -> None:
        """Admit a request a Messages provider is sent rebuilt, as a translated search is."""
        self._refuse_native_only()
        if self.has_message_effort:
            refuse("$.messages.output_config", "per-message effort in a rebuilt Messages request")
        issues = [
            FidelityIssue(
                path=f"$.tools[{index}].defer_loading",
                feature="Anthropic deferred tool loading in a rebuilt Messages request",
            )
            for index, tool in enumerate(self._public_body.get("tools", []))
            if tool.get("defer_loading") is True
        ]
        placed = self.controls().cache_controls
        shared = _shared_search_breakpoints(self._public_canonical, self._asked_body)
        if len(placed) - shared != carried_breakpoints(self._public_canonical):
            issues += [
                FidelityIssue(
                    path=path,
                    feature="Anthropic prompt-cache breakpoint in a rebuilt Messages request",
                )
                for path in placed
            ]
        if issues:
            raise FidelityError(issues, "request")

    def controls(self) -> NativeMessagesControls:
        thinking: Json = self._public_body.get("thinking") or {}
        updates = thinking.get("display") == "updates"
        return NativeMessagesControls(
            tuple(self._betas),
            ("$.thinking.display",) if updates else (),
            tuple(_cache_control_paths(self._asked_body, "$")),
        )

    def betas(self) -> list[str]:
        betas = list(self._betas)
        if self.has_message_effort and "mid-conversation-output-config-2026-07-01" not in betas:
            betas.append("mid-conversation-output-config-2026-07-01")
        if self._public_body.get("fallbacks") is not None and not any(
            beta.startswith("server-side-fallback-") for beta in betas
        ):
            betas.append("server-side-fallback-2026-07-01")
        if self._public_body.get("fallback_credit_token") is not None and not any(
            beta.startswith("fallback-credit-") for beta in betas
        ):
            betas.append("fallback-credit-2026-07-01")
        if len(betas) > 16:
            refuse("$.headers.anthropic-beta", "required beta headers exceed bounded capacity")
        return betas

    @property
    def has_message_effort(self) -> bool:
        return any("output_config" in message for message in self._public_body.get("messages", []))

    def snapshot(self) -> Json:
        if request_dict(self) != self._public_canonical:
            refuse("$", "native Messages request changed during admission")
        return copy.deepcopy(self._public_body)

    def native_body(
        self,
        admitted: Json,
        deployment: Json,
        encoded: Json,
        *,
        stream: bool,
        stop_emulated: bool = False,
        replay_types: tuple[str, ...] | None = None,
        unsigned_calls: bool = False,
    ) -> Json | None:
        if deployment["operation"]["providerDialectId"] != MESSAGES:
            return None
        # Admission takes away stop sequences the engine applies itself.
        unsent = {"model", "stream", "fidelity", *(("stop",) if stop_emulated else ())}
        expected = {
            key: child for key, child in self._public_canonical.items() if key not in unsent
        }
        body = copy.deepcopy(self._public_body)
        if replay_types is not None:
            _omit_foreign_thinking(body, expected, admitted)
        if unsigned_calls:
            _omit_call_signatures(body, expected)
        actual = {key: child for key, child in admitted.items() if key not in unsent}
        stated = (
            None
            if actual == expected
            else _stated_default_effort(expected, actual, self._asked_body)
        )
        if (actual != expected and stated is None) or request_dict(self) != self._public_canonical:
            refuse("$", "native Messages request changed during admission")
        if stop_emulated:
            body.pop("stop_sequences", None)
        if stated is not None:
            # A Group default effort reaches a plain native request as its own output
            # effort, beside any output control it already carries, such as a format.
            body["output_config"] = {**body.get("output_config", {}), "effort": stated}
        body["model"] = deployment.get("wireModelId", deployment["upstreamModelId"])
        for message in body.get("messages", []):
            if message["role"] == "assistant" and isinstance(message["content"], list):
                for block in message["content"]:
                    field = "data" if block.get("type") == "redacted_thinking" else "signature"
                    if block.get("type") in ("redacted_thinking", "thinking") and block.get(field):
                        carrier = carried_thinking(block[field], field)
                        if carrier:
                            block[field] = carrier[0][field]
                            continue
                        if field == "data":
                            block[field] = redacted_data(block[field])
                    if block.get("type") == "thinking" and block.get("signature"):
                        block["signature"] = _thinking_state(block["signature"])["signature"]
        wire = deployment.get("native", {}).get("messagesWire", {})
        thinking: Json = body.get("thinking") or {}
        config: Json = body.get("output_config") or {}
        if (
            wire.get("budgetWithEffort") == "refused"
            and thinking.get("type") == "enabled"
            and config.get("effort") is not None
        ):
            # The host refuses the pair, so it gets adaptive thinking at the effort.
            thinking = {key: child for key, child in thinking.items() if key != "budget_tokens"}
            thinking["type"] = "adaptive"
            body["thinking"] = thinking
        manual = wire.get("thinkingBlock") == "accepted" and (
            (thinking.get("type") == "adaptive" and wire.get("adaptiveThinking") == "absent")
            or (not thinking and "effort" in config and wire.get("outputEffort") == "absent")
        )
        if manual:
            body["thinking"] = (
                {**encoded["thinking"], "display": "updates"}
                if thinking.get("display") == "updates"
                else encoded["thinking"]
            )
            if wire.get("outputEffort") == "absent":
                config.pop("effort", None)
                if not config:
                    body.pop("output_config", None)
        elif wire.get("omittedReasoning") == "adaptive":
            body.setdefault("thinking", {"type": "adaptive"})
        if wire.get("midConversationSystem") == "absent":
            place_system_messages(body)
        if self._public_body.get("fallback_credit_token") is not None and any(
            body.get(key) != self._public_body.get(key)
            for key in ("thinking", "output_config", "system", "messages")
        ):
            refuse("$.messages", "native rewrite changes a fallback-credit matched field")
        set_thinking_budget_field(body, wire)
        if stream:
            body["stream"] = True
        return body


def admit_native_messages(
    value: Any, deployment: Json, capabilities: set[str] | None = None
) -> bool:
    """Check native-only facts and report whether a request-local snapshot is available."""
    if isinstance(value, _MessagesRequest):
        value.admit(deployment, capabilities or set())
        return True
    return False


def admit_messages_rewrite(value: Any) -> None:
    """Refuse a native Messages request that would lose something when sent rebuilt."""
    if isinstance(value, _MessagesRequest):
        value.admit_rewrite()


def native_messages_controls(value: Any) -> NativeMessagesControls:
    return value.controls() if isinstance(value, _MessagesRequest) else NativeMessagesControls()


def native_messages_betas(value: Any) -> list[str]:
    """Return only the validated Messages beta header tokens."""
    return value.betas() if isinstance(value, _MessagesRequest) else []


def native_messages_snapshot(value: Any) -> Json | None:
    """Return validated native state only from an intact request-local snapshot."""
    if not isinstance(value, _MessagesRequest):
        return None
    return value.snapshot()


def native_messages_body(
    value: Any,
    admitted: Json,
    deployment: Json,
    encoded: Json,
    *,
    stream: bool,
    stop_emulated: bool = False,
    replay_types: tuple[str, ...] | None = None,
    unsigned_calls: bool = False,
) -> Json | None:
    """Reuse checked native syntax only while it expresses the admitted request.

    Stop sequences the engine applies itself are left out of it.
    """
    return (
        value.native_body(
            admitted,
            deployment,
            encoded,
            stream=stream,
            stop_emulated=stop_emulated,
            replay_types=replay_types,
            unsigned_calls=unsigned_calls,
        )
        if isinstance(value, _MessagesRequest)
        else None
    )


def _messages_search(tool: Json) -> Json:
    marked = bool(_cache(tool))
    options = {
        k: v
        for k, v in tool.items()
        if k not in ("name", "type") and (k != "cache_control" or marked)
    }
    if "max_uses" in options and (
        type(options["max_uses"]) is not int or not 1 <= options["max_uses"] <= 2**53 - 1
    ):
        raise ValueError("expected a positive max_uses")
    if "allowed_domains" in options and "blocked_domains" in options:
        raise ValueError("conflicting search domains")
    for key in ("allowed_domains", "blocked_domains"):
        if key in options and (
            not options[key] or any(not d or re.search(r"\s", d) for d in options[key])
        ):
            raise ValueError("invalid search domains")
    return {"type": "web_search", **({"extensions": {MESSAGES: options}} if options else {})}


def messages_request(
    body: Json,
    headers: Mapping[str, str] | None = None,
    secrets: InvocationSecretRegistry | None = None,
) -> CanonicalResponseRequest:
    """Decode native Messages history, preserving reasoning and tool block order."""
    assert_json_structure_bounds(body)
    for index, message in enumerate(
        body.get("messages", []) if is_array(body.get("messages")) else []
    ):
        if (
            not is_object(message)
            or message.get("role") != "assistant"
            or not is_array(message.get("content"))
        ):
            continue
        for block_index, block in enumerate(message["content"]):
            if not is_object(block) or block.get("type") != "tool_use":
                continue
            path = f"$.messages[{index}].content[{block_index}]"
            if "caller" in block:
                caller = block["caller"]
                if is_object(caller):
                    _only(caller, {"type"}, path + ".caller")
                if not is_object(caller) or caller.get("type") != "direct":
                    raise ValueError(path + ".caller: expected direct caller metadata")
            if block.get("toolset_name") is not None:
                raise ValueError(path + ".toolset_name: only null toolset metadata is admitted")
    sent = admit_native_request("MessageRequest", body)
    body = asked_messages_body(sent)
    allowed = {
        "model",
        "messages",
        "system",
        "temperature",
        "top_p",
        "top_k",
        "service_tier",
        "speed",
        "cache_control",
        "container",
        "max_tokens",
        "stream",
        "stop_sequences",
        "tools",
        "tool_choice",
        "thinking",
        "output_config",
        "metadata",
        "context_management",
        "fallbacks",
        "fallback_credit_token",
        "inference_geo",
        "mcp_servers",
    }
    if set(body) - allowed:
        raise ValueError("Anthropic provider parameters are not installed on this gateway")
    if body.get("top_k") is not None and (
        not isinstance(body["top_k"], (int, float))
        or isinstance(body["top_k"], bool)
        or not math.isfinite(body["top_k"])
    ):
        raise ValueError("top_k must be a finite number")
    if not isinstance(body.get("messages"), list) or not body["messages"]:
        raise ValueError("messages must be a non-empty array")
    items: list[Json] = []

    def add_system(system: Any) -> None:
        if isinstance(system, str):
            if system:
                items.append({"type": "message", "role": "system", "content": system})
        elif is_array(system):
            for block in system:
                _only(block, {"type", "text", "cache_control"}, "$.system")
                if block.get("type") != "text" or not isinstance(block.get("text"), str):
                    raise ValueError("$.system: expected a text block")
                items.append(
                    {
                        "type": "message",
                        "role": "system",
                        "content": block["text"]
                        if block.get("cache_control") is None
                        else _message_parts(block),
                    }
                )

    add_system(body.get("system"))
    for message in body["messages"]:
        message: Json
        _only(message, {"role", "content", "output_config"}, "$.messages")
        role, content = message["role"], message["content"]
        if role not in {"user", "assistant", "system"}:
            raise ValueError("unsupported Messages role")
        if "output_config" in message:
            config = message["output_config"]
            _only(config, {"effort"}, "$.messages.output_config")
            if role != "system" or config.get("effort") not in {
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
            }:
                raise ValueError("per-message output_config requires a system message and effort")
        if role == "system":
            add_system(content)
            continue
        if isinstance(content, str) and role != "assistant":
            items.append({"type": "message", "role": role, "content": content})
            continue
        assistant = "msg_" + uuid.uuid4().hex
        if isinstance(content, str):
            items.append(
                {
                    "type": "message",
                    "role": "assistant",
                    "assistantMessageId": assistant,
                    "content": [{"type": "output_text", "text": content, "annotations": []}],
                }
            )
            continue
        parts: list[Json] = []

        def flush() -> None:
            if parts:
                items.append({"type": "message", "role": role, "content": list(parts)})
                parts.clear()

        if role == "assistant":
            for block in content:
                _cache(block)
            content = search_results.message_evidence(content, partial=False, history=True)
        has_search = any(block["type"] == "web_search_call" for block in content)
        for block in content:
            block: Json
            kind = block["type"]
            if role != "assistant":
                if kind == "tool_result":
                    _only(
                        block,
                        {"type", "tool_use_id", "content", "is_error", "cache_control"},
                        "$.messages.content",
                    )
                    flush()
                    output = block.get("content", "")
                    if is_array(output):
                        output = (
                            [part for child in output for part in _message_parts(child)]
                            if any(
                                part["type"] in {"image", "document"} or _cache(part)
                                for part in output
                            )
                            else "".join(part["text"] for part in output)
                        )
                    items.append(
                        {
                            "type": "function_call_output",
                            "callId": block["tool_use_id"],
                            "output": output,
                            **({"isError": block["is_error"]} if "is_error" in block else {}),
                            **_cache(block),
                        }
                    )
                else:
                    parts.extend(_message_parts(block))
                continue
            if kind == "web_search_call":
                items.append({**block, "assistantMessageId": assistant})
                continue
            identity: Json = {
                "assistantMessageId": assistant,
                "idSource": "router",
                "id": "item_" + uuid.uuid4().hex,
            }
            _only(
                block,
                {
                    "text": {"type", "text", "citations", "cache_control"},
                    "thinking": {"type", "thinking", "signature"},
                    "redacted_thinking": {"type", "data"},
                    "tool_use": {
                        "type",
                        "id",
                        "name",
                        "input",
                        "signature",
                        "cache_control",
                        "caller",
                        "toolset_name",
                    },
                    "fallback": {"type", "from", "to", "trigger"},
                }.get(kind, set()),
                "$.messages.content",
            )
            mark = _cache(block)
            item: Json
            if kind == "text":
                item = {
                    "type": "message",
                    "role": "assistant",
                    "content": [
                        {
                            "type": "output_text",
                            "text": block["text"],
                            "annotations": [
                                search_results.message_annotation(
                                    citation, block["text"], has_search
                                )
                                for citation in block.get("citations") or list[Any]()
                            ],
                            **mark,
                        }
                    ],
                }
            elif kind == "thinking":
                item = {
                    "type": "reasoning",
                    "content": [{"type": "reasoning_text", "text": block["thinking"]}],
                    "summary": [],
                }
                if block.get("signature"):
                    carrier = carried_thinking(block["signature"], "signature")
                    if carrier:
                        item["extensions"] = {"tokedex.reasoning-origin": carrier[1]}
                    item["providerState"] = [
                        carrier[0] if carrier else _thinking_state(block["signature"])
                    ]
            elif kind == "redacted_thinking":
                carrier = carried_thinking(block["data"], "data")
                item = {
                    **({"extensions": {"tokedex.reasoning-origin": carrier[1]}} if carrier else {}),
                    "type": "reasoning",
                    "content": [],
                    "summary": [],
                    "providerState": [
                        carrier[0]
                        if carrier
                        else {
                            "type": "anthropic.redacted_thinking",
                            "data": redacted_data(block["data"]),
                        }
                    ],
                }
            elif kind == "tool_use":
                item = {
                    "type": "function_call",
                    "callId": block["id"],
                    "callIdSource": "provider",
                    "name": block["name"],
                    "arguments": json.dumps(
                        block.get("input", {}), separators=(",", ":"), ensure_ascii=False
                    ),
                    **mark,
                }
                if block.get("signature"):
                    item["providerState"] = [
                        {
                            "type": "google.thought_signature",
                            "encoding": "base64",
                            "signature": block["signature"],
                        }
                    ]
            elif kind == "fallback":
                for key in ("from", "to"):
                    _only(block[key], {"model"}, "$.messages.content.fallback." + key)
                    if not isinstance(block[key].get("model"), str) or not block[key]["model"]:
                        raise ValueError("fallback history requires a model identity")
                item = {
                    "type": "opaque",
                    "dialect": MESSAGES,
                    "nativeType": "fallback",
                    "data": copy.deepcopy(block),
                }
            else:
                raise ValueError(f"unsupported assistant content block {kind}")
            items.append({**item, **identity})
        flush()
    result: Json = {"model": body["model"], "input": items}
    for wire, canonical in (
        ("temperature", "temperature"),
        ("top_p", "topP"),
        ("max_tokens", "maxOutputTokens"),
        ("stream", "stream"),
        ("stop_sequences", "stop"),
        ("metadata", "metadata"),
    ):
        if wire in body:
            result[canonical] = body[wire]
    if "tools" in body:
        for tool in body["tools"]:
            if tool.get("type", "").startswith("web_search_"):
                continue
            _only(
                tool,
                {
                    "name",
                    "input_schema",
                    "description",
                    "strict",
                    "cache_control",
                    "eager_input_streaming",
                    "defer_loading",
                },
                "$.tools",
            )
            for key in ("eager_input_streaming", "defer_loading"):
                if key in tool and not isinstance(tool[key], bool):
                    raise ValueError(key + " must be a boolean")
            if tool.get("input_schema", {}).get("type") != "object":
                raise ValueError("Messages input_schema.type must be object")
        result["tools"] = [
            _messages_search(tool)
            if "type" in tool
            else {
                "type": "function",
                "name": tool["name"],
                "parameters": tool["input_schema"],
                **{key: tool[key] for key in ("description", "strict") if key in tool},
                **_cache(tool),
            }
            for tool in body["tools"]
        ]
        # Canonical tools cannot defer loading: the preserved body carries the flag to
        # Anthropic, and admission drops it, reported, for any other target.
        deferred = [
            f"$.tools[{index}].defer_loading"
            for index, tool in enumerate(body["tools"])
            if tool.get("defer_loading") is True
        ]
        if deferred:
            result.setdefault("extensions", {})["tokedex.messages-public"] = {
                "deferredTools": deferred
            }
    choice = body.get("tool_choice")
    if choice is not None:
        _only(
            choice,
            {"type", "disable_parallel_tool_use"}
            | ({"name"} if choice.get("type") == "tool" else set[str]()),
            "$.tool_choice",
        )
        kind = choice["type"]
        if kind not in {"tool", "auto", "none", "any"}:
            raise ValueError("invalid Messages tool_choice.type")
        if "disable_parallel_tool_use" in choice and not isinstance(
            choice["disable_parallel_tool_use"], bool
        ):
            raise ValueError("disable_parallel_tool_use must be a boolean")
        if kind == "tool":
            named_search = choice["name"] == "web_search" and any(
                tool["type"] == "web_search" for tool in array_value(result.get("tools"))
            )
            result["toolChoice"] = (
                {"type": "web_search"}
                if named_search
                else {"type": "function", "name": choice["name"]}
            )
        else:
            result["toolChoice"] = "required" if kind == "any" else kind
        if "disable_parallel_tool_use" in choice:
            result["parallelToolCalls"] = not choice["disable_parallel_tool_use"]
    output = body.get("output_config", {})
    _only(output, {"effort", "format"}, "$.output_config")
    effort = output.get("effort")
    if effort is not None and effort not in {"low", "medium", "high", "xhigh", "max"}:
        raise ValueError("unsupported Messages output_config.effort")
    thinking = body.get("thinking")
    reasoning: Json = {"effort": effort} if effort is not None else {}
    if thinking is not None:
        _only(thinking, {"type", "budget_tokens", "display"}, "$.thinking")
        kind = thinking["type"]
        if kind != "enabled" and "budget_tokens" in thinking:
            raise ValueError("thinking.budget_tokens must be omitted unless enabled")
        if kind in {"disabled", "enabled"} and effort is not None:
            # Output effort governs text and tools whether or not the model thinks.
            result["providerOptions"] = {"anthropic": {"outputConfig": {"effort": effort}}}
        if kind == "disabled":
            reasoning = {"effort": "none"}
        elif kind == "enabled":
            reasoning = {"mode": "manual", "budgetTokens": thinking["budget_tokens"]}
        elif kind == "adaptive":
            reasoning["mode"] = "adaptive"
        else:
            raise ValueError("invalid thinking.type")
        if thinking.get("display") == "updates":
            if kind == "disabled":
                raise ValueError(
                    "$.thinking.display: updates requires adaptive or enabled thinking"
                )
            # The native snapshot alone carries progress updates; the canonical
            # request keeps the caller's choice to hide reasoning text.
            reasoning["display"] = "omitted"
        elif "display" in thinking:
            reasoning["display"] = thinking["display"]
    if reasoning:
        result["reasoning"] = reasoning
    if "format" in output:
        _only(output["format"], {"type", "schema"}, "$.output_config.format")
        if (
            output["format"].get("type") != "json_schema"
            or output["format"].get("schema", {}).get("type") != "object"
        ):
            raise ValueError("Messages output_config.format requires an object JSON schema")
        result["text"] = {"format": {**output["format"], "name": "response"}}
    if "context_management" in body:
        result["contextManagement"] = body["context_management"]["edits"]
    if "container" in body:
        result.setdefault("providerOptions", {}).setdefault("anthropic", {})["container"] = body[
            "container"
        ]
    if "mcp_servers" in body:
        if secrets is None:
            raise ValueError("Messages MCP servers require an invocation scope")
        servers = copy.deepcopy(body["mcp_servers"])
        sent = {**sent, "mcp_servers": servers}
        if not is_array(servers):
            raise ValueError("mcp_servers must be an array")
        canonical_servers: list[Json] = []
        for server in servers:
            _only(
                server,
                {"type", "name", "url", "authorization_token", "tool_configuration"},
                "$.mcp_servers",
            )
            if server.get("tool_configuration") is None:
                server.pop("tool_configuration", None)
            if "authorization_token" in server:
                server["authorization_token"] = secrets.store(server["authorization_token"])
            canonical_servers.append(_keys(server))
        result.setdefault("providerOptions", {}).setdefault("anthropic", {})["mcpServers"] = (
            canonical_servers
        )
    request = _MessagesRequest.model_validate(result)
    request.retain(sent, headers)
    return request


def _marked(carrier: Json, mark: Json) -> Json:
    """``carrier`` with ``mark``, which must agree with one already at that place."""
    held = carrier.get("promptCacheBreakpoint")
    if mark and held is not None and held != mark["promptCacheBreakpoint"]:
        raise ValueError("two cache_control values mark the same place with a different ttl")
    return {**carrier, **mark}


def _with_cache_marks(content: Any, wire: Any, last: Json) -> Any:
    """``content`` with its wire parts' cache marks, and the message's own after the last.

    Text the decoder joined comes back as the parts that hold them.
    """
    wire_parts: list[Json] = wire if is_array(wire) else [{"text": wire}]
    marks = [_cache(part) for part in wire_parts]
    if not last and not any(marks):
        return content
    parts: list[Json] = (
        [{"type": "input_text", "text": part["text"]} for part in wire_parts]
        if isinstance(content, str)
        else content
    )
    if not parts:
        raise ValueError("a message's cache_control has no content to follow")
    marked = [_marked(part, mark) for part, mark in zip(parts, marks, strict=True)]
    marked[-1] = _marked(marked[-1], last)
    if any(
        part["type"] in {"input_audio", "input_video"} and "promptCacheBreakpoint" in part
        for part in marked
    ):
        raise ValueError("cache_control is not supported on an audio or video part")
    return marked


def _with_assistant_cache_marks(message: Json, own: list[Json]) -> list[Json]:
    """An assistant's items with its text parts' marks, and its own after its last call or text."""
    content = message.get("content")
    texts: list[Json] = []
    for part in content if is_array(content) else list[Json]():
        mark, text = _cache(part), part.get("text")
        if text:
            texts.append(_marked({"type": "output_text", "text": text, "annotations": []}, mark))
        elif mark:
            raise ValueError("cache_control has no text to follow")
    if any("promptCacheBreakpoint" in part for part in texts):
        for item in own:
            if item["type"] == "message":
                others = [part for part in item["content"] if part["type"] != "output_text"]
                item["content"] = [*texts, *others]
    last = _cache(message)
    if not last:
        return own
    if own and own[-1]["type"] == "function_call":
        own[-1] = _marked(own[-1], last)
        return own
    parts: list[Json] = own[-1]["content"] if own and own[-1]["type"] == "message" else []
    end = max((i for i, part in enumerate(parts) if part["type"] == "output_text"), default=None)
    if end is None:
        raise ValueError("an assistant's cache_control has no text or tool call to follow")
    parts[end] = _marked(parts[end], last)
    return own


def _with_chat_message_fields(message: Json, own: list[Json], index: int) -> list[Json]:
    """What the flat Chat message has no field for: its name, the cache marks on it and its
    parts, and the reasoning the router gave it to carry."""
    role, name, content = message["role"], message.get("name"), message.get("content")
    if role == "tool":
        # The result as a whole has a place of its own for the message's mark.
        own[0]["output"] = _with_cache_marks(own[0]["output"], content, {})
        own[0] = _marked(own[0], _cache(message))
        if name is not None:
            own[0]["name"] = name
        return own
    if role == "assistant":
        own = _with_assistant_cache_marks(message, own)
        if has_router_details(message):
            assistant = own[0]["assistantMessageId"] if own else "msg_" + uuid.uuid4().hex
            path = f"$.messages[{index}].reasoning_details"
            carried = reasoning_detail_items(message["reasoning_details"], path, assistant)
            own = [*carried, *(item for item in own if item["type"] != "reasoning")]
    else:
        own[0]["content"] = _with_cache_marks(own[0]["content"], content, _cache(message))
    if name is None:
        return own
    if not any(item["type"] == "message" for item in own):
        # A turn with no text has no message for the name, so an empty one holds it.
        calls = next(
            (index for index, item in enumerate(own) if item["type"] != "reasoning"), len(own)
        )
        own.insert(
            calls,
            {
                "type": "message",
                "role": "assistant",
                "assistantMessageId": own[0]["assistantMessageId"]
                if own
                else "msg_" + uuid.uuid4().hex,
                "content": [],
            },
        )
    for item in own:
        if item["type"] == "message":
            item["name"] = name
    return own


def chat_completions_request(body: Json) -> Json:
    """Decode Chat Completions using the gateway's existing Chat grammar."""
    assert_json_structure_bounds(body)
    body = admit_native_request("ChatCompletionRequest", body)
    stream_options = body.get("stream_options")
    if stream_options is not None:
        if not is_object(stream_options) or set(stream_options) - {"include_usage"}:
            raise ValueError("unsupported Chat stream_options field")
        if "include_usage" in stream_options and not isinstance(
            stream_options["include_usage"], bool
        ):
            raise ValueError("stream_options.include_usage must be a boolean")
    normalized = copy.deepcopy(
        {key: value for key, value in body.items() if key != "stream_options"}
    )
    custom_calls: dict[str, Json] = {}
    seen_calls: set[str] = set()
    for message in normalized.get("messages", []):
        content = message.get("content")
        answer = message.get("role") == "assistant"
        if answer and "annotations" in message:
            for row in array_value(message.pop("annotations")):
                citation = row.get("url_citation")
                if (
                    not isinstance(content, str)
                    or row.get("type") != "url_citation"
                    or set(row) != {"type", "url_citation"}
                    or not is_object(citation)
                    or set(citation) != {"url", "title", "start_index", "end_index"}
                    or not search_results.public_url(citation["url"])
                    or not isinstance(citation["title"], str)
                    or type(citation["start_index"]) is not int
                    or type(citation["end_index"]) is not int
                    or not 0
                    <= citation["start_index"]
                    < citation["end_index"]
                    <= len(content.encode("utf-16-le")) // 2
                ):
                    raise ValueError("Invalid Chat citation")
        if is_array(content) and any(
            is_object(part) and part.get("type") == "video_url" for part in content
        ):
            raise ValueError("unsupported user content part type video_url")
        # Only an answer holds calls.
        calls: list[Any] = message.get("tool_calls", []) if answer else []
        for call in calls:
            call_id = call.get("id")
            if call_id in seen_calls:
                raise ValueError("ambiguous assistant tool call identity")
            seen_calls.add(call_id)
            if call.get("type") == "custom":
                custom = call["custom"]
                if not isinstance(custom.get("input"), str):
                    raise ValueError("custom tool input must be a string")
                if call.get("extra_content") is not None:
                    raise ValueError(
                        'custom tool_call takes no "extra_content": only a function call '
                        "carries a signature"
                    )
                custom_calls[call_id] = {key: custom[key] for key in ("name", "input")}
                call.clear()
                call.update(
                    id=call_id,
                    type="function",
                    function={
                        "name": custom["name"],
                        "arguments": custom["input"],
                    },
                )
    custom_tools: dict[str, Json] = {}
    for index, tool in enumerate(normalized.get("tools") or list[Any]()):
        if tool.get("type") == "custom":
            custom = tool["custom"]
            known = ("name", "description", "format")
            only_fields(tool, ("type", "custom", "cache_control"), f"tools[{index}]")
            only_fields(custom, known, f"tools[{index}].custom")
            custom_tools[custom["name"]] = {
                "type": "custom",
                **{key: custom[key] for key in known if custom.get(key) is not None},
            }
            tool.clear()
            tool.update(
                type="function", function={"name": custom["name"], "parameters": {"type": "object"}}
            )
    choice = normalized.get("tool_choice")
    if is_object(choice) and choice.get("type") == "custom":
        only_fields(choice, ("type", "custom"), "tool_choice")
        only_fields(choice["custom"], ("name",), "tool_choice.custom")
        normalized["tool_choice"] = {
            "type": "function",
            "function": {"name": choice["custom"]["name"]},
        }
    search = normalized.pop("web_search_options", None)
    decoded = decode_chat(normalized)
    if decoded.provider_params:
        raise ValueError("OpenAI Chat provider parameters are not installed on this gateway")
    messages: list[Json] = body["messages"]
    result = chat_request(
        decoded.request, lambda index, own: _with_chat_message_fields(messages[index], own, index)
    )
    if unknown := unknown_conversation_fields(messages):
        result.setdefault("extensions", {})[UNKNOWN_FIELDS] = {"paths": unknown}
    ingress = assistant_history_ingress(messages)
    if ingress:
        result.setdefault("extensions", {})[CHAT_INGRESS] = ingress
        for item in result["input"]:
            if item["type"] == "reasoning" and thinking_label(item) is None:
                item.setdefault("extensions", {})[CHAT_INGRESS] = {"reasoningContentEcho": True}
    available: set[str] = set()
    for item in result.get("input", []):
        custom = custom_calls.get(item.get("callId"))
        if custom is not None and item["type"] == "function_call":
            item.pop("arguments", None)
            item.update(type="custom_tool_call", **custom)
            available.add(item["callId"])
        elif custom is not None and item["type"] == "function_call_output":
            if item["callId"] not in available:
                raise ValueError("custom tool result precedes its assistant call")
            item["type"] = "custom_tool_call_output"
    for original, tool in zip(normalized.get("tools") or [], result.get("tools") or []):
        if original.get("type") == "function":
            strict = original["function"].get("strict")
            if isinstance(strict, bool):
                tool["strict"] = strict
            if "parameters" not in original["function"]:
                tool.pop("parameters", None)
            elif original["function"]["parameters"] is None:
                tool["parameters"] = None
    if custom_tools:
        result["tools"] = [
            custom_tools.get(tool.get("name"), tool) for tool in result.get("tools", [])
        ]
    for raw, tool in zip(body.get("tools") or [], result.get("tools") or []):
        # Some clients mark the function rather than the tool that holds it.
        tool.update(_marked(_cache(raw.get("function") or {}), _cache(raw)))
    if is_object(choice) and choice.get("type") == "custom":
        result["toolChoice"] = {"type": "custom", "name": choice["custom"]["name"]}
    if search is not None:
        result.setdefault("tools", []).append({"type": "web_search"})
    if stream_options is not None:
        result["streamOptions"] = _keys(stream_options)
    return result


def _tool_item(item: Json) -> Json:
    """A tool call, a tool's result, or a list of tools."""
    wire = write_item(item)
    for state in item.get("providerState", []):
        if state["type"] != "google.thought_signature":
            refuse("$.output.providerState", "unsupported Responses replay carrier")
        wire["extra_content"] = {"google": {"thought_signature": state["signature"]}}
    if "tools" in item and item["type"] != "mcp_list_tools":
        wire["tools"] = responses_tools(item["tools"], "$.output.tools")
    elif item["type"] == "computer_call_output":
        wire["output"] = computer_screenshot(item["output"]["source"], "$.output")
    elif item["type"] in {"function_call_output", "custom_tool_call_output"} and is_array(
        item["output"]
    ):
        wire["output"] = [responses_part(part, "$.output.output") for part in item["output"]]
    return {**wire, **copy.deepcopy(item.get("extensions", {}).get(RESPONSES, {}))}


def responses_public_item(item: Json, *, encrypted_reasoning_requested: bool = False) -> Json:
    """Project an item onto the public Responses wire, retaining its replay carriers."""
    if item["type"] == "opaque":
        if item["dialect"] != RESPONSES:
            refuse("$.output", "foreign opaque output on Responses")
        return {**item["data"], "type": item["nativeType"], "id": item["id"]}
    if item["type"] not in {"message", "reasoning"}:
        return _tool_item(item)
    if item["type"] == "message" and is_array(item.get("content")):
        for index, part in enumerate(array_value(item["content"])):
            _refuse_responses_media(part, f"$.output.content[{index}]")
    wire: Json = _keys(item, wire=True)
    states = item.get("providerState", [])
    if item["type"] == "reasoning" and isinstance(wire.get("encrypted_content"), str):
        wire["encrypted_content"] = _public_opaque_encrypted_content(wire["encrypted_content"])
    if item["type"] == "reasoning" and states:
        state = states[0]
        kind = state["type"]
        if kind == "openai.reasoning":
            if "encryptedContent" in state:
                wire["encrypted_content"] = _public_opaque_encrypted_content(
                    state["encryptedContent"]
                )
        elif kind in _ENVELOPES:
            wire["encrypted_content"] = _ENVELOPES[kind] + state[_ENVELOPE_FIELDS[kind]]
            if kind in {"anthropic.thinking", "minimax.thinking"} and not wire.get("summary"):
                wire["summary"] = [
                    {"type": "summary_text", "text": part["text"]} for part in item["content"]
                ]
        else:
            refuse("$.output.providerState", "unsupported Responses replay carrier")
    elif (
        item["type"] == "reasoning"
        and encrypted_reasoning_requested
        and item.get("encryptedContent") is None
        and re.fullmatch(_ROUTER_REASONING_ID, item["id"])
    ):
        wire["encrypted_content"] = _NO_REPLAY_STATE_MARKER
    return wire


def _refuse_responses_media(part: Json, path: str) -> None:
    """Responses has no part for an image or a file in an answer's message."""
    if part["type"] == "output_media":
        refuse_output(path, "output_media")


def responses_history_text(part: Json) -> Json:
    """Encode assistant text replayed on Responses, omitting Anthropic-specific citations."""
    annotations = [
        annotation
        for annotation in part.get("annotations", [])
        if not (annotation["type"] == "provider_citation" and annotation["dialect"] == MESSAGES)
    ]
    # The request encoder merges native extensions after encoding the admitted fields.
    fields = {key: part[key] for key in ("type", "text", "logprobs") if key in part}
    return _keys({**fields, "annotations": annotations}, wire=True)


def _responses_annotation_to_wire(annotation: Json) -> Json:
    if annotation["type"] != "provider_citation":
        return _keys(annotation, wire=True)
    if annotation["dialect"] != RESPONSES:
        refuse_output("$.annotation", "foreign citation has no Responses carrier")
    return copy.deepcopy(annotation["citation"])


def responses_response(
    response: CanonicalResponse, model: str, *, encrypted_reasoning_requested: bool = False
) -> Json:
    """Project a canonical response into the public Responses result."""
    raw: Json = response.model_dump(by_alias=True, exclude_unset=True)
    excluded = {
        "output",
        "termination",
        "fidelity",
        "invocation",
        "extensions",
        "continuation",
        "provider",
        "providerResponseId",
        "providerOptions",
    }
    wire = _keys({key: value for key, value in raw.items() if key not in excluded}, wire=True)
    wire.update(
        object="response",
        model=model,
        output=[
            responses_public_item(item, encrypted_reasoning_requested=encrypted_reasoning_requested)
            for item in raw["output"]
        ],
    )
    if raw.get("usage") is not None:
        usage = raw["usage"]
        input_details: Json = usage.get("inputTokensDetails") or {}
        output_details: Json = usage.get("outputTokensDetails") or {}
        for details, allowed in (
            (input_details, {"cachedTokens", "cacheWriteTokens"}),
            (output_details, {"reasoningTokens", "answerTokens"}),
        ):
            if any(key not in allowed and child != 0 for key, child in details.items()):
                refuse("$.usage", "usage detail without a Responses wire carrier")
        reasoning = output_details.get("reasoningTokens", 0)
        if output_details.get("answerTokens", usage["outputTokens"] - reasoning) != (
            usage["outputTokens"] - reasoning
        ):
            refuse("$.usage", "incoherent Responses answer token details")
        wire["usage"] = {
            "input_tokens": usage["inputTokens"],
            "output_tokens": usage["outputTokens"],
            "total_tokens": usage["totalTokens"],
            "input_tokens_details": {
                "cached_tokens": input_details.get("cachedTokens", 0),
                "cache_write_tokens": input_details.get("cacheWriteTokens", 0),
            },
            "output_tokens_details": {"reasoning_tokens": reasoning},
        }
    if response.status == "incomplete":
        termination = raw.get("termination", {})
        wire["incomplete_details"] = {
            "reason": termination.get("nativeReason")
            or (
                "max_output_tokens"
                if termination.get("reason") == "length"
                else termination.get("reason", "unknown")
            )
        }
    decision = getattr(response, "_fidelity", None)
    fidelity = (
        decision.model_dump(by_alias=True, exclude_unset=True)
        if isinstance(decision, FidelityDecision)
        else raw.get("fidelity")
    )
    if fidelity and (fidelity.get("policy") == "best_effort" or reports_answer(decision)):
        wire["x-tokedex-fidelity-v1"] = fidelity
    return wire


def _message_blocks(output: list[Json], origin: Json | None = None) -> list[Json]:
    blocks: list[Json] = []
    for item in output:
        kind = item["type"]
        state = next(iter(item.get("providerState", [])), None)
        if kind == "web_search_call":
            blocks.extend(search_results.message_blocks(item))
        elif kind == "message":
            for part in item["content"]:
                # A Messages request cannot ask for logprobs, so any sent go unanswered.
                if part["type"] != "output_text":
                    refuse("$.output.content", "non-native Messages assistant content")
                citations: list[Json] = []
                for annotation in part.get("annotations", []):
                    citations.append(search_results.public_citation(annotation))
                blocks.append(
                    {
                        "type": "text",
                        "text": part["text"],
                        **({"citations": citations} if citations else {}),
                    }
                )
        elif kind == "reasoning":
            if state and state["type"] == "anthropic.redacted_thinking":
                blocks.append(
                    {
                        "type": "redacted_thinking",
                        "data": public_redacted(state, origin),
                    }
                )
            else:
                if state and state["type"] not in {"anthropic.thinking", "minimax.thinking"}:
                    refuse("$.output.providerState", "non-Messages reasoning replay state")
                text = "".join(part["text"] for part in item["content"] or item["summary"])
                if text or state:
                    blocks.append(
                        {
                            "type": "thinking",
                            "thinking": text,
                            **({"signature": _thinking_signature(state, origin)} if state else {}),
                        }
                    )
        elif kind == "function_call":
            if holds_call_metadata(item):
                refuse("$.output", "Messages has no function-call metadata carrier")
            if state and state["type"] != "google.thought_signature":
                refuse("$.output.providerState", "non-Google function replay state")
            arguments = json.loads(item["arguments"] or "{}")
            if not isinstance(arguments, dict):
                refuse("$.output.arguments", "Messages tool input must be an object")
            blocks.append(
                {
                    "type": "tool_use",
                    "id": item["callId"],
                    "name": item["name"],
                    "input": arguments,
                    **({"signature": state["signature"]} if state else {}),
                }
            )
        else:
            refuse("$.output", f"unsupported Messages output item {kind}")
    return blocks


def messages_response(response: CanonicalResponse, model: str, identity: str | None = None) -> Json:
    """Project canonical output as ordered Messages blocks and native usage."""
    native = getattr(response, "_native_messages_wire", None)
    if native is not None:
        return copy.deepcopy(native)
    raw: Json = response.model_dump(by_alias=True, exclude_unset=True)
    usage: Json = raw.get("usage") or {"inputTokens": 0, "outputTokens": 0}
    details: Json = usage.get("inputTokensDetails") or {}
    cached, written = details.get("cachedTokens"), details.get("cacheWriteTokens")
    inp = usage["inputTokens"] - (cached or 0) - (written or 0)
    if inp < 0:
        refuse("$.usage", "invalid Anthropic cache usage")
    output_details: Json = usage.get("outputTokensDetails") or {}
    wire_usage: Json = {"input_tokens": inp, "output_tokens": usage["outputTokens"]}
    if cached is not None:
        wire_usage["cache_read_input_tokens"] = cached
    if written is not None:
        wire_usage["cache_creation_input_tokens"] = written
    if output_details.get("reasoningTokens") is not None:
        wire_usage["output_tokens_details"] = {"thinking_tokens": output_details["reasoningTokens"]}
    termination: Json = raw.get("termination") or {}
    native = termination.get("nativeReason")
    # A native reason nobody has named is still here only when the provider speaks Messages too.
    unnamed = termination.get("reason") == "unknown" and native is not None
    mapped = {
        "stop": "end_turn",
        "length": "max_tokens",
        "tool_calls": "tool_use",
        "content_filter": "refusal",
    }.get(named_reason(termination, raw.get("status"), raw["output"]) or "")
    stop = (
        native
        if unnamed
        or native
        in {
            "end_turn",
            "max_tokens",
            "stop_sequence",
            "tool_use",
            "pause_turn",
            "refusal",
            "model_context_window_exceeded",
            "schema_enforcement_failed",
        }
        else mapped
    )
    sequence = termination.get(
        "stopSequence", raw.get("extensions", {}).get(MESSAGES, {}).get("stopSequence")
    )
    if sequence is not None:
        stop = "stop_sequence"
    return {
        "id": identity or "msg_" + uuid.uuid4().hex,
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": _message_blocks(raw["output"], getattr(response, "_messages_origin", None)),
        "stop_reason": stop,
        "stop_sequence": sequence,
        **(
            {"stop_details": termination["details"]}
            if (native == "refusal" or unnamed) and "details" in termination
            else {}
        ),
        "usage": wire_usage,
    }


def _check_chat_state(item: Json, path: str) -> None:
    if any(
        state["type"] not in {"anthropic.thinking", "minimax.thinking"}
        for state in item.get("providerState", [])
    ):
        refuse_output(path + ".providerState", "reasoning replay state")


def chat_completions_response(response: CanonicalResponse, model: str) -> Json:
    """Encode the gateway's Chat Completions result shape."""
    raw: Json = response.model_dump(by_alias=True, exclude_unset=True)
    previous_lane = 0
    for index, item in enumerate(raw["output"]):
        kind = item["type"]
        path = f"$.responses[0].output[{index}]"
        if kind == "reasoning":
            if previous_lane:
                refuse_output(path, "interleaved reasoning")
            _check_chat_state(item, path)
        elif kind == "message":
            if previous_lane == 2:
                refuse_output(path, "message after tool call")
            previous_lane = 1
        elif kind in {"function_call", "custom_tool_call"}:
            check_chat_call(item, path)
            previous_lane = 2
    annotations, appendix = search_results.chat_output(raw["output"])
    ordinary = response.model_copy(
        update={"output": [item for item in raw["output"] if item["type"] != "custom_tool_call"]}
    )
    wire = encode_chat(
        to_chat(ordinary, model), EncodeMeta(id=response.id, model=model, created=int(time.time()))
    )
    if response.usage is None:
        wire.pop("usage")
    report = getattr(response, "_fidelity", None)
    if report and reports_failure(report):
        wire["x-tokedex-fidelity-v1"] = report.model_dump(by_alias=True, exclude_unset=True)
    message = wire["choices"][0]["message"]
    if annotations:
        message["annotations"] = annotations
    if appendix:
        message["content"] = (message.get("content") or "") + appendix
    functions = iter(message.get("tool_calls", []))
    calls: list[Json] = []
    for item in raw["output"]:
        if item["type"] == "function_call":
            calls.append(next(functions))
        elif item["type"] == "custom_tool_call":
            calls.append(
                {
                    "id": item["callId"],
                    "type": "custom",
                    "custom": {"name": item["name"], "input": item["input"]},
                }
            )
    if calls:
        choice = wire["choices"][0]
        choice["message"]["tool_calls"] = calls
        if choice["message"]["content"] == "":
            choice["message"]["content"] = None
        if choice["finish_reason"] == "stop" and raw.get("termination", {}).get("reason") not in {
            "error",
            "cancelled",
        }:
            choice["finish_reason"] = "tool_calls"
    if (unnamed := _unnamed_reason(raw)) is not None:
        wire["choices"][0]["finish_reason"] = unnamed
    return wire


def _unnamed_reason(response: Json) -> str | None:
    """The stop reason exactly as a Chat provider sent it, when nobody has named it.

    A native reason is still here only when the client uses the provider's API.
    """
    termination: Json = response.get("termination") or {}
    return termination.get("nativeReason") if termination.get("reason") == "unknown" else None


def _stream_report(fidelity: Json) -> Json:
    # Only the serialized event copy needs the narrower v1 shape. Preserve the
    # readable reason and keep the full decision available to observers.
    for loss in fidelity["degradations"]:
        loss.pop("reasoning", None)
    return {"x-tokedex-fidelity-v1": fidelity}


def responses_event(
    event: CanonicalStreamEvent, model: str, *, encrypted_reasoning_requested: bool = False
) -> list[Json]:
    """Encode a native Responses JSON event (without SSE transport framing)."""
    raw: Json = event.model_dump(by_alias=True, exclude_unset=True)
    kind = raw["type"]
    decision = getattr(event, "_fidelity", None)
    fidelity = (
        decision.model_dump(by_alias=True, exclude_unset=True)
        if isinstance(decision, FidelityDecision)
        else raw.get("fidelity")
    )
    metadata: Json = {}
    if kind == "response.created" and fidelity and fidelity.get("policy") == "best_effort":
        metadata = _stream_report(fidelity)
    if kind in {"response.completed", "response.incomplete"} and reports_answer(decision):
        metadata = _response_projection_report(event)
    base = {"type": kind, "sequence_number": raw["sequenceNumber"], **metadata}
    if kind == "opaque":
        if raw["dialect"] == RESPONSES:
            return [{**raw["data"], **base, "type": raw["nativeType"]}]
        leave_out_event(raw)
        return []
    if "response" in raw:
        return [
            {
                **base,
                "response": responses_response(
                    CanonicalResponse.model_validate(raw["response"]),
                    model,
                    encrypted_reasoning_requested=encrypted_reasoning_requested,
                ),
            }
        ]
    if kind == "response.provider_replay_state.added":
        if raw["state"]["type"] not in _ENVELOPES:
            refuse("$.event.state", "detached replay state has no Responses carrier")
        return []
    if kind == "response.hosted_tool.progress":
        return [
            {
                **raw.get("payload", {}),
                **base,
                "type": raw["nativeEventType"],
                "item_id": raw["itemId"],
                "output_index": raw["outputIndex"],
            }
        ]
    wire = _keys(
        {
            key: child
            for key, child in raw.items()
            if key not in {"responseId", "fidelity", "invocation", "continuation", "usage"}
        },
        wire=True,
    )
    wire.update(metadata)
    if kind == "response.output_text.annotation.added":
        wire["annotation"] = _responses_annotation_to_wire(raw["annotation"])
    if "item" in raw:
        wire["item"] = responses_public_item(
            raw["item"], encrypted_reasoning_requested=encrypted_reasoning_requested
        )
    if is_object(raw.get("part")):
        _refuse_responses_media(raw["part"], "$.event.part")
    if kind.startswith("response.output_text.") and kind.endswith((".delta", ".done")):
        wire.setdefault("logprobs", [])
    if "summary_text" in kind:
        wire["summary_index"] = wire.pop("content_index", raw.get("summaryIndex", 0))
    if "value" in raw:
        wire.pop("value", None)
        wire["arguments" if "arguments" in kind else "input" if "input" in kind else "code"] = raw[
            "value"
        ]
    if kind.startswith("response.audio."):
        wire["response_id"] = raw["responseId"]
    if kind == "error":
        wire = {**base, **wire["error"]}
    return [wire]


def responses_egress(body: Json) -> dict[str, bool]:
    """The request facts the Responses egress depends on, read from the public request body."""
    include = body.get("include")
    return {
        "encrypted_reasoning_requested": isinstance(include, list)
        and "reasoning.encrypted_content" in include
    }


def responses_projector(
    model: str, *, encrypted_reasoning_requested: bool = False
) -> Callable[[CanonicalStreamEvent], list[Json]]:
    """A Responses stream projector for one request's public model and egress facts."""

    def project(event: CanonicalStreamEvent) -> list[Json]:
        return responses_event(
            event, model, encrypted_reasoning_requested=encrypted_reasoning_requested
        )

    return project


def _response_projection_report(event: CanonicalStreamEvent) -> Json:
    decision = getattr(event, "_response_projection_report", None)
    if isinstance(decision, FidelityDecision):
        return _stream_report(decision.model_dump(by_alias=True, exclude_unset=True))
    return {}


class MessagesProjector:
    """One request's canonical-to-Messages streaming block state."""

    def __init__(self, model: str) -> None:
        self.model = model
        self.identity = "msg_" + uuid.uuid4().hex
        self.blocks: dict[tuple[str, int], int] = {}
        self.active: set[int] = set()
        self.calls: set[int] = set()
        self.thinking: set[int] = set()
        # Thinking blocks that have carried text or a signature.
        self.carried: set[int] = set()

    def __call__(self, event: CanonicalStreamEvent) -> list[Json]:
        origin = getattr(event, "_messages_origin", None)
        raw: Json = event.model_dump(by_alias=True, exclude_unset=True)
        kind = raw["type"]
        if kind == "response.created":
            message = messages_response(
                CanonicalResponse.model_validate(raw["response"]), self.model, self.identity
            )
            # message_start reports no output yet; message_delta carries the final count.
            usage = {
                key: value
                for key, value in message["usage"].items()
                if key != "output_tokens_details"
            }
            message.update(
                content=[],
                stop_reason=None,
                stop_sequence=None,
                usage={**usage, "output_tokens": 0},
            )
            return [{"type": "message_start", "message": message}]
        if kind == "opaque":
            leave_out_event(raw)
            return []
        if kind in {"response.completed", "response.incomplete", "response.failed"}:
            termination: Json = raw["response"].get("termination") or {}
            reason = termination.get("reason")
            # A reason nobody has named is no failure: the answer ends as a buffered one does.
            if (
                kind == "response.failed"
                or reason in {"error", "cancelled"}
                or (
                    kind == "response.incomplete"
                    and ended_unexplained(termination, raw["response"].get("error"))
                )
            ):
                refuse("$.stream", "unsuccessful terminal has no Messages success carrier")
            response = messages_response(
                CanonicalResponse.model_validate(raw["response"]), self.model, self.identity
            )
            if can_leave_call_open(termination.get("nativeReason")):
                # An interrupted call reaches the caller as Anthropic sent it: never stopped.
                self.active -= self.calls
            output: list[Json] = [
                {"type": "content_block_stop", "index": index} for index in sorted(self.active)
            ]
            self.active.clear()
            output.extend(
                [
                    {
                        "type": "message_delta",
                        "delta": {
                            "stop_reason": response["stop_reason"],
                            "stop_sequence": response["stop_sequence"],
                            **(
                                {"stop_details": response["stop_details"]}
                                if "stop_details" in response
                                else {}
                            ),
                        },
                        "usage": response["usage"],
                        **_response_projection_report(event),
                    },
                    {"type": "message_stop"},
                ]
            )
            return output
        item_id = raw.get("itemId", raw.get("item", {}).get("id", ""))
        content_index = raw.get("contentIndex", 0)
        key = (item_id, content_index)
        if search_results.pending_search_event(raw):
            return []
        if raw.get("item", {}).get("type") == "web_search_call":
            frames: list[Json] = []
            if kind == "response.output_item.done":
                for position, block in enumerate(search_results.message_blocks(raw["item"])):
                    frames.extend(self._start((item_id, position), block))
                    index = self.blocks[(item_id, position)]
                    self.active.discard(index)
                    frames.append({"type": "content_block_stop", "index": index})
            return frames
        if kind == "response.output_item.added" and raw["item"]["type"] == "function_call":
            item = raw["item"]
            if holds_call_metadata(item):
                refuse("$.output", "Messages has no function-call metadata carrier")
            return self._start(
                key, {"type": "tool_use", "id": item["callId"], "name": item["name"], "input": {}}
            )
        if kind == "response.content_part.added":
            part = raw["part"]
            if part["type"] == "output_text":
                return self._start(key, {"type": "text", "text": "", "citations": []})
            if part["type"] == "reasoning_text":
                return self._start(key, {"type": "thinking", "thinking": "", "signature": ""})
        delta_kind = {
            "response.output_text.delta": ("text_delta", "text"),
            "response.reasoning_text.delta": ("thinking_delta", "thinking"),
            "response.reasoning_summary_text.delta": ("thinking_delta", "thinking"),
            "response.function_call_arguments.delta": ("input_json_delta", "partial_json"),
        }.get(kind)
        if delta_kind:
            thinking = delta_kind[0] == "thinking_delta"
            # An empty thinking delta carries nothing until its block has shown thinking.
            if thinking and raw["delta"] == "" and self.blocks.get(key) not in self.carried:
                return []
            output = []
            if key not in self.blocks:
                output = self._start(
                    key,
                    {"type": "thinking", "thinking": "", "signature": ""}
                    if thinking
                    else {"type": "text", "text": ""},
                )
            if thinking:
                self.carried.add(self.blocks[key])
            return [
                *output,
                {
                    "type": "content_block_delta",
                    "index": self.blocks[key],
                    "delta": {"type": delta_kind[0], delta_kind[1]: raw["delta"]},
                },
            ]
        if kind == "response.output_text.annotation.added":
            annotation = raw["annotation"]
            citation = search_results.public_citation(annotation)
            if key not in self.blocks:
                refuse("$.event.annotation", "citation has no open text block")
            return [
                {
                    "type": "content_block_delta",
                    "index": self.blocks[key],
                    "delta": {"type": "citations_delta", "citation": citation},
                }
            ]
        if kind == "response.provider_replay_state.added":
            state = raw["state"]
            if state["type"] in {"anthropic.thinking", "minimax.thinking"}:
                output = (
                    []
                    if key in self.blocks
                    else self._start(key, {"type": "thinking", "thinking": "", "signature": ""})
                )
                self.carried.add(self.blocks[key])
                return [
                    *output,
                    {
                        "type": "content_block_delta",
                        "index": self.blocks[key],
                        "delta": {
                            "type": "signature_delta",
                            "signature": _thinking_signature(state, origin),
                        },
                    },
                ]
            if state["type"] == "anthropic.redacted_thinking":
                return self._start(
                    key,
                    {
                        "type": "redacted_thinking",
                        "data": public_redacted(state, origin),
                    },
                )
        if kind in {"response.content_part.done", "response.output_item.done"}:
            indices = [
                index
                for (identity, _), index in self.blocks.items()
                if identity == item_id
                and index in self.active
                and (
                    kind == "response.output_item.done"
                    or (
                        (identity, content_index) in self.blocks
                        and index == self.blocks[(identity, content_index)]
                        and index not in self.thinking
                    )
                )
            ]
            self.active.difference_update(indices)
            return [{"type": "content_block_stop", "index": index} for index in indices]
        if kind in {"response.in_progress", "response.queued"} or kind.endswith(".done"):
            return []
        if kind == "response.output_item.added":
            item = raw["item"]
            if item["type"] == "reasoning":
                for state in array_value(item.get("providerState")):
                    if state["type"] == "anthropic.redacted_thinking":
                        return self._start(
                            key,
                            {
                                "type": "redacted_thinking",
                                "data": public_redacted(state, origin),
                            },
                        )
                return []
            if item["type"] == "message":
                return []
        if kind == "response.reasoning_summary_part.added":
            return []
        if kind == "error":
            return [{"type": "error", "error": raw["error"], **_response_projection_report(event)}]
        refuse("$.event", f"Messages has no event carrier for {kind}")

    def _start(self, key: tuple[str, int], block: Json) -> list[Json]:
        if key in self.blocks:
            return []
        index = len(self.blocks)
        self.blocks[key] = index
        self.active.add(index)
        if block["type"] in {"thinking", "redacted_thinking"}:
            self.thinking.add(index)
        elif block["type"] == "tool_use":
            self.calls.add(index)
        return [{"type": "content_block_start", "index": index, "content_block": block}]


class ChatCompletionsProjector:
    """One request's native Chat Completions chunk projection."""

    def __init__(self, model: str) -> None:
        self.model = model
        self.identity = "chatcmpl_" + uuid.uuid4().hex
        self.created = int(time.time())
        self.projector = ChatStreamProjector()
        self.tool_indices: dict[int, int] = {}
        self.custom_indices: set[int] = set()

    def __call__(self, event: CanonicalStreamEvent) -> list[Json]:
        raw: Json = event.model_dump(by_alias=True, exclude_unset=True)
        chunks: list[Json] = []
        if raw["type"] in {"response.completed", "response.incomplete", "response.failed"}:
            termination: Json = raw["response"].get("termination") or {}
            reason = termination.get("reason")
            # A reason nobody has named is no failure: the answer ends as a buffered one does.
            if (
                raw["type"] == "response.failed"
                or reason in {"error", "cancelled", "pause"}
                or (
                    raw["type"] == "response.incomplete"
                    and ended_unexplained(termination, raw["response"].get("error"))
                )
            ):
                refuse("$.stream", "unsuccessful terminal has no Chat completion carrier")
        kind = raw["type"]
        item: Json = raw.get("item") or {}
        # A provider can disconnect before its terminal snapshot. Refuse at
        # the first item that carries state the response cannot represent.
        if item.get("type") == "reasoning":
            _check_chat_state(item, f"$.responses[0].output[{raw['outputIndex']}]")
        if item.get("type") in {"function_call", "custom_tool_call"}:
            check_chat_call(item, f"$.responses[0].output[{raw['outputIndex']}]")
        if kind == "response.output_item.added" and item.get("type") in {
            "function_call",
            "custom_tool_call",
        }:
            index = raw["outputIndex"]
            self.tool_indices[index] = len(self.tool_indices)
            if item["type"] == "custom_tool_call":
                self.custom_indices.add(index)
                chunks = [
                    self._chunk(
                        {
                            "tool_calls": [
                                {
                                    "index": self.tool_indices[index],
                                    "id": item["callId"],
                                    "type": "custom",
                                    "custom": {"name": item["name"], "input": ""},
                                }
                            ]
                        },
                        None,
                    )
                ]
                usage = self.projector.take_initial_usage()
                if usage is not None:
                    chunks.append({**self._base(), "choices": [], "usage": serialize_usage(usage)})
                return chunks
        if kind == "response.custom_tool_call_input.delta":
            return [
                self._chunk(
                    {
                        "tool_calls": [
                            {
                                "index": self.tool_indices[raw["outputIndex"]],
                                "custom": {"input": raw["delta"]},
                            }
                        ]
                    },
                    None,
                )
            ]
        if (
            kind in {"response.output_item.done", "response.custom_tool_call_input.done"}
            and raw.get("outputIndex") in self.custom_indices
        ):
            return []
        if search_results.pending_search_event(raw):
            return []
        if item.get("type") == "web_search_call" or kind == "response.output_text.annotation.added":
            return []
        if kind in {"response.completed", "response.incomplete", "response.failed"}:
            for index, part in enumerate(raw["response"]["output"]):
                if part["type"] == "reasoning":
                    _check_chat_state(part, f"$.responses[0].output[{index}]")
            annotations, appendix = search_results.chat_output(raw["response"]["output"])
            if annotations:
                chunks.append(
                    self._chunk(
                        {"annotations": annotations, **({"content": appendix} if appendix else {})},
                        None,
                    )
                )
        if "response" in raw and self.custom_indices:
            raw["response"]["output"] = [
                item for item in raw["response"]["output"] if item["type"] != "custom_tool_call"
            ]
        if kind == "response.created":
            chunks.append(self._chunk({"role": "assistant"}, None))
        for delta in self.projector.project(raw):
            data: Json = delta.model_dump(by_alias=True, exclude_none=True)
            wire: Json = {}
            for source, target in (
                ("text", "content"),
                ("reasoning", "reasoning_content"),
                ("refusal", "refusal"),
            ):
                if source in data:
                    wire[target] = data[source]
            if "toolCallDelta" in data:
                tool = data["toolCallDelta"]
                wire["tool_calls"] = [
                    {
                        "index": self.tool_indices.get(raw.get("outputIndex", -1), tool["index"]),
                        **({"id": tool["id"], "type": "function"} if tool.get("id") else {}),
                        **tool_call_signature_field(tool.get("signature")),
                        "function": {
                            ("arguments" if key == "argumentsChunk" else key): tool[key]
                            for key in ("name", "argumentsChunk")
                            if key in tool
                        },
                    }
                ]
            if wire:
                chunks.append(self._chunk(wire, None))
            if data.get("logprobs") is not None:
                chunk = self._chunk({}, None)
                chunk["choices"][0]["logprobs"] = data["logprobs"]
                chunks.append(chunk)
            if data.get("finishReason"):
                chunks.append(
                    self._chunk(
                        {},
                        _unnamed_reason(raw["response"])
                        or (
                            "tool_calls"
                            if data["finishReason"] == "stop" and self.custom_indices
                            else data["finishReason"]
                        ),
                    )
                )
            unknown_usage = "response" in raw and raw["response"].get("usage") is None
            if delta.usage is not None and not unknown_usage:
                chunks.append(
                    {
                        **self._base(),
                        "choices": [],
                        "usage": serialize_usage(delta.usage),
                    }
                )
        if kind in {"response.completed", "response.incomplete"}:
            report = _response_projection_report(event)
            if report:
                chunks.append({**self._base(), "choices": [], **report})
        return chunks

    def _base(self) -> Json:
        return {
            "id": self.identity,
            "object": "chat.completion.chunk",
            "model": self.model,
            "created": self.created,
        }

    def _chunk(self, delta: Json, finish: str | None) -> Json:
        return {**self._base(), "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
