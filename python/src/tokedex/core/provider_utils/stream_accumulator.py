"""Per-delta stream accumulator -> ChatResponse snapshot.

Direct port of ``provider-utils/stream-accumulator.ts``. The runner folds each
``ChatDelta`` the *consumer* sees (POST-``on_chunk``) into the accumulator so the
snapshot reflects what was visible, not the raw upstream. On natural close it
calls :meth:`StreamAccumulator.snapshot` and :func:`snapshot_to_chat_response`
to synthesise a ``ChatResponse`` for the ``on_completion`` hook + ``on_response``
sink event (with real usage / finish-reason rather than zeros).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from tokedex.core.ir import FidelityDecision
from tokedex.core.provider_utils.chunk_extractor import (
    AccumulatingToolCall,
    materialize_tool_call,
    new_accumulating_tool_call,
)
from tokedex.core.types import (
    AssistantMessage,
    ChatDelta,
    ChatResponse,
    FinishReason,
    ToolCall,
    Usage,
)


@dataclass(frozen=True)
class AccumulatedState:
    """Immutable snapshot of what the accumulator has folded so far."""

    text: str
    reasoning: str | None
    reasoning_signature: str | None
    tool_calls: list[ToolCall]
    finish_reason: FinishReason | None
    usage: Usage | None
    provider_metadata: dict[str, dict[str, Any]] | None
    #: The completed assistant turn. Only a provider/canonical projector may set it.
    assistant: AssistantMessage | None = None
    fidelity: FidelityDecision | None = None
    refusal: str | None = None


class StreamAccumulator:
    """Per-delta state machine folding ``ChatDelta`` values into a snapshot.

    State lives on the instance so the caller can inspect it at any point (e.g.
    for partial-state inclusion in an ``on_error`` event when a stream errors
    mid-flight).
    """

    def __init__(self) -> None:
        self._text: str = ""
        self._reasoning: str = ""
        self._reasoning_signature: str | None = None
        self._finish_reason: FinishReason | None = None
        self._usage: Usage | None = None
        self._provider_metadata: dict[str, dict[str, Any]] | None = None
        self._tool_call_accs: dict[int, AccumulatingToolCall] = {}
        self._assistant: AssistantMessage | None = None
        self._fidelity: FidelityDecision | None = None
        self._refusal = ""

    def accumulate(self, delta: ChatDelta) -> None:
        """Fold one delta into the accumulating state."""
        if delta.refusal is not None:
            self._refusal += delta.refusal
        if delta.fidelity is not None:
            self._fidelity = delta.fidelity
        if delta.text is not None:
            self._text += delta.text
        if delta.reasoning is not None:
            self._reasoning += delta.reasoning
        if delta.reasoning_signature is not None:
            self._reasoning_signature = delta.reasoning_signature
        if delta.finish_reason is not None:
            self._finish_reason = delta.finish_reason
        if delta.usage is not None:
            self._usage = delta.usage
        if delta.assistant is not None:
            self._assistant = delta.assistant
        if delta.provider_metadata is not None:
            # Shallow per-namespace merge, last-write-wins per inner key (the same
            # pattern as `usage`: values are complete, so inner arrays/objects
            # replace whole rather than deep-patch). Distinct namespaces accumulate.
            if self._provider_metadata is None:
                self._provider_metadata = {}
            for ns, bag in delta.provider_metadata.items():
                existing = self._provider_metadata.get(ns, {})
                self._provider_metadata[ns] = {**existing, **bag}
        if delta.tool_call_delta is not None:
            td = delta.tool_call_delta
            acc = self._tool_call_accs.get(td.index)
            if acc is None:
                acc = new_accumulating_tool_call()
                self._tool_call_accs[td.index] = acc
            if td.id is not None:
                acc.id = td.id
            if td.name is not None:
                acc.name = td.name
            if td.arguments_chunk is not None:
                acc.arguments_buffer += td.arguments_chunk
            if td.signature is not None:
                acc.signature = td.signature

    def snapshot(self) -> AccumulatedState:
        """Snapshot of what has been accumulated so far."""
        tool_calls: list[ToolCall] = []
        # Stable order: walk numeric indices ascending.
        for idx in sorted(self._tool_call_accs):
            materialized = materialize_tool_call(self._tool_call_accs[idx])
            if materialized is not None:
                tool_calls.append(materialized)
        return AccumulatedState(
            text=self._text,
            # An empty reasoning part can still carry opaque provider replay state.
            reasoning=(
                None
                if self._reasoning == "" and self._reasoning_signature is None
                else self._reasoning
            ),
            reasoning_signature=self._reasoning_signature,
            tool_calls=tool_calls,
            finish_reason=self._finish_reason,
            usage=self._usage,
            provider_metadata=self._provider_metadata,
            assistant=self._assistant,
            fidelity=self._fidelity,
            refusal=self._refusal or None,
        )


def new_stream_accumulator() -> StreamAccumulator:
    """Construct a fresh accumulator (the ``newStreamAccumulator`` analog)."""
    return StreamAccumulator()


def snapshot_to_chat_response(
    snapshot: AccumulatedState,
    *,
    id: str,
    provider: str,
    model: str,
) -> ChatResponse:
    """Synthesise a ``ChatResponse`` from an accumulated stream snapshot.

    Used by the runner to feed ``on_completion`` hooks + emit the ``on_response``
    sink event with real usage / finish-reason. The synthesised response carries
    NO ``raw`` (the stream-raw deferral): the metadata lane flows as structured
    deltas, so it is not blocked by the raw deferral. Absent optionals stay
    ``None`` (the conditional-spread analog — ``model_dump(exclude_none=True)``
    omits them on the wire).
    """
    value: dict[str, Any] = {
        "id": id,
        "provider": provider,
        "model": model,
        "text": snapshot.text,
        "toolCalls": list(snapshot.tool_calls),
        "finishReason": snapshot.finish_reason or "stop",
        "usage": snapshot.usage or Usage(input_tokens=0, output_tokens=0, total_tokens=0),
        "assistant": snapshot.assistant if snapshot.finish_reason is not None else None,
    }
    for name, member in (
        ("reasoning", snapshot.reasoning),
        ("reasoningSignature", snapshot.reasoning_signature),
        ("providerMetadata", snapshot.provider_metadata),
        ("fidelity", snapshot.fidelity),
        ("refusal", snapshot.refusal),
    ):
        if member is not None:
            value[name] = member
    return ChatResponse.model_validate(value)
