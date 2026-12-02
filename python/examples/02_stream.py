"""stream_text() — string fragments as they arrive."""

from __future__ import annotations

import asyncio
import os
import sys

from tokedex.core import Route, create_router
from tokedex.providers.openai import openai
from tokedex.stream_utils import stream_text


async def main() -> None:
    router = create_router(
        routes=[
            Route(
                provider=openai(api_key=os.environ["OPENAI_API_KEY"]),
                model="gpt-6-luna",
            )
        ],
    )
    async for chunk in stream_text(router, "Count from one to ten, comma-separated."):
        sys.stdout.write(chunk)
    sys.stdout.write("\n")


if __name__ == "__main__":
    asyncio.run(main())
