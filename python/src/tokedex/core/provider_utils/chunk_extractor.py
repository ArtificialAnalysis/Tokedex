"""ChunkExtractor protocol + tool-call accumulation helpers.

Direct port of ``provider-utils/chunk-extractor.ts``. The ``ChunkExtractor``
protocol is the per-provider streaming-shape normaliser (each provider package
implements one); the ``AccumulatingToolCall`` helper + ``materialize_tool_call``
cover the universal tool-call-fragment accumulator shared by the provider
extractors *and* the core ``StreamAccumulator`` (which imports them from here,
exactly as the TS ``stream-accumulator.ts`` imports them from
``chunk-extractor.ts``).
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Protocol, TypeVar

from tokedex.core.types import ChatDelta, ToolCall

# `TRaw` appears only in input position (the raw provider chunk) → contravariant.
# `TState` appears in both return (new_state) and input (extract/finalize) → invariant.
TRaw = TypeVar("TRaw", contravariant=True)
TState = TypeVar("TState")


class ChunkExtractor(Protocol[TRaw, TState]):
    """Per-provider streaming-shape normaliser. Stateful within one stream.

    The runner feeds ``extract()`` each raw provider chunk and yields whatever it
    returns; ``finalize()`` drains any buffered-but-unemitted state once the
    provider stream closes naturally.
    """

    def new_state(self) -> TState:
        """Fresh state for a new stream. Called once per stream open."""
        ...

    def extract(self, raw_chunk: TRaw, state: TState) -> Sequence[ChatDelta]:
        """Convert one provider-native chunk into 0..N canonical ``ChatDelta``s.

        Implementations may update ``state`` in place. Returning an empty
        sequence is legal (ping / keepalive / role-only chunks).
        """
        ...

    def finalize(self, state: TState) -> Sequence[ChatDelta]:
        """Drain buffered state after the provider stream closes naturally.

        Returning an empty sequence is the common case.
        """
        ...


@dataclass(slots=True)
class AccumulatingToolCall:
    """A tool call being assembled across fragmented streaming chunks.

    Mutable on purpose: provider extractors and the stream accumulator patch
    ``id`` / ``name`` / ``arguments_buffer`` in place as fragments arrive.
    """

    id: str | None = None
    name: str | None = None
    arguments_buffer: str = ""
    # Opaque tool-call signature (see ``ToolCall.signature``); providers that
    # stream a complete call in one frame (Google) set it on the identity delta.
    signature: str | None = None


def new_accumulating_tool_call() -> AccumulatingToolCall:
    """Fresh, empty tool-call accumulator."""
    return AccumulatingToolCall()


def materialize_tool_call(acc: AccumulatingToolCall) -> ToolCall | None:
    """Materialise an accumulating tool-call into a canonical ``ToolCall``.

    Returns ``None`` for an incomplete fragment (one that never received both an
    ``id`` and a ``name``). Tries to ``json.loads`` the arguments buffer; falls
    back to the raw string if it is not valid JSON (the empty buffer becomes an
    empty object, mirroring the TS ``JSON.parse`` fallback).
    """
    if acc.id is None or acc.name is None:
        return None
    parsed: object
    try:
        parsed = {} if acc.arguments_buffer == "" else json.loads(acc.arguments_buffer)
    except (json.JSONDecodeError, ValueError):
        parsed = acc.arguments_buffer
    return ToolCall(id=acc.id, name=acc.name, arguments=parsed, signature=acc.signature)
