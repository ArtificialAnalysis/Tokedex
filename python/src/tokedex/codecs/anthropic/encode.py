"""Server direction: IR → Anthropic Messages wire encode.

Port of ``codecs/src/anthropic/encode.ts``. Two server-direction transforms:
:func:`encode_response` (IR :class:`ChatResponse` → non-stream Anthropic
``message`` object) and :func:`encode_stream` (IR :class:`ChatDelta` stream →
the Anthropic event lifecycle SSE).

This is the BASE (route-blind) transformation: ``encode_response`` always emits
``stop_sequence: null`` + the canonical ``stop_reason`` and reads NOTHING under a
``provider_metadata`` namespace. The outbound metadata-lane overlay (surfacing
the real ``stop_sequence`` + raw ``stop_reason``) is layered GATEWAY-SIDE atop
this base, keeping the codec provider-blind. Anthropic SSE uses ``event:``-line
framing and CUMULATIVE usage (unlike the OpenAI dialects).
"""

from __future__ import annotations

import json
from collections.abc import AsyncGenerator, AsyncIterable
from typing import Any

from tokedex.codecs.shared.sse import compact_json
from tokedex.codecs.shared.tool_call_signature import normalize_tool_call_signature
from tokedex.core.codec import EncodeMeta
from tokedex.core.errors import client_safe_error_message
from tokedex.core.finish_reason import FinishReason
from tokedex.core.types import ChatDelta, ChatResponse, ToolCall, Usage

__all__ = ["encode_response", "encode_stream"]

_ZERO_USAGE = Usage(input_tokens=0, output_tokens=0, total_tokens=0)


def _map_stop_reason(reason: FinishReason) -> str | None:
    # engine FinishReason → Anthropic stop_reason. `error` has no clean
    # equivalent → null stop_reason (a valid Anthropic value).
    if reason == "stop":
        return "end_turn"
    if reason == "length":
        return "max_tokens"
    if reason == "tool_calls":
        return "tool_use"
    if reason == "content_filter":
        return "refusal"
    return None  # error


def _safe_parse_json(value: str) -> Any:
    if value == "":
        return {}
    try:
        return json.loads(value)
    except (ValueError, TypeError):
        return value


def _tool_use_block(call: ToolCall) -> dict[str, Any]:
    # Anthropic `tool_use.input` is a structured object; the engine may carry
    # arguments as a JSON string (proxy passthrough) — parse back to an object.
    input_value = (
        _safe_parse_json(call.arguments) if isinstance(call.arguments, str) else call.arguments
    )
    block: dict[str, Any] = {
        "type": "tool_use",
        "id": call.id,
        "name": call.name,
        "input": input_value,
    }
    # `signature` is this dialect's home for the provider-neutral
    # `ToolCall.signature` (a signing provider — Google today — requires it back
    # on replay). It reuses the dialect's own `thinking.signature` precedent
    # rather than the OpenAI dialects' `extra_content` spelling; see
    # `shared/tool_call_signature.py` for the cross-dialect note + tripwire.
    signature = normalize_tool_call_signature(call.signature)
    if signature is not None:
        block["signature"] = signature
    return block


def _serialize_usage(usage: Usage) -> dict[str, Any]:
    out: dict[str, Any] = {
        "input_tokens": max(
            usage.input_tokens
            - (usage.cached_input_tokens or 0)
            - (usage.cache_creation_input_tokens or 0),
            0,
        ),
        "output_tokens": usage.output_tokens,
    }
    if usage.cached_input_tokens is not None:
        out["cache_read_input_tokens"] = usage.cached_input_tokens
    if usage.cache_creation_input_tokens is not None:
        out["cache_creation_input_tokens"] = usage.cache_creation_input_tokens
    return out


def _build_content(response: ChatResponse) -> list[dict[str, Any]]:
    # Block order mirrors a real Anthropic assistant turn: thinking → text →
    # tool_use.
    blocks: list[dict[str, Any]] = []
    if response.reasoning is not None and response.reasoning != "":
        thinking_block: dict[str, Any] = {"type": "thinking", "thinking": response.reasoning}
        if response.reasoning_signature is not None:
            thinking_block["signature"] = response.reasoning_signature
        blocks.append(thinking_block)
    if response.text != "":
        blocks.append({"type": "text", "text": response.text})
    blocks.extend(_tool_use_block(call) for call in response.tool_calls)
    return blocks


def encode_response(response: ChatResponse, meta: EncodeMeta) -> dict[str, Any]:
    """Encode a canonical :class:`ChatResponse` into the Anthropic ``message``
    wire shape.

    ``meta.id`` is the gateway-minted ``msg_…`` id; ``meta.model`` is the public
    alias; ``meta.created`` is ignored (the Anthropic wire has no created field).
    The base always emits ``stop_sequence: null`` + the canonical ``stop_reason``;
    the gateway overlay refines these from the metadata lane when an Anthropic
    provider served."""
    return {
        "id": meta.id,
        "type": "message",
        "role": "assistant",
        "model": meta.model,
        "content": _build_content(response),
        "stop_reason": _map_stop_reason(response.finish_reason),
        "stop_sequence": None,
        "usage": _serialize_usage(response.usage),
    }


def _frame(type_: str, fields: dict[str, Any]) -> str:
    return f"event: {type_}\ndata: {compact_json({'type': type_, **fields})}\n\n"


async def encode_stream(deltas: AsyncIterable[ChatDelta], meta: EncodeMeta) -> AsyncGenerator[str]:
    """Encode an IR :class:`ChatDelta` stream into the Anthropic event lifecycle
    SSE: ``message_start`` → (``content_block_start`` → ``content_block_delta*``
    → ``content_block_stop``) per block → ``message_delta`` (stop_reason +
    CUMULATIVE final usage) → ``message_stop``. Blocks open lazily in thinking →
    text → tool_use order. A mid-stream raise becomes a terminal ``error`` event
    (the HTTP status is already committed by the caller)."""
    next_index = 0
    thinking_index = -1
    thinking_open = False
    thinking_closed = False
    text_index = -1
    text_open = False
    tool_states: dict[int, int] = {}  # tcd.index → wire block index
    finish_reason: FinishReason = "stop"
    usage: Usage | None = None

    def close_thinking() -> list[str]:
        nonlocal thinking_open, thinking_closed
        if not thinking_open:
            return []
        thinking_open = False
        thinking_closed = True
        return [_frame("content_block_stop", {"index": thinking_index})]

    def close_text() -> list[str]:
        nonlocal text_open
        if not text_open:
            return []
        text_open = False
        return [_frame("content_block_stop", {"index": text_index})]

    def close_tools() -> list[str]:
        frames = [
            _frame("content_block_stop", {"index": block_index})
            for block_index in tool_states.values()
        ]
        tool_states.clear()
        return frames

    try:
        yield _frame(
            "message_start",
            {
                "message": {
                    "id": meta.id,
                    "type": "message",
                    "role": "assistant",
                    "model": meta.model,
                    "content": [],
                    "stop_reason": None,
                    "stop_sequence": None,
                    "usage": {"input_tokens": 0, "output_tokens": 0},
                }
            },
        )

        async for delta in deltas:
            if delta.reasoning is not None and not thinking_closed:
                if not thinking_open:
                    thinking_index = next_index
                    next_index += 1
                    thinking_open = True
                    yield _frame(
                        "content_block_start",
                        {
                            "index": thinking_index,
                            "content_block": {"type": "thinking", "thinking": "", "signature": ""},
                        },
                    )
                yield _frame(
                    "content_block_delta",
                    {
                        "index": thinking_index,
                        "delta": {"type": "thinking_delta", "thinking": delta.reasoning},
                    },
                )
            if delta.reasoning_signature is not None and thinking_open:
                yield _frame(
                    "content_block_delta",
                    {
                        "index": thinking_index,
                        "delta": {
                            "type": "signature_delta",
                            "signature": delta.reasoning_signature,
                        },
                    },
                )

            if delta.text is not None:
                for frame in close_thinking():
                    yield frame
                if not text_open:
                    text_index = next_index
                    next_index += 1
                    text_open = True
                    yield _frame(
                        "content_block_start",
                        {"index": text_index, "content_block": {"type": "text", "text": ""}},
                    )
                yield _frame(
                    "content_block_delta",
                    {"index": text_index, "delta": {"type": "text_delta", "text": delta.text}},
                )

            tcd = delta.tool_call_delta
            if tcd is not None:
                for frame in close_thinking():
                    yield frame
                for frame in close_text():
                    yield frame
                block_index = tool_states.get(tcd.index)
                if block_index is None:
                    block_index = next_index
                    next_index += 1
                    tool_states[tcd.index] = block_index
                    # ``tool_use.signature`` is only representable on this
                    # opening frame; Anthropic defines no tool-signature delta.
                    # The IR streaming contract therefore requires a signature
                    # on the opening identity delta. A later signature is
                    # deliberately ignored so ordinary arguments stay
                    # incremental instead of buffering every tool call.
                    content_block: dict[str, Any] = {
                        "type": "tool_use",
                        "id": tcd.id if tcd.id is not None else "",
                        "name": tcd.name if tcd.name is not None else "",
                        "input": {},
                    }
                    signature = normalize_tool_call_signature(tcd.signature)
                    if signature is not None:
                        content_block["signature"] = signature
                    yield _frame(
                        "content_block_start",
                        {"index": block_index, "content_block": content_block},
                    )
                if tcd.arguments_chunk is not None:
                    yield _frame(
                        "content_block_delta",
                        {
                            "index": block_index,
                            "delta": {
                                "type": "input_json_delta",
                                "partial_json": tcd.arguments_chunk,
                            },
                        },
                    )

            if delta.finish_reason is not None:
                finish_reason = delta.finish_reason
            if delta.usage is not None:
                usage = delta.usage
    except Exception as err:  # noqa: BLE001 - terminal error event mirrors the TS catch-all
        # This terminal frame is CLIENT-FACING. The status is already
        # committed (200), so it is the only channel left — and a mid-stream
        # failure can be a `Provider` error carrying upstream-controlled bytes.
        # Classify it; the `api_error` type is Anthropic's vocabulary and stays.
        yield _frame(
            "error", {"error": {"type": "api_error", "message": client_safe_error_message(err)}}
        )
        return

    for frame in close_thinking():
        yield frame
    for frame in close_text():
        yield frame
    for frame in close_tools():
        yield frame

    yield _frame(
        "message_delta",
        {
            "delta": {"stop_reason": _map_stop_reason(finish_reason), "stop_sequence": None},
            "usage": _serialize_usage(usage if usage is not None else _ZERO_USAGE),
        },
    )
    yield _frame("message_stop", {})
