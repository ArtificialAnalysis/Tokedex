"""``stream_text()`` — string-yielding wrapper over core's ``stream()``.

Port of ``stream-text.ts``. Filters the ``ChatDelta`` stream down to its text
payloads and yields them directly, so the common "stream text to stdout / a
textarea" loop drops to one ``async for`` with no per-delta property check::

    async for chunk in stream_text(router, "Hello"):
        print(chunk, end="")

Non-text deltas (``tool_call_delta``, ``reasoning``, ``finish_reason``,
``usage``) are silently dropped — use ``tokedex.core.stream`` directly when you
need them. A terminal error raised by the underlying stream propagates to the
consumer (any text yielded before it surfaces first).

The underlying ``core.stream`` is wrapped in ``contextlib.aclosing`` so that when
the consumer stops early (``async with aclosing(stream_text(...))`` + ``break``,
or ``aclose()``) the core stream runner's cleanup (the ``on_stream_end`` trio)
runs deterministically inline.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterator, Sequence
from contextlib import aclosing
from typing import cast

from tokedex.core.provider import CancelToken
from tokedex.core.router import TokedexRouter
from tokedex.core.stream import StreamCallInput, stream
from tokedex.core.types import ChatDelta

__all__ = ["stream_text"]


async def stream_text(
    router: TokedexRouter,
    prompt_or_input: StreamCallInput,
    /,
    *,
    cancel: CancelToken | None = None,
    tags: Sequence[str] | None = None,
    request_id_override: str | None = None,
) -> AsyncIterator[str]:
    """Stream a chat call as plain text fragments — the text-only projection of
    :func:`tokedex.core.stream`. Mirrors its call surface (a prompt string or a
    full ``ChatRequest``; ``model`` is overlaid from the first route)."""
    delta_stream = stream(
        router,
        prompt_or_input,
        cancel=cancel,
        tags=tags,
        request_id_override=request_id_override,
    )
    # `core.stream` is typed `AsyncIterator` (a sync wrapper over the runner's
    # async generator); `aclosing` needs the `aclose()`-bearing `AsyncGenerator`
    # view. The cast is safe — the runtime object IS the runner's async generator.
    async with aclosing(cast("AsyncGenerator[ChatDelta, None]", delta_stream)) as deltas:
        async for delta in deltas:
            if delta.text is not None:
                yield delta.text
