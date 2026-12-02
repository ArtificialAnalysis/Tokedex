"""Vendor-agnostic codec + orchestration TYPES (no behaviour).

Port of `codec.ts`. These name the seam between a wire DIALECT (a protocol's
wire⇄IR transformation) and the gateway policy that drives a `decode → resolve →
run → encode` round-trip. They are keyed by NOTHING dialect- or
provider-specific, so core stays the low-level engine: `tokedex.codecs`
implements `Codec`, and the gateway-side composer consumes these types. Core
gains NO executable orchestration from this module — it is purely structural.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterable, Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Generic, Protocol, TypeVar

from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse

if TYPE_CHECKING:
    from tokedex.core.router import TokedexRouter

__all__ = [
    "Codec",
    "Decoded",
    "EncodeMeta",
    "ResolvePlan",
    "RunPlan",
]

_Extra = TypeVar("_Extra")
# Output-only in the Codec protocol (the `encode_response` return) → covariant.
_Wire = TypeVar("_Wire", covariant=True)


@dataclass(frozen=True)
class EncodeMeta:
    """Gateway-minted response identity/timestamps the codec stamps onto wire
    output. `model` is the PUBLIC alias (dialect symmetry — never the upstream
    id)."""

    id: str
    model: str
    created: int  # unix seconds
    include_reasoning_signature: bool | None = None
    include_reasoning_summary: bool | None = None


@dataclass(frozen=True)
class Decoded(Generic[_Extra]):
    """The lossless decode envelope. `request` is the core-format IR; the other
    fields are pass-through lanes the policy layer interprets. `extra` carries
    the per-dialect side-band, typed by each codec — so core never names a
    dialect-specific field."""

    request: ChatRequest
    raw_request: Any  # `source` lane (verbatim inbound)
    extra: _Extra
    # provider_params lane — COLLECTED, not merged.
    provider_params: dict[str, Any] | None = field(default=None)


@dataclass(frozen=True)
class RunPlan:
    """The execution target produced by policy: provider chosen, IR finalized,
    ids minted."""

    router: TokedexRouter
    request: ChatRequest
    meta: EncodeMeta
    prompt_cache_scope: str | None = None


class Codec(Protocol, Generic[_Extra, _Wire]):
    """A protocol's SERVER-direction wire⇄IR transformation — the codec surface
    the gateway composer consumes. Keyed by PROTOCOL, never provider;
    route-blind. (Client directions — encode_request / decode_response /
    chunk_extractor — stay free functions in `tokedex.codecs`.)"""

    def decode_request(self, raw: Any) -> Decoded[_Extra]:
        """Decode a raw inbound wire request body into the core request and its side-band fields."""
        ...

    def encode_response(self, response: ChatResponse, meta: EncodeMeta) -> _Wire:
        """Encode a completed `ChatResponse` as this protocol's wire response, stamped with the
        identity in `meta`.
        """
        ...

    def encode_stream(
        self, deltas: AsyncIterable[ChatDelta], meta: EncodeMeta
    ) -> AsyncGenerator[str]:
        """Encode a stream of `ChatDelta` values as this protocol's wire stream, yielding serialized
        frames.
        """
        ...


# THE policy hook. Runs AFTER decode, BEFORE run. Raising here (admit→4xx,
# provider_param conflict→400, unresolved previous_response_id→404) guarantees
# NO upstream call. Returns (or awaits to) the plan to execute.
ResolvePlan = Callable[[Decoded[_Extra]], "RunPlan | Awaitable[RunPlan]"]
