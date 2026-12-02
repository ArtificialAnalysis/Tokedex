"""structured() — pydantic-typed JSON output."""

from __future__ import annotations

import asyncio
import os

from pydantic import BaseModel, Field

from tokedex.core import Route, create_router, structured
from tokedex.providers.openai import openai


class Country(BaseModel):
    capital: str
    population: int
    country_code: str = Field(min_length=2, max_length=2)


async def main() -> None:
    router = create_router(
        routes=[
            Route(
                provider=openai(api_key=os.environ["OPENAI_API_KEY"]),
                model="gpt-6-luna",
            )
        ],
    )
    out = await structured(
        router,
        "What is the capital of France? Include population and ISO 3166-1 alpha-2 country code.",
        schema=Country,
    )
    print(out.parsed)


if __name__ == "__main__":
    asyncio.run(main())
