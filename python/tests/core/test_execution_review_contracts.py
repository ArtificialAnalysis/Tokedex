"""Public execution preserves terminal input errors and stream ownership."""

from __future__ import annotations

from collections.abc import AsyncGenerator, AsyncIterator
from typing import cast

import httpx2
import pytest

from tokedex.core import (
    ChatLane,
    ResponseCallOptions,
    RetryPolicy,
    Route,
    create_router,
    respond,
    run_stream,
    stream,
    stream_response,
)
from tokedex.core.documents import prepare_document_parts
from tokedex.core.errors import (
    AuthenticationError,
    DocumentInputError,
    ProviderErrorData,
    RateLimitError,
)
from tokedex.core.ir import CanonicalResponseRequest, ModelInvocationResult, ModelStreamEvent
from tokedex.core.observers import RouterLifecycleEvent
from tokedex.core.provider import RequestContext, define_provider
from tokedex.core.run_stream import AnyRunEvent
from tokedex.core.stream import StreamCallOptions
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse, Usage


async def _unused_chat(request: ChatRequest, context: RequestContext) -> ChatResponse:
    raise AssertionError("this path must use the streaming or canonical strategy")


@pytest.mark.parametrize("streaming", [False, True])
async def test_canonical_document_refusal_is_terminal_before_failover_policy(
    streaming: bool,
) -> None:
    attempts: list[str] = []
    failovers: list[str] = []
    document_dispatches: list[httpx2.Request] = []

    def document(message: httpx2.Request) -> httpx2.Response:
        document_dispatches.append(message)
        raise AssertionError("the private document URL must be refused before HTTP")

    async def invoke(
        request: CanonicalResponseRequest, context: RequestContext
    ) -> ModelInvocationResult:
        attempts.append(request.model)
        if request.model == "first":
            await prepare_document_parts(
                request.model_dump(by_alias=True, exclude_unset=True),
                httpx2.MockTransport(document),
            )
        return ModelInvocationResult.model_validate(
            {
                "responses": [
                    {
                        "id": "response_sibling",
                        "object": "response",
                        "provider": "fixture",
                        "model": request.model,
                        "createdAt": 0,
                        "status": "completed",
                        "output": [],
                    }
                ],
                "coordinates": [{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
            }
        )

    async def events(
        request: CanonicalResponseRequest,
        context: RequestContext,
    ) -> AsyncIterator[ModelStreamEvent]:
        result = await invoke(request, context)
        response = result.responses[0]
        yield ModelStreamEvent.model_validate(
            {
                "responseIndex": 0,
                "inputIndex": 0,
                "candidateIndex": 0,
                "event": {
                    "type": "response.completed",
                    "responseId": response.id,
                    "sequenceNumber": 0,
                    "response": response.model_dump(by_alias=True, exclude_unset=True),
                },
            }
        )

    provider = define_provider(
        name="fixture",
        capabilities=[],
        chat=_unused_chat,
        invoke=invoke,
        stream_events=events,
    )
    router = create_router(
        routes=[Route(provider=provider, model="first"), Route(provider=provider, model="sibling")],
        retries=RetryPolicy(max_attempts=3),
    )

    def failover(error: object) -> bool:
        failovers.append("called")
        return True

    request = CanonicalResponseRequest(
        model="public",
        input=[
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_file",
                        "source": {"type": "url", "url": "https://127.0.0.1/private.pdf"},
                    }
                ],
            }
        ],
    )
    with pytest.raises(DocumentInputError) as caught:
        options = ResponseCallOptions(failover=failover)
        if streaming:
            assert not [event async for event in stream_response(router, request, options)]
        else:
            await respond(router, request, options)
    assert caught.value.data.reason == "url-refused"
    assert caught.value.data.path == "$.input[0].content[0]"
    assert attempts == ["first"]
    assert failovers == []
    assert document_dispatches == []


async def test_stream_end_observes_the_active_route_after_failover() -> None:
    lifecycle: list[RouterLifecycleEvent] = []
    attempts: list[str] = []

    async def events(request: ChatRequest, context: RequestContext) -> AsyncIterator[ChatDelta]:
        attempts.append(request.model)
        if request.model == "first":
            raise AuthenticationError(
                ProviderErrorData(
                    subkind="Authentication",
                    provider="fixture",
                    model=request.model,
                    message="refused",
                )
            )
        yield ChatDelta(text="selected sibling")
        yield ChatDelta(
            finish_reason="stop", usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2)
        )

    provider = define_provider(
        name="fixture",
        capabilities=["streaming"],
        chat=_unused_chat,
        stream=events,
    )
    router = create_router(
        routes=[Route(provider=provider, model="first"), Route(provider=provider, model="sibling")],
        observers=[lifecycle.append],
    )
    deltas = [delta async for delta in stream(router, "hello")]
    assert "".join(delta.text or "" for delta in deltas) == "selected sibling"
    assert attempts == ["first", "sibling"]
    assert [
        (event.model, event.route_index) for event in lifecycle if event.stage == "stream-end"
    ] == [
        ("first", 0),
        ("sibling", 1),
    ]
    assert all(event.route_index == 1 for event in lifecycle if event.model == "sibling")


async def test_closing_public_run_stream_closes_the_retained_chat_lane_iterator_inline() -> None:
    class TrackedDeltas:
        reads = 0
        closes = 0

        def __aiter__(self) -> AsyncIterator[ChatDelta]:
            return self

        async def __anext__(self) -> ChatDelta:
            self.reads += 1
            if self.reads > 1:
                raise AssertionError("closing the run must not read another provider delta")
            return ChatDelta(text="first delta")

        async def aclose(self) -> None:
            self.closes += 1

    retained = TrackedDeltas()

    def events(
        request: ChatRequest, options: StreamCallOptions | None, on_final_response: object
    ) -> AsyncIterator[ChatDelta]:
        return retained

    async def unused_call(request: ChatRequest, options: object) -> ChatResponse:
        raise AssertionError("run_stream must use the lane's stream")

    lane = ChatLane(provider="fixture", model="invented", chat=unused_call, stream=events)
    run = cast("AsyncGenerator[AnyRunEvent, None]", run_stream(lane, "hello", tools=[]))
    assert (await anext(run)).type == "model.started"
    delta = await anext(run)
    assert delta.type == "model.delta" and delta.delta.text == "first delta"
    await run.aclose()
    assert retained.closes == 1
    assert retained.reads == 1
    await run.aclose()
    assert retained.closes == 1


async def test_an_error_event_before_anything_is_committed_is_the_providers_classified_error() -> (
    None
):
    async def invoke(
        request: CanonicalResponseRequest, context: RequestContext
    ) -> ModelInvocationResult:
        raise AssertionError("streamed only")

    async def events(
        request: CanonicalResponseRequest, context: RequestContext
    ) -> AsyncIterator[ModelStreamEvent]:
        event: dict[str, object]
        if request.model == "first":
            event = {
                "type": "error",
                "responseId": "failed",
                "sequenceNumber": 0,
                "error": {"code": "rate_limit_error", "message": "provider response failed"},
            }
        else:
            event = {
                "type": "response.completed",
                "responseId": "served",
                "sequenceNumber": 0,
                "response": {
                    "id": "served",
                    "object": "response",
                    "provider": "fixture",
                    "model": request.model,
                    "createdAt": 0,
                    "status": "completed",
                    "output": [],
                },
            }
        yield ModelStreamEvent.model_validate(
            {"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0, "event": event}
        )

    provider = define_provider(
        name="fixture", capabilities=[], chat=_unused_chat, invoke=invoke, stream_events=events
    )
    options = ResponseCallOptions(
        classify_stream_failure=lambda error: (
            {"subkind": "RateLimit", "status_code": 429, "provider_type": error["code"]}
            if error.get("code") == "rate_limit_error"
            else None
        )
    )
    request = CanonicalResponseRequest(model="public", input="hello")
    both = create_router(
        routes=[Route(provider=provider, model="first"), Route(provider=provider, model="sibling")]
    )
    served = [event.event.type async for event in stream_response(both, request, options)]
    assert served == ["response.completed"], "the next route serves"
    alone = create_router(routes=[Route(provider=provider, model="first")])
    with pytest.raises(RateLimitError) as caught:
        assert not [event async for event in stream_response(alone, request, options)]
    data = caught.value.data
    assert (data.subkind, data.status_code, data.provider_type, data.provider) == (
        "RateLimit",
        429,
        "rate_limit_error",
        "fixture",
    )
