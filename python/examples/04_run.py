"""run() + tool() — bounded multi-step tool-calling round-trip."""

from __future__ import annotations

import asyncio
import os

from pydantic import BaseModel

from tokedex.core import Route, create_router, run, tool
from tokedex.providers.openai import openai


class CityArgs(BaseModel):
    city: str


async def main() -> None:
    router = create_router(
        routes=[
            Route(
                # gpt-6-luna takes tools on Chat Completions only with reasoning effort "none".
                provider=openai(
                    api_key=os.environ["OPENAI_API_KEY"],
                    default_args={"reasoning_effort": "none"},
                ),
                model="gpt-6-luna",
            )
        ],
    )
    get_weather = tool(
        "get_weather",
        "Get the current weather for a city.",
        parameters=CityArgs,
        # Real tools fetch external data; hardcoded here for demo determinism.
        execute=lambda args: f"It is 72°F and sunny in {args.city}.",
    )
    result = await run(
        router,
        "What is the weather in Tokyo? Answer in one sentence.",
        tools=[get_weather],
    )
    print(result.final_response.text)


if __name__ == "__main__":
    asyncio.run(main())
