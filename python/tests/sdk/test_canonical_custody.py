"""Public canonical helpers enforce custody and trusted pre-dispatch policy."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

from tokedex.core import (
    ResponseCallOptions,
    ResponseContinuationOptions,
    RetryPolicy,
    Route,
    create_router,
    respond,
    stream_response,
)
from tokedex.core.ir import (
    FidelityError,
    ModelStreamEventSchema,
    continuation_lookup,
    continuation_lookup_references,
    create_in_memory_continuation_lease_store,
)
from tokedex.providers.openai import openai

Json = dict[str, Any]


@pytest.mark.parametrize("streaming", [False, True])
async def test_provider_error_scrubs_sent_header_and_body_secrets_only(streaming: bool) -> None:
    from tokedex.core.errors import ProviderError
    from tokedex.core.ir import create_invocation_secret_registry

    body_secret = "fixture-body-credential-value"
    header_secret = "fixture-header-credential-value"
    bystander = "fixture-unrelated-request-id"
    registry = create_invocation_secret_registry()
    reference = registry.store(body_secret)
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        assert json.loads(request.content)["tools"][0]["authorization"] == body_secret
        assert request.headers["x-fixture-credential"] == header_secret
        return httpx2.Response(
            400,
            headers={"request-id": header_secret},
            json={
                "error": {
                    "message": f"{body_secret} {header_secret} {bystander}",
                    "code": body_secret,
                    "type": header_secret,
                }
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    openai(
                        api_key="fixture-key",
                        http_client=client,
                        headers={"x-fixture-credential": header_secret},
                    ),
                    "fixture-upstream",
                )
            ],
            retries=RetryPolicy(max_attempts=1),
        )
        request = {
            "model": "public",
            "input": "hello",
            "tools": [
                {
                    "type": "mcp",
                    "serverLabel": "fixture",
                    "serverUrl": "https://tool.fixture.invalid",
                    "authorization": reference,
                }
            ],
        }
        with pytest.raises(ProviderError) as caught:
            options = ResponseCallOptions(secrets=registry)
            if streaming:
                async for _ in stream_response(router, request, options):
                    raise AssertionError("HTTP errors have no stream output")
            else:
                await respond(router, request, options)
    diagnostic = caught.value.data.model_dump_json()
    assert body_secret not in diagnostic and header_secret not in diagnostic
    assert bystander in diagnostic
    assert len(sent) == 1
    registry.dispose()


async def test_reviewed_public_factory_requires_compiled_owner_adapter_for_cache_headers() -> None:
    from tokedex.catalogue import load_provider_facts
    from tokedex.providers.openai_compatible import openai_compatible

    host = next(
        row
        for row in load_provider_facts()["openAiCompatibleHosts"]
        if row.get("promptCacheKeyHeader")
    )
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            base_url=host["origin"],
            reviewed_host=host["providerId"],
            name="fixture-reviewed-host",
            api_key="fixture",
            http_client=client,
        )
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        request = {
            "model": "fixture-public",
            "input": "hello",
            "promptCache": {"key": "public-cache-key"},
        }
        with pytest.raises(FidelityError):
            await respond(router, request, ResponseCallOptions(fidelity="strict"))
        assert not sent
        result = await respond(
            router,
            request,
            ResponseCallOptions(prompt_cache_scope="owner-one", fidelity="best_effort"),
        )
    header = host["promptCacheKeyHeader"]
    assert result.fidelity is not None and result.fidelity.fidelity == "lossy_transform"
    assert len(sent) == 1 and header not in sent[0].headers
    assert all("prompt_cache_key" not in json.loads(request.content) for request in sent)


def completion(tool: bool = False) -> Json:
    return {
        "id": "native-custody",
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": "" if tool else "ready",
                    **(
                        {
                            "tool_calls": [
                                {
                                    "id": "fixture-tool",
                                    "type": "function",
                                    "function": {"name": "lookup", "arguments": "{}"},
                                }
                            ]
                        }
                        if tool
                        else {}
                    ),
                },
                "finish_reason": "tool_calls" if tool else "stop",
            }
        ],
    }


async def test_owner_leases_pin_native_route_and_consume_only_success() -> None:
    calls: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        model = json.loads(request.content)["model"]
        calls.append(model)
        if len(calls) == 1:
            return httpx2.Response(503)
        return httpx2.Response(200, json=completion(tool=len(calls) == 2))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai(api_key="fixture", api="chat_completions", http_client=client)
        router = create_router(
            routes=[
                Route(provider=provider, model="fixture-alpha"),
                Route(provider=provider, model="fixture-beta"),
            ],
            retries=RetryPolicy(max_attempts=1),
        )
        leases = create_in_memory_continuation_lease_store()
        custody = ResponseContinuationOptions(
            store=leases,
            owner_key="owner-one",
            public_model_group="fixture-public",
            random_uuid=lambda: "caller-issued-lease",
            unleased_tool_calls="refuse",
        )
        options = ResponseCallOptions(continuation=custody)
        first = await respond(
            router,
            {
                "model": "fixture-public",
                "input": "lookup",
                "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}],
            },
            options,
        )
        next_turn = {
            "model": "fixture-public",
            "input": [
                *first.responses[0].output,
                {"type": "function_call_output", "callId": "fixture-tool", "output": "value"},
            ],
        }
        stored = await leases.resolve(
            continuation_lookup(
                "owner-one", "fixture-public", continuation_lookup_references(next_turn)
            )
        )
        assert len(stored) == 1
        assert stored[0]["leaseId"] == "caller-issued-lease"
        with pytest.raises(FidelityError):
            await respond(
                router,
                next_turn,
                ResponseCallOptions(
                    continuation=ResponseContinuationOptions(
                        store=leases,
                        owner_key="owner-two",
                        public_model_group="fixture-public",
                        unleased_tool_calls="refuse",
                    )
                ),
            )
        await respond(router, next_turn, options)
        with pytest.raises(FidelityError):
            await respond(router, next_turn, options)
        assert calls == ["fixture-alpha", "fixture-beta", "fixture-beta"]


async def test_session_validation_veto_discards_once_without_retry() -> None:
    calls = 0
    discarded: list[str] = []

    class Attempt:
        def validate_result(self, result: Any) -> None:
            raise ValueError("trusted result veto")

        def validate_event(self, event: Any) -> None:
            pass

        def stage(self, opened: Json, path: str, original: Any) -> None:
            pass

        def complete(self, result: Any) -> None:
            pass

        def discard(self) -> None:
            discarded.append("discarded")

    class Session:
        def begin_attempt(self, target: Json) -> Attempt:
            return Attempt()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai(api_key="fixture", api="chat_completions", http_client=client)
        router = create_router(
            routes=[Route(provider=provider, model="fixture-alpha")],
            retries=RetryPolicy(max_attempts=3),
        )
        with pytest.raises(ValueError, match="trusted result veto"):
            await respond(
                router,
                {"model": "fixture", "input": "hi"},
                ResponseCallOptions(continuation_session=Session()),
            )
    assert calls == 1 and discarded == ["discarded"]


async def test_unregistered_route_policy_is_refused_before_dispatch() -> None:
    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("policy may not manufacture an unregistered route")

    class Policy:
        def select(self, routes: Any, request: Any, target: Any) -> Any:
            return [Route(provider=routes[0].provider, model="unregistered-model")]

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        provider = openai(api_key="fixture", api="chat_completions", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="fixture-alpha")])
        with pytest.raises(ValueError, match="unregistered"):
            await respond(
                router,
                {"model": "fixture", "input": "hi"},
                ResponseCallOptions(route_policy=Policy()),
            )


async def test_provider_candidate_events_validate_and_raw_capture_budget_is_absolute() -> None:
    chunks: list[Json] = [
        {"id": "native-stream", "choices": [{"index": 0, "delta": {"content": "ready"}}]},
        {"id": "native-stream", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
    ]
    payload = (
        "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
    )
    raw: list[Any] = []
    truncated: list[bool] = []
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(200, text=payload))
    ) as client:
        provider = openai(api_key="fixture", api="chat_completions", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="fixture-alpha")])
        events = [
            event
            async for event in stream_response(
                router,
                {"model": "fixture", "input": "hi"},
                ResponseCallOptions(
                    capture_raw_event=raw.append,
                    raw_event_budget_bytes=len(
                        json.dumps(chunks[0], separators=(",", ":")).encode()
                    ),
                    on_raw_events_truncated=lambda: truncated.append(True),
                ),
            )
        ]
    for event in events:
        ModelStreamEventSchema.parse(event)
    assert events[-1].event.type == "response.completed"
    assert all(event.response_index == 0 for event in events)
    assert raw == [chunks[0]] and truncated == [True]


async def test_signed_google_continuation_restores_state_only_on_matching_supplied_call() -> None:
    from tokedex.providers.google import google

    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        part = (
            {
                "functionCall": {"name": "lookup", "args": {"key": "x"}},
                "thoughtSignature": "c2lnbmF0dXJl",
            }
            if len(sent) == 1
            else {"text": "ready"}
        )
        return httpx2.Response(
            200,
            json={
                "candidates": [
                    {"content": {"role": "model", "parts": [part]}, "finishReason": "STOP"}
                ],
                "usageMetadata": {
                    "promptTokenCount": 3,
                    "candidatesTokenCount": 2,
                    "totalTokenCount": 5,
                },
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = google(api_key="fixture", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="fixture-google")])
        options = ResponseCallOptions(
            continuation=ResponseContinuationOptions(
                store=create_in_memory_continuation_lease_store(),
                owner_key="owner",
                public_model_group="fixture-public",
                unleased_tool_calls="refuse",
            )
        )
        first = await respond(router, {"model": "fixture-public", "input": "lookup x"}, options)
        call = next(item for item in first.responses[0].output if item["type"] == "function_call")
        output = {"type": "function_call_output", "callId": call["callId"], "output": "value"}
        with pytest.raises(FidelityError) as missing:
            await respond(router, {"model": "fixture-public", "input": [output]}, options)
        assert missing.value.issues[0].code == "router.continuation.affinity_missing"
        unsigned = {key: value for key, value in call.items() if key != "providerState"}
        with pytest.raises(FidelityError) as conflict:
            await respond(
                router,
                {
                    "model": "fixture-public",
                    "input": [
                        {**unsigned, "arguments": '{"key":"changed"}'},
                        output,
                    ],
                },
                options,
            )
        assert conflict.value.issues[0].code == "router.continuation.affinity_conflict"
        assert len(sent) == 1
        await respond(router, {"model": "fixture-public", "input": [unsigned, output]}, options)
        assert sent[1]["contents"][0]["parts"][0]["thoughtSignature"] == "c2lnbmF0dXJl"
        assert len(sent) == 2


@pytest.mark.parametrize("streaming", [False, True])
async def test_chat_fidelity_veto_is_not_a_route_failure(streaming: bool) -> None:
    from tokedex.core import chat, stream

    veto = ValueError("caller declined")
    admitted: list[str] = []

    def refuse(decision: Any) -> None:
        admitted.append(decision.policy)
        raise veto

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("a trusted admission veto must never dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        provider = openai(api_key="fixture", api="chat_completions", http_client=client)
        router = create_router(
            routes=[Route(provider, "fixture-alpha"), Route(provider, "fixture-beta")]
        )
        with pytest.raises(ValueError) as failure:
            if streaming:
                async for _ in stream(router, "hello", fidelity="strict", admit_fidelity=refuse):
                    pass
            else:
                await chat(router, "hello", fidelity="strict", admit_fidelity=refuse)
        assert failure.value is veto
        assert admitted == ["strict"]


async def test_persisted_stream_lease_cannot_fail_over_when_public_projection_throws() -> None:
    from tokedex.core.errors import ProviderErrorData, ServerError

    requests: list[httpx2.Request] = []
    records: list[Json] = [
        {
            "id": "native",
            "choices": [
                {
                    "index": 0,
                    "delta": {
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": "call-early",
                                "type": "function",
                                "function": {"name": "lookup", "arguments": "{}"},
                            }
                        ]
                    },
                    "finish_reason": None,
                }
            ],
        },
        {"id": "native", "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
    ]
    body = (
        "".join("data: " + json.dumps(record) + "\n\n" for record in records) + "data: [DONE]\n\n"
    )

    def upstream(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        return httpx2.Response(200, text=body, headers={"content-type": "text/event-stream"})

    def projection(event: Any, state: Json) -> bool:
        if event.event.type == "response.output_item.done":
            assert state["continuationPersisted"] is True
            raise ServerError(
                ProviderErrorData(
                    subkind="ServiceUnavailable",
                    provider="fixture",
                    model="fixture",
                    message="projection refused",
                )
            )
        return False

    leases = create_in_memory_continuation_lease_store()
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai(api_key="fixture", api="chat_completions", http_client=client)
        router = create_router(
            routes=[Route(provider, "fixture-alpha"), Route(provider, "fixture-beta")]
        )
        options = ResponseCallOptions(
            continuation=ResponseContinuationOptions(
                store=leases, owner_key="owner", public_model_group="public"
            ),
            commits_public_output=projection,
        )
        with pytest.raises(ServerError, match="projection refused"):
            async for _ in stream_response(router, {"model": "public", "input": "lookup"}, options):
                pass
        assert len(requests) == 1
        assert (
            len(
                await leases.resolve(
                    {
                        "ownerKey": "owner",
                        "publicModelGroup": "public",
                        "keys": [{"type": "tool_call", "callId": "call-early"}],
                    }
                )
            )
            == 1
        )


@pytest.mark.parametrize("dialect", ["chat", "google"])
@pytest.mark.parametrize("defaults", [False, True])
async def test_public_multi_candidate_calls_preserve_coordinates_and_shared_usage(
    dialect: str,
    defaults: bool,
) -> None:
    from tokedex.core.ir import (
        ModelInvocationResult,
        accumulate_model_invocation_stream,
        output_text,
    )
    from tokedex.providers.google import google

    usage: Json = {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}
    if dialect == "chat":
        raw: Json = {
            "id": "native-multi",
            "model": "fixture-multi",
            "choices": [
                {
                    "index": index,
                    "message": {"role": "assistant", "content": text},
                    "finish_reason": "stop",
                }
                for index, text in [(7, "alpha"), (2, "beta")]
            ],
            "usage": usage,
        }
        packets: list[Json] = [
            {
                "id": "native-multi",
                "choices": [{"index": index, "delta": {"content": text}, "finish_reason": None}],
            }
            for index, text in [(7, "alpha"), (2, "beta")]
        ]
        packets.extend(
            [
                {
                    "id": "native-multi",
                    "choices": [
                        {"index": index, "delta": {}, "finish_reason": "stop"} for index in (7, 2)
                    ],
                },
                {"id": "native-multi", "choices": [], "usage": usage},
            ]
        )
    else:
        usage = {"promptTokenCount": 3, "candidatesTokenCount": 2, "totalTokenCount": 5}
        candidates: list[Json] = [
            {
                "index": index,
                "content": {"role": "model", "parts": [{"text": text}]},
                "finishReason": "STOP",
            }
            for index, text in [(7, "alpha"), (2, "beta")]
        ]
        raw = {"candidates": candidates, "usageMetadata": usage}
        packets = [{"candidates": [candidate]} for candidate in candidates]
        packets.append({"candidates": [], "usageMetadata": usage})
    calls: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        calls.append(json.loads(request.content))
        if len(calls) == 1:
            return httpx2.Response(200, json=raw)
        body = "".join("data: " + json.dumps(packet) + "\n\n" for packet in packets)
        return httpx2.Response(200, text=body, headers={"content-type": "text/event-stream"})

    class Session:
        completed: list[ModelInvocationResult] = []

        def begin_attempt(self, target: Json) -> Any:
            return self

        def validate_result(self, result: ModelInvocationResult) -> None:
            raise AssertionError(
                "stream custody validates events, then completes the accumulated result"
            )

        def validate_event(self, event: Any) -> None:
            pass

        def stage(self, opened: Json, path: str, original: Any) -> None:
            pass

        def complete(self, result: ModelInvocationResult) -> None:
            self.completed.append(result)

        def discard(self) -> None:
            raise AssertionError("a validated successful stream must complete custody")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = (
            openai(
                api_key="fixture",
                api="chat_completions",
                http_client=client,
                default_args={"n": 2} if defaults else None,
            )
            if dialect == "chat"
            else google(
                api_key="fixture",
                http_client=client,
                default_args={"generationConfig": {"candidateCount": 2}} if defaults else None,
            )
        )
        router = create_router(routes=[Route(provider, "fixture-multi")])
        request = {"model": "public", "input": "hi", **({} if defaults else {"candidateCount": 2})}
        result = await respond(router, request)
        session = Session()
        events = [
            event
            async for event in stream_response(
                router, request, ResponseCallOptions(continuation_session=session)
            )
        ]
        collected = accumulate_model_invocation_stream(events)
        for value in [result, collected, *session.completed]:
            assert [output_text(response) for response in value.responses] == ["alpha", "beta"]
            assert value.coordinates == [
                {"responseIndex": 0, "inputIndex": 0, "candidateIndex": 7},
                {"responseIndex": 1, "inputIndex": 0, "candidateIndex": 2},
            ]
            assert all(response.usage is None for response in value.responses)
            assert value.invocation is not None and value.invocation["usage"] == {
                "inputTokens": 3,
                "outputTokens": 2,
                "totalTokens": 5,
            }
        assert len(session.completed) == 1
        assert all(event.event.type != "invocation.completed" for event in events)
        assert all(
            (body.get("n") if dialect == "chat" else body["generationConfig"]["candidateCount"])
            == 2
            for body in calls
        )
