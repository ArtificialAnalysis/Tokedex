"""Blocking thread boundary for the shared asynchronous SDK execution.

Calls may originate on different threads. A stream serializes its own consumers;
callbacks belonging to the router's async operation must not reenter its sync API,
including synchronous HTTP hooks running in a worker thread.
Borrowed synchronous HTTP clients perform I/O on worker threads. Cancellation
waits for an in-flight synchronous operation before closing its response, so a
client's configured I/O timeout also bounds how quickly cancellation can finish.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import inspect
import threading
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from typing import Any, TypeVar

import httpx2

from tokedex.sdk._streams import (
    AsyncStream,
    Outcome,
    OwnershipScope,
    capture,
    finish,
    in_owner_context,
)

T = TypeVar("T")
T_co = TypeVar("T_co", covariant=True)


def _discard(awaitable: Awaitable[Any] | None) -> None:
    if inspect.iscoroutine(awaitable):
        awaitable.close()


class _RuntimeClosedError(RuntimeError):
    pass


class SyncRuntime:
    """Run blocking calls on one lazy, persistent event-loop thread.

    The async client owns operations and streams. ``close`` runs that owner's
    finalizer and delivers every submitted result before stopping the loop.
    Repeated closure is safe, including after partial client construction.
    """

    def __init__(self, *, label: str = "Router") -> None:
        self._label = label
        # A descendant worker cannot join this runtime: shutdown waits for its
        # executor even after the request which launched that worker has ended.
        self._scope = OwnershipScope((self,))
        self._lock = threading.RLock()
        self._ready = threading.Event()
        self._finished = threading.Event()
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._startup_error: BaseException | None = None
        self._closing = False
        self._closed = False
        self._submissions: set[concurrent.futures.Future[Outcome[Any]]] = set()

    def check_thread(self) -> None:
        """Refuse reentrant blocking calls from the owned operation and its callbacks."""
        if threading.current_thread() is self._thread or in_owner_context(self):
            raise RuntimeError(
                f"A synchronous {self._label} cannot be reentered "
                "from its own operation or callback"
            )

    def _serve(self) -> None:
        try:
            loop = asyncio.new_event_loop()
        except BaseException as error:
            self._startup_error = error
            self._scope.active = False
            self._ready.set()
            self._finished.set()
            return
        asyncio.set_event_loop(loop)
        self._loop = loop
        self._ready.set()
        try:
            loop.run_forever()
        finally:
            try:
                loop.run_until_complete(loop.shutdown_asyncgens())
                loop.run_until_complete(loop.shutdown_default_executor())
            finally:
                loop.close()
                self._scope.active = False
                self._finished.set()

    def _start(self) -> asyncio.AbstractEventLoop:
        if self._thread is None:
            self._thread = threading.Thread(target=self._serve, name="tokedex-sync", daemon=True)
            self._thread.start()
            self._ready.wait()
        if self._startup_error is not None:
            self._closed = True
            raise self._startup_error
        assert self._loop is not None
        return self._loop

    def _submit(
        self, loop: asyncio.AbstractEventLoop, awaitable: Awaitable[T]
    ) -> tuple[concurrent.futures.Future[Outcome[T]], Callable[[], None]]:
        result: concurrent.futures.Future[Outcome[T]] = concurrent.futures.Future()
        task: asyncio.Task[Outcome[T]] | None = None

        def complete(completed: asyncio.Task[Outcome[T]]) -> None:
            _discard(awaitable)
            try:
                outcome = completed.result()
            except BaseException as error:
                outcome = Outcome[T](error=error)
            result.set_result(outcome)
            with self._lock:
                self._submissions.discard(result)

        def begin() -> None:
            nonlocal task
            task = loop.create_task(capture(awaitable))
            task.add_done_callback(complete)

        def cancel() -> None:
            if task is not None:
                task.cancel()

        self._submissions.add(result)
        loop.call_soon_threadsafe(begin, context=self._scope.context())
        return result, cancel

    def run(self, awaitable: Awaitable[T]) -> T:
        """Wait for one awaitable, preserving its exception and caller ContextVars."""
        try:
            self.check_thread()
            with self._lock:
                if self._closing or self._closed:
                    raise _RuntimeClosedError(f"The synchronous {self._label} is closed")
                loop = self._start()
                result, cancel = self._submit(loop, awaitable)
        except BaseException:
            _discard(awaitable)
            raise
        try:
            outcome = result.result()
        except BaseException:
            loop.call_soon_threadsafe(cancel)
            result.result()  # Drain cancellation and its resource cleanup before returning.
            raise
        return outcome.unwrap()

    def open_stream(self, factory: Callable[[], AsyncStream[T]]) -> SyncStream[T]:
        """Build a blocking view of a stream registered by the async client."""

        async def create() -> AsyncStream[T]:
            return factory()

        return SyncStream(self, self.run(create()))

    def wait_closed(self) -> None:
        """Wait for an owner shutdown already in progress."""
        self.check_thread()
        self._finished.wait()

    def close(self, finalizer: Awaitable[None] | None = None) -> None:
        """Run the async owner's finalizer, drain submissions, then join the loop thread."""
        try:
            self.check_thread()
        except BaseException:
            _discard(finalizer)
            raise
        loop: asyncio.AbstractEventLoop | None = None
        closing: concurrent.futures.Future[Outcome[None]] | None = None
        submissions: tuple[concurrent.futures.Future[Outcome[Any]], ...] = ()
        with self._lock:
            if self._closing or self._closed:
                _discard(finalizer)
                repeated = True
            else:
                repeated = False
                self._closing = True
                if self._thread is None and finalizer is None:
                    self._closed = True
                    self._scope.active = False
                    self._finished.set()
                    return
                loop = self._start()
                submissions = tuple(self._submissions)
                closing, _ = self._submit(
                    loop, finalizer if finalizer is not None else asyncio.sleep(0)
                )
        if repeated:
            self._finished.wait()
            return
        assert closing is not None and loop is not None
        try:
            try:
                outcome = closing.result()
            except BaseException:
                closing.result()  # Finish shutdown even if the caller is interrupted.
                raise
            for submission in submissions:
                submission.result()
            outcome.unwrap()
        finally:
            loop.call_soon_threadsafe(loop.stop)
            assert self._thread is not None
            self._thread.join()
            with self._lock:
                self._closed = True


class SyncStream(Iterator[T_co]):
    """A lazy blocking iterator. Close it or use ``with`` when stopping early."""

    def __init__(self, runtime: SyncRuntime, stream: AsyncStream[T_co]) -> None:
        self._runtime = runtime
        self._stream = stream
        self._lock = threading.Lock()

    def __next__(self) -> T_co:
        self._runtime.check_thread()
        with self._lock:
            if self._stream.closed:
                raise StopIteration
            try:
                return self._runtime.run(anext(self._stream))
            except StopAsyncIteration:
                raise StopIteration from None

    def close(self) -> None:
        """Close upstream deterministically; repeated calls are harmless."""
        self._runtime.check_thread()
        if self._stream.closed:
            return
        try:
            self._runtime.run(self._stream.aclose())
        except _RuntimeClosedError:
            self._runtime.wait_closed()

    def __enter__(self) -> SyncStream[T_co]:
        return self

    def __exit__(self, *exc_info: object) -> None:
        if exc_info[0] is None:
            self.close()
        else:
            try:
                self.close()
            except BaseException:
                pass


async def _blocking(
    operation: Callable[[], T], *, abandoned: Callable[[T], None] | None = None
) -> T:
    task = asyncio.create_task(capture(asyncio.to_thread(operation)))
    try:
        return await finish(task)
    except asyncio.CancelledError:
        outcome = task.result()
        if outcome.error is None and abandoned is not None:
            try:
                await _blocking(lambda: abandoned(outcome.unwrap()))
            except BaseException:
                pass
        raise


class _SyncBody(httpx2.AsyncByteStream):
    def __init__(self, response: httpx2.Response, released: Callable[[_SyncBody], None]) -> None:
        self._response = response
        self._chunks = response.iter_raw()
        self._lock = asyncio.Lock()
        self._closed = False
        self._released = released

    def _next(self) -> tuple[bool, bytes]:
        try:
            return True, next(self._chunks)
        except StopIteration:
            return False, b""

    async def __aiter__(self) -> AsyncIterator[bytes]:
        failed = False
        try:
            while True:
                async with self._lock:
                    if self._closed:
                        return
                    present, chunk = await _blocking(self._next)
                if not present:
                    return
                yield chunk
        except BaseException:
            failed = True
            raise
        finally:
            try:
                await self.aclose()
            except BaseException:
                if not failed:
                    raise

    async def aclose(self) -> None:
        async with self._lock:
            if self._closed:
                return
            self._closed = True
            try:
                await _blocking(self._response.close)
            finally:
                self._released(self)


class _BorrowedSyncClient(httpx2.AsyncClient):
    def __init__(self, client: httpx2.Client) -> None:
        self._sync_client = client
        self._bodies: set[_SyncBody] = set()
        # All requests are sent by the borrowed client; this transport owns no pool.
        super().__init__(transport=httpx2.AsyncBaseTransport(), timeout=client.timeout)

    @property
    def timeout(self) -> httpx2.Timeout:
        return self._sync_client.timeout

    @timeout.setter
    def timeout(self, timeout: Any) -> None:
        self._sync_client.timeout = timeout

    def build_request(self, method: str, url: httpx2.URL | str, **kwargs: Any) -> httpx2.Request:
        return self._sync_client.build_request(method, url, **kwargs)

    async def send(
        self, request: httpx2.Request, *, stream: bool = False, **kwargs: Any
    ) -> httpx2.Response:
        if self.is_closed:
            raise RuntimeError("Cannot send a request, as the client has been closed")
        response = await _blocking(
            lambda: self._sync_client.send(request, stream=True, **kwargs),
            abandoned=lambda response: response.close(),
        )
        if response.is_stream_consumed:
            await _blocking(response.close)
            response.stream = httpx2.ByteStream(response.content)
            return response
        body = _SyncBody(response, self._bodies.discard)
        self._bodies.add(body)
        wrapped = httpx2.Response(
            response.status_code,
            headers=response.headers,
            stream=body,
            request=response.request,
            extensions=response.extensions,
            history=response.history,
            default_encoding=response.default_encoding,
        )
        if not stream:
            try:
                await wrapped.aread()
            except BaseException:
                try:
                    await wrapped.aclose()
                except BaseException:
                    pass
                raise
        return wrapped

    async def aclose(self) -> None:
        failures: list[Exception] = []
        for body in list(self._bodies):
            try:
                await body.aclose()
            except Exception as error:
                failures.append(error)
        await super().aclose()
        if failures:
            raise ExceptionGroup("Failed to close borrowed HTTP responses", failures)


def async_client_from_sync(client: httpx2.Client) -> httpx2.AsyncClient:
    """Adapt a caller-owned client, preserving its defaults, hooks, auth and pool.

    The adapter closes responses it opened, never the supplied client. Its
    blocking transport operations run outside the router's event-loop thread.
    """
    return _BorrowedSyncClient(client)
