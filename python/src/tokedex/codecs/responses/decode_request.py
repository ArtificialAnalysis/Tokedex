"""Server direction: OpenAI Responses wire request → IR.

Port of ``codecs/src/responses/decode-request.ts``. Maps an inbound OpenAI
Responses request body into the canonical :class:`ChatRequest` (+ the
``provider_params`` collection lane + the Responses stateful side-band). A
malformed body raises :class:`~tokedex.codecs.shared.errors.WireParseError`; the
gateway re-maps it to a 400 envelope at the edge with the same message string.

Responses is SERVER-ONLY — no provider speaks the Responses API upstream, so
this module has no client inverse. The stateful decode side-band (``store``,
``previous_response_id``, ``target_provider``) rides the dialect ``Extra``; the
``provider_params`` + ``raw_request`` lanes ride the top-level :class:`Decoded`
fields.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from typing import Any, NoReturn, cast

from pydantic import BaseModel, ConfigDict

from tokedex.codecs.shared.errors import WireParseError
from tokedex.codecs.shared.tool_call_signature import extract_tool_call_signature
from tokedex.core.codec import Decoded
from tokedex.core.tools import ToolDef
from tokedex.core.types import ChatRequest

__all__ = ["ResponsesDecoded", "ResponsesExtra", "decode_request"]


@dataclass(frozen=True, slots=True)
class ResponsesExtra:
    """The Responses stateful decode side-band the gateway interprets.

    ``store`` (persistence) is always a bool; ``previous_response_id`` drives
    history materialisation; ``target_provider`` constrains the resolved route."""

    store: bool
    previous_response_id: str | None = None
    target_provider: str | None = None


ResponsesDecoded = Decoded[ResponsesExtra]


class _PassthroughToolParameters(BaseModel):
    """Placeholder args model for passthrough (proxy) tool definitions."""

    model_config = ConfigDict(extra="allow")


def _is_object(value: Any) -> bool:
    return isinstance(value, dict)


def _is_string(value: Any) -> bool:
    return isinstance(value, str)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _bad(message: str) -> NoReturn:
    raise WireParseError(message)


def decode_request(body: Any) -> ResponsesDecoded:
    """Decode an OpenAI Responses wire request into a :class:`Decoded`."""
    if not _is_object(body):
        _bad("request body must be a JSON object")

    model = body.get("model")
    if not _is_string(model) or model == "":
        _bad('"model" is required and must be a non-empty string')

    messages: list[dict[str, Any]] = []
    instructions = body.get("instructions")
    if _is_string(instructions) and instructions != "":
        messages.append({"role": "system", "content": instructions})
    messages.extend(_parse_input(body.get("input")))

    temperature = body.get("temperature")
    top_p = body.get("top_p")
    max_output_tokens = body.get("max_output_tokens")
    stream = body.get("stream")
    tools = _parse_tools(body.get("tools"))
    tool_choice = _parse_tool_choice(body.get("tool_choice"))
    response_format = _parse_text_format(body.get("text"))
    reasoning_effort = _parse_reasoning_effort(body.get("reasoning"))
    # `parallel_tool_calls` IS a native Responses top-level field.
    parallel_tool_calls = body.get("parallel_tool_calls")
    # responses ingress sources NEITHER logprobs field: `logprobs` rides
    # `include: ["...logprobs"]` (unparsed), so a top-level `top_logprobs` could
    # only ever be an ORPHAN count → deliberately not sourced.

    request_dict: dict[str, Any] = {"model": model, "messages": messages}
    if _is_string(body.get("prompt_cache_key")):
        request_dict["provider_options"] = {
            "openai": {"prompt_cache_key": body["prompt_cache_key"]}
        }
    if _is_number(temperature):
        request_dict["temperature"] = temperature
    if _is_number(top_p):
        request_dict["top_p"] = top_p
    if _is_number(max_output_tokens):
        request_dict["max_output_tokens"] = max_output_tokens
    if stream is True:
        request_dict["stream"] = True
    if tools is not None:
        request_dict["tools"] = tools
    if tool_choice is not None:
        request_dict["tool_choice"] = tool_choice
    if response_format is not None:
        request_dict["response_format"] = response_format
    if isinstance(parallel_tool_calls, bool):
        request_dict["parallel_tool_calls"] = parallel_tool_calls
    if reasoning_effort is not None:
        request_dict["reasoning"] = {"effort": reasoning_effort}

    request = ChatRequest.model_validate(request_dict)

    provider_params = body.get("provider_params")
    target_provider = body.get("target_provider")
    # A PRESENT-but-non-string `target_provider` is invalid input — reject rather
    # than silently dropping it (which would read as "absent" → forwarded).
    if "target_provider" in body and not _is_string(target_provider):
        _bad('"target_provider" must be a string')
    previous_response_id = body.get("previous_response_id")

    extra = ResponsesExtra(
        store=body.get("store") is True,
        previous_response_id=previous_response_id if _is_string(previous_response_id) else None,
        target_provider=target_provider if _is_string(target_provider) else None,
    )
    return Decoded(
        request=request,
        raw_request=body,
        extra=extra,
        provider_params=cast("dict[str, Any]", provider_params)
        if _is_object(provider_params)
        else None,
    )


def _parse_input(input_value: Any) -> list[dict[str, Any]]:
    if input_value is None:
        return []
    if _is_string(input_value):
        return [{"role": "user", "content": input_value}]
    if not isinstance(input_value, list):
        _bad('"input" must be a string or an array of input items')
    return [_parse_input_item(item) for item in cast("list[Any]", input_value)]


def _parse_input_item(raw: Any) -> dict[str, Any]:
    if not _is_object(raw):
        _bad("each input item must be an object")
    item_type = raw.get("type")

    if item_type == "function_call":
        call_id = raw.get("call_id")
        name = raw.get("name")
        if not _is_string(call_id):
            _bad('function_call item requires a string "call_id"')
        if not _is_string(name):
            _bad('function_call item requires a string "name"')
        args = raw.get("arguments")
        arguments = args if _is_string(args) else json.dumps(args if args is not None else {})
        # Read back the opaque tool-call signature a client echoed verbatim off
        # the shared `extra_content` wire home (see
        # `shared/tool_call_signature.py`), so a replayed function_call item
        # round-trips it to the signing provider's encoder.
        call: dict[str, Any] = {"id": call_id, "name": name, "arguments": arguments}
        signature = extract_tool_call_signature(raw.get("extra_content"))
        if signature is not None:
            call["signature"] = signature
        return {"role": "assistant", "content": "", "tool_calls": [call]}

    if item_type == "function_call_output":
        call_id = raw.get("call_id")
        if not _is_string(call_id):
            _bad('function_call_output item requires a string "call_id"')
        return {
            "role": "tool",
            "tool_call_id": call_id,
            "content": _output_to_string(raw.get("output")),
        }

    # Otherwise a message item (`type:'message'` or a bare {role, content}).
    return _parse_message_item(raw)


def _parse_message_item(raw: dict[str, Any]) -> dict[str, Any]:
    role = raw.get("role")
    if role in ("system", "developer"):
        return {"role": "system", "content": _content_to_string(raw.get("content"))}
    if role == "assistant":
        return {"role": "assistant", "content": _content_to_string(raw.get("content"))}
    if role == "user":
        return {"role": "user", "content": _parse_user_content(raw.get("content"))}
    return _bad(f'unsupported input message role "{role!s}"')


def _content_to_string(content: Any) -> str:
    if content is None:
        return ""
    if _is_string(content):
        return content
    if isinstance(content, list):
        return "".join(
            part.get("text") if _is_object(part) and _is_string(part.get("text")) else ""
            for part in cast("list[Any]", content)
        )
    return _bad("message content must be a string or an array of content blocks")


def _output_to_string(output: Any) -> str:
    if _is_string(output):
        return output
    if isinstance(output, list):
        return _content_to_string(output)
    if _is_object(output) and _is_string(output.get("text")):
        return output.get("text")
    return json.dumps(output if output is not None else "")


def _parse_user_content(content: Any) -> str | list[dict[str, Any]]:
    if _is_string(content):
        return content
    if not isinstance(content, list):
        return _bad("user message content must be a string or an array of content blocks")
    return [_parse_user_part(part) for part in cast("list[Any]", content)]


def _parse_user_part(raw: Any) -> dict[str, Any]:
    if not _is_object(raw):
        _bad("each content block must be an object")
    part_type = raw.get("type")
    if part_type in ("input_text", "text"):
        text = raw.get("text")
        if not _is_string(text):
            _bad(f'{part_type!s} block requires a string "text"')
        return {"type": "text", "text": text}
    if part_type == "input_image":
        url = raw.get("image_url")
        if not _is_string(url):
            _bad('input_image block requires a string "image_url"')
        detail = raw.get("detail")
        if detail in ("low", "high", "auto"):
            return {"type": "image", "source": {"type": "url", "url": url}, "detail": detail}
        return {"type": "image", "source": {"type": "url", "url": url}}
    return _bad(f'unsupported content block type "{part_type!s}"')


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
    if not _is_object(raw) or raw.get("type") != "function":
        _bad('each tool must be an object with type "function"')
    name = raw.get("name")
    if not _is_string(name):
        _bad('function tool requires a string "name"')
    parameters = raw.get("parameters")
    description = raw.get("description") if _is_string(raw.get("description")) else ""
    return ToolDef(
        name=name,
        description=description,
        parameters=_PassthroughToolParameters,
        json_schema=parameters if _is_object(parameters) else {},
        strict_compatible=False,
    )


def _parse_tool_choice(value: Any) -> Any:
    if value is None:
        return None
    if value in ("auto", "none", "required"):
        return value
    # Responses forced-function tool_choice is FLAT: { type:'function', name }.
    if _is_object(value) and value.get("type") == "function" and _is_string(value.get("name")):
        return {"type": "tool", "name": value.get("name")}
    return _bad('"tool_choice" must be "auto" | "none" | "required" | { type: "function", name }')


def _parse_text_format(text: Any) -> Any:
    if text is None:
        return None
    if not _is_object(text):
        return _bad('"text" must be an object')
    fmt = text.get("format")
    if fmt is None:
        return None
    if not _is_object(fmt):
        return _bad('"text.format" must be an object')
    fmt_type = fmt.get("type")
    if fmt_type == "text":
        return "text"
    if fmt_type == "json_object":
        return "json"
    if fmt_type == "json_schema":
        schema = fmt.get("schema")
        if not _is_object(schema):
            return _bad('json_schema format requires a "schema" object')
        out: dict[str, Any] = {"json_schema": schema}
        if _is_string(fmt.get("name")):
            out["name"] = fmt.get("name")
        if _is_string(fmt.get("description")):
            out["description"] = fmt.get("description")
        if isinstance(fmt.get("strict"), bool):
            out["strict"] = fmt.get("strict")
        return out
    return _bad(f'unsupported text.format type "{fmt_type!s}"')


def _parse_reasoning_effort(reasoning: Any) -> str | None:
    if not _is_object(reasoning):
        return None
    effort = reasoning.get("effort")
    return effort if effort in ("low", "medium", "high") else None
