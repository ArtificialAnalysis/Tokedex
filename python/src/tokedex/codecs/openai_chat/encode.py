"""IR → OpenAI Chat Completions wire encode (server / egress direction).

Port of ``codecs/src/openai-chat/encode.ts``. Two server-direction transforms:
:func:`encode_response` (IR :class:`ChatResponse` → non-stream
``chat.completion``) and :func:`encode_stream` (IR :class:`ChatDelta` stream →
``chat.completion.chunk`` SSE).

This is the BASE (plain OpenAI) transformation. The response extension overlay
(``provider`` / per-choice ``native_finish_reason`` / usage ``cost`` …) is NOT
applied here — it is a route concept, kept out of the route-blind codec. The SSE
records are built via :mod:`tokedex.codecs.shared.sse` (the egress framer); the
JSON is compact, byte-identical to the TS ``JSON.stringify`` framing.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterable
from typing import Any

from tokedex.codecs.shared.sse import DONE_FRAME, compact_json, frame_json
from tokedex.codecs.shared.tool_call_signature import tool_call_signature_field
from tokedex.core.codec import EncodeMeta
from tokedex.core.finish_reason import FinishReason
from tokedex.core.types import ChatDelta, ChatResponse, ToolCall, Usage

__all__ = ["encode_response", "encode_stream", "serialize_usage"]


def _to_wire_finish_reason(reason: FinishReason) -> str:
    # The engine's `error` finish reason has no OpenAI equivalent; on the success
    # egress path it cannot occur (errors raise before serialisation), but map it
    # to `stop` defensively so the wire field is always a valid OpenAI value.
    return "stop" if reason == "error" else reason


def _arguments_to_string(arguments: Any) -> str:
    return arguments if isinstance(arguments, str) else compact_json(arguments)


def _serialize_tool_calls(tool_calls: list[ToolCall]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for tc in tool_calls:
        wire: dict[str, Any] = {
            "id": tc.id,
            "type": "function",
            "function": {"name": tc.name, "arguments": _arguments_to_string(tc.arguments)},
        }
        # Wire home of the provider-neutral `ToolCall.signature` — spelling,
        # shape rationale, and the generalization tripwire live in
        # `shared/tool_call_signature.py`.
        wire.update(tool_call_signature_field(tc.signature))
        out.append(wire)
    return out


def serialize_usage(usage: Usage) -> dict[str, Any]:
    """Encode Chat token totals and the cache and reasoning counts supplied by the provider."""
    out: dict[str, Any] = {
        "prompt_tokens": usage.input_tokens,
        "completion_tokens": usage.output_tokens,
        "total_tokens": usage.total_tokens,
    }
    prompt_details: dict[str, int] = {}
    if usage.cached_input_tokens is not None:
        prompt_details["cached_tokens"] = usage.cached_input_tokens
    if usage.cache_creation_input_tokens is not None:
        prompt_details["cache_write_tokens"] = usage.cache_creation_input_tokens
    if prompt_details:
        out["prompt_tokens_details"] = prompt_details
    if usage.reasoning_output_tokens is not None:
        out["completion_tokens_details"] = {"reasoning_tokens": usage.reasoning_output_tokens}
    return out


def encode_response(response: ChatResponse, meta: EncodeMeta) -> dict[str, Any]:
    """Encode a canonical :class:`ChatResponse` into the OpenAI ``chat.completion``
    wire shape.

    ``meta.model`` is the PUBLIC alias the client requested (gateway aliasing
    stays invisible); ``meta.created`` is the unix-seconds timestamp; the wire
    ``id`` passes through the upstream response id (the OpenAI-Chat dialect's
    existing behaviour).
    """
    has_tool_calls = len(response.tool_calls) > 0
    message: dict[str, Any] = {
        "role": "assistant",
        "content": None
        if response.text == "" and (has_tool_calls or response.refusal is not None)
        else response.text,
    }
    if response.refusal is not None:
        message["refusal"] = response.refusal
    if response.reasoning is not None:
        message["reasoning_content"] = response.reasoning
    if has_tool_calls:
        message["tool_calls"] = _serialize_tool_calls(response.tool_calls)

    return {
        "id": response.id,
        "object": "chat.completion",
        "created": meta.created,
        "model": meta.model,
        "choices": [
            {
                "index": 0,
                "message": message,
                "finish_reason": _to_wire_finish_reason(response.finish_reason),
                # Emit the carried logprobs verbatim; fall back to the wire's
                # `null` default when the IR has none (absent-stays-null). The
                # `logprobs` key stays present on every choice.
                "logprobs": response.logprobs,
            }
        ],
        "usage": serialize_usage(response.usage),
    }


def _chunk(
    meta: EncodeMeta,
    delta: dict[str, Any],
    finish_reason: str | None,
    logprobs: dict[str, Any] | None = None,
) -> dict[str, Any]:
    # `logprobs` is a sibling of `delta` on the wire choice (NOT inside delta).
    # Emitted only on the dedicated logprobs-passthrough chunk; other chunks omit
    # the key entirely (they never carried it before this change). Ordered
    # between `delta` and `finish_reason` to match the TS wire bytes.
    choice: dict[str, Any] = (
        {"index": 0, "delta": delta, "finish_reason": finish_reason}
        if logprobs is None
        else {"index": 0, "delta": delta, "logprobs": logprobs, "finish_reason": finish_reason}
    )
    return {
        "id": meta.id,
        "object": "chat.completion.chunk",
        "created": meta.created,
        "model": meta.model,
        "choices": [choice],
    }


def _content_delta(delta: ChatDelta) -> dict[str, Any] | None:
    out: dict[str, Any] = {}
    if delta.text is not None:
        out["content"] = delta.text
    if delta.reasoning is not None:
        out["reasoning_content"] = delta.reasoning
    tcd = delta.tool_call_delta
    if tcd is not None:
        wire_tcd: dict[str, Any] = {"index": tcd.index}
        if tcd.id is not None:
            wire_tcd["id"] = tcd.id
            wire_tcd["type"] = "function"
        function: dict[str, Any] = {}
        if tcd.name is not None:
            function["name"] = tcd.name
        if tcd.arguments_chunk is not None:
            function["arguments"] = tcd.arguments_chunk
        wire_tcd["function"] = function
        # The signature rides the streaming tool-call identity delta (mirror of
        # the non-stream `extra_content` above).
        wire_tcd.update(tool_call_signature_field(tcd.signature))
        out["tool_calls"] = [wire_tcd]
    return out if out else None


async def encode_stream(deltas: AsyncIterable[ChatDelta], meta: EncodeMeta) -> AsyncGenerator[str]:
    """Encode an IR :class:`ChatDelta` stream into the OpenAI
    ``chat.completion.chunk`` SSE sequence.

    Emits a leading ``role`` chunk, then per-delta content/tool-call chunks, a
    finish chunk carrying ``finish_reason``, an optional trailing usage chunk
    (empty ``choices``), and the ``[DONE]`` terminator. Failover policy
    (pre-first-byte only) is enforced by the engine's ``stream()``; once the role
    chunk is yielded the status is committed.
    """
    yield frame_json(_chunk(meta, {"role": "assistant"}, None))

    final_usage: Usage | None = None
    async for delta in deltas:
        content = _content_delta(delta)
        if content is not None:
            yield frame_json(_chunk(meta, content, None))
        # Per-chunk logprobs fragment: its own chunk, logprobs at the choice level
        # (empty delta), passed through verbatim.
        if delta.logprobs is not None:
            yield frame_json(_chunk(meta, {}, None, delta.logprobs))
        if delta.finish_reason is not None:
            yield frame_json(_chunk(meta, {}, _to_wire_finish_reason(delta.finish_reason)))
        if delta.usage is not None:
            final_usage = delta.usage

    if final_usage is not None:
        yield frame_json(
            {
                "id": meta.id,
                "object": "chat.completion.chunk",
                "created": meta.created,
                "model": meta.model,
                "choices": [],
                "usage": serialize_usage(final_usage),
            }
        )
    yield DONE_FRAME
