"""Stream callback closure refuses ownership cycles without blocking other cleanup."""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from typing import Literal

import httpx2
import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex import AsyncRouter, RouterCustomModel
from tokedex.core.errors import NetworkError
from tokedex.core.ir import FidelityDecision
from tokedex.core.provider import CancelToken
from tokedex.sdk._streams import AsyncOwner, AsyncStream


async def _public_admission(mode: Literal["direct", "child", "handled", "abort"]) -> None:
    dispatched = 0
    admitted = 0
    cancel = CancelToken()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal dispatched
        dispatched += 1
        frame = {
            "id": "fixture-response",
            "choices": [{"index": 0, "delta": {"content": "ready"}, "finish_reason": "stop"}],
        }
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=f"data: {json.dumps(frame)}\n\ndata: [DONE]\n\n",
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={},
            custom_models=[RouterCustomModel("fixture-model", "https://fixture.invalid")],
            http_client=client,
        ) as router:

            async def callback(decision: FidelityDecision) -> None:
                nonlocal admitted
                admitted += 1
                if mode == "abort":
                    cancel.abort()
                elif mode == "handled":
                    with pytest.raises(RuntimeError, match="own active callback"):
                        await stream.aclose()
                    assert not stream.closed
                elif mode == "child":
                    await asyncio.create_task(stream.aclose())
                else:
                    await stream.aclose()

            stream = router.chat.completions.stream(
                model="fixture-model",
                messages=[{"role": "user", "content": "hello"}],
                admit_fidelity=callback,
                cancel=cancel,
            )
            if mode == "handled":
                assert (
                    "".join(
                        [
                            choice.delta.content or ""
                            async for chunk in stream
                            for choice in chunk.choices
                        ]
                    )
                    == "ready"
                )
                assert dispatched == 1
            elif mode == "abort":
                with pytest.raises(NetworkError) as failure:
                    await anext(stream)
                assert failure.value.data.subkind == "Abort"
                assert dispatched == 0
            else:
                with pytest.raises(RuntimeError, match="own active callback"):
                    await anext(stream)
                assert dispatched == 0
            assert admitted == 1
            assert stream.closed
        assert not client.is_closed


async def _read_reentry(child: bool) -> None:
    released: list[str] = []

    async def events() -> AsyncIterator[str]:
        if child:
            await asyncio.create_task(stream.aclose())
        else:
            await stream.aclose()
        yield "unreachable"

    stream = AsyncStream(events(), lambda: released.append("stream"))
    with pytest.raises(RuntimeError, match="own active callback"):
        await anext(stream)
    assert stream.closed and released == ["stream"]


async def _cleanup_reentry() -> None:
    close_calls = 0
    released = 0

    class Empty(AsyncIterator[str]):
        async def __anext__(self) -> str:
            raise StopAsyncIteration

        async def aclose(self) -> None:
            nonlocal close_calls
            close_calls += 1
            await asyncio.create_task(stream.aclose())

    def release() -> None:
        nonlocal released
        released += 1

    stream = AsyncStream(Empty(), release)
    with pytest.raises(RuntimeError, match="own active callback"):
        await anext(stream)
    assert stream.closed
    assert close_calls == released == 1


async def _independent_stream() -> None:
    owner = AsyncOwner()
    closed: list[str] = []

    async def other_events() -> AsyncIterator[str]:
        try:
            yield "other"
        finally:
            closed.append("other")

    other = owner.stream(other_events())
    assert await anext(other) == "other"

    async def events() -> AsyncIterator[str]:
        try:
            await asyncio.create_task(other.aclose())
            yield "ready"
        finally:
            closed.append("active")

    active = owner.stream(events())
    assert await anext(active) == "ready"
    assert other.closed and not active.closed

    async def finalize() -> None:
        closed.append("owner")

    await owner.close(finalize)
    assert closed == ["other", "active", "owner"]
    assert active.closed


async def _external_shutdown(mode: Literal["explicit", "owner", "cancel"]) -> None:
    owner = AsyncOwner()
    entered = asyncio.Event()
    closed: list[str] = []

    async def events() -> AsyncIterator[str]:
        try:
            entered.set()
            await asyncio.Event().wait()
            yield "unreachable"
        finally:
            closed.append("stream")

    async def finalize() -> None:
        closed.append("owner")

    stream = owner.stream(events())
    pending = asyncio.create_task(anext(stream))
    await entered.wait()
    if mode == "explicit":
        await stream.aclose()
    elif mode == "owner":
        await owner.close(finalize)
    else:
        pending.cancel()
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert stream.closed
    await owner.close(finalize)
    assert closed == ["stream", "owner"]


async def _detached_child_closes_later_read() -> None:
    owner = AsyncOwner()
    close_requested = asyncio.Event()
    later_read = asyncio.Event()
    closed: list[str] = []
    children: list[asyncio.Task[None]] = []

    async def close_later() -> None:
        await close_requested.wait()
        await stream.aclose()

    async def events() -> AsyncIterator[str]:
        try:
            children.append(asyncio.create_task(close_later()))
            yield "first"
            later_read.set()
            await asyncio.Event().wait()
            yield "unreachable"
        finally:
            closed.append("stream")

    async def finalize() -> None:
        closed.append("owner")

    stream = owner.stream(events())
    assert await anext(stream) == "first"
    pending = asyncio.create_task(anext(stream))
    await later_read.wait()
    close_requested.set()
    await children[0]
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert stream.closed
    await owner.close(finalize)
    assert closed == ["stream", "owner"]


_SCENARIOS: dict[str, Callable[[], Awaitable[None]]] = {
    "public-callback": lambda: _public_admission("direct"),
    "public-child-task": lambda: _public_admission("child"),
    "handled-callback": lambda: _public_admission("handled"),
    "callback-abort": lambda: _public_admission("abort"),
    "read-direct": lambda: _read_reentry(False),
    "read-child-task": lambda: _read_reentry(True),
    "cleanup-callback": _cleanup_reentry,
    "independent-stream": _independent_stream,
    "external-close": lambda: _external_shutdown("explicit"),
    "owner-close": lambda: _external_shutdown("owner"),
    "caller-cancellation": lambda: _external_shutdown("cancel"),
    "detached-child-later-read": _detached_child_closes_later_read,
}


@pytest.mark.parametrize("scenario", _SCENARIOS)
def test_stream_reentrancy_and_external_cleanup(scenario: str) -> None:
    # asyncio.wait_for also waits for cancellation cleanup, so it cannot bound
    # the ownership cycle this test detects. A subprocess can always be stopped.
    result = subprocess.run(
        [sys.executable, "-m", "tests.sdk.test_stream_reentrancy", scenario],
        cwd=Path(__file__).parents[2],
        capture_output=True,
        text=True,
        timeout=HANG_LIMIT_SECONDS,
    )
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.skipif(sys.version_info < (3, 12), reason="eager_task_factory requires Python 3.12+")
@pytest.mark.parametrize(
    "scenario",
    [
        "public-callback",
        "public-child-task",
        "handled-callback",
        "read-direct",
        "read-child-task",
        "cleanup-callback",
        "independent-stream",
        "detached-child-later-read",
    ],
)
def test_stream_reentrancy_with_eager_tasks(scenario: str) -> None:
    result = subprocess.run(
        [sys.executable, "-m", "tests.sdk.test_stream_reentrancy", scenario, "eager"],
        cwd=Path(__file__).parents[2],
        capture_output=True,
        text=True,
        timeout=HANG_LIMIT_SECONDS,
    )
    assert result.returncode == 0, result.stdout + result.stderr


if __name__ == "__main__":

    async def main() -> None:
        if len(sys.argv) > 2 and sys.argv[2] == "eager":
            asyncio.get_running_loop().set_task_factory(getattr(asyncio, "eager_task_factory"))
        await _SCENARIOS[sys.argv[1]]()

    asyncio.run(main())
