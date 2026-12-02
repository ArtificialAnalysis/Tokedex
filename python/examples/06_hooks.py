"""Hooks — the built-in empty_response_patch plus your own on_pre_submit."""

from __future__ import annotations

import asyncio
import os

from tokedex.core import Hooks, Route, chat, create_router, empty_response_patch
from tokedex.core.hooks import HookCtx
from tokedex.core.types import ChatRequest
from tokedex.providers.openai import openai


def log_pre_submit(req: ChatRequest, _ctx: HookCtx) -> ChatRequest:
    print(f"[hook] submitting model={req.model}, messages={len(req.messages)}")
    return req


async def main() -> None:
    router = create_router(
        routes=[
            Route(
                provider=openai(api_key=os.environ["OPENAI_API_KEY"]),
                model="gpt-6-luna",
            )
        ],
        hooks=Hooks(on_pre_submit=[empty_response_patch(), log_pre_submit]),
    )
    response = await chat(router, 'Reply with exactly the word "hello".')
    print(response.text)


if __name__ == "__main__":
    asyncio.run(main())
