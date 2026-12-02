"""Close delegated async iterators without replacing an active failure."""

from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import asynccontextmanager
from typing import TypeVar

T = TypeVar("T")


@asynccontextmanager
async def closing_stream(iterator: AsyncIterator[T]) -> AsyncGenerator[AsyncIterator[T], None]:
    failed = False
    try:
        yield iterator
    except BaseException as error:
        failed = not isinstance(error, GeneratorExit)
        raise
    finally:
        close = getattr(iterator, "aclose", None)
        if close is not None:
            try:
                await close()
            except BaseException:
                if not failed:
                    raise
