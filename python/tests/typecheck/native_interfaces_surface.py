"""Native resource results, event streams, and request keywords stay typed."""

# pyright: reportUnnecessaryTypeIgnoreComment=true

from collections import UserList
from typing import assert_type

from tokedex import AsyncRouter, Router
from tokedex.sdk._streams import AsyncStream
from tokedex.sdk._sync import SyncStream
from tokedex.sdk.wire import (
    ChatCompletion,
    ChatCompletionChunk,
    Message,
    MessageParam,
    MessageStreamEvent,
    Response,
    ResponseStreamEvent,
)


def synchronous(router: Router) -> None:
    assert_type(router.responses.create(model="example", input=[{"role": "user"}]), Response)
    assert_type(
        router.responses.create(model="example", input=[{"role": "user", "content": None}]),
        Response,
    )
    router.messages.create(model="example", messages=[], stream=None)  # pyright: ignore[reportArgumentType, reportCallIssue]
    router.responses.create(model="example", input=[{"role": "user", "content": 1}])  # pyright: ignore[reportArgumentType]
    sequence = UserList[MessageParam]([{"role": "user", "content": "hello"}])
    router.messages.create(model="example", messages=sequence, task_type="general")
    router.messages.create(
        model="example",
        messages=sequence,
        tool_choice={"type": "none", "disable_parallel_tool_use": False},
    )
    router.responses.create(model="example", input=[{"role": "not-a-role", "content": 123}])  # pyright: ignore[reportArgumentType]
    router.responses.create(model="example", tools=[{"type": "function", "name": 123}])  # pyright: ignore[reportArgumentType]
    router.chat.completions.create(
        model="example",
        messages=[],
        tools=[{"type": "function", "function": {"name": 123}}],  # pyright: ignore[reportArgumentType]
    )
    router.messages.create(model="example", messages=[], temperature=None)  # pyright: ignore[reportArgumentType]
    router.messages.create(model="example", messages=[], task_type="other")  # pyright: ignore[reportArgumentType]
    response = router.responses.create(model="example", input="hello", max_output_tokens=64)
    assert_type(response, Response)
    assert_type(response.output_text, str)
    assert_type(
        router.responses.create(model="example", input="hello", stream=True),
        SyncStream[ResponseStreamEvent],
    )
    message = router.messages.create(
        model="example", messages=[{"role": "user", "content": "hello"}], max_tokens=64
    )
    assert_type(message, Message)
    assert_type(
        router.messages.stream(
            model="example", messages=[{"role": "user", "content": "hello"}], max_tokens=64
        ),
        SyncStream[MessageStreamEvent],
    )
    chat = router.chat.completions.create(
        model="example", messages=[{"role": "user", "content": "hello"}]
    )
    assert_type(chat, ChatCompletion)
    assert_type(chat.choices[0].message.content, str | None)
    assert_type(
        router.chat.completions.create(model="example", messages=[], stream=True),
        SyncStream[ChatCompletionChunk],
    )
    router.responses.create(model="example", input="hello", max_output_tokens="many")  # pyright: ignore[reportArgumentType]
    router.messages.create(model="example", messages=[], max_tokens="many")  # pyright: ignore[reportArgumentType]
    router.chat.completions.create(model="example", messages=[], max_completion_tokens="many")  # pyright: ignore[reportArgumentType]
    router.responses.create(model="example", input="hello", unexpected=True)  # pyright: ignore[reportCallIssue]
    router.responses.create(model="example", input="hello", secrets=None)  # pyright: ignore[reportCallIssue]


async def asynchronous(router: AsyncRouter) -> None:
    assert_type(await router.responses.create(model="example", input="hello"), Response)
    assert_type(
        await router.responses.create(model="example", input="hello", stream=True),
        AsyncStream[ResponseStreamEvent],
    )
    assert_type(await router.messages.create(model="example", messages=[], max_tokens=64), Message)
    assert_type(
        await router.messages.create(model="example", messages=[], max_tokens=64, stream=True),
        AsyncStream[MessageStreamEvent],
    )
    assert_type(await router.chat.completions.create(model="example", messages=[]), ChatCompletion)
    assert_type(
        router.chat.completions.stream(model="example", messages=[]),
        AsyncStream[ChatCompletionChunk],
    )
