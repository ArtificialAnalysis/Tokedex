"""Server direction: Anthropic Messages wire request → IR.

Port of ``codecs/src/anthropic/decode-request.ts``. The INVERSE of
the shared canonical provider encoder: turns an inbound
Anthropic-shaped body into the canonical :class:`ChatRequest` (+ the
``provider_params`` collection lane). A malformed body raises
:class:`~tokedex.codecs.shared.errors.WireParseError`; the gateway re-maps it to
a 400 envelope at the edge with the same message string.

Anthropic differs from OpenAI in load-bearing ways:

* ``system`` is top-level (string OR text-block array) → one engine system
  message per block (boundaries preserved).
* ``messages`` carry user/assistant turns; ``tool_result`` blocks inside a user
  turn become engine ``tool`` messages (flushing preceding parts in order).
* Anthropic-only knobs (``top_k``, ``cache_control``, ``container``) have no
  portable engine home → the ``provider_params`` lane (collect-all).
* ``thinking`` maps to the engine's native ``reasoning.budgetTokens`` (lossless
  1:1 — the canonical encoder reconstructs it exactly), so it is EXCLUDED from the lane.
* parallel-tool-calls rides INVERTED + NESTED on
  ``tool_choice.disable_parallel_tool_use`` → core ``parallelToolCalls`` = its
  inverse (round-trips back out via the egress).
"""

from __future__ import annotations

import math
from typing import Any, NoReturn, cast

from pydantic import BaseModel, ConfigDict

from tokedex.codecs.shared.errors import WireParseError
from tokedex.codecs.shared.tool_call_signature import normalize_tool_call_signature
from tokedex.core.codec import Decoded
from tokedex.core.tools import ToolDef
from tokedex.core.types import ChatRequest

__all__ = [
    "CANONICAL_KEYS",
    "AnthropicDecoded",
    "AnthropicExtra",
    "decode_request",
]

# Anthropic carries no decode side-band; the per-dialect Extra is the empty mapping.
AnthropicExtra = dict[str, Any]
AnthropicDecoded = Decoded[AnthropicExtra]


class _PassthroughToolParameters(BaseModel):
    """Placeholder args model for passthrough (proxy) tool definitions — the
    gateway forwards an already-built JSON Schema via ``ToolDef.json_schema`` and
    never consumes ``ToolDef.parameters`` on the proxy path."""

    model_config = ConfigDict(extra="allow")


# Keys this codec CONSUMES into the canonical engine request. Everything else is
# an Anthropic-native knob with no engine home → collected route-blind into the
# `provider_params` lane (collect-all). Canonical keys are EXCLUDED (no
# double-apply); `thinking` core-homes to reasoning.budgetTokens, so it must NOT
# be swept into the lane.
CANONICAL_KEYS: frozenset[str] = frozenset(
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
        # recognised cross-dialect field, INERT on /v1/messages
        "target_provider",
    }
)


def _is_object(value: Any) -> bool:
    return isinstance(value, dict)


def _is_string(value: Any) -> bool:
    return isinstance(value, str)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _bad(message: str) -> NoReturn:
    raise WireParseError(message)


def decode_request(body: Any) -> AnthropicDecoded:
    """Decode an Anthropic Messages wire request into a :class:`Decoded`."""
    if not _is_object(body):
        _bad("request body must be a JSON object")

    model = body.get("model")
    if not _is_string(model) or model == "":
        _bad('"model" is required and must be a non-empty string')

    messages: list[dict[str, Any]] = []
    messages.extend(_parse_system(body.get("system")))
    raw_messages = body.get("messages")
    if not isinstance(raw_messages, list) or len(cast("list[Any]", raw_messages)) == 0:
        _bad('"messages" is required and must be a non-empty array')
    for m in cast("list[Any]", raw_messages):
        messages.extend(_parse_message(m))

    temperature = body.get("temperature")
    top_p = body.get("top_p")
    max_output_tokens = body.get("max_tokens")
    stream = body.get("stream")
    stop_sequences = _parse_stop_sequences(body.get("stop_sequences"))
    tools = _parse_tools(body.get("tools"))
    tool_choice = parse_native_tool_choice(body.get("tool_choice"))
    reasoning = _parse_thinking(body.get("thinking"))
    parallel_tool_calls = parse_native_parallel_tool_calls(body.get("tool_choice"))

    request_dict: dict[str, Any] = {"model": model, "messages": messages}
    if _is_number(temperature):
        request_dict["temperature"] = temperature
    if _is_number(top_p):
        request_dict["top_p"] = top_p
    if _is_number(max_output_tokens):
        request_dict["max_output_tokens"] = max_output_tokens
    if stream is True:
        request_dict["stream"] = True
    if stop_sequences is not None:
        request_dict["stop_sequences"] = stop_sequences
    if tools is not None:
        request_dict["tools"] = tools
    if tool_choice is not None:
        request_dict["tool_choice"] = tool_choice
    if parallel_tool_calls is not None:
        request_dict["parallel_tool_calls"] = parallel_tool_calls
    if reasoning is not None:
        request_dict["reasoning"] = reasoning

    request = ChatRequest.model_validate(request_dict)
    provider_params = _collect_provider_params(body)
    return Decoded(
        request=request,
        raw_request=body,
        extra={},
        provider_params=provider_params,
    )


def _parse_system(system: Any) -> list[dict[str, Any]]:
    if system is None:
        return []
    if _is_string(system):
        return [] if system == "" else [{"role": "system", "content": system}]
    if not isinstance(system, list):
        return _bad('"system" must be a string or an array of text blocks')
    out: list[dict[str, Any]] = []
    for block in cast("list[Any]", system):
        if (
            not _is_object(block)
            or block.get("type") != "text"
            or not _is_string(block.get("text"))
        ):
            _bad('each system block must be a { type:"text", text } object')
        out.append({"role": "system", "content": block.get("text")})
    return out


def _parse_stop_sequences(value: Any) -> list[str] | None:
    if value is None:
        return None
    if isinstance(value, list) and all(_is_string(v) for v in cast("list[Any]", value)):
        return list(cast("list[str]", value))
    return _bad('"stop_sequences" must be an array of strings')


def _parse_message(raw: Any) -> list[dict[str, Any]]:
    if not _is_object(raw):
        _bad("each message must be an object")
    role = raw.get("role")
    if role == "user":
        return _parse_user_message(raw.get("content"))
    if role == "assistant":
        return [_parse_assistant_message(raw.get("content"))]
    return _bad(f'unsupported message role "{role!s}"')


def _parse_user_message(content: Any) -> list[dict[str, Any]]:
    if _is_string(content):
        return [{"role": "user", "content": content}]
    if not isinstance(content, list):
        _bad("user message content must be a string or an array of content blocks")

    out: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []

    def flush() -> None:
        nonlocal pending
        if len(pending) > 0:
            out.append({"role": "user", "content": pending})
            pending = []

    for block in cast("list[Any]", content):
        if not _is_object(block):
            _bad("each content block must be an object")
        if block.get("type") == "tool_result":
            flush()
            tool_use_id = block.get("tool_use_id")
            if not _is_string(tool_use_id):
                _bad('tool_result block requires a string "tool_use_id"')
            out.append(
                {
                    "role": "tool",
                    "tool_call_id": tool_use_id,
                    "content": _parse_tool_result_content(block.get("content")),
                }
            )
            continue
        pending.append(_parse_user_part(block))
    flush()
    return out


def _parse_tool_result_content(content: Any) -> str | list[dict[str, Any]]:
    # A real Anthropic client already puts `image` blocks in `tool_result`
    # content; we previously flattened them to text and discarded the images. Now
    # we read the shape the wire always allowed: an all-text (or bare-string)
    # content stays a string (byte-identical); any `image` block promotes the
    # content to a `ContentPart[]`, REUSING `_parse_user_part` (which maps
    # Anthropic image blocks to the IR `image` part). See §5.2 of the design doc.
    if not isinstance(content, list):
        return _tool_result_content_to_string(content)
    items = cast("list[Any]", content)
    has_image = any(_is_object(b) and b.get("type") in {"image", "document"} for b in items)
    if not has_image:
        return _tool_result_content_to_string(content)
    parsed: list[dict[str, Any]] = []
    for b in items:
        if not _is_object(b):
            _bad("each content block must be an object")
        parsed.append(_parse_user_part(b))
    return parsed


def _tool_result_content_to_string(content: Any) -> str:
    if content is None:
        return ""
    if _is_string(content):
        return content
    if isinstance(content, list):
        return "".join(
            b.get("text") if _is_object(b) and _is_string(b.get("text")) else ""
            for b in cast("list[Any]", content)
        )
    return _bad('tool_result "content" must be a string or an array of content blocks')


def _parse_user_part(block: Any) -> dict[str, Any]:
    block_type = block.get("type")
    if block_type == "text":
        text = block.get("text")
        if not _is_string(text):
            _bad('text block requires a string "text"')
        return {"type": "text", "text": text}
    if block_type in {"image", "document"}:
        source = block.get("source")
        if not _is_object(source):
            _bad('image block requires a "source" object')
        kind = "image" if block_type == "image" else "file"
        if source.get("type") == "file" and _is_string(source.get("file_id")) and source["file_id"]:
            return {
                "type": kind,
                "source": {
                    "type": "file_id",
                    "file_id": source["file_id"],
                    "provider": "anthropic",
                },
            }
        if source.get("type") == "url" and _is_string(source.get("url")):
            return {"type": kind, "source": {"type": "url", "url": source.get("url")}}
        if (
            source.get("type") == "base64"
            and _is_string(source.get("media_type"))
            and _is_string(source.get("data"))
        ):
            return {
                "type": kind,
                "source": {
                    "type": "base64",
                    "media_type": source.get("media_type"),
                    "data": source.get("data"),
                },
            }
        return _bad(
            'image source must be { type:"url", url } or { type:"base64", media_type, data }'
        )
    return _bad(f'unsupported content block type "{block_type!s}"')


def _parse_assistant_message(content: Any) -> dict[str, Any]:
    if _is_string(content):
        return {"role": "assistant", "content": content}
    if not isinstance(content, list):
        _bad("assistant message content must be a string or an array of content blocks")

    text = ""
    reasoning: str | None = None
    reasoning_signature: str | None = None
    tool_calls: list[dict[str, Any]] = []
    for block in cast("list[Any]", content):
        if not _is_object(block):
            _bad("each content block must be an object")
        block_type = block.get("type")
        if block_type == "text":
            if _is_string(block.get("text")):
                text += block.get("text")
        elif block_type == "thinking":
            if _is_string(block.get("thinking")):
                reasoning = (reasoning if reasoning is not None else "") + block.get("thinking")
            if _is_string(block.get("signature")):
                reasoning_signature = block.get("signature")
        elif block_type == "tool_use":
            call_id = block.get("id")
            name = block.get("name")
            if not _is_string(call_id):
                _bad('tool_use block requires a string "id"')
            if not _is_string(name):
                _bad('tool_use block requires a string "name"')
            input_value = block.get("input")
            call: dict[str, Any] = {
                "id": call_id,
                "name": name,
                "arguments": input_value if input_value is not None else {},
            }
            # Read back the opaque tool-call signature (this dialect's
            # `signature` field on tool_use, mirroring thinking.signature — see
            # `shared/tool_call_signature.py`) so a replayed signed call
            # round-trips it to the signing provider's encoder.
            signature = normalize_tool_call_signature(block.get("signature"))
            if signature is not None:
                call["signature"] = signature
            tool_calls.append(call)
        else:
            _bad(f'unsupported assistant content block type "{block_type!s}"')

    message: dict[str, Any] = {"role": "assistant", "content": text}
    if len(tool_calls) > 0:
        message["tool_calls"] = tool_calls
    if reasoning is not None:
        message["reasoning"] = reasoning
    if reasoning_signature is not None:
        message["reasoning_signature"] = reasoning_signature
    return message


def _parse_tools(value: Any) -> list[ToolDef] | None:
    if value is None:
        return None
    if not isinstance(value, list):
        return _bad('"tools" must be an array')
    items = cast("list[Any]", value)
    if len(items) == 0:
        return None
    return [_parse_tool(t) for t in items]


def _parse_tool(raw: Any) -> ToolDef:
    if not _is_object(raw) or not _is_string(raw.get("name")):
        _bad('each tool requires a string "name"')
    input_schema = raw.get("input_schema")
    description = raw.get("description") if _is_string(raw.get("description")) else ""
    return ToolDef(
        name=raw.get("name"),
        description=description,
        parameters=_PassthroughToolParameters,
        json_schema=input_schema if _is_object(input_schema) else {},
        strict_compatible=False,
    )


def parse_native_tool_choice(value: Any) -> Any:
    if value is None:
        return None
    if not _is_object(value):
        return _bad('"tool_choice" must be an object')
    choice_type = value.get("type")
    if choice_type == "auto":
        return "auto"
    if choice_type == "none":
        return "none"
    if choice_type == "any":
        # Anthropic `any` (must call some tool) ≈ engine `required`.
        return "required"
    if choice_type == "tool":
        if _is_string(value.get("name")):
            return {"type": "tool", "name": value.get("name")}
        return _bad('tool_choice {type:"tool"} requires a string "name"')
    return _bad(f'unsupported tool_choice type "{choice_type!s}"')


def parse_native_parallel_tool_calls(tool_choice: Any) -> bool | None:
    if not _is_object(tool_choice):
        return None
    disable = tool_choice.get("disable_parallel_tool_use")
    return (not disable) if isinstance(disable, bool) else None


def _parse_thinking(value: Any) -> dict[str, Any] | None:
    if not _is_object(value) or value.get("type") != "enabled":
        return None
    budget = value.get("budget_tokens")
    return {"budget_tokens": budget} if _is_number(budget) else {}


def _collect_provider_params(body: dict[str, Any]) -> dict[str, Any] | None:
    params: dict[str, Any] = {}
    for key, value in body.items():
        if key in CANONICAL_KEYS:
            continue
        if value is not None:
            params[key] = value
    return params if len(params) > 0 else None
