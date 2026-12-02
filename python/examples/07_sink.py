"""LoggingSink — structured lifecycle events (metadata only)."""

from __future__ import annotations

import asyncio
import os

from tokedex.core import LoggingSink, Route, chat, create_router
from tokedex.providers.openai import openai


async def main() -> None:
    # LoggingSink emits one JSON line per lifecycle event:
    #   {"event":"request_start", ...}  →  {"event":"response", ...}
    router = create_router(
        routes=[
            Route(
                provider=openai(api_key=os.environ["OPENAI_API_KEY"]),
                model="gpt-6-luna",
            )
        ],
        sinks=[LoggingSink()],
    )
    await chat(router, 'Reply with exactly the word "hello".')


if __name__ == "__main__":
    asyncio.run(main())
