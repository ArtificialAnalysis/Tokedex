"""The blocking public client preserves engine behavior and owns its resources."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Iterator
from contextvars import ContextVar
from typing import Any, cast

import httpx2
import pytest
from pydantic import BaseModel, SecretStr

from tokedex import AsyncRouter, Router, RouterCustomModel, RouterOptions, run_tools
from tokedex.catalogue import load_provider_facts, load_runtime
from tokedex.core.errors import ProviderError
from tokedex.core.tools import tool

MODEL = RouterCustomModel("fixture-model", "https://fixture.invalid", upstream_model="wire-model")


def completion(text: str = "hello", *, tool_call: bool = False) -> dict[str, Any]:
    message: dict[str, Any] = {"role": "assistant", "content": text}
    if tool_call:
        message["tool_calls"] = [
            {
                "id": "fixture-call",
                "type": "function",
                "function": {"name": "lookup", "arguments": '{"key":"fixture"}'},
            }
        ]
    return {
        "id": "fixture-response",
        "choices": [{"message": message, "finish_reason": "tool_calls" if tool_call else "stop"}],
        "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
    }


@pytest.mark.parametrize("use_resolver", [False, True])
async def test_custom_credentials_reach_only_the_expected_request(use_resolver: bool) -> None:
    key = SecretStr("first-fixture-key")
    calls: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        calls.append(request.headers["authorization"])
        return httpx2.Response(200, json=completion())

    model = RouterCustomModel(
        "fixture-model", "https://fixture.invalid", api_key=(lambda: key) if use_resolver else key
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(credentials={}, custom_models=[model], http_client=client) as router,
    ):
        for value in ("first-fixture-key", "second-fixture-key"):
            key = SecretStr(value)
            await router.chat.completions.create(
                model=model.model, messages=[{"role": "user", "content": "hi"}]
            )
    assert calls == [
        "Bearer first-fixture-key",
        "Bearer second-fixture-key" if use_resolver else "Bearer first-fixture-key",
    ]


async def test_custom_chat_cap_uses_the_reviewed_host_field_at_its_base_url() -> None:
    # Any reviewed row that documents only max_tokens, so no provider is named here.
    host = next(
        row
        for row in load_provider_facts()["openAiCompatibleHosts"]
        if row.get("maxTokensField") == "max_tokens" and "{" not in row["origin"]
    )
    reviewed_base = host["origin"] + host.get("pathPrefix", "/v1").removesuffix("/v1")
    scheme, rest = reviewed_base.split("://", 1)
    name, _, path = rest.partition("/")
    path = "/" + path if path else ""
    cases = [
        (reviewed_base, "max_tokens", "max_completion_tokens"),
        (reviewed_base + "/v1", "max_tokens", "max_completion_tokens"),
        # The transport reaches the same server for a cased host or an explicit default port.
        (f"{scheme}://{name.upper()}{path}/v1", "max_tokens", "max_completion_tokens"),
        (f"{scheme}://{name}:443{path}/v1", "max_tokens", "max_completion_tokens"),
        # A server no reviewed row names keeps the Chat default.
        ("https://fixture.invalid", "max_completion_tokens", "max_tokens"),
    ]
    for base_url, field, absent in cases:
        bodies: list[dict[str, Any]] = []

        def upstream(request: httpx2.Request) -> httpx2.Response:
            bodies.append(json.loads(request.content))
            return httpx2.Response(200, json=completion())

        model = RouterCustomModel("fixture-model", base_url, upstream_model="wire-model")
        async with (
            httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
            AsyncRouter(credentials={}, custom_models=[model], http_client=client) as router,
        ):
            await router.chat.completions.create(
                model=model.model,
                messages=[{"role": "user", "content": "hi"}],
                max_completion_tokens=16,
            )
        assert bodies[0].get(field) == 16, base_url
        assert absent not in bodies[0], base_url


_SENTINEL = "sk-tokedex-sentinel-000000000000"
"""A synthetic secret standing in for anything a provider can put in a path, key or message."""


async def test_an_invalid_provider_response_names_its_part_without_provider_detail() -> None:
    body = {
        **completion(f"answer {_SENTINEL}"),
        _SENTINEL: _SENTINEL,
        "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 9},
    }

    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=body)

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(credentials={}, custom_models=[MODEL], http_client=client) as router,
    ):
        with pytest.raises(ProviderError) as raised:
            await router.chat.completions.create(
                model=MODEL.model, messages=[{"role": "user", "content": "hi"}]
            )
    shown = f"{raised.value} {raised.value!r} {vars(raised.value)}"
    assert "invalid or incomplete response (usage)" in shown
    assert _SENTINEL not in shown


def test_entering_sync_router_does_not_discover_credentials() -> None:
    reads: list[str] = []

    def credential(name: str) -> None:
        reads.append(name)

    with Router(credentials=credential) as router:
        assert not reads
        router.models.list()
        assert reads
    with pytest.raises(RuntimeError, match="closed"), router:
        pass


def test_sync_requests_share_loop_continuation_and_borrowed_client() -> None:
    requests: list[dict[str, Any]] = []
    loops: list[asyncio.AbstractEventLoop] = []
    contexts: list[str] = []
    identity: ContextVar[str] = ContextVar("fixture_identity", default="unset")

    async def credential() -> SecretStr:
        loops.append(asyncio.get_running_loop())
        contexts.append(identity.get())
        return SecretStr("fixture-key")

    def upstream(request: httpx2.Request) -> httpx2.Response:
        requests.append(json.loads(request.content))
        assert request.headers["authorization"] == "Bearer fixture-key"
        return httpx2.Response(
            200,
            json={
                "id": "wire-response",
                "object": "response",
                "created_at": 0,
                "status": "completed",
                "model": "wire-model",
                "output": [
                    {
                        "id": "wire-message",
                        "type": "message",
                        "role": "assistant",
                        "status": "completed",
                        "content": [{"type": "output_text", "text": "hello", "annotations": []}],
                    }
                ],
                "usage": {"input_tokens": 3, "output_tokens": 2, "total_tokens": 5},
            },
        )

    model = RouterCustomModel(
        "fixture-model", "https://fixture.invalid", api_key=credential, protocol="openai.responses"
    )
    with httpx2.Client(transport=httpx2.MockTransport(upstream)) as client:
        with Router(
            RouterOptions(credentials={}, custom_models=[model], http_client=client)
        ) as router:
            identity.set("first")
            first = router.responses.create(model=model.model, input="hello", store=True)
            identity.set("second")
            second = router.responses.create(
                model=model.model, input="continue", previous_response_id=first.id
            )
            assert first.output_text == second.output_text == "hello"
            assert {entry.id for entry in router.models.list()} == {model.model}
        assert not client.is_closed
        router.close()
        with pytest.raises(RuntimeError, match="closed"):
            router.chat.completions.create(
                model=model.model, messages=[{"role": "user", "content": "hello"}]
            )
        with pytest.raises(RuntimeError, match="closed"):
            router.models.list()
    assert [message["role"] for message in requests[1]["input"]] == ["user", "assistant", "user"]
    assert len(loops) == 2 and loops[0] is loops[1] and loops[0].is_closed()
    assert contexts == ["first", "second"]


async def test_sync_and_async_keyword_calls_send_identical_wire_requests() -> None:
    requests: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        requests.append(json.loads(request.content))
        return httpx2.Response(200, json=completion())

    # A sync client is also usable in an existing event-loop thread. Applications
    # should prefer AsyncRouter there, since this call deliberately blocks it.
    with httpx2.Client(transport=httpx2.MockTransport(upstream)) as client:
        with Router(credentials={}, custom_models=[MODEL], http_client=client) as router:
            sync_result = router.chat.completions.create(
                model=MODEL.model,
                messages=[{"role": "user", "content": "hello"}],
                temperature=0.3,
                max_completion_tokens=64,
            )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(credentials={}, custom_models=[MODEL], http_client=client) as router:
            async_result = await router.chat.completions.create(
                model=MODEL.model,
                messages=[{"role": "user", "content": "hello"}],
                temperature=0.3,
                max_completion_tokens=64,
            )
    assert requests[0] == requests[1]
    assert (
        sync_result.choices[0].message.content == async_result.choices[0].message.content == "hello"
    )
    assert sync_result.usage == async_result.usage


class LookupArgs(BaseModel):
    key: str


def test_tool_callbacks_run_only_in_the_explicit_helper() -> None:
    requests: list[dict[str, Any]] = []
    executions: list[LookupArgs] = []

    def lookup(args: LookupArgs) -> str:
        executions.append(args)
        return "found"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        requests.append(body)
        if body["messages"][-1]["role"] == "tool":
            return httpx2.Response(200, json=completion("done"))
        return httpx2.Response(200, json=completion("", tool_call=True))

    with httpx2.Client(transport=httpx2.MockTransport(upstream)) as client:
        with Router(
            credentials=lambda name: "fixture-key", custom_models=[MODEL], http_client=client
        ) as router:
            one_turn = router.chat.completions.create(
                model=MODEL.model,
                messages=[{"role": "user", "content": "lookup fixture"}],
                tools=[
                    {
                        "type": "function",
                        "function": {
                            "name": "lookup",
                            "parameters": {
                                "type": "object",
                                "properties": {"key": {"type": "string"}},
                            },
                        },
                    }
                ],
            )
            assert one_turn.choices[0].message.tool_calls
            assert not executions and len(requests) == 1
            run = run_tools(
                router,
                "lookup fixture",
                model=MODEL.model,
                tools=[tool("lookup", "Look up a key", parameters=LookupArgs, execute=lookup)],
            )
            assert run.termination_reason == "completed"
            assert run.final_response.text == "done"
    assert executions == [LookupArgs(key="fixture")]
    assert [message["role"] for message in requests[-1]["messages"]] == [
        "user",
        "assistant",
        "tool",
    ]


class CountingBody(httpx2.SyncByteStream):
    def __init__(self, *, truncated: bool = False) -> None:
        self.reads = 0
        self.closed = False
        self.truncated = truncated

    def __iter__(self) -> Iterator[bytes]:
        for text in ("hel", "lo"):
            self.reads += 1
            frame = {"id": "fixture", "choices": [{"index": 0, "delta": {"content": text}}]}
            yield ("data: " + json.dumps(frame) + "\n\n").encode()
        if not self.truncated:
            self.reads += 1
            yield (
                b'data: {"id":"fixture","choices":'
                b'[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
            )

    def close(self) -> None:
        self.closed = True


@pytest.mark.parametrize("ending", ["context", "owner", "exhaustion", "error"])
def test_sync_stream_is_lazy_and_closes_on_all_exit_paths(ending: str) -> None:
    body = CountingBody(truncated=ending == "error")

    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, headers={"content-type": "text/event-stream"}, stream=body)

    with httpx2.Client(transport=httpx2.MockTransport(upstream)) as client:
        with Router(credentials={}, custom_models=[MODEL], http_client=client) as router:
            stream = router.chat.completions.stream(
                model=MODEL.model, messages=[{"role": "user", "content": "hello"}]
            )
            assert body.reads == 0
            assert (
                next(
                    choice.delta.content
                    for event in stream
                    for choice in event.choices
                    if choice.delta.content
                )
                == "hel"
            )
            assert body.reads == 1
            if ending == "context":
                with stream:
                    pass
            elif ending == "owner":
                router.close()
            elif ending == "exhaustion":
                assert [
                    choice.delta.content
                    for event in stream
                    for choice in event.choices
                    if choice.delta.content
                ] == ["lo"]
            else:
                with pytest.raises(ProviderError, match="invalid or incomplete"):
                    list(stream)
            assert body.closed and not client.is_closed
            assert list(stream) == []
            stream.close()


def test_failed_construction_does_not_leave_loop_thread_running() -> None:
    before = set(threading.enumerate())
    with pytest.raises(ValueError):
        authority = load_runtime()["compiled"]
        authority["contentDigest"] = "invalid-fixture-digest"
        Router(authority=authority)
    assert set(threading.enumerate()) == before


async def test_sync_client_rejects_async_http_client_before_starting_loop() -> None:
    async with httpx2.AsyncClient() as client:
        with pytest.raises(TypeError, match="use AsyncRouter"):
            Router(http_client=cast(Any, client))
