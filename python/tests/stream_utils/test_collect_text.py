"""``collect_text()``: drain a ChatDelta stream into its concatenated text.

Includes cleanup coverage for closable streams and a generic iterator without
optional ``aclose()`` support.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterator, Sequence
from typing import cast

import pytest

from tokedex.core import ChatDelta, ToolCallDelta, Usage
from tokedex.stream_utils import collect_text


async def _agen(deltas: Sequence[ChatDelta]) -> AsyncGenerator[ChatDelta, None]:
    for d in deltas:
        yield d


class _TrackedStream:
    """Async iterator that records ``aclose()`` and can fail after its deltas."""

    def __init__(self, deltas: Sequence[ChatDelta], error: Exception | None = None) -> None:
        self._it = iter(deltas)
        self._error = error
        self.closed = False

    def __aiter__(self) -> _TrackedStream:
        return self

    async def __anext__(self) -> ChatDelta:
        try:
            return next(self._it)
        except StopIteration:
            if self._error is not None:
                raise self._error from None
            raise StopAsyncIteration from None

    async def aclose(self) -> None:
        self.closed = True


class _PlainIterator:
    """A valid async iterator that does not offer optional close semantics."""

    def __init__(self, deltas: Sequence[ChatDelta]) -> None:
        self._it = iter(deltas)

    def __aiter__(self) -> _PlainIterator:
        return self

    async def __anext__(self) -> ChatDelta:
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration from None


def _as_stream(s: _TrackedStream) -> AsyncIterator[ChatDelta]:
    return cast("AsyncIterator[ChatDelta]", s)


async def test_ignores_non_text_deltas() -> None:
    text = await collect_text(
        _agen(
            [
                ChatDelta(reasoning="thinking…"),
                ChatDelta(text="a"),
                ChatDelta(
                    tool_call_delta=ToolCallDelta(
                        index=0, id="call_x", name="noop", arguments_chunk="{}"
                    )
                ),
                ChatDelta(text="b"),
                ChatDelta(finish_reason="stop"),
                ChatDelta(usage=Usage(input_tokens=1, output_tokens=2, total_tokens=3)),
            ]
        )
    )
    assert text == "ab"


async def test_closes_source_on_full_drain() -> None:
    src = _TrackedStream([ChatDelta(text="a"), ChatDelta(text="b")])
    result = await collect_text(_as_stream(src))
    assert result == "ab"
    assert src.closed is True


async def test_closes_source_when_drain_errors() -> None:
    boom = RuntimeError("kaboom")
    src = _TrackedStream([ChatDelta(text="x")], error=boom)
    with pytest.raises(RuntimeError, match="kaboom"):
        await collect_text(_as_stream(src))
    assert src.closed is True


async def test_accepts_async_iterator_without_aclose() -> None:
    source = cast("AsyncIterator[ChatDelta]", _PlainIterator([ChatDelta(text="ok")]))
    assert await collect_text(source) == "ok"
