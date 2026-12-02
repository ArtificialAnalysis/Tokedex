"""Drain a ``ChatDelta`` stream into its concatenated text.

If the source exposes ``aclose()``, it is closed deterministically on completion,
error, or cancellation. Plain async iterators remain valid inputs.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Protocol, runtime_checkable

from tokedex.core.types import ChatDelta

__all__ = ["collect_text"]


@runtime_checkable
class _AsyncClosable(Protocol):
    async def aclose(self) -> None: ...


async def collect_text(delta_stream: AsyncIterator[ChatDelta]) -> str:
    """Concatenate the text payloads of ``delta_stream`` into a single string.

    A terminal error raised by the source stream propagates to the caller (the
    text accumulated before it is discarded — there is no partial return)."""
    try:
        parts = [text async for delta in delta_stream if (text := delta.text) is not None]
    finally:
        if isinstance(delta_stream, _AsyncClosable):
            await delta_stream.aclose()
    return "".join(parts)
