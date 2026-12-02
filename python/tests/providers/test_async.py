from __future__ import annotations

import asyncio

import pytest

from tokedex.core.provider import CancelToken
from tokedex.providers._async import CancelTokenTriggered, race_with_cancel


@pytest.mark.asyncio
async def test_race_returns_operation_result_and_cancels_waiter() -> None:
    token = CancelToken()

    assert await race_with_cancel(asyncio.sleep(0, result="ok"), token) == "ok"


@pytest.mark.asyncio
async def test_explicit_cancel_wins_when_both_tasks_are_ready() -> None:
    token = CancelToken()
    token.abort()

    with pytest.raises(CancelTokenTriggered):
        await race_with_cancel(asyncio.sleep(0, result="late"), token)


@pytest.mark.asyncio
async def test_cancel_cleans_up_resource_completed_in_tie() -> None:
    token = CancelToken()
    token.abort()
    cleaned: list[object] = []
    resource = object()

    async def cleanup(value: object) -> None:
        cleaned.append(value)

    with pytest.raises(CancelTokenTriggered):
        await race_with_cancel(
            asyncio.sleep(0, result=resource),
            token,
            cleanup_abandoned=cleanup,
        )

    assert cleaned == [resource]


@pytest.mark.asyncio
async def test_calling_task_cancellation_does_not_orphan_operation() -> None:
    token = CancelToken()
    operation_finished = asyncio.Event()

    async def operation() -> None:
        try:
            await asyncio.Event().wait()
        finally:
            operation_finished.set()

    task = asyncio.create_task(race_with_cancel(operation(), token))
    await asyncio.sleep(0)
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task
    assert operation_finished.is_set()
