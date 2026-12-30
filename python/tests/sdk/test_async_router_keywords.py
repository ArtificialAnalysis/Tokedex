"""Client-first async authoring preserves canonical requests and stream ownership."""

from __future__ import annotations

import asyncio
import copy
import json
from collections.abc import AsyncIterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import httpx2
import pytest
from pydantic import BaseModel
from tests.conftest import CallClock
from tests.engine.support import omit_installed_router_rows
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex import run_tools, stream_tools
from tokedex.catalogue import load_runtime
from tokedex.core.ir import CanonicalResponse
from tokedex.core.tools import tool
from tokedex.engine.runtime import CallOptions, CompiledEngine
from tokedex.sdk._native_resources import AsyncResponsesResource
from tokedex.sdk._streams import AsyncOwner
from tokedex.sdk.async_router import (
    AsyncRouter,
    AsyncStream,
    RouterCustomModel,
)


@pytest.fixture
def compiled_runtime(monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = load_runtime()
    runtime["compiled"] = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)


def _completion() -> dict[str, Any]:
    return {
        "id": "fixture-response",
        "choices": [{"message": {"content": "hello"}, "finish_reason": "stop"}],
    }


class _BlockingBody(httpx2.AsyncByteStream):
    def __init__(self) -> None:
        self.reads = 0
        self.waiting = asyncio.Event()
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        self.reads += 1
        frame = {"id": "fixture-response", "choices": [{"index": 0, "delta": {"content": "hello"}}]}
        yield ("data: " + json.dumps(frame) + "\n\n").encode()
        self.reads += 1
        self.waiting.set()
        await asyncio.Event().wait()

    async def aclose(self) -> None:
        self.closed = True


@pytest.mark.parametrize("shutdown", ["context", "client", "explicit"])
async def test_stream_cleanup_cancels_active_reads_without_prefetch(shutdown: str) -> None:
    body = _BlockingBody()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, headers={"content-type": "text/event-stream"}, stream=body)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = AsyncRouter(
            credentials={},
            http_client=client,
            custom_models=[RouterCustomModel("fixture-model", "https://fixture.invalid")],
        )
        stream = router.chat.completions.stream(
            model="fixture-model", messages=[{"role": "user", "content": "hello"}]
        )
        assert body.reads == 0
        assert await next_text(stream) == "hello"
        await asyncio.sleep(0)
        assert body.reads == 1
        pending = asyncio.create_task(anext(stream))
        await asyncio.wait_for(body.waiting.wait(), HANG_LIMIT_SECONDS)
        if shutdown == "context":
            async with stream:
                pass
        elif shutdown == "client":
            await asyncio.wait_for(router.aclose(), HANG_LIMIT_SECONDS)
        else:
            await asyncio.wait_for(stream.aclose(), HANG_LIMIT_SECONDS)
        with pytest.raises(asyncio.CancelledError):
            await pending
        assert body.closed and not client.is_closed
        with pytest.raises(StopAsyncIteration):
            await anext(stream)
        await router.aclose()
        await router.aclose()


async def test_closed_router_rejects_calls_with_borrowed_open_client() -> None:
    async with httpx2.AsyncClient() as client:
        router = AsyncRouter(credentials={}, http_client=client)
        await router.aclose()
        assert not client.is_closed
        with pytest.raises(RuntimeError, match="closed"):
            await router.chat.completions.create(
                model="fixture", messages=[{"role": "user", "content": "hello"}]
            )
        with pytest.raises(RuntimeError, match="closed"):
            await router.responses.create(model="fixture", input="hello")
        with pytest.raises(RuntimeError, match="closed"):
            router.responses.stream(model="fixture", input="hello")
        with pytest.raises(RuntimeError, match="closed"):
            stream_tools(router, "hello", model="fixture", tools=[])


@pytest.mark.parametrize("operation", ["run", "run_stream"])
async def test_helper_resources_accept_shared_direct_call_controls(
    operation: str, compiled_runtime: None, call_clock: CallClock
) -> None:
    observed: list[Any] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        text = '{"value":"hello"}'
        body = json.loads(request.content)
        if body.get("stream"):
            frame = {
                "id": "fixture-response",
                "choices": [{"index": 0, "delta": {"content": text}, "finish_reason": "stop"}],
            }
            return httpx2.Response(200, text="data: " + json.dumps(frame) + "\n\ndata: [DONE]\n\n")
        result = _completion()
        result["choices"][0]["message"]["content"] = text
        return httpx2.Response(200, json=result)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={"OPENAI_API_KEY": "fixture-key"},
            http_client=client,
        ) as router:
            if operation == "run":
                result = await run_tools(
                    router,
                    "hello",
                    model="fixture-alpha",
                    tools=[],
                    timeout_ms=1000,
                    on_fidelity_decision=observed.append,
                )
                assert result.final_response.text == '{"value":"hello"}'
                with pytest.raises(TypeError, match="unexpected keyword argument 'call_options'"):
                    await cast(Any, run_tools)(
                        router,
                        "hello",
                        model="fixture-alpha",
                        tools=[],
                        call_options=CallOptions(),
                        timeout_ms=1000,
                    )
            else:
                async with stream_tools(
                    router,
                    "hello",
                    model="fixture-alpha",
                    tools=[],
                    timeout_ms=1000,
                    on_fidelity_decision=observed.append,
                ) as stream:
                    events = [event async for event in stream]
                assert events[-1].type == "run.completed"
                with pytest.raises(TypeError, match="unexpected keyword argument 'call_options'"):
                    cast(Any, stream_tools)(
                        router,
                        "hello",
                        model="fixture-alpha",
                        tools=[],
                        call_options=CallOptions(),
                        timeout_ms=1000,
                    )
    assert observed


def test_async_router_rejects_sync_http_client() -> None:
    with httpx2.Client() as client:
        with pytest.raises(TypeError, match="use Router"):
            cast(Any, AsyncRouter)(http_client=client)
        assert not client.is_closed


@pytest.mark.parametrize("surface", ["chat", "responses", "parse", "run"])
async def test_client_close_cancels_and_drains_buffered_requests(
    surface: str, compiled_runtime: None
) -> None:
    class Answer(BaseModel):
        value: str

    entered = asyncio.Event()
    cleaned = asyncio.Event()

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        entered.set()
        try:
            await asyncio.Event().wait()
            raise AssertionError("waiting request must be cancelled")
        finally:
            await asyncio.sleep(0)
            cleaned.set()

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = AsyncRouter(
            credentials={"OPENAI_API_KEY": "fixture-key"},
            http_client=client,
            custom_models=[
                RouterCustomModel(
                    "fixture-native-response",
                    "https://fixture.invalid",
                    protocol="openai.responses",
                )
            ],
        )

        async def request() -> None:
            if surface == "chat":
                await router.chat.completions.create(
                    model="fixture-alpha", messages=[{"role": "user", "content": "hello"}]
                )
            elif surface == "responses":
                await router.responses.create(model="fixture-native-response", input="hello")
            elif surface == "parse":
                await router.responses.parse(
                    model="fixture-native-response", input="hello", text_format=Answer
                )
            else:
                await run_tools(router, "hello", model="fixture-alpha", tools=[])

        pending = asyncio.create_task(request())
        await asyncio.wait_for(entered.wait(), HANG_LIMIT_SECONDS)
        await asyncio.wait_for(router.aclose(), HANG_LIMIT_SECONDS)
        assert cleaned.is_set() and pending.done()
        with pytest.raises(asyncio.CancelledError):
            await pending
        assert not client.is_closed


async def test_client_close_keeps_ownership_while_run_waits_for_tool(
    compiled_runtime: None,
) -> None:
    class Arguments(BaseModel):
        pass

    entered, cleaned = asyncio.Event(), asyncio.Event()

    async def execute(arguments: Arguments) -> str:
        entered.set()
        try:
            await asyncio.Event().wait()
            return "unreachable"
        finally:
            await asyncio.sleep(0)
            cleaned.set()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200,
            json={
                "id": "fixture-response",
                "choices": [
                    {
                        "message": {
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "fixture-call",
                                    "type": "function",
                                    "function": {"name": "wait", "arguments": "{}"},
                                }
                            ],
                        },
                        "finish_reason": "tool_calls",
                    }
                ],
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = AsyncRouter(credentials={"OPENAI_API_KEY": "fixture-key"}, http_client=client)
        pending = asyncio.create_task(
            run_tools(
                router,
                "hello",
                model="fixture-alpha",
                tools=[tool("wait", "Wait", parameters=Arguments, execute=execute)],
            )
        )
        await asyncio.wait_for(entered.wait(), HANG_LIMIT_SECONDS)
        await asyncio.wait_for(router.aclose(), HANG_LIMIT_SECONDS)
        assert cleaned.is_set()
        with pytest.raises(asyncio.CancelledError):
            await pending
        assert not client.is_closed


async def test_closing_from_active_callback_refuses_instead_of_deadlocking() -> None:
    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=_completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={},
            http_client=client,
            custom_models=[RouterCustomModel("fixture-model", "https://fixture.invalid")],
        ) as router:

            async def callback(decision: Any) -> None:
                await router.aclose()

            with pytest.raises(RuntimeError, match="own active callback"):
                await asyncio.wait_for(
                    router.chat.completions.create(
                        model="fixture-model",
                        messages=[{"role": "user", "content": "hello"}],
                        admit_fidelity=callback,
                    ),
                    HANG_LIMIT_SECONDS,
                )


@pytest.mark.parametrize("failure", [KeyboardInterrupt("fixture"), SystemExit("fixture")])
async def test_child_stream_tasks_preserve_baseexception_identity(failure: BaseException) -> None:
    async def events() -> AsyncIterator[str]:
        raise failure
        yield "unreachable"

    stream = AsyncStream(events(), lambda: None)
    with pytest.raises(type(failure)) as caught:
        await anext(stream)
    assert caught.value is failure


@pytest.mark.parametrize("failure", [KeyboardInterrupt("fixture"), SystemExit("fixture")])
async def test_child_request_tasks_preserve_baseexception_identity(failure: BaseException) -> None:
    async def create(request: Any, options: Any, **kwargs: Any) -> CanonicalResponse:
        raise failure

    responses = AsyncResponsesResource(
        cast(CompiledEngine, SimpleNamespace(create=create)), AsyncOwner()
    )
    with pytest.raises(type(failure)) as caught:
        await responses.create(model="fixture-model", input="hello")
    assert caught.value is failure


async def test_natural_async_exhaustion_reports_close_failure() -> None:
    failure = ValueError("fixture close failed")

    class Empty(AsyncIterator[str]):
        async def __anext__(self) -> str:
            raise StopAsyncIteration

        async def aclose(self) -> None:
            raise failure

    with pytest.raises(ValueError) as caught:
        await anext(AsyncStream(Empty(), lambda: None))
    assert caught.value is failure


async def next_text(stream: AsyncIterator[Any]) -> str:
    async for chunk in stream:
        if chunk.choices and chunk.choices[0].delta.content:
            return chunk.choices[0].delta.content
    raise AssertionError("stream ended before text")
