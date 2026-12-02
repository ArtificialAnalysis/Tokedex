"""AsyncRouter — reuse a client and close a stream when stopping early."""

import asyncio

from tokedex import AsyncRouter


async def main() -> None:
    async with AsyncRouter() as router:
        response = await router.chat.completions.create(
            model="aa/cheapest",
            messages=[{"role": "user", "content": "Say hello."}],
        )
        print(response.choices[0].message.content)
        # Streams also support create(..., stream=True).
        async with router.chat.completions.stream(
            model="aa/cheapest",
            messages=[{"role": "user", "content": "Write a haiku."}],
        ) as chunks:
            async for chunk in chunks:
                text = "".join(choice.delta.content or "" for choice in chunk.choices)
                if text:
                    print(text, flush=True)
                    break  # The stream context closes the upstream after the first visible text.


if __name__ == "__main__":
    asyncio.run(main())
