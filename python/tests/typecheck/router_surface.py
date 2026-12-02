"""Public constructor and helper arguments retain completion and static validation."""

# Each ignored error is an expected invalid call. Making an argument permissive
# causes an unnecessary-ignore diagnostic, so these also check negative cases.
# pyright: reportUnnecessaryTypeIgnoreComment=true

from __future__ import annotations

from typing import assert_type

import httpx2
from pydantic import BaseModel

from tokedex import run_tools, stream_tools
from tokedex.core.run import PlainRunResult, RunResultWithOutput
from tokedex.core.types import UserMessage
from tokedex.sdk import AsyncRouter, AsyncRouterOptions
from tokedex.sdk.wire import ParsedResponse


class Answer(BaseModel):
    value: str


async def check_router_arguments(client: httpx2.AsyncClient) -> None:
    router = AsyncRouter(credentials={}, http_client=client)
    _ = AsyncRouter(AsyncRouterOptions(http_client=client))
    _ = AsyncRouter(options=AsyncRouterOptions(http_client=client))
    _ = AsyncRouter(None, http_client=client)
    _ = AsyncRouter(http_clinet=client)  # pyright: ignore
    _ = AsyncRouter(http_client="invalid")  # pyright: ignore
    _ = AsyncRouterOptions(http_client=httpx2.Client())  # pyright: ignore[reportArgumentType]
    _ = AsyncRouter(AsyncRouterOptions(), http_client=client)  # pyright: ignore

    structured = await router.responses.parse(
        input="hello",
        model="fixture-model",
        text_format=Answer,
        temperature=0.5,
        timeout_ms=1000,
    )
    assert_type(structured, ParsedResponse[Answer])
    assert_type(structured.output_parsed, Answer | None)
    await router.responses.parse(
        model="fixture",
        input="hello",
        text_format=Answer,
        client_dialect_id="anthropic.messages",  # pyright: ignore[reportCallIssue]
    )
    await router.responses.parse(input=42, model="fixture", text_format=Answer)  # pyright: ignore
    await router.responses.parse(input="hello", model="fixture", text_format=Answer, temprature=1)  # pyright: ignore

    plain = await run_tools(router, "hello", model="fixture", tools=[], max_steps=2)
    assert_type(plain, PlainRunResult)
    result = await run_tools(
        router,
        [{"role": "user", "content": "hello"}],
        model="fixture-model",
        tools=[],
        output_schema=Answer,
        output_schema_name="answer",
        max_steps=2,
        top_p=0.9,
        stop_sequences=("stop",),
        stream_options={"include_usage": False},
        reasoning={"effort": "low"},
        request_id_override="fixture-request",
        timeout_ms=1000,
    )
    if result.termination_reason == "completed":
        assert_type(result, RunResultWithOutput[Answer])
        assert_type(result.output, Answer)
    await run_tools(router, "hello", model="fixture", tools=[], max_steps="2")  # pyright: ignore
    await run_tools(router, "hello", model="fixture", tools=[], max_step=2)  # pyright: ignore
    await run_tools(router, [42], model="fixture", tools=[])  # pyright: ignore
    await run_tools(router, "hello", model="fixture", tools=[], stream_options=42)  # pyright: ignore
    await run_tools(router, "hello", model="fixture", tools=[], reasoning="low")  # pyright: ignore
    _ = stream_tools(router, "hello", model="fixture", tools=[], sleep=None)  # pyright: ignore

    async for event in stream_tools(
        router,
        ({"role": "system", "content": "Be concise."}, UserMessage(content="hello")),
        model="fixture-model",
        tools=[],
        output_schema=Answer,
        max_steps=2,
        temperature=0.5,
        stream_options={"include_usage": False},
        reasoning={"effort": "low"},
        timeout_ms=1000,
    ):
        if event.type == "run.completed" and event.result.termination_reason == "completed":
            assert_type(event.result.output, Answer)
