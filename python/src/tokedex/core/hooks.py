"""Hooks dataclass + per-stage callable types + HookCtx + OnErrorDecision.

Direct structural port of `internal/hooks.ts` plus the `applyChunkHooks` /
`consumeHookResult` pair from `internal/run-stream-call.ts`.

Python has first-class callables, so the TS `Hooks` interface (one optional
ordered array per stage) maps 1:1 onto a frozen `Hooks` dataclass of ordered
`Sequence`s. Each hook may be sync OR async (the runner `await`s only when the
return is awaitable — `inspect.isawaitable`), mirroring TS `MaybeAsync<T>`.

* Transforming stages (`on_pre_submit`, `on_completion`) fold the value through
  every hook — `run_hook_chain`.
* Short-circuiting stages (`on_cache_lookup`, `on_route_select`, `on_error`)
  stop at the first non-`None` return — `first_non_none`.
* `on_chunk` carries the FOUR return shapes faithfully (the ChunkOutcome lesson
  from the Rust port): a `ChatDelta` (1→1 replace), a `Sequence[ChatDelta]`
  (1→N; empty ⇒ drop), `None` (1→0 drop), and the `ChunkPatch` wrapper where an
  ABSENT `delta` PASSES THE ORIGINAL THROUGH (a state-only patch is NOT a drop).
  `consume_hook_result` mirrors TS `consumeHookResult` exactly.
"""

from __future__ import annotations

import inspect
from collections.abc import (
    AsyncIterable,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal, TypeAlias, TypeVar, cast

from tokedex.core.errors import RouterErrorData
from tokedex.core.provider import CancelToken, Provider
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse

if TYPE_CHECKING:
    from tokedex.core.router import Route

__all__ = [
    "CacheLookupHook",
    "ChunkHook",
    "ChunkHookResult",
    "ChunkPatch",
    "CompletionHook",
    "ErrorHook",
    "HookCtx",
    "Hooks",
    "MaybeAsync",
    "OnErrorDecision",
    "PreSubmitHook",
    "RespondDecision",
    "RetryAttemptEvent",
    "RetryAttemptHook",
    "RetryDecision",
    "RouteSelectHook",
    "StreamEndHook",
    "StreamStartHook",
    "StreamState",
    "StreamStatePatch",
    "StreamTransformHook",
    "apply_chunk_hooks",
    "consume_hook_result",
    "first_non_none",
    "run_hook_chain",
]

_T = TypeVar("_T")
_H = TypeVar("_H")
_R = TypeVar("_R")
_X = TypeVar("_X")


async def _resolve_maybe_async(value: _X | Awaitable[_X]) -> _X:
    """Resolve a sync-or-async hook return. `inspect.isawaitable` loses the
    inner type, so the two arms cast back to `_X` (the value is logically `_X`
    once resolved). This is the one place the MaybeAsync seam is collapsed."""
    if inspect.isawaitable(value):
        return cast("_X", await value)
    return cast("_X", value)


# The TS `MaybeAsync<T> = T | Promise<T>` — a hook may be sync or async; the
# runner awaits only when the return is awaitable.
MaybeAsync: TypeAlias = _T | Awaitable[_T]


# ── per-call hook context (mirrors TS HookCtx; `cancel` is the TS `signal`) ──
@dataclass(frozen=True)
class HookCtx:
    """Context passed to every hook: the provider and route being tried, the attempt number, the
    request id, the cancel token, and the route and call tags.

    `attempt` is zero-based and counts retries so far across the whole chat call; it is not reset
    when the call fails over to another route, and it is always 0 for streams. `route_tags` are the
    route's own tags and `tags` are the tags given on the call. In `on_route_select`, `route` is
    the strategy's route, before any override.
    """

    provider: Provider
    cancel: CancelToken
    attempt: int
    route: Route
    request_id: str
    route_tags: Sequence[str] | None = None
    tags: Sequence[str] | None = None


# ── onError decision union ({respond} | {retry} | None at the call site) ────
@dataclass(frozen=True)
class RespondDecision:
    """Short-circuit the error: respond with this response (no retry)."""

    response: ChatResponse
    action: Literal["respond"] = "respond"


@dataclass(frozen=True)
class RetryDecision:
    """Retry the attempt, optionally with a modified request (`None` ⇒ reuse)."""

    request: ChatRequest | None = None
    action: Literal["retry"] = "retry"


OnErrorDecision = RespondDecision | RetryDecision


# ── stream hook state lanes ─────────────────────────────────────────────────
StreamState = Mapping[str, Any]
StreamStatePatch = Mapping[str, Any]


@dataclass(frozen=True)
class ChunkPatch:
    """The `{delta?, state?}` on_chunk wrapper. An ABSENT `delta` (the default
    `None`) passes the original delta through unchanged — a state-only patch is
    NOT a drop. To drop a delta, an on_chunk hook returns `None` directly (or an
    empty list), never this wrapper."""

    delta: ChatDelta | Sequence[ChatDelta] | None = None
    state: StreamStatePatch | None = None


ChunkHookResult = ChatDelta | Sequence[ChatDelta] | ChunkPatch | None


# ── retry-attempt event (the on_retry_attempt payload) ──────────────────────
@dataclass(frozen=True)
class RetryAttemptEvent:
    """Payload of the retry-attempt hook: the failed attempt's route and error, the number of the
    attempt about to run (the first retry is 1), and the backoff in milliseconds before it.

    The hook fires only for retries the router decides itself, not for an `on_error` retry
    decision.
    """

    request_id: str
    route: Route
    attempt: int
    error: RouterErrorData
    backoff_ms: float


# ── hook signature aliases (sync OR async — `X | Awaitable[X]`) ──────────────
PreSubmitHook = Callable[[ChatRequest, HookCtx], "ChatRequest | Awaitable[ChatRequest]"]
CompletionHook = Callable[[ChatResponse, HookCtx], "ChatResponse | Awaitable[ChatResponse]"]
ErrorHook = Callable[
    [RouterErrorData, ChatRequest, HookCtx],
    "OnErrorDecision | None | Awaitable[OnErrorDecision | None]",
]
CacheLookupHook = Callable[
    [ChatRequest, HookCtx], "ChatResponse | None | Awaitable[ChatResponse | None]"
]
RouteSelectHook = Callable[
    [Sequence["Route"], ChatRequest, HookCtx], "Route | None | Awaitable[Route | None]"
]
StreamStartHook = Callable[
    [ChatRequest, HookCtx], "StreamStatePatch | None | Awaitable[StreamStatePatch | None]"
]
StreamTransformHook = Callable[
    [AsyncIterable[ChatDelta], StreamState, HookCtx], AsyncIterable[ChatDelta]
]
ChunkHook = Callable[
    [ChatDelta, StreamState, HookCtx], "ChunkHookResult | Awaitable[ChunkHookResult]"
]
StreamEndHook = Callable[[StreamState, HookCtx], "None | Awaitable[None]"]
RetryAttemptHook = Callable[[RetryAttemptEvent, HookCtx], None]


# ── the Hooks bag — one ordered list per stage, all defaulting to empty ─────
@dataclass(frozen=True)
class Hooks:
    """Per-stage ordered lists of callables — the direct structural port of the
    TS `Hooks` interface. Every stage defaults to an empty tuple, so a `Hooks()`
    is already "fully defaulted" (the TS `Required<Hooks>` shape `createRouter`
    materializes)."""

    on_pre_submit: Sequence[PreSubmitHook] = ()
    on_completion: Sequence[CompletionHook] = ()
    on_error: Sequence[ErrorHook] = ()
    on_cache_lookup: Sequence[CacheLookupHook] = ()
    on_route_select: Sequence[RouteSelectHook] = ()
    on_stream_start: Sequence[StreamStartHook] = ()
    on_stream_transform: Sequence[StreamTransformHook] = ()
    on_chunk: Sequence[ChunkHook] = ()
    on_stream_end: Sequence[StreamEndHook] = ()
    on_retry_attempt: Sequence[RetryAttemptHook] = ()


# ── fold + short-circuit drivers ────────────────────────────────────────────
async def run_hook_chain(
    hooks: Sequence[Callable[[_T, HookCtx], _T | Awaitable[_T]]],
    initial: _T,
    ctx: HookCtx,
) -> _T:
    """Thread `initial` through each hook in order; the output of one feeds the
    next (port of `runHookChain`). Returns `initial` unchanged for an empty
    list. Sync or async hooks both work — the result is awaited only when
    awaitable."""
    acc = initial
    for hook in hooks:
        acc = await _resolve_maybe_async(hook(acc, ctx))
    return acc


async def first_non_none(
    hooks: Sequence[_H],
    call: Callable[[_H], _R | None | Awaitable[_R | None]],
) -> _R | None:
    """Invoke each hook (via `call`) in order, returning the first non-`None`
    result and SHORT-CIRCUITING — later hooks are never called. Returns `None`
    if every hook yields `None` (or the list is empty). The shared driver for
    `on_cache_lookup`, `on_route_select`, and `on_error`."""
    for hook in hooks:
        value = await _resolve_maybe_async(call(hook))
        if value is not None:
            return value
    return None


# ── on_chunk pipeline (port of applyChunkHooks / consumeHookResult) ─────────
def consume_hook_result(
    result: ChatDelta | Sequence[ChatDelta] | ChunkPatch,
    original_delta: ChatDelta,
    current_state: StreamState,
) -> tuple[list[ChatDelta], StreamState]:
    """Discriminate the non-drop on_chunk return shapes into `(deltas, state)`.

    Byte-faithful port of TS `consumeHookResult`. The `None` drop is handled by
    the caller (`apply_chunk_hooks`), so this only sees the three producing
    shapes:

    * `ChunkPatch` wrapper — emit `delta` if present (single or list), else pass
      the ORIGINAL through; merge `state` over the current state if present.
    * `Sequence[ChatDelta]` — emit as-is (empty ⇒ no deltas), state unchanged.
    * plain `ChatDelta` — 1→1 replace, state unchanged.
    """
    if isinstance(result, ChunkPatch):
        if result.delta is not None:
            out = list(result.delta) if isinstance(result.delta, Sequence) else [result.delta]
        else:
            # State-only patch — pass the original delta through unchanged.
            out = [original_delta]
        next_state: StreamState = (
            {**current_state, **result.state} if result.state is not None else current_state
        )
        return out, next_state
    if isinstance(result, Sequence):
        return list(result), current_state
    # Plain ChatDelta — 1→1 replace.
    return [result], current_state


async def apply_chunk_hooks(
    initial: ChatDelta,
    initial_state: StreamState,
    ctx: HookCtx,
    hooks: Sequence[ChunkHook],
) -> tuple[list[ChatDelta], StreamState]:
    """Run a single delta through the on_chunk chain (port of
    `applyChunkHooks`). Each hook can expand (1→N), replace (1→1), drop (1→0, by
    returning `None`), and/or patch the carried state. State threads forward
    across hooks; a later hook sees the accumulated state."""
    deltas: list[ChatDelta] = [initial]
    state = initial_state
    for hook in hooks:
        nxt: list[ChatDelta] = []
        for delta in deltas:
            value = await _resolve_maybe_async(hook(delta, state, ctx))
            if value is None:
                continue  # 1→0 drop
            consumed, state = consume_hook_result(value, delta, state)
            nxt.extend(consumed)
        deltas = nxt
    return deltas, state
