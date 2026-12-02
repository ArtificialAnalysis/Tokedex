"""Shared async operation ownership, cancellation and pull-driven SDK streams."""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Generic, TypeVar, cast

T = TypeVar("T", covariant=True)
U = TypeVar("U")
_ACTIVE_OWNERS: contextvars.ContextVar[frozenset[OwnershipScope]] = contextvars.ContextVar(
    "tokedex_active_owners", default=frozenset()
)


@dataclass(eq=False)
class OwnershipScope:
    """Track ownership while an operation or its hosting thread runtime remains active."""

    owners: tuple[object, ...]
    active: bool = True

    def context(self) -> contextvars.Context:
        """Propagate this scope through tasks and worker-thread callbacks."""
        context = contextvars.copy_context()
        context.run(_ACTIVE_OWNERS.set, _ACTIVE_OWNERS.get() | {self})
        return context


def in_owner_context(owner: object) -> bool:
    """Whether the current callback belongs to an active scope of this owner."""
    return any(scope.active and owner in scope.owners for scope in _ACTIVE_OWNERS.get())


@dataclass
class Outcome(Generic[U]):
    """Return exceptions as values when a task must not interrupt its event loop."""

    value: U | None = None
    error: BaseException | None = None

    def unwrap(self) -> U:
        """Return the value or re-raise the original exception."""
        if self.error is not None:
            raise self.error
        return cast(U, self.value)


async def capture(operation: Awaitable[U]) -> Outcome[U]:
    """Capture an operation outcome, including cancellation and other BaseExceptions."""
    # A child task must not let KeyboardInterrupt/SystemExit escape its runner;
    # the awaiting operation re-raises the original object in its own context.
    try:
        return Outcome(value=await operation)
    except BaseException as error:
        return Outcome(error=error)


async def capture_owned(operation: Awaitable[U], *owners: object) -> Outcome[U]:
    """Capture an operation while guarding its owners against callback reentry."""
    scope = OwnershipScope(owners)
    token = _ACTIVE_OWNERS.set(_ACTIVE_OWNERS.get() | {scope})
    try:
        return await capture(operation)
    finally:
        scope.active = False
        _ACTIVE_OWNERS.reset(token)


async def finish(task: asyncio.Task[Outcome[U]]) -> U:
    """Await a captured task, draining cleanup before propagating caller cancellation."""
    try:
        return (await asyncio.shield(task)).unwrap()
    except asyncio.CancelledError:
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                continue
        raise


class AsyncOwner:
    """Own client operations and close them before releasing the transport."""

    def __init__(self, *, label: str = "AsyncRouter") -> None:
        self._label = label
        self.closed = False
        self.streams: set[AsyncStream[Any]] = set()
        self._tasks: set[asyncio.Task[Outcome[Any]]] = set()
        self._closing: asyncio.Task[Outcome[None]] | None = None

    def ensure_open(self) -> None:
        if self.closed:
            raise RuntimeError(f"{self._label} is closed")

    def stream(self, iterator: AsyncIterator[U]) -> AsyncStream[U]:
        """Register one lazy stream with this operation owner."""
        self.ensure_open()
        stream = AsyncStream(iterator, lambda: self.streams.discard(stream), owner=self)
        self.streams.add(stream)
        return stream

    async def run(self, operation: Callable[[], Awaitable[U]]) -> U:
        self.ensure_open()
        if asyncio.current_task() in self._tasks:
            return await operation()
        task = asyncio.create_task(capture_owned(operation(), self))
        self._tasks.add(task)
        try:
            return (await task).unwrap()
        finally:
            self._tasks.discard(task)

    async def close(self, finalizer: Callable[[], Awaitable[None]]) -> None:
        if in_owner_context(self):
            raise RuntimeError(f"{self._label} cannot be closed from its own active callback")
        if self._closing is None:
            self.closed = True
            self._closing = asyncio.create_task(capture_owned(self._close(finalizer), self))
        await finish(self._closing)

    async def _close(self, finalizer: Callable[[], Awaitable[None]]) -> None:
        tasks = tuple(self._tasks)
        for task in tasks:
            if not task.done() and not task.cancelling():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        failures: list[BaseException] = []
        for stream in tuple(self.streams):
            try:
                await stream.aclose()
            except BaseException as error:
                failures.append(error)
        try:
            await finalizer()
        except BaseException as error:
            failures.append(error)
        if len(failures) == 1:
            raise failures[0]
        if failures:
            raise BaseExceptionGroup("Failed to close async router resources", failures)


class AsyncStream(AsyncIterator[T], Generic[T]):
    """An async iterator that closes on exhaustion or on leaving ``async with``."""

    def __init__(
        self,
        iterator: AsyncIterator[T],
        on_close: Callable[[], None],
        *,
        context: Callable[[], contextvars.Context] = contextvars.copy_context,
        owner: object | None = None,
    ) -> None:
        self._iterator = iterator
        self._on_close = on_close
        self._closed = False
        self._context = context
        self._owners = (self,) if owner is None else (self, owner)
        self._pending: asyncio.Task[Outcome[T]] | None = None
        self._closing: asyncio.Task[Outcome[None]] | None = None

    @property
    def closed(self) -> bool:
        """Whether the stream's cleanup has finished."""
        return self._closing is not None and self._closing.done()

    def __aiter__(self) -> AsyncStream[T]:
        return self

    async def __anext__(self) -> T:
        if self._closed:
            raise StopAsyncIteration
        if self._pending is not None:
            raise RuntimeError("concurrent reads from one stream are not supported")

        async def read() -> T:
            return await anext(self._iterator)

        pending = asyncio.create_task(capture_owned(read(), *self._owners), context=self._context())
        self._pending = pending
        try:
            return (await pending).unwrap()
        except StopAsyncIteration:
            await self.aclose()
            raise
        except BaseException:
            try:
                await self.aclose()
            except BaseException:
                pass
            raise
        finally:
            if self._pending is pending:
                self._pending = None

    async def aclose(self) -> None:
        """Close the iterator and release it from the client's active streams.

        Active callbacks and their child tasks cannot await their own stream's cleanup.
        """
        if in_owner_context(self):
            raise RuntimeError("AsyncStream cannot be closed from its own active callback")
        if self._closing is None:
            self._closed = True
            self._closing = asyncio.create_task(
                capture_owned(self._close(), *self._owners), context=self._context()
            )
        await finish(self._closing)

    async def _close(self) -> None:
        try:
            pending = self._pending
            if pending is not None and not pending.done():
                if not pending.cancelling():
                    pending.cancel()
                try:
                    await pending
                except BaseException:
                    pass
            close = getattr(self._iterator, "aclose", None)
            if close is not None:
                await close()
        finally:
            self._on_close()

    async def __aenter__(self) -> AsyncStream[T]:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        if exc_info and exc_info[0] is not None:
            try:
                await self.aclose()
            except BaseException:
                pass
        else:
            await self.aclose()
