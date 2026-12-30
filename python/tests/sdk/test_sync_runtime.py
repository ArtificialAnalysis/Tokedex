"""The blocking bridge owns one loop and drains synchronous HTTP work before cleanup."""

from __future__ import annotations

import asyncio
import contextvars
import gzip
import inspect
import threading
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from typing import TypeVar

import httpx2
import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.sdk._streams import AsyncOwner
from tokedex.sdk._sync import SyncRuntime, SyncStream, async_client_from_sync

T = TypeVar("T")


class _OwnedRuntime:
    """Compose the loop bridge with the same single async owner used by Router."""

    def __init__(self) -> None:
        self.bridge = SyncRuntime()
        self.owner = AsyncOwner()

    def run(self, operation: Awaitable[T]) -> T:
        async def invoke() -> T:
            return await self.owner.run(lambda: operation)

        try:
            return self.bridge.run(invoke())
        finally:
            if inspect.iscoroutine(operation):
                operation.close()

    def stream(self, iterator: AsyncIterator[T]) -> SyncStream[T]:
        return self.open_stream(lambda: iterator)

    def open_stream(self, factory: Callable[[], AsyncIterator[T]]) -> SyncStream[T]:
        return self.bridge.open_stream(lambda: self.owner.stream(factory()))

    def close(self, finalizer: Awaitable[None] | None = None) -> None:
        async def finalize() -> None:
            if finalizer is not None:
                await finalizer

        try:
            self.bridge.close(self.owner.close(finalize))
        finally:
            if inspect.iscoroutine(finalizer):
                finalizer.close()


def test_runtime_keeps_one_loop_and_propagates_call_context() -> None:
    runtime = _OwnedRuntime()
    label = contextvars.ContextVar("test_call_label", default="unset")

    async def inspect_call() -> tuple[int, int, str, str]:
        return (
            id(asyncio.get_running_loop()),
            threading.get_ident(),
            label.get(),
            await asyncio.to_thread(label.get),
        )

    try:
        label.set("first")
        first = runtime.run(inspect_call())
        label.set("second")
        second = runtime.run(inspect_call())
        assert first[:2] == second[:2]
        assert first[1] != threading.get_ident()
        assert first[2:] == ("first", "first")
        assert second[2:] == ("second", "second")
    finally:
        runtime.close()


def test_stream_is_lazy_and_closes_on_early_context_exit() -> None:
    runtime = _OwnedRuntime()
    seen: list[int | str] = []

    async def chunks() -> AsyncIterator[int]:
        try:
            for value in range(3):
                seen.append(value)
                yield value
        finally:
            seen.append("closed")

    try:
        stream = runtime.stream(chunks())
        assert seen == []
        with stream:
            assert next(stream) == 0
            assert seen == [0]
        assert seen == [0, "closed"]
        stream.close()
        assert list(stream) == []
    finally:
        runtime.close()


def test_stream_error_survives_cleanup_error_and_loop_remains_usable() -> None:
    runtime = _OwnedRuntime()
    failure = ValueError("upstream failed")

    class BrokenStream:
        def __aiter__(self) -> BrokenStream:
            return self

        async def __anext__(self) -> int:
            raise failure

        async def aclose(self) -> None:
            raise RuntimeError("cleanup failed")

    try:
        with pytest.raises(ValueError) as caught:
            next(runtime.stream(BrokenStream()))
        assert caught.value is failure
        assert runtime.run(asyncio.sleep(0, result="ready")) == "ready"
    finally:
        runtime.close()


def test_natural_exhaustion_reports_cleanup_error() -> None:
    runtime = _OwnedRuntime()

    class ExhaustedStream:
        def __aiter__(self) -> ExhaustedStream:
            return self

        async def __anext__(self) -> int:
            raise StopAsyncIteration

        async def aclose(self) -> None:
            raise RuntimeError("cleanup failed")

    try:
        with pytest.raises(RuntimeError, match="cleanup failed"):
            next(runtime.stream(ExhaustedStream()))
    finally:
        runtime.close()


def test_owner_close_attempts_every_stream_then_finalizes_even_after_failure() -> None:
    runtime = _OwnedRuntime()
    closed: list[str] = []

    class OwnedStream:
        def __init__(self, name: str) -> None:
            self.name = name

        def __aiter__(self) -> OwnedStream:
            return self

        async def __anext__(self) -> int:
            return 1

        async def aclose(self) -> None:
            closed.append(self.name)
            if self.name == "broken":
                raise ValueError("close failed")

    async def finalize() -> None:
        closed.append("finalizer")

    first = runtime.stream(OwnedStream("broken"))
    second = runtime.stream(OwnedStream("healthy"))
    with pytest.raises(ValueError, match="close failed"):
        runtime.close(finalize())
    assert set(closed[:-1]) == {"broken", "healthy"}
    assert closed[-1] == "finalizer"
    assert list(first) == list(second) == []
    repeated = finalize()
    runtime.close(repeated)
    assert inspect.getcoroutinestate(repeated) == inspect.CORO_CLOSED


def test_runtime_close_cancels_active_call_before_finalizer() -> None:
    runtime = _OwnedRuntime()
    entered = threading.Event()
    closed: list[str] = []

    async def operation() -> None:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            closed.append("operation")

    async def finalize() -> None:
        closed.append("finalizer")

    with ThreadPoolExecutor() as executor:
        pending = executor.submit(runtime.run, operation())
        assert entered.wait(HANG_LIMIT_SECONDS)
        runtime.close(finalize())
        with pytest.raises(asyncio.CancelledError):
            pending.result(timeout=HANG_LIMIT_SECONDS)
    assert closed == ["operation", "finalizer"]


def test_stream_close_cancels_stalled_next_from_another_thread() -> None:
    runtime = _OwnedRuntime()
    entered = threading.Event()
    closed = threading.Event()

    async def chunks() -> AsyncIterator[int]:
        entered.set()
        try:
            await asyncio.Event().wait()
            yield 1
        finally:
            await asyncio.sleep(0)
            closed.set()

    stream = runtime.stream(chunks())
    try:
        with ThreadPoolExecutor() as executor:
            pending = executor.submit(next, stream)
            assert entered.wait(HANG_LIMIT_SECONDS)
            closing = executor.submit(stream.close)
            closing.result(timeout=HANG_LIMIT_SECONDS)
            with pytest.raises(asyncio.CancelledError):
                pending.result(timeout=HANG_LIMIT_SECONDS)
        assert closed.is_set()
        assert list(stream) == []
    finally:
        runtime.close()


def test_partial_initialization_and_reentry_do_not_leak_coroutines() -> None:
    runtime = _OwnedRuntime()

    async def fail_initialization() -> None:
        raise ValueError("construction failed")

    async def reenter() -> None:
        runtime.run(asyncio.sleep(0))

    with pytest.raises(ValueError, match="construction failed"):
        runtime.run(fail_initialization())
    with pytest.raises(RuntimeError, match="reentered"):
        runtime.run(reenter())
    runtime.close()
    unused = fail_initialization()
    with pytest.raises(RuntimeError, match="closed"):
        runtime.run(unused)
    assert inspect.getcoroutinestate(unused) == inspect.CORO_CLOSED
    SyncRuntime().close()


def test_callback_base_exception_returns_to_caller_without_stopping_loop() -> None:
    runtime = _OwnedRuntime()

    async def interrupted() -> None:
        raise KeyboardInterrupt

    try:
        with pytest.raises(KeyboardInterrupt):
            runtime.run(interrupted())
        assert runtime.run(asyncio.sleep(0, result=1)) == 1
    finally:
        runtime.close()


def test_runtime_rejects_reentry_from_owned_worker_callback() -> None:
    runtime = _OwnedRuntime()
    try:
        with pytest.raises(RuntimeError, match="reentered"):
            runtime.run(asyncio.to_thread(runtime.close))
        assert runtime.run(asyncio.sleep(0, result="still open")) == "still open"
    finally:
        runtime.close()


@pytest.mark.parametrize("hook_kind", ["request", "response"])
def test_borrowed_http_hook_cannot_close_its_own_router(hook_kind: str) -> None:
    from tokedex import Router, RouterCustomModel

    refused: list[str] = []
    router: Router | None = None

    def close_router(_: httpx2.Request | httpx2.Response) -> None:
        assert router is not None
        with pytest.raises(RuntimeError, match="reentered") as caught:
            router.close()
        refused.append(str(caught.value))

    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200,
            json={
                "id": "fixture-response",
                "choices": [
                    {
                        "message": {"role": "assistant", "content": "ready"},
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    with httpx2.Client(
        transport=httpx2.MockTransport(upstream), event_hooks={hook_kind: [close_router]}
    ) as client:
        with Router(
            custom_models=[RouterCustomModel("fixture-sync-hook", "https://fixture.invalid")],
            http_client=client,
        ) as router:
            assert (
                router.chat.completions.create(
                    model="fixture-sync-hook", messages=[{"role": "user", "content": "hello"}]
                )
                .choices[0]
                .message.content
                == "ready"
            )
            assert len(refused) == 1
        assert not client.is_closed


def test_concurrent_close_finalizes_once_and_discards_unused_finalizer() -> None:
    runtime = _OwnedRuntime()
    entered = threading.Event()
    release = threading.Event()
    finalized: list[str] = []

    async def finalize(name: str) -> None:
        entered.set()
        await asyncio.to_thread(release.wait, 2)
        finalized.append(name)

    with ThreadPoolExecutor() as executor:
        first = executor.submit(runtime.close, finalize("first"))
        assert entered.wait(HANG_LIMIT_SECONDS)
        unused = finalize("second")
        second = executor.submit(runtime.close, unused)
        release.set()
        first.result(timeout=HANG_LIMIT_SECONDS)
        second.result(timeout=HANG_LIMIT_SECONDS)
    assert finalized == ["first"]
    assert inspect.getcoroutinestate(unused) == inspect.CORO_CLOSED


def test_stream_factory_runs_on_owned_loop_and_registers_before_returning() -> None:
    runtime = _OwnedRuntime()
    constructed: list[int] = []
    closed: list[int] = []

    class Stream:
        def __aiter__(self) -> Stream:
            return self

        async def __anext__(self) -> int:
            return 1

        async def aclose(self) -> None:
            closed.append(threading.get_ident())

    def factory() -> AsyncIterator[int]:
        constructed.append(threading.get_ident())
        asyncio.get_running_loop()
        return Stream()

    stream = runtime.open_stream(factory)
    runtime.close()
    assert constructed == closed
    assert constructed[0] != threading.get_ident()
    assert list(stream) == []


def test_stream_creation_racing_owner_close_does_not_escape_ownership() -> None:
    runtime = _OwnedRuntime()
    constructing = threading.Event()
    release = threading.Event()
    closed = threading.Event()

    class Stream:
        def __aiter__(self) -> Stream:
            return self

        async def __anext__(self) -> int:
            return 1

        async def aclose(self) -> None:
            closed.set()

    def factory() -> AsyncIterator[int]:
        constructing.set()
        assert release.wait(HANG_LIMIT_SECONDS)
        return Stream()

    with ThreadPoolExecutor() as executor:
        opening = executor.submit(runtime.open_stream, factory)
        assert constructing.wait(HANG_LIMIT_SECONDS)
        closing = executor.submit(runtime.close)
        release.set()
        stream = opening.result(timeout=HANG_LIMIT_SECONDS)
        closing.result(timeout=HANG_LIMIT_SECONDS)
    assert closed.is_set()
    assert list(stream) == []


def test_borrowed_client_keeps_defaults_auth_cookies_hooks_timeout_and_ownership() -> None:
    sent: list[httpx2.Request] = []
    hooked: list[str] = []
    caller_thread = threading.get_ident()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert threading.get_ident() != caller_thread
        sent.append(request)
        return httpx2.Response(200, headers={"set-cookie": "fresh=value"}, json={"ok": True})

    def hook(request: httpx2.Request) -> None:
        hooked.append(request.url.path)

    runtime = _OwnedRuntime()
    with httpx2.Client(
        transport=httpx2.MockTransport(upstream),
        base_url="https://fixture.invalid/base/",
        headers={"x-client": "default", "x-override": "default"},
        cookies={"initial": "present"},
        params={"client": "query"},
        auth=("fixture-user", "fixture-password"),
        timeout=7,
        event_hooks={"request": [hook]},
    ) as borrowed:
        adapter = async_client_from_sync(borrowed)

        async def request() -> httpx2.Response:
            return await adapter.send(
                adapter.build_request("GET", "child", headers={"x-override": "request"})
            )

        assert runtime.run(request()).json() == {"ok": True}
        borrowed.timeout = 11
        assert adapter.timeout.read == 11
        runtime.run(request())
        runtime.close(adapter.aclose())
        assert not borrowed.is_closed
    assert hooked == ["/base/child", "/base/child"]
    assert sent[0].url == "https://fixture.invalid/base/child?client=query"
    assert sent[0].headers["x-client"] == "default"
    assert sent[0].headers["x-override"] == "request"
    assert sent[0].headers["authorization"].startswith("Basic ")
    assert "initial=present" in sent[0].headers["cookie"]
    assert "fresh=value" in sent[1].headers["cookie"]
    assert sent[0].extensions["timeout"]["read"] == 7
    assert sent[1].extensions["timeout"]["read"] == 11


def test_buffered_compressed_mock_response_is_not_decoded_twice() -> None:
    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200, headers={"content-encoding": "gzip"}, content=gzip.compress(b"ready")
        )

    runtime = _OwnedRuntime()
    with httpx2.Client(transport=httpx2.MockTransport(upstream)) as borrowed:
        adapter = async_client_from_sync(borrowed)
        response = runtime.run(adapter.get("https://fixture.invalid"))
        assert response.text == "ready"
        runtime.run(response.aclose())
        runtime.close(adapter.aclose())


def test_cancelled_body_read_drains_worker_before_closing_and_keeps_loop_alive() -> None:
    entered = threading.Event()
    release = threading.Event()
    closed = threading.Event()
    reading = threading.Event()

    class Body(httpx2.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            reading.set()
            entered.set()
            try:
                assert release.wait(HANG_LIMIT_SECONDS)
            finally:
                reading.clear()
            yield b"ready"

        def close(self) -> None:
            assert not reading.is_set(), "close must not race a synchronous body read"
            closed.set()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, stream=Body())

    runtime = _OwnedRuntime()
    with httpx2.Client(transport=httpx2.MockTransport(upstream)) as borrowed:
        adapter = async_client_from_sync(borrowed)
        response = runtime.run(
            adapter.send(adapter.build_request("GET", "https://fixture.invalid"), stream=True)
        )
        assert not entered.is_set()
        cancel_calls: list[Callable[[], bool]] = []

        async def read() -> bytes:
            task = asyncio.current_task()
            assert task is not None
            cancel_calls.append(task.cancel)
            return await response.aread()

        async def cancel() -> None:
            cancel_calls[0]()
            await asyncio.sleep(0)

        with ThreadPoolExecutor() as executor:
            pending = executor.submit(runtime.run, read())
            assert entered.wait(HANG_LIMIT_SECONDS)
            assert runtime.run(asyncio.sleep(0, result="loop alive")) == "loop alive"
            runtime.run(cancel())
            shutting_down = executor.submit(runtime.close, adapter.aclose())
            assert not closed.is_set()
            release.set()
            shutting_down.result(timeout=HANG_LIMIT_SECONDS)
            with pytest.raises(asyncio.CancelledError):
                pending.result(timeout=HANG_LIMIT_SECONDS)
        assert closed.is_set()
        assert not borrowed.is_closed


def test_cancelled_send_closes_response_created_after_cancellation() -> None:
    entered = threading.Event()
    release = threading.Event()
    closed = threading.Event()

    class Body(httpx2.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            yield b"unused"

        def close(self) -> None:
            closed.set()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        entered.set()
        assert release.wait(HANG_LIMIT_SECONDS)
        return httpx2.Response(200, stream=Body())

    runtime = _OwnedRuntime()
    with httpx2.Client(transport=httpx2.MockTransport(upstream)) as borrowed:
        adapter = async_client_from_sync(borrowed)
        cancel_calls: list[Callable[[], bool]] = []

        async def request() -> httpx2.Response:
            task = asyncio.current_task()
            assert task is not None
            cancel_calls.append(task.cancel)
            return await adapter.get("https://fixture.invalid")

        async def cancel() -> None:
            cancel_calls[0]()
            await asyncio.sleep(0)

        with ThreadPoolExecutor() as executor:
            pending = executor.submit(runtime.run, request())
            assert entered.wait(HANG_LIMIT_SECONDS)
            runtime.run(cancel())
            shutting_down = executor.submit(runtime.close, adapter.aclose())
            release.set()
            shutting_down.result(timeout=HANG_LIMIT_SECONDS)
            with pytest.raises(asyncio.CancelledError):
                pending.result(timeout=HANG_LIMIT_SECONDS)
        assert closed.is_set()
        assert not borrowed.is_closed


def test_stream_close_drains_pending_borrowed_body_read_before_returning() -> None:
    entered = threading.Event()
    cancelled = threading.Event()
    release = threading.Event()
    closed = threading.Event()
    reading = threading.Event()

    class Body(httpx2.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            reading.set()
            entered.set()
            try:
                assert release.wait(HANG_LIMIT_SECONDS)
            finally:
                reading.clear()
            yield b"ready"

        def close(self) -> None:
            assert not reading.is_set()
            closed.set()

    runtime = _OwnedRuntime()
    with httpx2.Client(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(200, stream=Body()))
    ) as borrowed:
        adapter = async_client_from_sync(borrowed)

        async def chunks() -> AsyncIterator[bytes]:
            response = await adapter.send(
                adapter.build_request("GET", "https://fixture.invalid"), stream=True
            )
            task = asyncio.current_task()
            assert task is not None

            async def observe_cancellation() -> None:
                while not task.cancelling():
                    await asyncio.sleep(0)
                cancelled.set()

            observer = asyncio.create_task(observe_cancellation())
            try:
                async for chunk in response.aiter_bytes():
                    yield chunk
            finally:
                observer.cancel()
                await asyncio.gather(observer, return_exceptions=True)
                await response.aclose()

        stream = runtime.open_stream(chunks)
        with ThreadPoolExecutor() as executor:
            pending = executor.submit(next, stream)
            assert entered.wait(HANG_LIMIT_SECONDS)
            closing = executor.submit(stream.close)
            assert cancelled.wait(HANG_LIMIT_SECONDS)
            assert not closing.done()
            assert not closed.is_set()
            release.set()
            closing.result(timeout=HANG_LIMIT_SECONDS)
            with pytest.raises(asyncio.CancelledError):
                pending.result(timeout=HANG_LIMIT_SECONDS)
        assert closed.is_set()
        runtime.close(adapter.aclose())
        assert not borrowed.is_closed


def test_public_sync_router_accepts_external_cancel_token_and_closes_pending_response() -> None:
    from tokedex import Router, RouterCustomModel
    from tokedex.core import CancelToken
    from tokedex.core.errors import NetworkError

    entered = threading.Event()
    release = threading.Event()
    closed = threading.Event()

    class Body(httpx2.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            entered.set()
            assert release.wait(HANG_LIMIT_SECONDS)
            yield b'{"choices":[{"message":{"role":"assistant","content":"late"}}]}'

        def close(self) -> None:
            closed.set()

    token = CancelToken()
    with httpx2.Client(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(200, stream=Body()))
    ) as client:
        with Router(
            custom_models=[RouterCustomModel("fixture-sync-cancel", "https://fixture.invalid")],
            http_client=client,
        ) as router:
            with ThreadPoolExecutor() as executor:
                pending = executor.submit(
                    lambda: router.chat.completions.create(
                        model="fixture-sync-cancel",
                        messages=[{"role": "user", "content": "hello"}],
                        cancel=token,
                    )
                )
                assert entered.wait(HANG_LIMIT_SECONDS)
                token.abort()
                release.set()
                with pytest.raises(NetworkError) as caught:
                    pending.result(timeout=HANG_LIMIT_SECONDS)
            assert caught.value.data.subkind == "Abort"
            assert closed.is_set()
        assert not client.is_closed


def test_public_sync_router_timeout_runs_while_borrowed_transport_blocks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from tokedex import Router, RouterCustomModel
    from tokedex.core.errors import NetworkError
    from tokedex.engine import runtime

    release = threading.Event()
    closed = threading.Event()
    loop: asyncio.AbstractEventLoop | None = None
    scope: asyncio.Timeout | None = None

    def controlled_timeout(delay: float | None) -> asyncio.Timeout:
        nonlocal loop, scope
        assert delay is not None and delay > 0
        loop = asyncio.get_running_loop()
        scope = asyncio.timeout(None)
        return scope

    monkeypatch.setattr(
        runtime,
        "asyncio",
        SimpleNamespace(timeout=controlled_timeout, CancelledError=asyncio.CancelledError),
    )

    def expire_while_reading() -> None:
        assert loop is not None and scope is not None
        # Let the event loop expire the actual timeout scope before it releases
        # the worker. A timer armed at dispatch can expire before the read starts.
        scope.reschedule(loop.time())
        loop.call_soon(release.set)

    class Body(httpx2.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            assert loop is not None
            loop.call_soon_threadsafe(expire_while_reading)
            assert release.wait(HANG_LIMIT_SECONDS), (
                "the owned loop must remain live during blocking I/O"
            )
            yield b'{"choices":[{"message":{"role":"assistant","content":"late"}}]}'

        def close(self) -> None:
            closed.set()

    with httpx2.Client(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(200, stream=Body()))
    ) as client:
        with Router(
            custom_models=[RouterCustomModel("fixture-sync-timeout", "https://fixture.invalid")],
            http_client=client,
        ) as router:
            with pytest.raises(NetworkError) as caught:
                router.chat.completions.create(
                    model="fixture-sync-timeout",
                    messages=[{"role": "user", "content": "hello"}],
                    timeout_ms=10_000,
                )
            assert caught.value.data.subkind == "Timeout"
            assert release.wait(HANG_LIMIT_SECONDS), "the borrowed body read must be released"
            assert closed.wait(HANG_LIMIT_SECONDS), "the borrowed body must be closed"
        assert not client.is_closed
