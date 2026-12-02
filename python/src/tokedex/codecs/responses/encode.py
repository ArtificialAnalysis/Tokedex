"""Server direction: IR → OpenAI Responses wire encode.

Port of ``codecs/src/responses/encode.ts``. Two server-direction transforms:
:func:`encode_response` (IR :class:`ChatResponse` → non-stream ``response``
object) and :func:`encode_stream` (IR :class:`ChatDelta` stream → the Responses
typed-event SSE lifecycle).

Responses is SERVER-ONLY (no provider inverse) and LANE-LESS (no metadata-lane
overlay), so this base transformation is the WHOLE egress — the gateway
re-exports it verbatim, with no overlay (unlike chat/anthropic).
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterable
from dataclasses import dataclass, field
from typing import Any

from tokedex.codecs.shared.sse import compact_json
from tokedex.codecs.shared.tool_call_signature import (
    normalize_tool_call_signature,
    tool_call_signature_field,
)
from tokedex.core.codec import EncodeMeta
from tokedex.core.errors import client_safe_error_message
from tokedex.core.finish_reason import FinishReason
from tokedex.core.types import ChatDelta, ChatResponse, ToolCall, Usage

__all__ = ["encode_response", "encode_stream"]

_ZERO_USAGE = Usage(input_tokens=0, output_tokens=0, total_tokens=0)


def _joined(parts: list[str]) -> str:
    """Join accumulated stream chunks, collapsing ``parts`` to the result.

    Every accumulator here is read twice — once when its item closes, once when
    the terminal response is assembled — so the list is compacted in place and
    the second read is a single-element join, which CPython returns without
    copying. Appending after a read stays correct: the collapsed string is just
    the first chunk of the next join.
    """

    if len(parts) > 1:
        parts[:] = ["".join(parts)]
    return parts[0] if parts else ""


@dataclass(slots=True)
class _ToolState:
    """One in-flight streamed function call, keyed by ``tool_call_delta.index``."""

    item_id: str
    output_index: int
    call_id: str
    name: str
    signature: str | None
    # Chunks are appended and joined on read. `+=` on a str would make
    # accumulation quadratic in the argument length (see `encode_stream`).
    args_parts: list[str] = field(default_factory=list[str])

    @property
    def args(self) -> str:
        return _joined(self.args_parts)


def _serialize_usage(usage: Usage) -> dict[str, Any]:
    # Both details objects are always present (OpenAI's SDKs type them as
    # required); an unreported count is 0.
    return {
        "input_tokens": usage.input_tokens,
        "output_tokens": usage.output_tokens,
        "total_tokens": usage.total_tokens,
        "input_tokens_details": {"cached_tokens": usage.cached_input_tokens or 0},
        "output_tokens_details": {"reasoning_tokens": usage.reasoning_output_tokens or 0},
    }


def _derive_status(reason: FinishReason) -> tuple[str, dict[str, str] | None]:
    # Normalise the engine finish reason into a Responses `status` (+ optional
    # `incomplete_details.reason`).
    if reason == "length":
        return "incomplete", {"reason": "max_output_tokens"}
    if reason == "content_filter":
        return "incomplete", {"reason": "content_filter"}
    if reason == "error":
        return "failed", None
    return "completed", None  # stop | tool_calls


def _reasoning_item_id(id_: str) -> str:
    return f"{id_}-rs"


def _message_item_id(id_: str) -> str:
    return f"{id_}-msg"


def _function_call_item_id(id_: str, index: int) -> str:
    return f"{id_}-fc-{index}"


def _reasoning_item(id_: str, reasoning: str, signature: str | None) -> dict[str, Any]:
    item: dict[str, Any] = {
        "type": "reasoning",
        "id": _reasoning_item_id(id_),
        "summary": [{"type": "summary_text", "text": reasoning}],
    }
    if signature is not None:
        item["encrypted_content"] = signature
    return item


def _message_item(id_: str, text: str) -> dict[str, Any]:
    return {
        "type": "message",
        "id": _message_item_id(id_),
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": text, "annotations": []}],
    }


def _function_call_item(id_: str, index: int, call: ToolCall) -> dict[str, Any]:
    item: dict[str, Any] = {
        "type": "function_call",
        "id": _function_call_item_id(id_, index),
        "call_id": call.id,
        "name": call.name,
        "arguments": call.arguments
        if isinstance(call.arguments, str)
        else compact_json(call.arguments),
        "status": "completed",
    }
    # Wire home of the provider-neutral `ToolCall.signature` on function_call
    # items — same spelling as the openai-chat dialect; rationale, presence rule,
    # and the generalization tripwire live in `shared/tool_call_signature.py`.
    item.update(tool_call_signature_field(call.signature))
    return item


def _build_output_items(response: ChatResponse, id_: str) -> list[dict[str, Any]]:
    # reasoning item (if any) → message item (if visible text) → one
    # function_call item per tool call.
    items: list[dict[str, Any]] = []
    if response.reasoning is not None and response.reasoning != "":
        items.append(_reasoning_item(id_, response.reasoning, response.reasoning_signature))
    if response.text != "":
        items.append(_message_item(id_, response.text))
    for index, call in enumerate(response.tool_calls):
        items.append(_function_call_item(id_, index, call))
    return items


def encode_response(response: ChatResponse, meta: EncodeMeta) -> dict[str, Any]:
    """Encode a canonical :class:`ChatResponse` into the OpenAI Responses
    ``response`` object wire shape."""
    status, incomplete = _derive_status(response.finish_reason)
    out: dict[str, Any] = {
        "id": meta.id,
        "object": "response",
        "created_at": meta.created,
        "model": meta.model,
        "status": status,
        "output": _build_output_items(response, meta.id),
        "usage": _serialize_usage(response.usage),
    }
    if incomplete is not None:
        out["incomplete_details"] = incomplete
    return out


async def encode_stream(deltas: AsyncIterable[ChatDelta], meta: EncodeMeta) -> AsyncGenerator[str]:
    """Encode an IR :class:`ChatDelta` stream into the OpenAI Responses typed-event
    SSE lifecycle. Items open lazily (reasoning → message → function_call) and
    close in order; the terminal ``response.completed`` carries a fully-assembled
    ``response``. A mid-stream raise becomes a terminal ``response.failed`` (the
    HTTP status is already committed by the caller)."""
    seq = 0

    def frame(type_: str, fields: dict[str, Any]) -> str:
        nonlocal seq
        payload = {"type": type_, "sequence_number": seq, **fields}
        seq += 1
        return f"event: {type_}\ndata: {compact_json(payload)}\n\n"

    def response_object(
        status: str, output: list[dict[str, Any]], usage: Usage | None
    ) -> dict[str, Any]:
        return {
            "id": meta.id,
            "object": "response",
            "created_at": meta.created,
            "model": meta.model,
            "status": status,
            "output": output,
            "usage": _serialize_usage(usage) if usage is not None else None,
        }

    # Accumulators for the assembled final response. Text arrives one delta at a
    # time and is only ever read at item close, so chunks are collected in a list
    # and joined there. `text += delta.text` on a closure cell cannot use
    # CPython's in-place concat fast path (that needs STORE_FAST, not
    # STORE_DEREF), which makes it quadratic in the length of the response.
    text_parts: list[str] = []
    reasoning_parts: list[str] = []
    reasoning_signature: str | None = None
    tool_states: dict[int, _ToolState] = {}
    finish_reason: FinishReason = "stop"
    usage: Usage | None = None

    next_output_index = 0
    reasoning_open = False
    reasoning_closed = False
    reasoning_output_index = -1
    message_open = False
    message_output_index = -1

    def open_reasoning() -> list[str]:
        nonlocal next_output_index, reasoning_open, reasoning_output_index
        reasoning_output_index = next_output_index
        next_output_index += 1
        reasoning_open = True
        item_id = _reasoning_item_id(meta.id)
        return [
            frame(
                "response.output_item.added",
                {
                    "output_index": reasoning_output_index,
                    "item_id": item_id,
                    "item": {"type": "reasoning", "id": item_id, "summary": []},
                },
            ),
            frame(
                "response.reasoning_summary_part.added",
                {
                    "output_index": reasoning_output_index,
                    "item_id": item_id,
                    "summary_index": 0,
                    "part": {"type": "summary_text", "text": ""},
                },
            ),
        ]

    def close_reasoning() -> list[str]:
        nonlocal reasoning_open, reasoning_closed
        if not reasoning_open:
            return []
        item_id = _reasoning_item_id(meta.id)
        reasoning = _joined(reasoning_parts)
        frames = [
            frame(
                "response.reasoning_summary_text.done",
                {
                    "output_index": reasoning_output_index,
                    "item_id": item_id,
                    "summary_index": 0,
                    "text": reasoning,
                },
            ),
            frame(
                "response.reasoning_summary_part.done",
                {
                    "output_index": reasoning_output_index,
                    "item_id": item_id,
                    "summary_index": 0,
                    "part": {"type": "summary_text", "text": reasoning},
                },
            ),
            frame(
                "response.output_item.done",
                {
                    "output_index": reasoning_output_index,
                    "item_id": item_id,
                    "item": _reasoning_item(meta.id, reasoning, reasoning_signature),
                },
            ),
        ]
        reasoning_open = False
        reasoning_closed = True
        return frames

    def open_message() -> list[str]:
        nonlocal next_output_index, message_open, message_output_index
        message_output_index = next_output_index
        next_output_index += 1
        message_open = True
        item_id = _message_item_id(meta.id)
        return [
            frame(
                "response.output_item.added",
                {
                    "output_index": message_output_index,
                    "item_id": item_id,
                    "item": {
                        "type": "message",
                        "id": item_id,
                        "role": "assistant",
                        "status": "in_progress",
                        "content": [],
                    },
                },
            ),
            frame(
                "response.content_part.added",
                {
                    "output_index": message_output_index,
                    "item_id": item_id,
                    "content_index": 0,
                    "part": {"type": "output_text", "text": "", "annotations": []},
                },
            ),
        ]

    def close_message() -> list[str]:
        nonlocal message_open
        if not message_open:
            return []
        item_id = _message_item_id(meta.id)
        text = _joined(text_parts)
        frames = [
            frame(
                "response.output_text.done",
                {
                    "output_index": message_output_index,
                    "item_id": item_id,
                    "content_index": 0,
                    "text": text,
                },
            ),
            frame(
                "response.content_part.done",
                {
                    "output_index": message_output_index,
                    "item_id": item_id,
                    "content_index": 0,
                    "part": {"type": "output_text", "text": text, "annotations": []},
                },
            ),
            frame(
                "response.output_item.done",
                {
                    "output_index": message_output_index,
                    "item_id": item_id,
                    "item": _message_item(meta.id, text),
                },
            ),
        ]
        message_open = False
        return frames

    def close_tools() -> list[str]:
        frames: list[str] = []
        for index, state in tool_states.items():
            args = state.args
            frames.append(
                frame(
                    "response.function_call_arguments.done",
                    {
                        "output_index": state.output_index,
                        "item_id": state.item_id,
                        "arguments": args,
                    },
                )
            )
            frames.append(
                frame(
                    "response.output_item.done",
                    {
                        "output_index": state.output_index,
                        "item_id": state.item_id,
                        "item": _function_call_item(
                            meta.id,
                            index,
                            ToolCall(
                                id=state.call_id,
                                name=state.name,
                                arguments=args,
                                signature=state.signature,
                            ),
                        ),
                    },
                )
            )
        return frames

    try:
        # The created snapshot is an in-progress placeholder; the SDK overwrites
        # its assembled view from `response.completed`.
        yield frame("response.created", {"response": response_object("in_progress", [], None)})

        async for delta in deltas:
            if delta.reasoning is not None and not reasoning_closed:
                if not reasoning_open:
                    for f in open_reasoning():
                        yield f
                reasoning_parts.append(delta.reasoning)
                yield frame(
                    "response.reasoning_summary_text.delta",
                    {
                        "output_index": reasoning_output_index,
                        "item_id": _reasoning_item_id(meta.id),
                        "summary_index": 0,
                        "delta": delta.reasoning,
                    },
                )
            if delta.reasoning_signature is not None:
                reasoning_signature = delta.reasoning_signature

            if delta.text is not None:
                for f in close_reasoning():
                    yield f
                if not message_open:
                    for f in open_message():
                        yield f
                text_parts.append(delta.text)
                yield frame(
                    "response.output_text.delta",
                    {
                        "output_index": message_output_index,
                        "item_id": _message_item_id(meta.id),
                        "content_index": 0,
                        "delta": delta.text,
                    },
                )

            tcd = delta.tool_call_delta
            if tcd is not None:
                for f in close_reasoning():
                    yield f
                state = tool_states.get(tcd.index)
                if state is None:
                    for f in close_message():
                        yield f
                    output_index = next_output_index
                    next_output_index += 1
                    item_id = _function_call_item_id(meta.id, tcd.index)
                    state = _ToolState(
                        item_id=item_id,
                        output_index=output_index,
                        call_id=tcd.id if tcd.id is not None else item_id,
                        name=tcd.name if tcd.name is not None else "",
                        # The signature rides the identity delta (providers
                        # that stream a whole signed call in one frame —
                        # Google — put it there), so it lands on the opening
                        # `output_item.added` item and is replayed on
                        # `output_item.done` + the assembled response.
                        # Normalized on the way INTO the state (canon: TS
                        # `responses/encode.ts:366`) so `''` is absent here
                        # rather than a stored empty signature.
                        signature=normalize_tool_call_signature(tcd.signature),
                    )
                    tool_states[tcd.index] = state
                    yield frame(
                        "response.output_item.added",
                        {
                            "output_index": output_index,
                            "item_id": item_id,
                            "item": {
                                "type": "function_call",
                                "id": item_id,
                                "call_id": state.call_id,
                                "name": state.name,
                                "arguments": "",
                                **tool_call_signature_field(state.signature),
                            },
                        },
                    )
                if tcd.id is not None:
                    state.call_id = tcd.id
                if tcd.name is not None:
                    state.name = tcd.name
                # Absent NEVER clobbers an already-established signature (canon:
                # TS `responses/encode.ts:385-386`). Storing raw here would let
                # an empty-string signature on a later delta erase a real one —
                # silently dropping a Gemini signature and 400-ing the client's
                # next turn, which is the exact failure this feature prevents.
                later_signature = normalize_tool_call_signature(tcd.signature)
                if later_signature is not None:
                    state.signature = later_signature
                if tcd.arguments_chunk is not None:
                    state.args_parts.append(tcd.arguments_chunk)
                    yield frame(
                        "response.function_call_arguments.delta",
                        {
                            "output_index": state.output_index,
                            "item_id": state.item_id,
                            "delta": tcd.arguments_chunk,
                        },
                    )

            if delta.finish_reason is not None:
                finish_reason = delta.finish_reason
            if delta.usage is not None:
                usage = delta.usage
    except Exception as err:  # noqa: BLE001 - terminal failed event mirrors the TS catch-all
        # This terminal frame is CLIENT-FACING (status already committed
        # to 200). Classify; `stream_error` is Responses' vocabulary and stays.
        yield frame(
            "response.failed",
            {
                "response": response_object("failed", [], usage),
                "error": {"code": "stream_error", "message": client_safe_error_message(err)},
            },
        )
        return

    for f in close_reasoning():
        yield f
    for f in close_message():
        yield f
    for f in close_tools():
        yield f

    reasoning = _joined(reasoning_parts)
    assembled = ChatResponse(
        id=meta.id,
        provider="",
        model=meta.model,
        text=_joined(text_parts),
        reasoning=reasoning if reasoning != "" else None,
        reasoning_signature=reasoning_signature,
        tool_calls=[
            ToolCall(
                id=state.call_id,
                name=state.name,
                arguments=state.args,
                signature=state.signature,
            )
            for state in tool_states.values()
        ],
        finish_reason=finish_reason,
        usage=usage if usage is not None else _ZERO_USAGE,
    )
    status, _ = _derive_status(finish_reason)
    yield frame(
        "response.completed",
        {
            "response": response_object(
                status,
                _build_output_items(assembled, meta.id),
                usage if usage is not None else _ZERO_USAGE,
            )
        },
    )
