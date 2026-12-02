"""run_stream() — tool lifecycle events plus typed terminal output."""

from __future__ import annotations

import asyncio
import os

from pydantic import BaseModel, ConfigDict

from tokedex.core import Route, aclose_router, create_router, run_stream, tool
from tokedex.providers.openai import openai


class CityArgs(BaseModel):
    city: str


class WeatherSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")

    city: str
    summary: str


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
        ]
    )
    get_weather = tool(
        "get_weather",
        "Get the current weather for a city.",
        parameters=CityArgs,
        execute=lambda args: f"It is 72°F and sunny in {args.city}.",
    )

    try:
        async for event in run_stream(
            router,
            "What is the weather in Tokyo?",
            tools=[get_weather],
            output_schema=WeatherSummary,
        ):
            if (
                event.type == "model.delta"
                and event.phase == "agent"
                and event.delta.text is not None
            ):
                print(event.delta.text, end="", flush=True)
            elif event.type == "tool.completed":
                print(f"\n{event.tool_call.name} -> {event.result}")
            elif event.type == "run.completed":
                if event.result.termination_reason == "completed":
                    print(f"\nValidated output: {event.result.output.summary}")
                else:
                    print("\nThe run exhausted its step budget before finalization.")
            elif event.type == "run.failed":
                raise RuntimeError(event.error.message)
            elif event.type == "run.cancelled":
                raise RuntimeError(event.error.message)
    finally:
        await aclose_router(router)


if __name__ == "__main__":
    asyncio.run(main())
