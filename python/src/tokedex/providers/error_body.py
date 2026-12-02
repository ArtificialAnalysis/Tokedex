"""A failed provider response's body, read bounded.

A failed body is classification evidence only, so a large or slow one is never buffered or
waited on: at most 8 KiB within 250 ms, as TypeScript's ``readBoundedResponseBody`` reads it.
"""

from __future__ import annotations

import asyncio

import httpx2

MAX_ERROR_BODY_BYTES = 8 * 1024
ERROR_BODY_READ_DEADLINE_S = 0.25


async def read_error_body(response: httpx2.Response) -> tuple[bytes, bool]:
    """At most ``MAX_ERROR_BODY_BYTES`` of a failed response, read within the deadline, and
    whether that is the whole body. A failed body is classification evidence only, so a large
    or slow one is never buffered or waited on, as TypeScript's bounded read does."""
    chunks: list[bytes] = []
    size = 0

    async def read() -> bool:
        nonlocal size
        async for chunk in response.aiter_bytes():
            # One byte past the preview is enough to know the body is incomplete.
            kept = chunk[: MAX_ERROR_BODY_BYTES + 1 - size]
            chunks.append(kept)
            size += len(kept)
            if size > MAX_ERROR_BODY_BYTES:
                return False
        return True

    try:
        complete = await asyncio.wait_for(read(), ERROR_BODY_READ_DEADLINE_S)
    except (TimeoutError, httpx2.HTTPError):
        complete = False
    return b"".join(chunks)[:MAX_ERROR_BODY_BYTES], complete


_BODY_HEADERS = frozenset({"content-encoding", "content-length", "transfer-encoding"})


async def bounded_failure(response: httpx2.Response) -> tuple[httpx2.Response, bool]:
    """A copy of an unread failed response holding only its bounded body, for a classifier
    that reads ``response.text``, and whether that body is whole."""
    body, complete = await read_error_body(response)
    # The bytes are already decoded and cut, so the copy carries no encoding or length of its own.
    headers = [
        (name, value)
        for name, value in response.headers.multi_items()
        if name.lower() not in _BODY_HEADERS
    ]
    copy = httpx2.Response(
        response.status_code, headers=headers, content=body, request=response.request
    )
    return copy, complete


__all__ = [
    "ERROR_BODY_READ_DEADLINE_S",
    "MAX_ERROR_BODY_BYTES",
    "bounded_failure",
    "read_error_body",
]
