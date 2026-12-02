"""chat() entrypoint + ChatCallOptions.

Port of `chat.ts`. The TS `chat(router, promptOrRequest, options?)` becomes the
Python keyword-only surface: the first positional **is** the prompt-or-request
(`str | ChatRequest | Mapping`); call-level knobs (`cancel`, `tags`,
`request_id_override`, `sleep`) are keyword-only. `model` is intentionally NOT a
knob — `route.model` is authoritative (to call a different model, build a
different router); a request's `model`, if present, is overlaid by the runner.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from tokedex.core._internal.run_call import run_call
from tokedex.core.errors import ConfigurationError, ConfigurationErrorData
from tokedex.core.ir import FidelityDecision, FidelityPolicy
from tokedex.core.provider import CancelToken
from tokedex.core.router import TokedexRouter
from tokedex.core.types import ChatRequest, ChatResponse, UserMessage

__all__ = ["ChatCallInput", "ChatCallOptions", "SleepFn", "chat"]

# The retry-backoff sleep seam: `(ms, cancel) -> awaitable`. Production callers
# leave it unset (the runner uses the cancel-token-racing default).
SleepFn = Callable[[float, CancelToken], Awaitable[None]]

# Input shape for chat(): a bare prompt string, a full `ChatRequest`, or a plain
# mapping (camelCase or snake_case keys, validated through the canonical model).
# `model` is overlaid by the runner regardless of what's supplied.
ChatCallInput = str | ChatRequest | Mapping[str, Any]


@dataclass(frozen=True)
class ChatCallOptions:
    """Per-call options for `chat()` (the TS `ChatCallOptions`).

    * `cancel` — the `CancelToken` (TS `signal`) forwarded to the provider call
      and the retry-backoff sleep.
    * `tags` — per-call tags surfaced on lifecycle events for observability.
    * `request_id_override` — pin the request id (tests / deterministic logging).
    * `sleep` — replace the retry-backoff sleep (test seam).
    """

    cancel: CancelToken | None = None
    tags: Sequence[str] | None = None
    request_id_override: str | None = None
    sleep: SleepFn | None = None
    fidelity: FidelityPolicy | None = None
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None
    prompt_cache_scope: str | None = None


async def chat(
    router: TokedexRouter,
    prompt_or_request: ChatCallInput,
    /,
    *,
    cancel: CancelToken | None = None,
    tags: Sequence[str] | None = None,
    request_id_override: str | None = None,
    sleep: SleepFn | None = None,
    fidelity: FidelityPolicy | None = None,
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None,
    prompt_cache_scope: str | None = None,
) -> ChatResponse:
    """Run a single chat call. The first positional is the prompt-or-request;
    every other knob is keyword-only (which kills the TS `normalize*Args` error
    surface by construction)."""
    request = _normalize_request(router, prompt_or_request)
    opts = ChatCallOptions(
        cancel=cancel,
        tags=tags,
        request_id_override=request_id_override,
        sleep=sleep,
        fidelity=fidelity,
        admit_fidelity=admit_fidelity,
        prompt_cache_scope=prompt_cache_scope,
    )
    return await run_call(router, request, opts)


def _normalize_request(router: TokedexRouter, prompt_or_request: ChatCallInput) -> ChatRequest:
    """Build the canonical `ChatRequest`. A bare string becomes a single user
    message; a `ChatRequest`/mapping passes through with `route.model` overlaid
    (the runner re-overlays per iteration anyway — see `run_call`)."""
    if len(router.routes) == 0:
        raise ConfigurationError(
            ConfigurationErrorData(subkind="InvalidConfig", message="chat: router has no routes")
        )
    model = router.routes[0].model
    if isinstance(prompt_or_request, str):
        return ChatRequest(model=model, messages=[UserMessage(content=prompt_or_request)])
    if isinstance(prompt_or_request, ChatRequest):
        return prompt_or_request.model_copy(update={"model": model})
    return ChatRequest.model_validate({**prompt_or_request, "model": model})
