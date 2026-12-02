"""Async native resources and helper results retain static types without canonical SDK APIs."""

# pyright: reportUnnecessaryTypeIgnoreComment=true

from typing import assert_type

from pydantic import BaseModel

from tokedex import AsyncRouter, AsyncStream, run_tools
from tokedex.sdk.wire import (
    ChatCompletion,
    ChatCompletionChunk,
    Limits,
    Message,
    MessageStreamEvent,
    MessageTokenCount,
    ModelDiscovery,
    Response,
    ResponseStreamEvent,
)


class Answer(BaseModel):
    value: str


async def check_async_client(client: AsyncRouter) -> None:
    assert_type(await client.models.discover(), ModelDiscovery)
    assert_type(await client.limits.retrieve(), Limits)
    assert_type(await client.responses.create(model="fixture", input="hello"), Response)
    assert_type(
        client.responses.stream(model="fixture", input="hello"), AsyncStream[ResponseStreamEvent]
    )
    assert_type(
        await client.responses.create(model="fixture", input="hello", stream=True),
        AsyncStream[ResponseStreamEvent],
    )
    assert_type(
        await client.messages.create(
            model="fixture", messages=[{"role": "user", "content": "hello"}], max_tokens=64
        ),
        Message,
    )
    assert_type(
        client.messages.stream(
            model="fixture", messages=[{"role": "user", "content": "hello"}], max_tokens=64
        ),
        AsyncStream[MessageStreamEvent],
    )
    assert_type(
        await client.messages.count_tokens(
            model="fixture", messages=[{"role": "user", "content": "hello"}]
        ),
        MessageTokenCount,
    )
    assert_type(
        await client.chat.completions.create(
            model="fixture", messages=[{"role": "user", "content": "hello"}]
        ),
        ChatCompletion,
    )
    assert_type(
        client.chat.completions.stream(
            model="fixture", messages=[{"role": "user", "content": "hello"}]
        ),
        AsyncStream[ChatCompletionChunk],
    )
    structured = await client.responses.parse(input="hello", model="fixture", text_format=Answer)
    assert_type(structured.output_parsed, Answer | None)
    result = await run_tools(client, "hello", model="fixture", tools=[], output_schema=Answer)
    if result.termination_reason == "completed":
        assert_type(result.output, Answer)
    await client.responses.create(model="fixture", input="hello", store="yes")  # pyright: ignore
    await client.chat.completions.create(model="fixture", messages=[], max_completion_tokens="many")  # pyright: ignore
    await client.messages.create(model="fixture", messages=[])
    await client.responses.create(model="fixture", input="hello", secrets=object())  # pyright: ignore
    await client.chat.create(model="fixture", prompt="hello")  # pyright: ignore
    await client.canonical.responses.create(model="fixture", input="hello")  # pyright: ignore
