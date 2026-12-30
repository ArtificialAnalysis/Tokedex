"""Cancellation can cross synchronous client threads without changing async semantics."""

from __future__ import annotations

import asyncio
import threading

import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.core import CancelToken


def test_abort_wakes_waiters_on_distinct_event_loops() -> None:
    token = CancelToken()
    ready = [threading.Event(), threading.Event()]
    completed: list[int] = []
    failures: list[BaseException] = []

    def wait(index: int) -> None:
        async def run() -> None:
            task = asyncio.create_task(token.wait())
            await asyncio.sleep(0)
            ready[index].set()
            await asyncio.wait_for(task, HANG_LIMIT_SECONDS)
            completed.append(index)

        try:
            asyncio.run(run(), debug=True)
        except BaseException as error:
            failures.append(error)

    threads = [threading.Thread(target=wait, args=(index,), daemon=True) for index in range(2)]
    for thread in threads:
        thread.start()
    try:
        assert all(event.wait(HANG_LIMIT_SECONDS) for event in ready)
        token.abort()
    finally:
        token.abort()
        for thread in threads:
            thread.join(HANG_LIMIT_SECONDS)
    assert not any(thread.is_alive() for thread in threads)
    assert not failures
    assert sorted(completed) == [0, 1]


async def test_cancelled_waiter_does_not_affect_other_waiters() -> None:
    token = CancelToken()
    cancelled = asyncio.create_task(token.wait())
    active = asyncio.create_task(token.wait())
    await asyncio.sleep(0)
    cancelled.cancel()
    with pytest.raises(asyncio.CancelledError):
        await cancelled
    await asyncio.to_thread(token.abort)
    await asyncio.wait_for(active, HANG_LIMIT_SECONDS)
    await token.wait()
