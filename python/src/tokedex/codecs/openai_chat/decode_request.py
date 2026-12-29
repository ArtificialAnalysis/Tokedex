"""Server direction: OpenAI Chat Completions wire request → IR.

Port of ``codecs/src/openai-chat/decode-request.ts``. Maps an inbound OpenAI
Chat Completions request body into the canonical :class:`ChatRequest` (+ the
``provider_params`` collection lane). A malformed body raises
:class:`~tokedex.codecs.shared.errors.WireParseError` — the codec is route-blind
and core-only, so it cannot raise the gateway's typed 400; the gateway re-maps
this at the edge with the same message string.

OpenAI-Chat carries no decode side-band (no ``previous_response_id`` / ``store``)
— just the IR request + the ``provider_params`` lane — so the dialect's ``Extra``
is the empty mapping.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Collection
from typing import Any, NoReturn, cast
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict

from tokedex.codecs.shared.errors import WireParseError
from tokedex.codecs.shared.inert_fields import asked_chat_body
from tokedex.codecs.shared.tool_call_signature import read_tool_call_signature
from tokedex.core.codec import Decoded
from tokedex.core.tools import ToolDef
from tokedex.core.types import REASONING_EFFORTS, ChatRequest

__all__ = [
    "CANONICAL_KEYS",
    "CHAT_ROUTING_EXTENSION_KEYS",
    "OpenAiChatDecoded",
    "OpenAiChatExtra",
    "decode_request",
]

# OpenAI-Chat has no decode side-band; the per-dialect Extra is the empty mapping.
OpenAiChatExtra = dict[str, Any]
OpenAiChatDecoded = Decoded[OpenAiChatExtra]


class _PassthroughToolParameters(BaseModel):
    """Placeholder args model for passthrough (proxy) tool definitions.

    The gateway is a proxy: it receives an already-built JSON Schema on the wire
    and forwards it verbatim via ``ToolDef.json_schema``. ``ToolDef.parameters``
    is only consumed by the library-side ``run`` / ``structured``
    surfaces (which the gateway never calls), so a single shared empty model
    satisfies the type without re-deriving a schema we already hold.
    """

    model_config = ConfigDict(extra="allow")


# Chat Completions routing extensions. The codec collects every non-canonical
# key and the gateway decides which keys the target accepts.
CHAT_ROUTING_EXTENSION_KEYS = ("models", "route", "provider", "plugins", "trace", "session_id")

# The gateway accepts finite numbers and booleans for these controls and
# ignores other wire values. Resolve the two token limit spellings first.
_NUMBER_CONTROLS = ("temperature", "top_p", "seed", "top_logprobs")
_BOOL_CONTROLS = ("logprobs", "parallel_tool_calls")
GENERATION_CONTROLS = frozenset(
    (*_NUMBER_CONTROLS, *_BOOL_CONTROLS, "max_completion_tokens", "max_tokens")
)

# Keys this codec CONSUMES into the canonical engine request. Everything else is a
# provider-native knob with no engine home → collected route-blind into the
# `provider_params` lane (collect-all). Canonical keys are EXCLUDED from the lane —
# they already have an engine home, so forwarding them raw would double-apply.
CANONICAL_KEYS: frozenset[str] = frozenset(
    {
        "model",
        "messages",
        *GENERATION_CONTROLS,
        "stop",
        "stream",
        "tools",
        "tool_choice",
        "response_format",
        "reasoning_effort",
        "prompt_cache_key",
        # recognised cross-dialect field, INERT on chat (a Responses-dialect concept)
        "target_provider",
    }
)


# ── unknown-narrowing helpers (no casts; predicates are checked) ─────────────


def _is_object(value: Any) -> bool:
    return isinstance(value, dict)


def _is_string(value: Any) -> bool:
    return isinstance(value, str)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _bad(message: str) -> NoReturn:
    raise WireParseError(message)


def only_fields(setting: dict[str, Any], known: Collection[str], path: str) -> None:
    """Refuse a setting's field that Chat Completions has no name for.

    It may ask for a capability, so it is never left out. One set to null asks for nothing.
    """
    for key, value in setting.items():
        if value is not None and key not in known:
            _bad(f'"{path}.{key[:64]}" is not a field of the Chat Completions API')


def decode_request(body: Any) -> OpenAiChatDecoded:
    """Decode an OpenAI Chat Completions wire request into a :class:`Decoded`."""
    if not _is_object(body):
        _bad("request body must be a JSON object")
    sent, body = body, asked_chat_body(body)

    model = body.get("model")
    if not _is_string(model) or model == "":
        _bad('"model" is required and must be a non-empty string')

    raw_messages = body.get("messages")
    if not isinstance(raw_messages, list):
        _bad('"messages" is required and must be a non-empty array')
    message_items = cast("list[Any]", raw_messages)
    if len(message_items) == 0:
        _bad('"messages" is required and must be a non-empty array')
    messages = [_parse_message(m) for m in message_items]

    # Both the legacy `max_tokens` and the newer `max_completion_tokens` map to the
    # engine's single `max_output_tokens`; the newer name wins.
    max_output_tokens = body.get("max_completion_tokens")
    if max_output_tokens is None:
        max_output_tokens = body.get("max_tokens")
    stop = _parse_stop(body["stop"]) if "stop" in body else None
    stream = body.get("stream")
    tools = _parse_tools(body.get("tools"))
    tool_choice = _parse_tool_choice(body.get("tool_choice"))
    response_format = _parse_response_format(body.get("response_format"))
    reasoning_effort = body.get("reasoning_effort")

    request_dict: dict[str, Any] = {"model": model, "messages": messages}
    cache_key = body.get("prompt_cache_key")
    if cache_key is not None:
        if not isinstance(cache_key, str):
            _bad('"prompt_cache_key" must be a string')
        request_dict["provider_options"] = {"openai": {"prompt_cache_key": cache_key}}
    for key in _NUMBER_CONTROLS:
        if _is_number(value := body.get(key)):
            request_dict[key] = value
    for key in _BOOL_CONTROLS:
        if isinstance(value := body.get(key), bool):
            request_dict[key] = value
    if _is_number(max_output_tokens):
        request_dict["max_output_tokens"] = max_output_tokens
    if stop is not None:
        request_dict["stop_sequences"] = stop
    if stream is True:
        request_dict["stream"] = True
    if tools is not None:
        request_dict["tools"] = tools
    if tool_choice is not None:
        request_dict["tool_choice"] = tool_choice
    if response_format is not None:
        request_dict["response_format"] = response_format
    if reasoning_effort in REASONING_EFFORTS:
        request_dict["reasoning"] = {"effort": reasoning_effort}

    request = ChatRequest.model_validate(request_dict)
    provider_params = _collect_provider_params(body)
    return Decoded(
        request=request,
        raw_request=sent,
        extra={},
        provider_params=provider_params,
    )


def _collect_provider_params(body: dict[str, Any]) -> dict[str, Any] | None:
    return {key: value for key, value in body.items() if key not in CANONICAL_KEYS} or None


def _parse_stop(value: Any) -> list[str]:
    if _is_string(value):
        return [value]
    if isinstance(value, list):
        items = cast("list[Any]", value)
        if all(_is_string(v) for v in items):
            return list(items)
    return _bad('"stop" must be a string or array of strings')


def _parse_message(raw: Any) -> dict[str, Any]:
    if not _is_object(raw):
        _bad("each message must be an object")
    role = raw.get("role")
    if role in ("system", "developer"):
        # OpenAI's `developer` role is the o-series rename of `system`; the engine
        # has a single system channel, so both normalise to it.
        return {"role": "system", "content": _content_to_string(raw.get("content"))}
    if role == "user":
        return {"role": "user", "content": _parse_user_content(raw.get("content"))}
    if role == "assistant":
        return _parse_assistant_message(raw)
    if role == "tool":
        tool_call_id = raw.get("tool_call_id")
        if not _is_string(tool_call_id):
            _bad('tool message requires a string "tool_call_id"')
        return {
            "role": "tool",
            "tool_call_id": tool_call_id,
            "content": _parse_tool_content(raw.get("content")),
        }
    return _bad(f'unsupported message role "{role}"')


def _parse_tool_content(content: Any) -> str | list[dict[str, Any]]:
    # Tool-message content is a DELIBERATE superset of the OpenAI Chat Completions
    # wire: stock OpenAI has no way to express an image in a `role:"tool"`
    # message, but the gateway accepts an array of `text` + `image_url` parts (the
    # same shape user messages already accept) so multimodal tool output can
    # round-trip. A string or a text-only array flattens byte-identically (as
    # before); an array carrying a non-text part is parsed with `_parse_user_part`
    # — REUSED, never forked, so tool-image and user-image parsing can't drift.
    if not isinstance(content, list):
        return _content_to_string(content)
    items = cast("list[Any]", content)
    has_non_text = any(not (_is_object(part) and part.get("type") == "text") for part in items)
    if not has_non_text:
        return _content_to_string(content)
    return [_parse_tool_part(part) for part in items]


def _parse_tool_part(part: Any) -> dict[str, Any]:
    # Tool results carry images and documents; audio/video have no wire carrier.
    if _is_object(part) and part.get("type") in ("input_audio", "video_url"):
        _bad(f'unsupported tool content part type "{part.get("type")}"')
    file: Any = part.get("file") if _is_object(part) and part.get("type") == "file" else None
    if (
        _is_object(file)
        and _is_string(file.get("file_data"))
        and re.match(r"data:\s*(?:audio|video)/", file["file_data"], flags=re.IGNORECASE)
    ):
        _bad('unsupported tool content part type "file"')
    return _parse_user_part(part)


def _content_to_string(content: Any) -> str:
    if content is None:
        return ""
    if _is_string(content):
        return content
    # Array-of-text-parts (system / tool can arrive this way) → joined text.
    if isinstance(content, list):
        return "".join(_text_of(part) for part in cast("list[Any]", content))
    return _bad("message content must be a string or array of content parts")


def _text_of(part: Any) -> str:
    if not _is_object(part) or part.get("type") != "text" or not _is_string(part.get("text")):
        _bad(
            "a system, developer or tool message takes only text content parts, "
            'each with a string "text"'
        )
    return part["text"]


def _parse_user_content(content: Any) -> str | list[dict[str, Any]]:
    if _is_string(content):
        return content
    if not isinstance(content, list):
        return _bad("user message content must be a string or array of content parts")
    return [_parse_user_part(part) for part in cast("list[Any]", content)]


def _parse_user_part(raw: Any) -> dict[str, Any]:
    if not _is_object(raw):
        _bad("each user content part must be an object")
    part_type = raw.get("type")
    if part_type == "text":
        text = raw.get("text")
        if not _is_string(text):
            _bad('text content part requires a string "text"')
        return {"type": "text", "text": text}
    if part_type == "image_url":
        image_url = raw.get("image_url")
        if not _is_object(image_url) or not _is_string(image_url.get("url")):
            _bad('image_url content part requires an "image_url" object with a string "url"')
        url = image_url.get("url")
        detail = image_url.get("detail")
        if detail is not None and detail not in ("auto", "low", "high", "original"):
            _bad("image_url.detail must be one of auto, low, high, original")
        # A base64 data URL is inline bytes, not a reference: Anthropic and Gemini
        # refuse a `data:` URI in their URL image slots, so split it here. The
        # canonical OpenAI encoder re-joins it byte for byte.
        inline = re.fullmatch(r"data:([^;,]+);base64,(.*)", url, flags=re.DOTALL)
        source = (
            {"type": "url", "url": url}
            if inline is None
            else {"type": "base64", "mediaType": inline.group(1), "data": inline.group(2)}
        )
        if detail is not None:
            return {"type": "image", "source": source, "detail": detail}
        return {"type": "image", "source": source}
    if part_type == "file":
        file = raw.get("file")
        if not _is_object(file):
            _bad('file content part requires a "file" object')
        file_id = file.get("file_id")
        file_data = file.get("file_data")
        if "file_id" in file:
            if "file_data" in file:
                _bad('file must contain exactly one of "file_id" and "file_data"')
            if not _is_string(file_id) or not file_id:
                _bad('file "file_id" must be a non-empty string')
            source = {"type": "file_id", "file_id": file_id, "provider": "openai"}
            result = {"type": "file", "source": source}
        else:
            if not _is_string(file_data):
                _bad('file requires a non-empty "file_id" or base64 "file_data"')
            parsed_url = urlsplit(str(file_data))
            if parsed_url.scheme.lower() in {"http", "https"}:
                mime = (
                    "application/pdf"
                    if (
                        parsed_url.path.lower().endswith(".pdf")
                        or str(file.get("filename", "")).strip().lower().endswith(".pdf")
                    )
                    else None
                )
                return {
                    "type": "file",
                    "source": {
                        "type": "url",
                        "url": file_data,
                        **({"media_type": mime} if mime else {}),
                    },
                    **({"filename": file["filename"]} if _is_string(file.get("filename")) else {}),
                }
            match = re.fullmatch(r"data:([^;,]+);base64,(.*)", file_data, flags=re.DOTALL)
            if match is None:
                _bad('file "file_data" must be a base64 data URL or an http(s) URL')
            media_type, data = match.groups()
            normalized_type = media_type.lower()
            if normalized_type.startswith("audio/"):
                _bad(f'unsupported file content MIME type "{media_type}"')
            video = normalized_type.startswith("video/")
            result = {
                "type": "video" if video else "file",
                "source": {
                    "type": "base64",
                    "media_type": normalized_type if video else media_type,
                    "data": data,
                },
            }
        if result["type"] == "file" and _is_string(file.get("filename")):
            result["filename"] = file["filename"]
        return result
    if part_type == "video_url":
        video = raw.get("video_url")
        if not _is_object(video) or not _is_string(video.get("url")):
            _bad('video_url requires an object with a string "url"')
        return {"type": "video", "source": {"type": "url", "url": video["url"]}}
    if part_type == "input_audio":
        input_audio = raw.get("input_audio")
        if (
            not _is_object(input_audio)
            or not _is_string(input_audio.get("data"))
            or not _is_string(input_audio.get("format"))
        ):
            _bad(
                'input_audio content part requires an "input_audio" object '
                'with string "data" and "format"'
            )
        audio_format = input_audio.get("format")
        media_type = {"wav": "audio/wav", "mp3": "audio/mpeg"}.get(audio_format)
        if media_type is None:
            _bad(f'unsupported input_audio format "{audio_format}"')
        return {
            "type": "audio",
            "source": {
                "type": "base64",
                "media_type": media_type,
                "data": input_audio.get("data"),
            },
        }
    return _bad(f'unsupported user content part type "{part_type}"')


def _parse_assistant_message(raw: dict[str, Any]) -> dict[str, Any]:
    content = raw.get("content")
    refusal = raw.get("refusal")
    if refusal is not None and not isinstance(refusal, str):
        _bad('assistant "refusal" must be a string or null')
    if isinstance(content, list):
        texts: list[str] = []
        refusals: list[str] = []
        for part in cast("list[Any]", content):
            if not _is_object(part):
                _bad("each assistant content part must be an object")
            if part.get("type") == "refusal" and _is_string(part.get("refusal")):
                refusals.append(part["refusal"])
            elif part.get("type") == "text" and _is_string(part.get("text")):
                texts.append(part["text"])
            else:
                _bad("unsupported assistant content part")
        text = "".join(texts)
        if refusal is None:
            refusal = "".join(refusals) or None
    else:
        text = _content_to_string(content)
    message: dict[str, Any] = {"role": "assistant", "content": text}
    if isinstance(raw.get("reasoning_content"), str):
        message["reasoning"] = raw["reasoning_content"]
    if refusal is not None:
        message["refusal"] = refusal
    raw_tool_calls = raw.get("tool_calls")
    if raw_tool_calls is not None:
        if not isinstance(raw_tool_calls, list):
            _bad('assistant "tool_calls" must be an array')
        message["tool_calls"] = [
            _parse_wire_tool_call(tc) for tc in cast("list[Any]", raw_tool_calls)
        ]
    return message


def _parse_wire_tool_call(raw: Any) -> dict[str, Any]:
    if not _is_object(raw):
        _bad("each tool_call must be an object")
    call_id = raw.get("id")
    fn = raw.get("function")
    if not _is_string(call_id):
        _bad('tool_call requires a string "id"')
    if not _is_object(fn) or not _is_string(fn.get("name")):
        _bad('tool_call requires a "function" with a string "name"')
    args = fn.get("arguments")
    # Read back the opaque tool-call signature a client echoed verbatim off the
    # shared `extra_content` wire home (see `shared/tool_call_signature.py`), so a
    # replayed tool call round-trips it to the signing provider's encoder.
    signature = read_tool_call_signature(raw)
    # Keep the raw JSON-string arguments as-is; the provider encoder passes
    # string arguments through untouched, so the round-trip stays lossless.
    arguments = args if _is_string(args) else json.dumps(args if args is not None else {})
    call: dict[str, Any] = {"id": call_id, "name": fn.get("name"), "arguments": arguments}
    if signature is not None:
        call["signature"] = signature
    return call


def _parse_tools(value: Any) -> list[ToolDef] | None:
    if value is None:
        return None
    if not isinstance(value, list):
        return _bad('"tools" must be an array')
    items = cast("list[Any]", value)
    if len(items) == 0:
        return None
    return [_parse_tool(tool, f"tools[{index}]") for index, tool in enumerate(items)]


def _parse_tool(raw: Any, path: str) -> ToolDef:
    if not _is_object(raw) or raw.get("type") != "function":
        _bad('each tool must be an object with type "function"')
    fn = raw.get("function")
    if not _is_object(fn) or not _is_string(fn.get("name")):
        _bad('tool.function requires a string "name"')
    only_fields(raw, ("type", "function", "cache_control"), path)
    only_fields(
        fn, ("name", "description", "parameters", "strict", "cache_control"), f"{path}.function"
    )
    description = fn.get("description") if _is_string(fn.get("description")) else ""
    parameters = fn.get("parameters")
    return ToolDef(
        name=fn.get("name"),
        description=description,
        parameters=_PassthroughToolParameters,
        json_schema=parameters if _is_object(parameters) else {},
        # Never force strict mode on a passthrough schema we didn't author.
        strict_compatible=False,
    )


def _parse_tool_choice(value: Any) -> Any:
    if value is None:
        return None
    if value in ("auto", "none", "required"):
        return value
    if _is_object(value) and value.get("type") == "function":
        fn = value.get("function")
        if _is_object(fn) and _is_string(fn.get("name")):
            only_fields(value, ("type", "function"), "tool_choice")
            only_fields(fn, ("name",), "tool_choice.function")
            return {"type": "tool", "name": fn.get("name")}
    return _bad(
        '"tool_choice" must be "auto" | "none" | "required" | '
        '{ type: "function", function: { name } }'
    )


def _parse_response_format(value: Any) -> Any:
    if value is None:
        return None
    if not _is_object(value):
        return _bad('"response_format" must be an object')
    rf_type = value.get("type")
    if rf_type in ("text", "json_object", "json_schema"):
        known = ("type", "json_schema") if rf_type == "json_schema" else ("type",)
        only_fields(value, known, "response_format")
    if rf_type == "text":
        return "text"
    if rf_type == "json_object":
        return "json"
    if rf_type == "json_schema":
        js = value.get("json_schema")
        if not _is_object(js) or not _is_object(js.get("schema")):
            _bad('json_schema response_format requires a "json_schema" object with a "schema"')
        only_fields(js, ("name", "description", "schema", "strict"), "response_format.json_schema")
        out: dict[str, Any] = {"json_schema": js.get("schema")}
        if _is_string(js.get("name")):
            out["name"] = js.get("name")
        if _is_string(js.get("description")):
            out["description"] = js.get("description")
        if isinstance(js.get("strict"), bool):
            out["strict"] = js.get("strict")
        return out
    return _bad(f'unsupported response_format type "{rf_type}"')
