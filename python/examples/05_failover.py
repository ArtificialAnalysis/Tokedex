"""Multi-route create_router() — failover on auth failure."""

from __future__ import annotations

import asyncio
import os

from tokedex.core import Route, chat, create_router
from tokedex.providers.openai import openai


async def main() -> None:
    # Route A's bad key returns 401 (Authentication) — non-retryable, so the
    # runner fails over to route B immediately. Deterministic by construction.
    router = create_router(
        routes=[
            Route(
                provider=openai(api_key="sk-deliberately-invalid"),
                model="gpt-6-luna",
            ),
            Route(
                provider=openai(api_key=os.environ["OPENAI_API_KEY"]),
                model="gpt-6-luna",
            ),
        ],
    )
    response = await chat(router, 'Reply with exactly the word "hello".')
    print(f"text:     {response.text}")
    print(f"provider: {response.provider}")


if __name__ == "__main__":
    asyncio.run(main())
