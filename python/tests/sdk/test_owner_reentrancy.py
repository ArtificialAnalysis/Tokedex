"""Client ownership expires with operations while active callback cycles stay guarded."""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import threading
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from typing import Any, Literal

import httpx2
import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex import AsyncRouter, RouterCustomModel
from tokedex.core.ir import FidelityDecision
from tokedex.sdk._streams import AsyncOwner
from tokedex.sdk._sync import SyncRuntime

MODEL = RouterCustomModel("fixture-model", "https://fixture.invalid")


def _response(streaming: bool) -> httpx2.Response:
    frame = {
        "id": "fixture-response",
        "choices": [
            {
                "index": 0,
                "delta" if streaming else "message": {"role": "assistant", "content": "ready"},
                "finish_reason": "stop",
            }
        ],
    }
    if streaming:
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=f"data: {json.dumps(frame)}\n\ndata: [DONE]\n\n",
        )
    return httpx2.Response(200, json=frame)


async def _public_detached_child(streaming: bool, later_call: bool) -> None:
    release = asyncio.Event()
    waiting = asyncio.Event()
    cleaned = asyncio.Event()
    children: list[asyncio.Task[None]] = []
    requests = 0

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal requests
        requests += 1
        if requests == 1:
            return _response(streaming)
        waiting.set()
        try:
            await asyncio.Event().wait()
            raise AssertionError("the later request must be cancelled")
        finally:
            cleaned.set()

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(credentials={}, custom_models=[MODEL], http_client=client) as router:

            async def close_later() -> None:
                await release.wait()
                await router.aclose()

            async def admitted(decision: FidelityDecision) -> None:
                children.append(asyncio.create_task(close_later()))

            stream = None
            if streaming:
                stream = router.chat.completions.stream(
                    model=MODEL.model,
                    messages=[{"role": "user", "content": "first"}],
                    admit_fidelity=admitted,
                )
                assert await next_text(stream) == "ready"
            else:
                response = await router.chat.completions.create(
                    model=MODEL.model,
                    messages=[{"role": "user", "content": "first"}],
                    admit_fidelity=admitted,
                )
                assert response.choices[0].message.content == "ready"
            pending = None
            if later_call:
                pending = asyncio.create_task(
                    router.chat.completions.create(
                        model=MODEL.model, messages=[{"role": "user", "content": "later"}]
                    )
                )
                await waiting.wait()
            release.set()
            await children[0]
            if pending is not None:
                with pytest.raises(asyncio.CancelledError):
                    await pending
                assert cleaned.is_set()
            if stream is not None:
                assert stream.closed
            with pytest.raises(RuntimeError, match="closed"):
                await router.models.list()
        assert not client.is_closed


async def _public_active_child(streaming: bool) -> None:
    def upstream(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("rejected admission must not dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(credentials={}, custom_models=[MODEL], http_client=client) as router:

            async def admitted(decision: FidelityDecision) -> None:
                await asyncio.create_task(router.aclose())

            with pytest.raises(RuntimeError, match="own active callback"):
                if streaming:
                    await anext(
                        router.chat.completions.stream(
                            model=MODEL.model,
                            messages=[{"role": "user", "content": "hello"}],
                            admit_fidelity=admitted,
                        )
                    )
                else:
                    await router.chat.completions.create(
                        model=MODEL.model,
                        messages=[{"role": "user", "content": "hello"}],
                        admit_fidelity=admitted,
                    )
            assert {entry.id for entry in await router.models.list()} == {MODEL.model}


async def _independent_client() -> None:
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda request: _response(False))
    ) as client:
        async with AsyncRouter(credentials={}, custom_models=[MODEL], http_client=client) as first:
            async with AsyncRouter(credentials={}, http_client=client) as second:

                async def admitted(decision: FidelityDecision) -> None:
                    await second.aclose()

                result = await first.chat.completions.create(
                    model=MODEL.model,
                    messages=[{"role": "user", "content": "hello"}],
                    admit_fidelity=admitted,
                )
                assert result.choices[0].message.content == "ready"
                with pytest.raises(RuntimeError, match="closed"):
                    await second.models.list()
                assert not client.is_closed


async def _active_owner(where: Literal["call", "read", "cleanup", "finalizer"]) -> None:
    owner = AsyncOwner()
    finalized: list[str] = []

    async def finalize() -> None:
        finalized.append("owner")
        if where == "finalizer":
            await asyncio.create_task(owner.close(finalize))

    async def callback() -> None:
        await asyncio.create_task(owner.close(finalize))

    class Source(AsyncIterator[str]):
        async def __anext__(self) -> str:
            if where == "read":
                await callback()
            raise StopAsyncIteration

        async def aclose(self) -> None:
            if where == "cleanup":
                await callback()

    stream = None
    with pytest.raises(RuntimeError, match="own active callback"):
        if where == "call":
            await owner.run(callback)
        elif where == "finalizer":
            await owner.close(finalize)
        else:
            stream = owner.stream(Source())
            if where == "read":
                await anext(stream)
            else:
                await owner.close(finalize)
    if stream is not None:
        assert stream.closed
    if where in ("call", "read"):
        owner.ensure_open()
        await owner.close(finalize)
    assert finalized == ["owner"]


async def _detached_owner() -> None:
    owner = AsyncOwner()
    release = asyncio.Event()
    waiting = asyncio.Event()
    closed: list[str] = []

    async def finalize() -> None:
        closed.append("owner")

    async def close_later() -> None:
        await release.wait()
        await owner.close(finalize)

    async def first() -> asyncio.Task[None]:
        return asyncio.create_task(close_later())

    child = await owner.run(first)

    async def later() -> None:
        waiting.set()
        try:
            await asyncio.Event().wait()
        finally:
            closed.append("later")

    pending = asyncio.create_task(owner.run(later))
    await waiting.wait()
    release.set()
    await child
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert closed == ["later", "owner"]


async def _sync_worker_guard() -> None:
    runtime = SyncRuntime()
    release = threading.Event()

    def close_later() -> None:
        assert release.wait(HANG_LIMIT_SECONDS)
        with pytest.raises(RuntimeError, match="reentered"):
            runtime.close()

    async def launch() -> asyncio.Task[None]:
        return asyncio.create_task(asyncio.to_thread(close_later))

    try:
        child = runtime.run(launch())
        release.set()
        runtime.run(child)
        assert runtime.run(asyncio.sleep(0, result="open")) == "open"
    finally:
        runtime.close()


_SCENARIOS: dict[str, Callable[[], Awaitable[None]]] = {
    "public-buffered-detached": lambda: _public_detached_child(False, False),
    "public-buffered-detached-later": lambda: _public_detached_child(False, True),
    "public-stream-detached": lambda: _public_detached_child(True, False),
    "public-stream-detached-later": lambda: _public_detached_child(True, True),
    "public-buffered-active-child": lambda: _public_active_child(False),
    "public-stream-active-child": lambda: _public_active_child(True),
    "public-independent-client": _independent_client,
    "active-call": lambda: _active_owner("call"),
    "active-read": lambda: _active_owner("read"),
    "active-cleanup": lambda: _active_owner("cleanup"),
    "active-finalizer": lambda: _active_owner("finalizer"),
    "detached-owner": _detached_owner,
    "sync-worker-guard": _sync_worker_guard,
}


@pytest.mark.parametrize("scenario", _SCENARIOS)
def test_owner_operation_lifetimes(scenario: str) -> None:
    result = subprocess.run(
        [sys.executable, "-m", "tests.sdk.test_owner_reentrancy", scenario],
        cwd=Path(__file__).parents[2],
        capture_output=True,
        text=True,
        timeout=HANG_LIMIT_SECONDS,
    )
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.skipif(sys.version_info < (3, 12), reason="eager_task_factory requires Python 3.12+")
@pytest.mark.parametrize("scenario", [name for name in _SCENARIOS if name != "sync-worker-guard"])
def test_owner_operation_lifetimes_with_eager_tasks(scenario: str) -> None:
    result = subprocess.run(
        [sys.executable, "-m", "tests.sdk.test_owner_reentrancy", scenario, "eager"],
        cwd=Path(__file__).parents[2],
        capture_output=True,
        text=True,
        timeout=HANG_LIMIT_SECONDS,
    )
    assert result.returncode == 0, result.stdout + result.stderr


async def next_text(stream: AsyncIterator[Any]) -> str:
    async for chunk in stream:
        if chunk.choices and chunk.choices[0].delta.content:
            return chunk.choices[0].delta.content
    raise AssertionError("stream ended before text")


if __name__ == "__main__":

    async def main() -> None:
        if len(sys.argv) > 2 and sys.argv[2] == "eager":
            asyncio.get_running_loop().set_task_factory(getattr(asyncio, "eager_task_factory"))
        await _SCENARIOS[sys.argv[1]]()

    asyncio.run(main())
