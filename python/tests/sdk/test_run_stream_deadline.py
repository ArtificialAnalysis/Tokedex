"""Deferred stream consumption must not spend the run's execution budget."""

from __future__ import annotations

import json
from types import SimpleNamespace

import httpx2
import pytest

from tokedex import stream_tools
from tokedex.core import CancelToken
from tokedex.sdk import AsyncRouter, Router, RouterCustomModel


@pytest.mark.parametrize("cancelled", [False, True])
@pytest.mark.parametrize("synchronous", [False, True])
async def test_run_stream_timeout_starts_on_first_read(
    synchronous: bool, cancelled: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = [0.0]
    monkeypatch.setattr("tokedex.engine.runtime.time", SimpleNamespace(monotonic=lambda: clock[0]))
    requests: list[httpx2.Request] = []
    cancel = CancelToken()

    def before_read() -> None:
        assert not requests
        clock[0] = 2.0
        if cancelled:
            cancel.abort()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        frame = {
            "id": "fixture-response",
            "choices": [{"index": 0, "delta": {"content": "hello"}, "finish_reason": "stop"}],
        }
        return httpx2.Response(200, text="data: " + json.dumps(frame) + "\n\ndata: [DONE]\n\n")

    models = [RouterCustomModel("fixture-model", "https://fixture.invalid")]
    if synchronous:
        with httpx2.Client(transport=httpx2.MockTransport(upstream)) as client:
            with Router(credentials={}, custom_models=models, http_client=client) as router:
                stream = stream_tools(
                    router, "hello", model="fixture-model", tools=[], timeout_ms=1000, cancel=cancel
                )
                before_read()
                with stream:
                    events = list(stream)
    else:
        async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as async_client:
            async with AsyncRouter(
                credentials={}, custom_models=models, http_client=async_client
            ) as async_router:
                async_stream = stream_tools(
                    async_router,
                    "hello",
                    model="fixture-model",
                    tools=[],
                    timeout_ms=1000,
                    cancel=cancel,
                )
                before_read()
                async with async_stream:
                    events = [event async for event in async_stream]
    assert len(requests) == (0 if cancelled else 1)
    assert events[-1].type == ("run.cancelled" if cancelled else "run.completed")
