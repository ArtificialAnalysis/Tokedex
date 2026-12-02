"""Apply client ownership and public exception custody to typed resource methods."""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine
from functools import wraps
from typing import Any, Concatenate, ParamSpec, TypeVar

from tokedex.core._internal.streams import closing_stream
from tokedex.core.provider import FidelityAdmissionVeto
from tokedex.sdk._streams import AsyncOwner, AsyncStream

P = ParamSpec("P")
T = TypeVar("T")


R = TypeVar("R", bound="Resource")


class Resource:
    """Attach public operations to the client's shared lifecycle owner."""

    def __init__(self, owner: AsyncOwner | None = None) -> None:
        self._owner = owner if owner is not None else AsyncOwner()

    @staticmethod
    def owned_call(
        operation: Callable[Concatenate[R, P], Awaitable[T]],
    ) -> Callable[Concatenate[R, P], Coroutine[Any, Any, T]]:
        """Keep the complete resource operation within its client's lifetime."""

        @wraps(operation)
        async def call(resource: R, /, *args: P.args, **kwargs: P.kwargs) -> T:
            try:
                return await resource._owner.run(lambda: operation(resource, *args, **kwargs))
            except FidelityAdmissionVeto as error:
                raise error.vetoed

        return call

    def _open_stream(self, iterator: AsyncIterator[T]) -> AsyncStream[T]:
        """Register a lazy source with public error custody and deterministic cleanup."""
        return self._owner.stream(public_events(iterator))


async def public_events(iterator: AsyncIterator[T]) -> AsyncIterator[T]:
    """Close the source on every exit and expose admission callback exceptions."""
    try:
        async with closing_stream(iterator) as active_stream:
            async for event in active_stream:
                yield event
    except FidelityAdmissionVeto as error:
        raise error.vetoed
