"""Public native and compiled streams preserve transport errors and release bodies."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from typing import Any, Literal, cast

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.core import (
    CancelToken,
    ChatRequest,
    NetworkError,
    Provider,
    ProviderError,
    RequestContext,
    UserMessage,
)
from tokedex.core.ir import CanonicalResponseRequest
from tokedex.core.provider import RespondFn, ResponseStreamFn, StreamFn
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.runtime import CallDeadline, CallOptions
from tokedex.providers.anthropic import anthropic
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible
from tokedex.sdk import RouterCustomModel

# Only catches a hang. The first canonical call also loads its schema validator,
# which can outlast a tight budget on a busy runner.
HANG_LIMIT_SECONDS = 5

Family = Literal["chat", "responses", "messages", "google"]
FAMILIES: list[Family] = ["chat", "responses", "messages", "google"]
REQUEST = ChatRequest(model="fixture", messages=[UserMessage(content="hi")], max_output_tokens=128)


def provider_for(family: Family, client: httpx2.AsyncClient) -> Provider:
    if family == "chat":
        return openai_compatible(
            name="fixture", base_url="https://fixture.test", http_client=client
        )
    if family == "responses":
        return openai(api_key="fixture-key", http_client=client)
    if family == "messages":
        return anthropic(api_key="fixture-key", http_client=client)
    return google(api_key="fixture-key", http_client=client)


async def native_stream(
    provider: Provider, family: Family, context: RequestContext
) -> AsyncIterator[str]:
    if family == "responses":
        stream_events = cast(ResponseStreamFn, getattr(provider, "stream_events"))
        async for wrapped in stream_events(
            CanonicalResponseRequest(model="fixture", input="hi"), context
        ):
            if wrapped.event.type == "response.output_text.delta":
                assert wrapped.event.delta is not None
                yield wrapped.event.delta
    else:
        stream = cast(StreamFn, getattr(provider, "stream"))
        async for delta in stream(REQUEST, context):
            yield delta.text or ""


async def buffered(provider: Provider, family: Family, context: RequestContext) -> object:
    if family == "responses":
        invoke = cast(RespondFn, getattr(provider, "invoke"))
        return await invoke(CanonicalResponseRequest(model="fixture", input="hi"), context)
    return await provider.chat(REQUEST, context)


def first_text(family: Family) -> bytes:
    def frame(value: object) -> str:
        return "data: " + json.dumps(value) + "\n\n"

    if family == "chat":
        return frame(
            {
                "id": "native",
                "model": "fixture",
                "choices": [{"index": 0, "delta": {"content": "partial"}}],
            }
        ).encode()
    if family == "google":
        return frame(
            {
                "responseId": "native",
                "modelVersion": "fixture",
                "candidates": [
                    {"index": 0, "content": {"role": "model", "parts": [{"text": "partial"}]}}
                ],
            }
        ).encode()
    records: list[dict[str, Any]]
    if family == "messages":
        records = [
            {
                "type": "message_start",
                "message": {
                    "id": "native",
                    "type": "message",
                    "role": "assistant",
                    "model": "fixture",
                    "content": [],
                    "usage": {"input_tokens": 1, "output_tokens": 0},
                },
            },
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": ""},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "partial"},
            },
        ]
    else:
        message: dict[str, Any] = {
            "type": "message",
            "id": "message",
            "role": "assistant",
            "status": "in_progress",
            "content": [],
        }
        records = [
            {
                "type": "response.created",
                "sequence_number": 0,
                "response": {
                    "id": "native",
                    "object": "response",
                    "model": "fixture",
                    "status": "in_progress",
                    "output": [],
                },
            },
            {
                "type": "response.output_item.added",
                "sequence_number": 1,
                "output_index": 0,
                "item": message,
            },
            {
                "type": "response.content_part.added",
                "sequence_number": 2,
                "output_index": 0,
                "item_id": "message",
                "content_index": 0,
                "part": {"type": "output_text", "text": "", "annotations": []},
            },
            {
                "type": "response.output_text.delta",
                "sequence_number": 3,
                "output_index": 0,
                "item_id": "message",
                "content_index": 0,
                "delta": "partial",
                "logprobs": [],
            },
        ]
    return "".join(frame(record) for record in records).encode()


class Body(httpx2.AsyncByteStream):
    def __init__(self, error: Exception | None, prefix: bytes = b"", *, blocked: bool = False):
        self.error, self.prefix, self.blocked = error, prefix, blocked
        self.read_started = asyncio.Event()
        self.release = asyncio.Event()
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        if self.prefix:
            yield self.prefix
        self.read_started.set()
        if self.blocked:
            await self.release.wait()
        if self.error:
            raise self.error

    async def aclose(self) -> None:
        self.closed = True


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize(
    ("status", "after_text", "fault", "expected"),
    [
        (503, False, "timeout", "Timeout"),
        (503, False, "truncated", "Other"),
        (200, False, "timeout", "Timeout"),
        (200, True, "timeout", "Timeout"),
        (200, False, "truncated", "Other"),
    ],
)
async def test_stream_body_failures_are_typed_and_close_the_response(
    family: Family, status: int, after_text: bool, fault: str, expected: str
) -> None:
    error = (
        httpx2.ReadTimeout("fixture")
        if fault == "timeout"
        else httpx2.RemoteProtocolError("fixture")
    )
    body = Body(error, first_text(family) if after_text else b"")
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(status, headers={"content-type": "text/event-stream"}, stream=body)

    text = ""
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = provider_for(family, client)
        with pytest.raises(NetworkError) as caught:
            async for delta in native_stream(
                provider, family, RequestContext(cancel=CancelToken())
            ):
                text += delta
    assert caught.value.data.subkind == expected
    assert body.closed and len(sent) == 1
    assert text == ("partial" if after_text else "")


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("hard", [False, True], ids=["token", "task"])
async def test_stream_error_body_cancellation_releases_without_upstream_progress(
    family: Family, hard: bool
) -> None:
    body = Body(None, blocked=True)
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(503, stream=body)

    token = CancelToken()
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = provider_for(family, client)

        async def consume() -> None:
            async for _ in native_stream(provider, family, RequestContext(cancel=token)):
                pytest.fail("an error response cannot emit a delta")

        task = asyncio.create_task(consume())
        await asyncio.wait_for(body.read_started.wait(), HANG_LIMIT_SECONDS)
        if hard:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            token.abort()
            with pytest.raises(NetworkError) as caught:
                await asyncio.wait_for(task, HANG_LIMIT_SECONDS)
            assert caught.value.data.subkind == "Abort"
    assert body.closed and not body.release.is_set() and len(sent) == 1


@pytest.mark.parametrize("family", FAMILIES)
async def test_stream_before_headers_timeout_keeps_its_typed_classification(family: Family) -> None:
    def upstream(request: httpx2.Request) -> httpx2.Response:
        raise httpx2.ReadTimeout("fixture", request=request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        with pytest.raises(NetworkError) as caught:
            async for _ in native_stream(
                provider_for(family, client), family, RequestContext(cancel=CancelToken())
            ):
                pytest.fail("no headers or body arrived")
    assert caught.value.data.subkind == "Timeout"


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("cancel", [False, True], ids=["timeout", "token"])
async def test_buffered_error_body_controls_remain_typed_and_closed(
    family: Family, cancel: bool
) -> None:
    body = Body(None if cancel else httpx2.ReadTimeout("fixture"), blocked=cancel)
    token = CancelToken()
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(503, stream=body))
    ) as client:
        task = asyncio.create_task(
            buffered(provider_for(family, client), family, RequestContext(cancel=token))
        )
        if cancel:
            await asyncio.wait_for(body.read_started.wait(), HANG_LIMIT_SECONDS)
            token.abort()
        with pytest.raises(NetworkError) as caught:
            await asyncio.wait_for(task, HANG_LIMIT_SECONDS)
    assert caught.value.data.subkind == ("Abort" if cancel else "Timeout")
    assert body.closed


@pytest.mark.parametrize("family", FAMILIES)
async def test_complete_error_body_keeps_http_classification_and_cleanup(family: Family) -> None:
    body = Body(None, b'{"error":{"message":"temporary"}}')
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(503, stream=body))
    ) as client:
        with pytest.raises(ProviderError) as caught:
            async for _ in native_stream(
                provider_for(family, client), family, RequestContext(cancel=CancelToken())
            ):
                pytest.fail("an HTTP error cannot emit a delta")
    assert caught.value.data.subkind == "ServiceUnavailable"
    assert body.closed


@pytest.mark.parametrize("resource", ["chat", "responses"])
@pytest.mark.parametrize("phase", ["error-timeout", "error-cancel", "after-text-timeout"])
async def test_compiled_stream_preserves_transport_failure_and_single_dispatch(
    resource: str, phase: str
) -> None:
    cancel = phase == "error-cancel"
    body = Body(
        None if cancel else httpx2.ReadTimeout("fixture"),
        first_text("chat") if phase == "after-text-timeout" else b"",
        blocked=cancel,
    )
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200 if phase == "after-text-timeout" else 503, stream=body)

    token = CancelToken()
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={},
            http_client=client,
            custom_models=[RouterCustomModel("fixture", "https://fixture.test")],
        ) as router:

            async def consume() -> None:
                stream = (
                    helper_lane(
                        router,
                        ChatRequest.model_validate(REQUEST).model,
                        CallOptions(cancel=token),
                        deadline=CallDeadline(None, token),
                    ).stream(ChatRequest.model_validate(REQUEST), None, None)
                    if resource == "chat"
                    else router.stream(
                        {"model": "fixture", "input": "hi"}, CallOptions(cancel=token)
                    )
                )
                async for _ in stream:
                    pass

            task = asyncio.create_task(consume())
            if cancel:
                await asyncio.wait_for(body.read_started.wait(), HANG_LIMIT_SECONDS)
                token.abort()
            with pytest.raises(NetworkError) as caught:
                await asyncio.wait_for(task, HANG_LIMIT_SECONDS)
    assert caught.value.data.subkind == ("Abort" if cancel else "Timeout")
    assert body.closed and len(sent) == 1
