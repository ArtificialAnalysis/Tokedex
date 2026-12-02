"""Canonical codec bridge shared by adaptive gateway targets.

The source lifecycle consumes a compact JSON transcript and returns one buffered
result.  HTTP targets should not each invent their own translation.  This module
is the single bridge between the repository's canonical ``ChatRequest`` /
``ChatResponse`` IR and that lifecycle contract; protocol-specific wire codecs
remain outside it.
"""

from __future__ import annotations

import json
from base64 import b64encode
from collections.abc import AsyncGenerator
from typing import Any, cast

from pydantic import JsonValue, ValidationError
from pydantic_core import PydanticUndefinedType

from tokedex.adaptive.lifecycle import TurnRequest, TurnResult
from tokedex.adaptive.ports import JsonObject, ProviderUsage
from tokedex.core.finish_reason import FINISH_REASONS, FinishReason
from tokedex.core.tools import ToolDef
from tokedex.core.types import (
    AssistantMessage,
    Base64Source,
    BinarySource,
    ChatDelta,
    ChatRequest,
    ChatResponse,
    FileIdSource,
    ImagePart,
    MessageContent,
    SystemMessage,
    TextPart,
    ToolCall,
    ToolCallDelta,
    ToolChoiceTool,
    ToolMessage,
    UrlSource,
    Usage,
    UserMessage,
)

__all__ = [
    "AdaptiveProjectionError",
    "buffered_response_deltas",
    "chat_response_from_turn_result",
    "turn_request_from_chat",
    "validate_text_request",
]


class AdaptiveProjectionError(ValueError):
    """A sanitized canonical/lifecycle boundary failure."""


def _binary_url(source: BinarySource) -> str:
    """A self-contained reference to the bytes, usable by any provider.

    Inline sources become data URLs; an existing URL is passed through.
    Provider handles require account affinity and cannot cross adaptive rungs.
    """
    if isinstance(source, FileIdSource):
        raise AdaptiveProjectionError("provider-owned files require an account-bound route")
    if isinstance(source, UrlSource):
        return source.url
    if isinstance(source, Base64Source):
        return f"data:{source.media_type};base64,{source.data}"
    return f"data:{source.media_type};base64,{b64encode(source.data).decode()}"


def _content_to_json(content: MessageContent) -> JsonValue:
    """Project canonical parts into the chat-shaped transcript the lifecycle holds.

    Chat shape is the lingua franca here for the same reason it already is for tool
    calls: it is the form the harnesses send and the one both rung dialects are
    encoded out of. Non-text parts are preserved rather than refused, so the modality
    guard can see them and the wire encoders can re-spell them per rung.
    """
    if isinstance(content, str):
        return content
    blocks: list[JsonValue] = []
    for part in content:
        if isinstance(part, TextPart):
            blocks.append({"type": "text", "text": part.text})
        elif isinstance(part, ImagePart):
            image: JsonObject = {"url": _binary_url(part.source)}
            if part.detail is not None:
                image["detail"] = part.detail
            blocks.append({"type": "image_url", "image_url": image})
        else:
            # Images only. Audio, files and video have no encoder on the Responses or
            # Anthropic paths, so admitting them here lets a part cross the boundary
            # and then vanish - reintroducing the silent drop this change removes.
            # Refusing is the honest failure until each has a per-dialect encoding.
            raise AdaptiveProjectionError(
                f"adaptive router cannot yet carry content part {type(part).__name__}"
            )
    return blocks


def _arguments_to_string(arguments: Any) -> str:
    if isinstance(arguments, str):
        return arguments
    try:
        return json.dumps(arguments, separators=(",", ":"), ensure_ascii=False)
    except (TypeError, ValueError) as error:
        raise AdaptiveProjectionError("tool call arguments must be JSON-serializable") from error


def _tool_call_to_json(call: ToolCall) -> JsonObject:
    return {
        "id": call.id,
        "type": "function",
        "function": {
            "name": call.name,
            "arguments": _arguments_to_string(call.arguments),
        },
    }


def _message_to_json(
    message: SystemMessage | UserMessage | AssistantMessage | ToolMessage,
) -> JsonObject:
    if isinstance(message, SystemMessage):
        return {"role": "system", "content": message.content}
    if isinstance(message, UserMessage):
        return {"role": "user", "content": _content_to_json(message.content)}
    if isinstance(message, ToolMessage):
        return {
            "role": "tool",
            "tool_call_id": message.tool_call_id,
            "content": _content_to_json(message.content),
        }
    output: JsonObject = {
        "role": "assistant",
        "content": _content_to_json(message.content),
    }
    if message.tool_calls:
        output["tool_calls"] = [_tool_call_to_json(call) for call in message.tool_calls]
    return output


def _tool_to_json(tool: ToolDef) -> JsonObject:
    return {
        "type": "function",
        "function": {
            "name": tool.name,
            "description": tool.description,
            **(
                {"parameters": cast(JsonValue, tool.json_schema)}
                if not isinstance(tool.json_schema, PydanticUndefinedType)
                else {}
            ),
        },
    }


def _tool_choice_to_json(choice: str | ToolChoiceTool | None) -> JsonValue:
    if choice is None or isinstance(choice, str):
        return choice
    return {"type": "function", "function": {"name": choice.name}}


def validate_text_request(request: ChatRequest) -> None:
    """Validate only the content/tool values the source lifecycle consumes."""

    for message in request.messages:
        _content_to_json(message.content)
        if isinstance(message, AssistantMessage):
            for call in message.tool_calls or ():
                _arguments_to_string(call.arguments)


def turn_request_from_chat(
    request: ChatRequest,
    *,
    request_id: str,
    principal_id: str,
    conversation_id: str,
    config_id: str,
    received_at_monotonic: float,
    transient_instruction_count: int = 0,
    request_replay_safe: bool = True,
) -> TurnRequest:
    """Build the sole lifecycle request representation from canonical IR."""

    validate_text_request(request)
    messages = [_message_to_json(message) for message in request.messages]
    if (
        transient_instruction_count < 0
        or transient_instruction_count > len(messages)
        or any(
            message.get("role") != "system" for message in messages[:transient_instruction_count]
        )
    ):
        raise AdaptiveProjectionError("transient instructions are invalid")
    transient_instructions = messages[:transient_instruction_count]
    persistent_messages = messages[transient_instruction_count:]
    if not persistent_messages:
        raise AdaptiveProjectionError("the persistent request transcript is empty")
    maximum = request.max_output_tokens
    if isinstance(maximum, float):
        if not maximum.is_integer():
            raise AdaptiveProjectionError("adaptive router request values are invalid")
        maximum = int(maximum)
    try:
        return TurnRequest(
            request_id=request_id,
            principal_id=principal_id,
            conversation_id=conversation_id,
            config_id=config_id,
            model=request.model,
            transient_instructions=transient_instructions,
            messages=persistent_messages,
            tools=[_tool_to_json(tool) for tool in request.tools or ()],
            tool_choice=_tool_choice_to_json(request.tool_choice),
            parallel_tool_calls=request.parallel_tool_calls,
            request_replay_safe=request_replay_safe,
            max_output_tokens=maximum,
            received_at_monotonic=received_at_monotonic,
        )
    except ValidationError as error:
        raise AdaptiveProjectionError("adaptive router request values are invalid") from error


def _parse_arguments(value: Any) -> Any:
    if not isinstance(value, str) or value == "":
        return {} if value == "" else value
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return value


def _result_tool_calls(message: JsonObject) -> list[ToolCall]:
    value = message.get("tool_calls")
    if value is None:
        return []
    if not isinstance(value, list):
        raise AdaptiveProjectionError("adaptive router returned an invalid tool call")
    output: list[ToolCall] = []
    for raw_call in value:
        if not isinstance(raw_call, dict):
            raise AdaptiveProjectionError("adaptive router returned an invalid tool call")
        call = cast(dict[str, Any], raw_call)
        function_value = call.get("function")
        function = (
            cast(dict[str, Any], function_value) if isinstance(function_value, dict) else call
        )
        call_id = call.get("id")
        name = function.get("name")
        if not isinstance(call_id, str) or not isinstance(name, str):
            raise AdaptiveProjectionError("adaptive router returned an invalid tool call")
        output.append(
            ToolCall(
                id=call_id,
                name=name,
                arguments=_parse_arguments(function.get("arguments")),
            )
        )
    return output


def _usage_to_core(usage: ProviderUsage) -> Usage:
    return Usage(
        input_tokens=usage.input_tokens,
        output_tokens=usage.output_tokens,
        total_tokens=usage.input_tokens + usage.output_tokens,
        # Always an integer, zero included. OpenAI reports the details object on
        # every reply, and clients that split answer from reasoning by "end
        # metadata" (the AA harness) treat a missing count as unknown and fail
        # the turn rather than assume zero.
        reasoning_output_tokens=usage.reasoning_tokens,
        cached_input_tokens=usage.cache_read_tokens or None,
        cache_creation_input_tokens=usage.cache_write_tokens or None,
    )


def chat_response_from_turn_result(
    public_model: str,
    request_id: str,
    result: TurnResult,
    *,
    usage: ProviderUsage | None = None,
) -> ChatResponse:
    """Project a committed lifecycle result into the canonical response IR."""

    content = result.message.get("content")
    if content is not None and not isinstance(content, str):
        raise AdaptiveProjectionError("adaptive router returned invalid content")
    finish_reason: FinishReason = (
        result.finish_reason if result.finish_reason in FINISH_REASONS else "stop"
    )
    return ChatResponse(
        id=request_id,
        provider=result.provider_api,
        model=public_model,
        text=content or "",
        tool_calls=_result_tool_calls(result.message),
        finish_reason=finish_reason,
        usage=_usage_to_core(usage or result.usage),
    )


async def buffered_response_deltas(
    response: ChatResponse,
    *,
    include_usage: bool = True,
) -> AsyncGenerator[ChatDelta]:
    """Project one committed buffered result through the existing SSE codecs."""

    if response.text:
        yield ChatDelta(text=response.text)
    for index, call in enumerate(response.tool_calls):
        yield ChatDelta(
            tool_call_delta=ToolCallDelta(
                index=index,
                id=call.id,
                name=call.name,
                arguments_chunk=_arguments_to_string(call.arguments),
                signature=call.signature,
            )
        )
    yield ChatDelta(
        finish_reason=response.finish_reason,
        usage=response.usage if include_usage else None,
    )
