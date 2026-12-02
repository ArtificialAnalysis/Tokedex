"""Shared cancellation and JSON-wire helpers for provider transports."""

from __future__ import annotations

import asyncio
import inspect
import json
from collections.abc import Awaitable, Callable
from typing import TypeVar

from tokedex.core.provider import CancelToken

_T = TypeVar("_T")


class CancelTokenTriggered(Exception):
    """The explicit :class:`CancelToken` won an operation race."""


async def race_with_cancel(
    operation: Awaitable[_T],
    cancel: CancelToken,
    *,
    cleanup_abandoned: Callable[[_T], Awaitable[None] | None] | None = None,
) -> _T:
    """Race an operation against ``cancel`` without orphaning either task.

    Cancellation of the calling coroutine propagates normally. If an operation
    manages to produce a resource while being abandoned, ``cleanup_abandoned``
    disposes it before the exception leaves this function.
    """
    operation_task = asyncio.ensure_future(operation)
    cancel_task = asyncio.ensure_future(cancel.wait())
    try:
        done, _ = await asyncio.wait(
            {operation_task, cancel_task}, return_when=asyncio.FIRST_COMPLETED
        )
        if cancel_task in done:
            raise CancelTokenTriggered
        result = operation_task.result()
    except BaseException:
        operation_task.cancel()
        cancel_task.cancel()
        operation_result, _ = await asyncio.gather(
            operation_task, cancel_task, return_exceptions=True
        )
        if cleanup_abandoned is not None and not isinstance(operation_result, BaseException):
            cleanup_result = cleanup_abandoned(operation_result)
            if inspect.isawaitable(cleanup_result):
                await cleanup_result
        raise

    cancel_task.cancel()
    try:
        await asyncio.gather(cancel_task, return_exceptions=True)
    except BaseException:
        if cleanup_abandoned is not None:
            cleanup_result = cleanup_abandoned(result)
            if inspect.isawaitable(cleanup_result):
                await cleanup_result
        raise
    return result


def encode_json_body(body: object) -> bytes:
    """Serialize provider JSON with stable ``JSON.stringify``-style separators."""
    return json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
