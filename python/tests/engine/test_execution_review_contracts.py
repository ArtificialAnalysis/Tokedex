"""Public execution keeps document transport, load, and failure ownership separate."""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, omit_installed_router_rows
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.catalogue import load_runtime
from tokedex.core.errors import ProviderError
from tokedex.core.ir import CanonicalResponse, output_text
from tokedex.engine import (
    ContinuationOptions,
    CustomModel,
    GatewayError,
    create_in_memory_continuation_lease_store,
)
from tokedex.engine.runtime import CallOptions
from tokedex.engine.state import InMemoryResponseContinuationStore, StoredContinuation

Json = dict[str, Any]


@pytest.fixture
def authority(monkeypatch: pytest.MonkeyPatch) -> Json:
    runtime = load_runtime()
    runtime["compiled"] = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return runtime["compiled"]


def _completion() -> Json:
    return {
        "id": "native-fixture",
        "choices": [
            {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
        ],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
    }


def _reply(request: httpx2.Request) -> httpx2.Response:
    if not json.loads(request.content).get("stream"):
        return httpx2.Response(200, json=_completion())
    chunks: list[Json] = [
        {
            "id": "native-fixture",
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": "ready"}}],
        },
        {"id": "native-fixture", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
    ]
    return httpx2.Response(
        200,
        headers={"content-type": "text/event-stream"},
        text="".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n",
    )


async def _call(router: ManagedEngine, streaming: bool, request: Json) -> CanonicalResponse:
    if not streaming:
        return await router.create(request, CallOptions())
    events = [event async for event in router.stream(request, CallOptions())]
    assert events[-1].type == "response.completed"
    assert events[-1].response is not None
    return events[-1].response


@pytest.mark.parametrize("streaming", [False, True])
async def test_plaintext_custom_chat_uses_only_the_provider_transport(streaming: bool) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return _reply(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            custom_models=[CustomModel("fixture-custom", "https://provider.example/v1")],
            http_client=client,
        ) as router:
            response = await _call(router, streaming, {"model": "fixture-custom", "input": "hello"})
            assert output_text(response) == "ready"
            assert len(sent) == 1
            assert sent[0].url.path == "/v1/chat/completions"
        assert not client.is_closed


@pytest.mark.parametrize("streaming", [False, True])
async def test_chat_document_fetch_does_not_borrow_provider_client_state(
    authority: Json, monkeypatch: pytest.MonkeyPatch, streaming: bool
) -> None:
    documents: list[httpx2.Request] = []
    providers: list[httpx2.Request] = []

    def document(request: httpx2.Request) -> httpx2.Response:
        documents.append(request)
        assert request.method == "GET"
        assert request.url.host == "documents.example"
        assert not ({"authorization", "cookie", "x-provider-only"} & set(request.headers))
        return httpx2.Response(200, content=b"%PDF-fixture")

    def isolated_transport(
        transport: httpx2.AsyncBaseTransport | None,
    ) -> httpx2.AsyncBaseTransport:
        assert transport is None
        return httpx2.MockTransport(document)

    # Exercise the real document preparer and its new client without opening a socket.
    monkeypatch.setattr("tokedex.core.documents.PublicDocumentTransport", isolated_transport)

    def upstream(request: httpx2.Request) -> httpx2.Response:
        providers.append(request)
        assert request.method == "POST"
        assert request.headers["x-provider-only"] == "provider-fixture"
        assert "data:application/pdf;base64," in request.content.decode()
        return _reply(request)

    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(upstream),
        headers={"x-provider-only": "provider-fixture"},
        cookies={"provider-session": "fixture"},
    ) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            response = await _call(
                router,
                streaming,
                {
                    "model": "fixture-alpha",
                    "input": [
                        {
                            "type": "message",
                            "role": "user",
                            "content": [
                                {
                                    "type": "input_file",
                                    "source": {
                                        "type": "url",
                                        "url": "https://documents.example/report.pdf",
                                        "mediaType": "application/pdf",
                                    },
                                }
                            ],
                        }
                    ],
                },
            )
            assert output_text(response) == "ready"
            assert len(documents) == len(providers) == 1


@pytest.mark.parametrize("streaming", [False, True])
async def test_task_cancel_during_observer_dispatches_nothing_and_the_next_call_serves(
    authority: Json, streaming: bool
) -> None:
    entered = asyncio.Event()
    observer_closed = asyncio.Event()
    blocked = False
    dispatched: list[httpx2.Request] = []

    async def observer(event: Json) -> None:
        nonlocal blocked
        if event["stage"] == "pre-submit" and not blocked:
            blocked = True
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                observer_closed.set()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        dispatched.append(request)
        return _reply(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client, observer=observer
        ) as router:
            request = {"model": "fixture-fallback", "input": "hello"}
            task = asyncio.create_task(_call(router, streaming, request))
            try:
                await asyncio.wait_for(entered.wait(), HANG_LIMIT_SECONDS)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(task, HANG_LIMIT_SECONDS)
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
            assert observer_closed.is_set()
            assert dispatched == []
            assert output_text(await _call(router, streaming, request)) == "ready"
            assert len(dispatched) == 1
            assert json.loads(dispatched[0].content)["model"] == "fixture-alpha"


@pytest.mark.parametrize(
    "malformation",
    ["json", "non-object", "candidate-shape", "candidate-role", "tool-json", "tool-array"],
)
async def test_malformed_buffered_provider_responses_are_typed_and_terminal(
    authority: Json, malformation: str
) -> None:
    dispatched: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        dispatched.append(request)
        if malformation == "json":
            return httpx2.Response(200, content=b"{provider-private-invalid-json")
        if malformation == "non-object":
            return httpx2.Response(200, json=[])
        body = _completion()
        if malformation == "candidate-shape":
            body["choices"] = [None]
        elif malformation == "candidate-role":
            body["choices"][0]["message"]["role"] = "user"
        else:
            body["choices"][0]["message"] = {
                "role": "assistant",
                "tool_calls": [
                    {
                        "id": "fixture-call",
                        "type": "function",
                        "function": {
                            "name": "lookup",
                            "arguments": "{provider-private-invalid-tool"
                            if malformation == "tool-json"
                            else "[]",
                        },
                    }
                ],
            }
            body["choices"][0]["finish_reason"] = "tool_calls"
        return httpx2.Response(200, json=body)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            with pytest.raises(ProviderError) as caught:
                await router.create({"model": "fixture-fallback", "input": "hello"}, CallOptions())
            assert caught.value.data.invalid_response is True
            assert caught.value.data.subkind == "ServerError"
            assert caught.value.data.provider == "openai"
            assert caught.value.data.model == "fixture-alpha"
            assert "provider-private" not in caught.value.data.message
            assert len(dispatched) == 1


async def test_invalid_local_endpoint_configuration_is_not_a_provider_response_failure(
    authority: Json,
) -> None:
    deployment = authority["deployments"][0]
    deployment["slots"] = {
        "tenant": {"kind": "header", "pattern": "^.*$", "headerName": "authorization"}
    }
    deployment["slotResolverRefs"] = {
        "tenant": {"kind": "environment", "reference": "FIXTURE_TENANT"}
    }

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("invalid local endpoint configuration must not dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture", "FIXTURE_TENANT": "fixture"},
            http_client=client,
        ) as router:
            assert "fixture-alpha" not in router.models()
            with pytest.raises(GatewayError) as caught:
                await router.create({"model": "fixture-alpha", "input": "hello"}, CallOptions())
            assert caught.value.kind == "NotFound"


async def test_local_persistence_failure_is_not_a_provider_response_failure(
    authority: Json,
) -> None:
    failure = ValueError("local continuation store is unavailable")

    class UnavailableStore(InMemoryResponseContinuationStore):
        async def commit(self, record: StoredContinuation) -> None:
            raise failure

    dispatched: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        dispatched.append(request)
        return _reply(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"},
            http_client=client,
            continuation=ContinuationOptions(
                store=UnavailableStore(),
                lease_store=create_in_memory_continuation_lease_store(),
                owner_key="fixture-owner",
            ),
        ) as router:
            with pytest.raises(ValueError) as caught:
                await router.create(
                    {"model": "fixture-fallback", "input": "hello", "store": True}, CallOptions()
                )
            assert caught.value is failure
            assert len(dispatched) == 1
