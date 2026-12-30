from __future__ import annotations

import asyncio
import copy
import json
from collections.abc import AsyncGenerator, AsyncIterator, Callable
from dataclasses import replace
from pathlib import Path
from typing import Any, cast

import httpx2
import pytest
from tests.engine.support import ManagedEngine, omit_installed_router_rows
from tests.hang_limit import HANG_LIMIT_SECONDS

import tokedex.sdk as sdk
from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core.errors import NetworkError
from tokedex.core.ir import CanonicalResponse, CanonicalStreamEvent, output_text
from tokedex.core.provider import CancelToken
from tokedex.engine import (
    GatewayError,
    InMemoryResponseContinuationStore,
    create_in_memory_continuation_lease_store,
)
from tokedex.engine.runtime import CallOptions
from tokedex.engine.state import StoredContinuation

Json = dict[str, Any]


@pytest.fixture
def compiled_runtime(monkeypatch: pytest.MonkeyPatch) -> Json:
    runtime = load_runtime()
    runtime["compiled"] = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return runtime


def _completion(*, tool: bool = False, incomplete: bool = False) -> Json:
    return {
        "id": "native_fixture",
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": "partial" if incomplete else "answer",
                    **(
                        {
                            "tool_calls": [
                                {
                                    "id": "call_fixture",
                                    "type": "function",
                                    "function": {"name": "lookup", "arguments": "{}"},
                                }
                            ]
                        }
                        if tool
                        else {}
                    ),
                },
                "finish_reason": "length" if incomplete else "tool_calls" if tool else "stop",
            }
        ],
    }


def _storage(now: Callable[[], float]) -> sdk.RouterContinuationOptions:
    return sdk.RouterContinuationOptions(
        store=InMemoryResponseContinuationStore(now=now),
        lease_store=create_in_memory_continuation_lease_store(now=lambda: now() * 1000),
        owner_key="fixture-owner",
    )


def _router(
    client: httpx2.AsyncClient,
    continuation: sdk.RouterContinuationOptions,
    *,
    now: Callable[[], float] = lambda: 1.0,
    base_url: str = "https://first.invalid/v1",
    upstream: str = "upstream-first",
    api_key: str = "obvious-fixture-key",
) -> ManagedEngine:
    return ManagedEngine(
        custom_models=[
            sdk.RouterCustomModel(
                model="operator-fixture",
                base_url=base_url,
                upstream_model=upstream,
                api_key=api_key,
            )
        ],
        continuation=continuation,
        http_client=client,
        now=now,
    )


@pytest.mark.parametrize("instruction_list", [False, True])
async def test_stored_history_excludes_turn_instructions_but_keeps_explicit_input(
    instruction_list: bool,
) -> None:
    bodies: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        return httpx2.Response(200, json=_completion())

    def instructions(text: str) -> str | list[Json]:
        return (
            [{"type": "message", "role": "system", "content": text}] if instruction_list else text
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = _router(client, _storage(lambda: 1.0))
        first = await router.create(
            {
                "model": "operator-fixture",
                "instructions": instructions("first turn only"),
                "input": [
                    {"type": "message", "role": "system", "content": "replayable input"},
                    {"type": "message", "role": "user", "content": "one"},
                ],
                "store": True,
            },
            CallOptions(),
        )
        second = await router.create(
            {
                "model": "operator-fixture",
                "instructions": instructions("second turn only"),
                "input": "two",
                "previousResponseId": first.id,
                "store": True,
            },
            CallOptions(),
        )
        await router.create(
            {"model": "operator-fixture", "input": "three", "previousResponseId": second.id},
            CallOptions(),
        )
    assert [
        (message["role"], message["content"])
        for message in bodies[1]["messages"]
        if message["role"] in {"system", "developer"}
    ] == [
        ("system" if instruction_list else "developer", "second turn only"),
        ("system", "replayable input"),
    ]
    assert [
        message["content"] for message in bodies[2]["messages"] if message["role"] == "system"
    ] == ["replayable input"]
    assert [message["role"] for message in bodies[2]["messages"]] == [
        "system",
        "user",
        "assistant",
        "user",
        "assistant",
        "user",
    ]


@pytest.mark.parametrize("native_responses", [False, True])
@pytest.mark.parametrize("streaming", [False, True])
async def test_incomplete_stored_turn_can_resume(native_responses: bool, streaming: bool) -> None:
    bodies: list[Json] = []
    native: Json = {
        "id": "native_fixture",
        "model": "upstream-fixture",
        "status": "incomplete",
        "incomplete_details": {"reason": "max_output_tokens"},
        "output": [
            {
                "type": "message",
                "id": "message_fixture",
                "role": "assistant",
                "status": "incomplete",
                "content": [{"type": "output_text", "text": "partial", "annotations": []}],
            }
        ],
    }

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        bodies.append(body)
        if not body.get("stream"):
            return httpx2.Response(
                200, json=native if native_responses else _completion(incomplete=True)
            )
        packets: list[Json] = (
            [
                {
                    "type": "response.created",
                    "response": {**native, "status": "in_progress", "output": []},
                },
                {"type": "response.incomplete", "response": native},
            ]
            if native_responses
            else [
                {
                    "id": "native_fixture",
                    "choices": [{"index": 0, "delta": {"content": "partial"}}],
                },
                {
                    "id": "native_fixture",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "length"}],
                },
            ]
        )
        return httpx2.Response(
            200, text="".join("data: " + json.dumps(packet) + "\n\n" for packet in packets)
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        continuation = _storage(lambda: 1.0)
        if native_responses:
            compiled = load_runtime()["compiled"]
            selected = next(
                group
                for group in compiled["deploymentGroups"]
                if group["enabled"]
                and group["clientDialectId"] == "openai.responses"
                and [wire["providerDialectId"] for wire in group["operations"]]
                == ["openai.responses"]
                and group["continuationPolicyId"] == "preserve-provider-state"
            )
            model: str = selected["publicModelId"]

            def credential(name: str) -> str | None:
                return None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"

            router = ManagedEngine(
                credentials=credential,
                continuation=continuation,
                http_client=client,
                now=lambda: 1.0,
            )
        else:
            model = "operator-fixture"
            router = _router(client, continuation)
        request: Json = {"model": model, "input": "one", "store": True}
        if streaming:
            events = [event async for event in router.stream(request, CallOptions())]
            assert events[-1].type == "response.incomplete"
            first = events[-1].response
            assert first is not None
        else:
            first = await router.create(request, CallOptions())
        assert first.status == "incomplete"
        await router.create(
            {"model": model, "input": "continue", "previousResponseId": first.id}, CallOptions()
        )
    assert len(bodies) == 2
    if native_responses:
        assert bodies[1]["previous_response_id"] == "native_fixture"
    else:
        assert [message["role"] for message in bodies[1]["messages"]] == [
            "user",
            "assistant",
            "user",
        ]
        assert bodies[1]["messages"][1]["content"] == "partial"


@pytest.mark.parametrize("target", ["endpoint", "upstream", "credential"])
@pytest.mark.parametrize("continuation_kind", ["stored", "tool"])
async def test_custom_target_reconfiguration_refuses_prior_state_before_dispatch(
    target: str,
    continuation_kind: str,
) -> None:
    bodies: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        return httpx2.Response(200, json=_completion(tool=True))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        continuation = _storage(lambda: 1.0)
        first = await _router(client, continuation).create(
            {"model": "operator-fixture", "input": "one", "store": True}, CallOptions()
        )
        replacement = _router(
            client,
            continuation,
            base_url="https://replacement.invalid/v1"
            if target == "endpoint"
            else "https://first.invalid/v1",
            upstream="upstream-replacement" if target == "upstream" else "upstream-first",
            api_key="replacement-fixture-key" if target == "credential" else "obvious-fixture-key",
        )
        request: Json = {
            "model": "operator-fixture",
            "input": [
                {"type": "function_call_output", "callId": "call_fixture", "output": "result"}
            ],
        }
        if continuation_kind == "stored":
            request["previousResponseId"] = first.id
        with pytest.raises(GatewayError, match="configuration|provider account"):
            await replacement.create(request, CallOptions())
    assert len(bodies) == 1


def _follow_up(first: CanonicalResponse, continuation_kind: str) -> Json:
    if continuation_kind == "stored":
        return {"model": "fixture-alpha", "input": "two", "previousResponseId": first.id}
    return {
        "model": "fixture-alpha",
        "input": [
            *first.output,
            {"type": "function_call_output", "callId": "call_fixture", "output": "result"},
        ],
    }


@pytest.mark.parametrize("carried", [True, False])
async def test_a_follow_up_answers_only_calls_that_are_held_or_in_its_conversation(
    compiled_runtime: Json, carried: bool
) -> None:
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json=_completion(tool=len(sent) == 1))

    earlier = {
        "type": "function_call",
        "assistantMessageId": "earlier",
        "callId": "call_earlier",
        "callIdSource": "provider",
        "name": "lookup",
        "arguments": "{}",
    }
    result = {"type": "function_call_output", "callId": "call_earlier", "output": "found"}
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture-key"}, http_client=client
        ) as router:
            first = await router.create({"model": "fixture-alpha", "input": "one"}, CallOptions())
            request = _follow_up(first, "tool")
            request["input"] = [*([earlier] if carried else []), result, *request["input"]]
            if carried:
                assert output_text(await router.create(request, CallOptions())) == "answer"
            else:
                with pytest.raises(GatewayError, match="answers no call"):
                    await router.create(request, CallOptions())
    assert len(sent) == (2 if carried else 1)


@pytest.mark.parametrize("continuation_kind", ["stored", "tool"])
@pytest.mark.parametrize("streaming", [False, True])
async def test_compiled_continuation_survives_credential_rotation(
    compiled_runtime: Json, continuation_kind: str, streaming: bool
) -> None:
    sent: list[httpx2.Request] = []
    credentials = {"OPENAI_API_KEY": "original-fixture-key"}

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        response = _completion(tool=len(sent) == 1 and continuation_kind == "tool")
        if not json.loads(request.content).get("stream"):
            return httpx2.Response(200, json=response)
        choice = response["choices"][0]
        message = choice["message"]
        if "tool_calls" in message:
            message["tool_calls"][0]["index"] = 0
        chunks: list[Json] = [
            {"id": response["id"], "choices": [{"index": 0, "delta": message}]},
            {
                "id": response["id"],
                "choices": [{"index": 0, "delta": {}, "finish_reason": choice["finish_reason"]}],
            },
        ]
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n",
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credentials, http_client=client) as router:
            request: Json = {"model": "fixture-alpha", "input": "one", "store": True}
            if streaming:
                events = [event async for event in router.stream(request, CallOptions())]
                first = events[-1].response
                assert first is not None
            else:
                first = await router.create(request, CallOptions())
            credentials["OPENAI_API_KEY"] = "rotated-fixture-key"
            second = await router.create(_follow_up(first, continuation_kind), CallOptions())

    assert output_text(second) == "answer"
    assert [request.headers["authorization"] for request in sent] == [
        "Bearer original-fixture-key",
        "Bearer rotated-fixture-key",
    ]
    messages = json.loads(sent[1].content)["messages"]
    if continuation_kind == "stored":
        assert [message["role"] for message in messages] == ["user", "assistant", "user"]
        assert [message["content"] for message in messages] == ["one", "answer", "two"]
    else:
        assert [message["role"] for message in messages] == ["assistant", "tool"]
        assert messages[0]["tool_calls"][0]["id"] == "call_fixture"
        assert messages[1]["tool_call_id"] == "call_fixture"
        assert messages[1]["content"] == "result"


@pytest.mark.parametrize("continuation_kind", ["stored", "tool"])
async def test_compiled_continuation_refuses_changed_authority_content(
    compiled_runtime: Json, continuation_kind: str
) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=_completion(tool=continuation_kind == "tool"))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        continuation = _storage(lambda: 1.0)
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture-key"},
            continuation=continuation,
            http_client=client,
            now=lambda: 1.0,
        ) as router:
            first = await router.create(
                {"model": "fixture-alpha", "input": "one", "store": True}, CallOptions()
            )
        compiled_runtime["compiled"]["contentDigest"] = "sha256:" + "0" * 64
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture-key"},
            continuation=continuation,
            http_client=client,
            now=lambda: 1.0,
        ) as replacement:
            with pytest.raises(GatewayError, match="configuration|provider account"):
                await replacement.create(_follow_up(first, continuation_kind), CallOptions())
    assert len(sent) == 1


class _Clock:
    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.at = 1000.0
        self.sleepers: list[tuple[float, asyncio.Future[None]]] = []
        self.real_sleep = asyncio.sleep

        async def sleep(delay: float) -> None:
            if delay <= 0:
                await self.real_sleep(0)
                return
            future: asyncio.Future[None] = asyncio.get_running_loop().create_future()
            self.sleepers.append((self.at + delay, future))
            await future

        monkeypatch.setattr(asyncio, "sleep", sleep)

    def now(self) -> float:
        return self.at

    async def advance(self, seconds: float) -> None:
        self.at += seconds
        for deadline, future in list(self.sleepers):
            if deadline <= self.at and not future.done():
                future.set_result(None)
        for _ in range(32):
            await self.real_sleep(0)


@pytest.mark.parametrize("streaming", [False, True])
async def test_resume_reservation_stays_owned_past_original_ttl_and_releases_on_cleanup(
    monkeypatch: pytest.MonkeyPatch,
    streaming: bool,
) -> None:
    clock = _Clock(monkeypatch)
    entered = asyncio.Event()
    closed = asyncio.Event()
    calls = 0

    class SlowStream(httpx2.AsyncByteStream):
        async def aclose(self) -> None:
            closed.set()

        async def __aiter__(self) -> AsyncIterator[bytes]:
            entered.set()
            try:
                yield (
                    b'data: {"id":"native_fixture","choices":[{"index":0,'
                    b'"delta":{"content":"partial"}}]}\n\n'
                )
                await asyncio.Event().wait()
            finally:
                closed.set()

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        if calls == 2:
            if streaming:
                return httpx2.Response(200, stream=SlowStream())
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                closed.set()
        return httpx2.Response(200, json=_completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        continuation = _storage(clock.now)
        router = _router(client, continuation, now=clock.now)
        first = await router.create(
            {"model": "operator-fixture", "input": "one", "store": True}, CallOptions()
        )
        request = {"model": "operator-fixture", "input": "two", "previousResponseId": first.id}
        cancel = CancelToken()
        stream = cast(
            AsyncGenerator[CanonicalStreamEvent, None], router.stream(request, CallOptions())
        )
        task: asyncio.Task[Any] | None = None
        try:
            if streaming:
                await anext(stream)
            else:
                task = asyncio.create_task(router.create(request, CallOptions(cancel=cancel)))
            await asyncio.wait_for(entered.wait(), HANG_LIMIT_SECONDS)
            for _ in range(3):
                await clock.advance(110)
            with pytest.raises(GatewayError, match="already being continued"):
                await _router(client, continuation, now=clock.now).create(request, CallOptions())
            assert calls == 2
        finally:
            if streaming:
                await stream.aclose()
            elif task is not None:
                cancel.abort()
                with pytest.raises(NetworkError):
                    await asyncio.wait_for(task, HANG_LIMIT_SECONDS)
        assert closed.is_set()
        await router.create(request, CallOptions())
    assert calls == 3
    assert all(future.done() for _, future in clock.sleepers)


async def test_lost_reservation_stops_buffered_stream_events_before_the_next_public_yield(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _Clock(monkeypatch)
    closed = asyncio.Event()
    calls = 0

    class LostReservationStore(InMemoryResponseContinuationStore):
        async def renew(self, owner: str, response_id: str, token: str, expires_at: float) -> None:
            raise GatewayError("Conflict", "stored response reservation was lost")

    class SlowStream(httpx2.AsyncByteStream):
        async def aclose(self) -> None:
            closed.set()

        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield (
                b'data: {"id":"native_fixture","choices":[{"index":0,'
                b'"delta":{"content":"partial"}}]}\n\n'
            )
            await asyncio.Event().wait()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return (
            httpx2.Response(200, stream=SlowStream())
            if calls == 2
            else httpx2.Response(200, json=_completion())
        )

    continuation = sdk.RouterContinuationOptions(
        store=LostReservationStore(now=clock.now),
        lease_store=create_in_memory_continuation_lease_store(now=lambda: clock.now() * 1000),
        owner_key="fixture-owner",
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = _router(client, continuation, now=clock.now)
        first = await router.create(
            {"model": "operator-fixture", "input": "one", "store": True}, CallOptions()
        )
        request = {"model": "operator-fixture", "input": "two", "previousResponseId": first.id}
        caller = CancelToken()
        stream = cast(
            AsyncGenerator[CanonicalStreamEvent, None],
            router.stream(request, CallOptions(cancel=caller)),
        )
        try:
            assert (await anext(stream)).type == "response.created"
            await clock.advance(110)
            with pytest.raises(GatewayError, match="reservation was lost"):
                await anext(stream)
        finally:
            try:
                await stream.aclose()
            except GatewayError as error:
                assert "reservation was lost" in str(error)
        assert closed.is_set()
        assert not caller.aborted
        await router.create(request, CallOptions())
    assert calls == 3
    assert all(future.done() for _, future in clock.sleepers)


async def test_lost_reservation_aborts_inflight_http_without_aborting_caller_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _Clock(monkeypatch)
    entered, closed = asyncio.Event(), asyncio.Event()
    calls = 0

    class LostReservationStore(InMemoryResponseContinuationStore):
        async def renew(self, owner: str, response_id: str, token: str, expires_at: float) -> None:
            raise GatewayError("Conflict", "stored response reservation was lost")

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        if calls == 2:
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                closed.set()
        return httpx2.Response(200, json=_completion())

    continuation = sdk.RouterContinuationOptions(
        store=LostReservationStore(now=clock.now),
        lease_store=create_in_memory_continuation_lease_store(now=lambda: clock.now() * 1000),
        owner_key="fixture-owner",
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = _router(client, continuation, now=clock.now)
        first = await router.create(
            {"model": "operator-fixture", "input": "one", "store": True}, CallOptions()
        )
        request = {"model": "operator-fixture", "input": "two", "previousResponseId": first.id}
        caller = CancelToken()
        task = asyncio.create_task(router.create(request, CallOptions(cancel=caller)))
        try:
            await asyncio.wait_for(entered.wait(), HANG_LIMIT_SECONDS)
            await clock.advance(110)
            assert task.done(), "lost reservation must stop the active provider call"
            with pytest.raises(GatewayError, match="reservation was lost"):
                await task
            assert closed.is_set()
            assert not caller.aborted
            await router.create(request, CallOptions())
        finally:
            if not task.done():
                caller.abort()
                with pytest.raises(NetworkError):
                    await asyncio.wait_for(task, HANG_LIMIT_SECONDS)
    assert calls == 3
    assert all(future.done() for _, future in clock.sleepers)


@pytest.mark.parametrize("ttl_factor", [0.5, 2])
async def test_compiled_google_signed_tool_turn_expires_at_earlier_deadline(
    ttl_factor: float,
) -> None:
    from tokedex.codecs.canonical import CHAT
    from tokedex.engine.tool_custody import supports

    groups = load_runtime()["compiled"]["deploymentGroups"]
    group = next(
        row for row in groups if row["enabled"] and row["clientDialectId"] == CHAT and supports(row)
    )
    retention_ms = single_wire_operation(group)["replayRetentionMs"]
    ttl_ms = int(retention_ms * ttl_factor)
    clock = [1000.0]
    store = InMemoryResponseContinuationStore(now=lambda: clock[0])
    leases = create_in_memory_continuation_lease_store(now=lambda: clock[0] * 1000)
    continuation = sdk.RouterContinuationOptions(
        owner_key="fixture-owner", store=store, lease_store=leases, ttl_ms=ttl_ms
    )
    body: Json = {
        "candidates": [
            {
                "index": 0,
                "finishReason": "STOP",
                "content": {
                    "role": "model",
                    "parts": [
                        {
                            "functionCall": {"name": "lookup", "args": {}},
                            "thoughtSignature": "U0lHTkVE",
                        }
                    ],
                },
            }
        ],
        "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 2, "totalTokenCount": 3},
    }
    async with (
        httpx2.AsyncClient(
            transport=httpx2.MockTransport(lambda _: httpx2.Response(200, json=body))
        ) as client,
        ManagedEngine(
            credentials=lambda _: "fixture-key",
            continuation=continuation,
            now=lambda: clock[0],
            http_client=client,
        ) as engine,
    ):
        response = await engine.create(
            {
                "model": group["publicModelId"],
                "input": "hello",
                "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}],
            },
            dialects=(CHAT,),
        )
    call_id = next(item["callId"] for item in response.output if item["type"] == "function_call")
    record_id = call_id.removeprefix("tokedex_public_tool_").rsplit("_", 1)[0]
    record = await store.get("fixture-owner", record_id)
    assert record is not None and record.tool_custody is not None
    assert "U0lHTkVE" in json.dumps(record.history)
    lookup = {
        "ownerKey": "fixture-owner",
        "publicModelGroup": group["publicModelId"],
        "keys": [{"type": "tool_call", "callId": record.tool_custody["calls"][0]["nativeCallId"]}],
    }
    deadline = clock[0] + min(retention_ms, ttl_ms) / 1000
    clock[0] = deadline - 0.001
    assert await store.get("fixture-owner", record_id) is not None
    assert len(await leases.resolve(lookup)) == 1
    clock[0] = deadline
    assert await store.get("fixture-owner", record_id) is None
    assert await leases.resolve(lookup) == []


async def test_canonical_history_size_is_bounded_before_and_after_dispatch(
    compiled_runtime: Json,
) -> None:
    from tokedex.engine.errors import (
        ResponseContinuationBoundsError,
        ResponseContinuationInputTooLargeError,
    )

    sent: list[str] = []
    large = "λ" * 750_001

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        completion = _completion()
        completion["choices"][0]["message"]["content"] = large
        return httpx2.Response(200, json=completion)

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        ManagedEngine(credentials={"OPENAI_API_KEY": "fixture-key"}, http_client=client) as engine,
    ):
        request = {"model": "fixture-alpha", "input": large}
        with pytest.raises(ResponseContinuationInputTooLargeError):
            await engine.create(request)
        assert not sent
        with pytest.raises(ResponseContinuationBoundsError) as refusal:
            await engine.create({**request, "input": "small"})
        assert refusal.value.kind == "ResponseContinuationBoundsError"
        assert len(sent) == 1
        assert output_text(await engine.create({**request, "store": False})) == large
        assert len(sent) == 2


async def test_continuation_eviction_obeys_owner_byte_limit_and_expiry_order() -> None:
    store = InMemoryResponseContinuationStore(
        now=lambda: 1, max_entries=10, max_bytes=400, max_bytes_per_owner=100
    )
    first = StoredContinuation(
        response_id="long-lived",
        owner_key="owner",
        revision="revision",
        model="model",
        history=[],
        deployment_id="deployment",
        provider_response_id=None,
        account_digest="digest",
        operation_id="response",
        expires_at=9,
        wire_bytes=30,
    )
    expiring = replace(first, response_id="short-lived", expires_at=3)
    foreign = replace(expiring, owner_key="other")
    await store.commit(first)
    await store.commit(expiring)
    await store.commit(foreign)
    await store.commit(replace(first, response_id="latest", wire_bytes=60))
    assert await store.get("owner", "short-lived") is None
    assert await store.get("owner", "long-lived") == first
    assert await store.get("other", "short-lived") == foreign
    with pytest.raises(GatewayError, match="capacity"):
        await store.commit(replace(first, response_id="too-large", wire_bytes=101))
    assert await store.get("owner", "long-lived") == first
