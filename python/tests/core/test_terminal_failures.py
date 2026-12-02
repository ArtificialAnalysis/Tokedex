"""Terminal failures cannot become additional native work through routing hooks."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

import pytest

from tokedex.core import Route, chat, create_router, stream
from tokedex.core.errors import (
    DocumentInputError,
    DocumentInputErrorData,
    NetworkError,
    NetworkErrorData,
    ProviderErrorData,
    RouterError,
    ServerError,
)
from tokedex.core.hooks import Hooks, RetryDecision
from tokedex.core.provider import RequestContext, define_provider
from tokedex.core.retry import RetryPolicy
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("failure", ["cancel", "invalid-response", "document"])
async def test_terminal_failure_prevents_hook_retry_and_sibling_dispatch(
    streaming: bool, failure: str
) -> None:
    attempts: list[str] = []
    hooks: list[str] = []
    error: RouterError
    if failure == "cancel":
        error = NetworkError(
            NetworkErrorData(
                subkind="Abort", provider="fixture", model="first", message="cancelled"
            )
        )
    elif failure == "invalid-response":
        error = ServerError(
            ProviderErrorData(
                subkind="ServerError",
                provider="fixture",
                model="first",
                message="invalid",
                invalid_response=True,
            )
        )
    else:
        error = DocumentInputError(DocumentInputErrorData(reason="url-refused", message="refused"))

    async def call(request: ChatRequest, context: RequestContext) -> ChatResponse:
        attempts.append(request.model)
        raise error

    async def events(request: ChatRequest, context: RequestContext) -> AsyncIterator[ChatDelta]:
        await call(request, context)
        yield ChatDelta(text="unreachable")

    def retry(*args: Any) -> RetryDecision:
        hooks.append("retry")
        return RetryDecision()

    provider = define_provider(name="fixture", capabilities=["streaming"], chat=call, stream=events)
    router = create_router(
        routes=[Route(provider=provider, model="first"), Route(provider=provider, model="second")],
        retries=RetryPolicy(max_attempts=3),
        hooks=Hooks(on_error=[retry]),
    )
    with pytest.raises(type(error)) as caught:
        if streaming:
            _ = [delta async for delta in stream(router, "hello")]
        else:
            await chat(router, "hello")
    assert caught.value.data.kind == error.data.kind
    assert attempts == ["first"]
    assert not hooks
