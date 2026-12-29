"""Blocking native methods retain overloads, generic helper inference and keyword validation."""

# pyright: reportUnnecessaryTypeIgnoreComment=true

from typing import assert_type

import httpx2
from pydantic import BaseModel

from tokedex import Router, RouterOptions, SyncStream, run_tools
from tokedex.core.run import (
    PlainRunResult,
    RunIncompleteResult,
    RunMaxStepsResult,
    RunResultWithOutput,
)
from tokedex.sdk.wire import (
    ChatCompletion,
    ChatCompletionChunk,
    Limits,
    Message,
    MessageStreamEvent,
    MessageTokenCount,
    ModelDiscovery,
    ParsedResponse,
    Response,
    ResponseStreamEvent,
)


class Answer(BaseModel):
    value: str


def check_sync_client(client: httpx2.Client) -> None:
    router = Router(http_client=client)
    assert_type(Router(RouterOptions(http_client=client)), Router)
    assert_type(router.models.discover(), ModelDiscovery)
    assert_type(router.limits.retrieve(), Limits)
    assert_type(router.responses.create(model="fixture", input="hello"), Response)
    assert_type(
        router.responses.create(model="fixture", input="hello", stream=True),
        SyncStream[ResponseStreamEvent],
    )
    assert_type(
        router.messages.create(
            model="fixture", messages=[{"role": "user", "content": "hello"}], max_tokens=64
        ),
        Message,
    )
    assert_type(
        router.messages.stream(
            model="fixture", messages=[{"role": "user", "content": "hello"}], max_tokens=64
        ),
        SyncStream[MessageStreamEvent],
    )
    assert_type(
        router.messages.count_tokens(
            model="fixture", messages=[{"role": "user", "content": "hello"}]
        ),
        MessageTokenCount,
    )
    assert_type(
        router.chat.completions.create(
            model="fixture", messages=[{"role": "user", "content": "hello"}]
        ),
        ChatCompletion,
    )
    assert_type(
        router.chat.completions.stream(
            model="fixture", messages=[{"role": "user", "content": "hello"}]
        ),
        SyncStream[ChatCompletionChunk],
    )
    assert_type(
        router.responses.parse(input="hello", model="fixture", text_format=Answer),
        ParsedResponse[Answer],
    )
    assert_type(run_tools(router, "hello", model="fixture", tools=[]), PlainRunResult)
    assert_type(
        run_tools(router, "hello", model="fixture", tools=[], output_schema=Answer),
        RunResultWithOutput[Answer] | RunMaxStepsResult | RunIncompleteResult,
    )
    router.responses.create(model="fixture", input="hello", store="yes")  # pyright: ignore
    router.messages.count_tokens(
        model="fixture",
        messages=[{"role": "unknown", "content": "hello"}],  # pyright: ignore
    )
    router.chat.completions.create(model="fixture", messages=[], max_completion_tokens="many")  # pyright: ignore
    router.responses.parse(input="hello", model="fixture", text_format=Answer, temprature=1)  # pyright: ignore
    run_tools(router, "hello", model="fixture", tools=[], max_step=2)  # pyright: ignore
