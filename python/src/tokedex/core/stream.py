"""stream() entrypoint (async generator) + StreamCallOptions.

Port of `stream.ts`. Mirrors `chat()`: a prompt-string shortcut (the string
branch also sets `stream=True`), or a `ChatRequest`/mapping passthrough with
`route.model` overlaid. Returns an `AsyncIterator[ChatDelta]` — consume with
`async for`.

Unlike `chat()` there is no `sleep` knob — streams have no retry backoff (any
pre-yield error advances to the next route; post-yield errors propagate to the
consumer immediately).

`stream()` is a thin SYNC wrapper returning the runner's async generator (so
`stream(...)` can be passed straight to `async for` / `aclosing` without an
extra `await`), exactly as the TS `stream()` returns the iterable.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from tokedex.core._internal.run_stream_call import run_stream_call
from tokedex.core.errors import ConfigurationError, ConfigurationErrorData
from tokedex.core.ir import FidelityDecision, FidelityPolicy
from tokedex.core.provider import CancelToken
from tokedex.core.router import TokedexRouter
from tokedex.core.types import ChatDelta, ChatRequest, UserMessage

__all__ = ["StreamCallInput", "StreamCallOptions", "stream"]

# `model` is overlaid by the runner regardless of what's supplied (see chat.py).
StreamCallInput = str | ChatRequest | Mapping[str, Any]


@dataclass(frozen=True)
class StreamCallOptions:
    """Per-call options for `stream()`. No `sleep` — streams have no retry
    backoff. See `chat.ChatCallOptions` for the field semantics."""

    cancel: CancelToken | None = None
    tags: Sequence[str] | None = None
    request_id_override: str | None = None
    fidelity: FidelityPolicy | None = None
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None
    prompt_cache_scope: str | None = None


def stream(
    router: TokedexRouter,
    prompt_or_request: StreamCallInput,
    /,
    *,
    cancel: CancelToken | None = None,
    tags: Sequence[str] | None = None,
    request_id_override: str | None = None,
    fidelity: FidelityPolicy | None = None,
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None,
    prompt_cache_scope: str | None = None,
) -> AsyncIterator[ChatDelta]:
    """Open a streaming chat call, returning the delta async iterator."""
    request = _normalize_request(router, prompt_or_request)
    opts = StreamCallOptions(
        cancel=cancel,
        tags=tags,
        request_id_override=request_id_override,
        fidelity=fidelity,
        admit_fidelity=admit_fidelity,
        prompt_cache_scope=prompt_cache_scope,
    )
    return run_stream_call(router, request, opts)


def _normalize_request(router: TokedexRouter, prompt_or_request: StreamCallInput) -> ChatRequest:
    if len(router.routes) == 0:
        raise ConfigurationError(
            ConfigurationErrorData(subkind="InvalidConfig", message="stream: router has no routes")
        )
    model = router.routes[0].model
    if isinstance(prompt_or_request, str):
        return ChatRequest(
            model=model, messages=[UserMessage(content=prompt_or_request)], stream=True
        )
    if isinstance(prompt_or_request, ChatRequest):
        return prompt_or_request.model_copy(update={"model": model})
    return ChatRequest.model_validate({**prompt_or_request, "model": model})
