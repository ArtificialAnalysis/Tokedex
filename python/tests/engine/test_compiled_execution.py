"""Routing and custody tests use a separately compiled invented catalogue."""

from __future__ import annotations

import asyncio
import contextvars
import copy
import json
import time
from collections.abc import AsyncGenerator, AsyncIterator, Mapping
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal, cast

import httpx2
import pytest
from pydantic import BaseModel
from tests.engine.support import (
    ManagedEngine,
    grant_degradation,
    omit_installed_router_rows,
    on_responses,
)
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex import run_tools, stream_tools
from tokedex.catalogue import content_digest, load_runtime, single_wire_operation
from tokedex.codecs.canonical import decode_response
from tokedex.core.errors import NetworkError, ProviderError
from tokedex.core.ir import FidelityError, FidelityPolicy, output_text
from tokedex.core.provider import CancelToken
from tokedex.core.tools import ToolDef
from tokedex.core.types import ChatRequest
from tokedex.engine import (
    CompiledEngine,
    ContinuationOptions,
    CustomModel,
    GatewayError,
    create_in_memory_continuation_lease_store,
    create_in_memory_response_continuation_store,
)
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.runtime import CallDeadline, CallOptions
from tokedex.engine.state import InMemoryResponseContinuationStore, StoredContinuation

Json = dict[str, Any]


@pytest.fixture
def authority(monkeypatch: pytest.MonkeyPatch) -> Json:
    document = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    runtime = load_runtime()
    runtime["compiled"] = document
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return runtime["compiled"]


@pytest.fixture
def templated_deployment(authority: Json, monkeypatch: pytest.MonkeyPatch) -> Json:
    from tokedex.catalogue import load_provider_facts

    deployment = authority["deployments"][0]
    for other in authority["deployments"][1:]:
        other["enabled"] = False
    deployment.update(
        providerApiOrigin="https://{resource}.fixture.invalid",
        slots={"resource": {"kind": "host-label", "pattern": "^[a-z0-9][a-z0-9-]{1,62}$"}},
        slotResolverRefs={"resource": {"kind": "environment", "reference": "FIXTURE_RESOURCE"}},
    )
    facts = load_provider_facts()
    facts["providerBindings"].append(
        {
            "providerId": deployment["providerId"],
            "trustedImplementationId": deployment["trustedImplementationId"],
            "origin": deployment["providerApiOrigin"],
            "providerTenantId": deployment["providerTenantId"],
            "credential": "OPENAI_API_KEY",
        }
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    return deployment


def completion(*, tool: bool = False) -> Json:
    return {
        "id": "native-fixture",
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": "ready" if not tool else "",
                    **(
                        {
                            "tool_calls": [
                                {
                                    "id": "fixture-call",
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
        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
    }


def completion_response(_request: httpx2.Request) -> httpx2.Response:
    return httpx2.Response(200, json=completion())


async def warm_up(engine: CompiledEngine) -> None:
    """Pay a cold engine's first-call setup outside a test's tight call budget.

    The first call loads the authority. That takes about half of a 100 ms budget
    locally, and all of it on a loaded runner before a stream can commit.
    """
    await engine.create(
        {"model": "fixture-fallback", "input": "hello"}, CallOptions(timeout_ms=30_000)
    )


async def test_disabled_transport_does_not_claim_foreign_tool_handles(authority: Json) -> None:
    primary = next(
        group
        for group in authority["deploymentGroups"]
        if group["publicModelId"] == "fixture-alpha"
    )
    alternate = copy.deepcopy(primary)
    alternate.update(groupId="fixture-disabled-alternate", enabled=False, addressable=False)
    alternate["continuationPolicyId"] = "canonical-history"
    single_wire_operation(alternate).update(
        replayContractId="google.generate-content.replay.v1",
        responseContractId="google.generate-content.response.v1",
        effectiveBehaviorBindings=[
            {"behaviorContractId": behavior}
            for behavior in (
                "behavior.google.generate-content.function-roundtrip.v1",
                "behavior.google.generate-content.opaque-signed-tool-continuation.v1",
            )
        ],
    )
    primary["routing"]["whenUnavailableGroupId"] = alternate["groupId"]
    authority["deploymentGroups"].append(alternate)
    handle = "tokedex_public_tool_00000000-0000-4000-8000-000000000001_0"
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return completion_response(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        result = await engine.create(
            {
                "model": primary["publicModelId"],
                "input": [
                    {
                        "type": "function_call",
                        "callId": handle,
                        "assistantMessageId": "assistant-call",
                        "callIdSource": "provider",
                        "name": "lookup",
                        "arguments": "{}",
                    },
                    {"type": "function_call_output", "callId": handle, "output": "value"},
                ],
            },
            dialects=(primary["clientDialectId"],),
        )
    assert output_text(result) == "ready"
    assert sent[0]["messages"][-1]["tool_call_id"] == handle


async def test_resealed_wire_model_override_preserves_capability_identity(authority: Json) -> None:
    supplied = copy.deepcopy(authority)
    deployment = supplied["deployments"][0]
    upstream = deployment["upstreamModelId"]
    deployment["wireModelId"] = "fixture-wire-model"
    supplied.pop("contentDigest")
    supplied["contentDigest"] = content_digest(supplied["schemaVersion"] + "/content", supplied)
    sent: list[Json] = []

    def upstream_response(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream_response)) as client:
        engine = CompiledEngine(
            authority=supplied,
            credentials={"OPENAI_API_KEY": "fixture"},
            http_client=client,
        )
        response = await engine.create({"model": "fixture-alpha", "input": "hello"})
        assert output_text(response) == "ready"
        assert engine.authority["deployments"][0]["upstreamModelId"] == upstream
    assert len(sent) == 1
    assert sent[0]["model"] == "fixture-wire-model"


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("nativeTransport", {"basePath": "/v2", "requestPath": "/models/{model}/chat"}),
        ("modelPathSegments", ["unreviewed", "model"]),
    ],
)
async def test_resealed_transport_paths_remain_reviewed(
    authority: Json, field: str, value: Any
) -> None:
    supplied = copy.deepcopy(authority)
    supplied["deployments"][0][field] = value
    supplied.pop("contentDigest")
    supplied["contentDigest"] = content_digest(supplied["schemaVersion"] + "/content", supplied)
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: pytest.fail("no dispatch"))
    ) as client:
        with pytest.raises(ValueError, match="reviewed provider execution facts"):
            CompiledEngine(authority=supplied, credentials={}, http_client=client)


@pytest.mark.parametrize("defect", ["duplicate", "native-limit", "request-limit"])
async def test_sealed_authority_rejects_duplicate_groups_and_invalid_budgets(
    authority: Json, defect: str
) -> None:
    supplied = copy.deepcopy(authority)
    group, target = supplied["deploymentGroups"][:2]
    if defect == "duplicate":
        supplied["deploymentGroups"].append(group)
    elif defect == "native-limit":
        group["totalNativeAttemptCeiling"] = 0
    else:
        group["routing"].update(
            maxRequestNativeAttempts=1,
            fallbackRules=[
                {"failureClassId": "provider-unavailable", "fallbackGroupIds": [target["groupId"]]}
            ],
        )
    supplied.pop("contentDigest")
    supplied["contentDigest"] = content_digest(supplied["schemaVersion"] + "/content", supplied)
    with pytest.raises(
        ValueError, match="repeats groupId|native-attempt ceiling|request attempt budget"
    ):
        async with ManagedEngine(authority=supplied, credentials={}):
            pass


async def test_sealed_authority_refuses_follow_up_retries_beside_cross_group_fallback(
    authority: Json,
) -> None:
    supplied = copy.deepcopy(authority)
    root, target = supplied["deploymentGroups"][:2]
    assert "followUpRetry" in root["routingStrategy"]
    # A fallback plan the budget check accepts on its own.
    root["routing"].update(
        maxRequestNativeAttempts=root["totalNativeAttemptCeiling"]
        + target["totalNativeAttemptCeiling"],
        fallbackRules=[
            {"failureClassId": "provider-unavailable", "fallbackGroupIds": [target["groupId"]]}
        ],
    )
    supplied.pop("contentDigest")
    supplied["contentDigest"] = content_digest(supplied["schemaVersion"] + "/content", supplied)
    with pytest.raises(ValueError, match="follow-up retries exceed its strategy or meet"):
        async with ManagedEngine(authority=supplied, credentials={}):
            pass


async def test_member_must_bind_the_selected_behavior_contract_for_a_capability(
    authority: Json,
) -> None:
    # Two contracts can publish the same discovery capability. Only the selected contract
    # may authorize a request on this Group.
    group = authority["deploymentGroups"][0]
    deployment = authority["deployments"][0]
    contract = next(
        entry
        for entry in authority["behaviorContractDefinitions"]
        if entry["capabilityId"] == "input.file"
    )
    alias = {**contract, "behaviorContractId": "fixture.alternate-file-contract"}
    authority["behaviorContractDefinitions"].append(alias)
    operation = next(
        row
        for row in deployment["operations"]
        if row["operationId"] == single_wire_operation(group)["operationId"]
    )
    binding = next(
        row
        for row in operation["effectiveBehaviorBindings"]
        if row["behaviorContractId"] == contract["behaviorContractId"]
    )
    binding["behaviorContractId"] = alias["behaviorContractId"]

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("an unbound capability must be refused before dispatch")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client,
        ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as engine,
    ):
        with pytest.raises(FidelityError) as error:
            await engine.create(
                {
                    "model": group["publicModelId"],
                    "input": [
                        {
                            "type": "message",
                            "role": "user",
                            "content": [
                                {
                                    "type": "input_file",
                                    "source": {
                                        "type": "base64",
                                        "mediaType": "application/pdf",
                                        "data": "JVBERg==",
                                    },
                                }
                            ],
                        }
                    ],
                }
            )
    assert any(issue.feature == "input.file" for issue in error.value.issues)


@pytest.mark.parametrize("delivery", ["create", "stream"])
async def test_a_group_without_history_refuses_a_message_list_before_dispatch(
    authority: Json, delivery: str
) -> None:
    group = next(row for row in authority["deploymentGroups"] if row["groupId"] == "fixture-alpha")
    group["capabilities"].remove("conversation.history")
    single_wire_operation(group)["effectiveBehaviorBindings"] = [
        binding
        for binding in single_wire_operation(group)["effectiveBehaviorBindings"]
        if binding["behaviorContractId"] != "behavior.chat.history.v1"
    ]
    dispatched: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        dispatched.append(json.loads(request.content))
        return httpx2.Response(200, json=completion())

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as engine,
    ):
        history: Json = {
            "model": "fixture-alpha",
            "input": [{"type": "message", "role": "user", "content": "hello"}],
        }
        with pytest.raises(FidelityError) as error:
            if delivery == "create":
                await engine.create(history)
            else:
                await drain(engine.stream({**history, "stream": True}))
        assert [issue.feature for issue in error.value.issues] == ["conversation.history"]
        assert dispatched == []
        # A lone prompt is no history, so the same Group serves it.
        assert output_text(await engine.create({"model": "fixture-alpha", "input": "hello"}))
    assert len(dispatched) == 1


async def test_retry_budget_failure_class_and_last_failure(authority: Json) -> None:
    calls: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        calls.append(json.loads(request.content)["model"])
        return httpx2.Response(
            503 if len(calls) == 1 else 200,
            json={"error": {"message": "unavailable"}} if len(calls) == 1 else completion(),
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        response = await engine.create({"model": "fixture-fallback", "input": "hello"})
        assert output_text(response) == "ready"
        assert calls == ["fixture-alpha", "fixture-beta"]
    calls.clear()
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda request: (
                calls.append("dispatch"),
                httpx2.Response(401, json={"error": {"message": "denied"}}),
            )[1]
        )
    ) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        with pytest.raises(ProviderError) as caught:
            await engine.create({"model": "fixture-fallback", "input": "hello"})
        assert caught.value.data.subkind == "Authentication"
        # A refused credential gives way to the Group's next member.
        assert len(calls) == 2


async def test_member_retry_and_group_ceiling_are_both_enforced(authority: Json) -> None:
    authority["deployments"][0]["limits"]["maxNativeAttempts"] = 4
    group = next(
        group for group in authority["deploymentGroups"] if group["groupId"] == "fixture-alpha"
    )
    group["routing"]["maxTotalNativeAttempts"] = group["totalNativeAttemptCeiling"] = 2
    calls = 0

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(503)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        with pytest.raises(ProviderError):
            await CompiledEngine(
                credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
            ).create({"model": "fixture-alpha", "input": "hello"})
    assert calls == 2


@pytest.mark.parametrize("control", ["declaration", "input", "choice", "allowed-choice"])
async def test_unreviewed_tool_families_are_refused_before_any_dispatch(
    authority: Json, control: str
) -> None:
    from tokedex.core.ir import FidelityError

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("no compiled capability admits this tool family")

    request: Json = {"model": "fixture-alpha", "input": "hello"}
    target: Json = {"type": "mcp", "serverLabel": "fixture"}
    if control == "declaration":
        request["tools"] = [{**target, "serverUrl": "https://tool.fixture.invalid"}]
    elif control == "input":
        request["input"] = [
            {
                "type": "mcp_call",
                "id": "item-fixture",
                "assistantMessageId": "turn-fixture",
                "serverLabel": "fixture",
                "name": "lookup",
                "arguments": "{}",
            }
        ]
    elif control == "choice":
        request["tools"] = [{**target, "serverUrl": "https://tool.fixture.invalid"}]
        request["toolChoice"] = target
    else:
        request["tools"] = [{**target, "serverUrl": "https://tool.fixture.invalid"}]
        request["toolChoice"] = {"type": "allowed_tools", "mode": "auto", "tools": [target]}
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        with pytest.raises(FidelityError, match="unadmitted tool"):
            await engine.create(request)


@pytest.mark.parametrize(
    "payload",
    [
        "data: {broken\n\n",
        'data: {"id":"s","choices":[{"delta":{"content":"visible"},"index":0}]}\n\n',
    ],
)
async def test_bad_stream_never_retries_after_public_commit(authority: Json, payload: str) -> None:
    calls = 0

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(200, text=payload)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        with pytest.raises(ProviderError) as caught:
            _ = [
                event
                async for event in CompiledEngine(
                    credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
                ).stream({"model": "fixture-fallback", "input": "hello"})
            ]
    assert caught.value.data.invalid_response
    assert calls == 1


async def test_cancellation_closes_inflight_request_without_failover(authority: Json) -> None:
    started = asyncio.Event()
    closed = asyncio.Event()

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            closed.set()
        raise AssertionError("unreachable")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        token = CancelToken()
        task = asyncio.create_task(
            CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client).create(
                {"model": "fixture-fallback", "input": "hello"}, CallOptions(cancel=token)
            )
        )
        await asyncio.wait_for(started.wait(), HANG_LIMIT_SECONDS)
        token.abort()
        with pytest.raises(NetworkError) as caught:
            await asyncio.wait_for(task, HANG_LIMIT_SECONDS)
        assert caught.value.data.subkind == "Abort"
        assert closed.is_set()


# Each slow step fits inside the budget alone; two together do not.
BUDGET_MS = 1000
SLOW_SECONDS = 0.6


async def drain(events: AsyncIterator[Any]) -> list[Any]:
    return [event async for event in events]


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.manual
async def test_call_timeout_spans_fallback_and_hands_on_what_is_left(
    authority: Json, streamed: bool
) -> None:
    sent: list[httpx2.Request] = []

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        await asyncio.sleep(SLOW_SECONDS)
        if len(sent) == 1:
            return httpx2.Response(503, json={"error": {"message": "unavailable"}})
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        request, options = (
            {"model": "fixture-fallback", "input": "hello"},
            CallOptions(timeout_ms=BUDGET_MS),
        )
        with pytest.raises(NetworkError) as caught:
            if streamed:
                await drain(engine.stream(request, options))
            else:
                await engine.create(request, options)
        assert caught.value.data.subkind == "Timeout"
    assert len(sent) == 2
    first, second = (sent[index].extensions["timeout"]["read"] for index in range(2))
    assert first <= BUDGET_MS / 1000
    assert second <= first - SLOW_SECONDS + 0.05


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.manual
async def test_call_timeout_ends_fallback_and_reports_the_attempt(
    authority: Json, streamed: bool
) -> None:
    sent: list[httpx2.Request] = []
    closed = asyncio.Event()
    stages: list[Json] = []

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        try:
            await asyncio.Event().wait()
        finally:
            closed.set()
        raise AssertionError("unreachable")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client, observer=stages.append
        )
        # The budget also covers preparing the call, so it must outlast that on a
        # slow runner for the timeout to land while the upstream waits. The
        # upstream never answers, so the test still ends at the budget.
        request, options = (
            {"model": "fixture-fallback", "input": "hello"},
            CallOptions(timeout_ms=500),
        )
        with pytest.raises(NetworkError) as caught:
            if streamed:
                await drain(engine.stream(request, options))
            else:
                await engine.create(request, options)
        assert caught.value.data.subkind == "Timeout"
        assert len(sent) == 1, "the budget ran out before the request was sent"
        assert closed.is_set()
    failures = [event for event in stages if event["stage"] == "error"]
    assert len(failures) == 1
    assert failures[0]["error"]["kind"] == "Network"


@pytest.mark.manual
async def test_call_timeout_includes_preparation(authority: Json) -> None:
    sent: list[httpx2.Request] = []

    async def admit(_decision: Any) -> None:
        await asyncio.sleep(SLOW_SECONDS)

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        await asyncio.sleep(SLOW_SECONDS)
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        with pytest.raises(NetworkError) as caught:
            await engine.create(
                {"model": "fixture-fallback", "input": "hello"},
                CallOptions(timeout_ms=BUDGET_MS, admit_fidelity=admit),
            )
        assert caught.value.data.subkind == "Timeout"
    assert len(sent) == 1
    assert sent[0].extensions["timeout"]["read"] <= BUDGET_MS / 1000 - SLOW_SECONDS + 0.05


async def test_call_timeout_refuses_a_late_success_before_storing_it(authority: Json) -> None:
    class Recording(InMemoryResponseContinuationStore):
        committed = 0

        async def commit(self, record: StoredContinuation) -> None:
            self.committed += 1
            await super().commit(record)

    def upstream(_request: httpx2.Request) -> httpx2.Response:
        # A blocking transport keeps the event loop from firing a timer on time.
        time.sleep(0.05)
        return httpx2.Response(200, json=completion())

    store = Recording()
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(
            credentials={"OPENAI_API_KEY": "fixture"},
            http_client=client,
            continuation=ContinuationOptions(
                store=store,
                lease_store=create_in_memory_continuation_lease_store(),
                owner_key="fixture-owner",
            ),
        )
        request = {"model": "fixture-fallback", "input": "hello"}
        await engine.create(request, CallOptions(timeout_ms=30_000))
        assert store.committed == 1
        with pytest.raises(NetworkError) as caught:
            await engine.create(request, CallOptions(timeout_ms=10))
        assert caught.value.data.subkind == "Timeout"
    assert store.committed == 1


async def test_call_timeout_refuses_to_store_what_decoding_made_late(
    authority: Json, monkeypatch: pytest.MonkeyPatch
) -> None:
    class Recording(InMemoryResponseContinuationStore):
        committed = 0

        async def commit(self, record: StoredContinuation) -> None:
            self.committed += 1
            await super().commit(record)

    def slow_decode(*arguments: Any, **keywords: Any) -> Any:
        time.sleep(0.1)
        return decode_response(*arguments, **keywords)

    monkeypatch.setattr("tokedex.engine.runtime.decode_response", slow_decode)
    store = Recording()
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(completion_response)) as client:
        engine = CompiledEngine(
            credentials={"OPENAI_API_KEY": "fixture"},
            http_client=client,
            continuation=ContinuationOptions(
                store=store,
                lease_store=create_in_memory_continuation_lease_store(),
                owner_key="fixture-owner",
            ),
        )
        with pytest.raises(NetworkError) as caught:
            await engine.create(
                {"model": "fixture-fallback", "input": "hello"}, CallOptions(timeout_ms=50)
            )
        assert caught.value.data.subkind == "Timeout"
    assert store.committed == 0


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize("blocking", ["admission", "observer"])
async def test_call_timeout_sends_nothing_once_a_blocking_callback_spent_it(
    authority: Json, streamed: bool, blocking: str
) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return completion_response(request)

    def admit(_decision: Any) -> None:
        time.sleep(0.1)

    def observe(event: Json) -> None:
        if event["stage"] == "pre-submit":
            time.sleep(0.1)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(
            credentials={"OPENAI_API_KEY": "fixture"},
            http_client=client,
            observer=observe if blocking == "observer" else None,
        )
        request, options = (
            {"model": "fixture-fallback", "input": "hello"},
            CallOptions(timeout_ms=50, admit_fidelity=admit if blocking == "admission" else None),
        )
        with pytest.raises(NetworkError) as caught:
            if streamed:
                await drain(engine.stream(request, options))
            else:
                await engine.create(request, options)
        assert caught.value.data.subkind == "Timeout"
    assert not sent


async def test_a_cancelled_call_stays_cancelled_with_no_time_left(authority: Json) -> None:
    token = CancelToken()
    token.abort()
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(completion_response)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        with pytest.raises(NetworkError) as caught:
            await engine.create(
                {"model": "fixture-fallback", "input": "hello"},
                CallOptions(cancel=token, timeout_ms=0),
            )
    assert caught.value.data.subkind == "Abort"


@pytest.mark.parametrize("spent_before_next_read", [False, True])
@pytest.mark.manual
async def test_call_timeout_still_applies_to_a_committed_stream(
    authority: Json, spent_before_next_read: bool
) -> None:
    # The upstream counts as released when the engine closes its response body.
    # A `finally` in the stalled generator is not a reliable signal: when the
    # budget is already spent before the next read (a slow consumer, or a slow
    # runner), the engine never resumes the generator, so its `finally` only
    # runs whenever the generator is garbage-collected.
    closed = asyncio.Event()

    class Stalled(httpx2.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            first = {
                "id": "native-fixture",
                "choices": [{"index": 0, "delta": {"role": "assistant", "content": "ready"}}],
            }
            yield f"data: {json.dumps(first)}\n\n".encode()
            await asyncio.Event().wait()

        async def aclose(self) -> None:
            closed.set()

    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        if not json.loads(request.content).get("stream"):
            return completion_response(request)
        sent.append(request)
        return httpx2.Response(200, stream=Stalled())

    events: list[Any] = []
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        await warm_up(engine)
        with pytest.raises(NetworkError) as caught:
            async for event in engine.stream(
                # Allow preparation to finish under CI load before the stream stalls.
                {"model": "fixture-fallback", "input": "hello"},
                CallOptions(timeout_ms=BUDGET_MS),
            ):
                events.append(event)
                if spent_before_next_read:
                    # Blocks the loop past the whole budget, so no timer fires:
                    # the next read finds the budget spent.
                    time.sleep(BUDGET_MS / 1000 + 0.05)
        assert caught.value.data.subkind == "Timeout"
    assert events
    assert not any(event.type == "response.completed" for event in events)
    assert closed.is_set()
    assert len(sent) == 1


@pytest.mark.manual
async def test_a_reader_that_outlives_the_call_timeout_gets_no_more_events(
    authority: Json,
) -> None:
    def upstream(request: httpx2.Request) -> httpx2.Response:
        if not json.loads(request.content).get("stream"):
            return completion_response(request)
        first = {
            "id": "native-fixture",
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": "ready"}}],
        }
        return httpx2.Response(200, text=f"data: {json.dumps(first)}\n\ndata: [DONE]\n\n")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        await warm_up(engine)
        events = engine.stream(
            {"model": "fixture-fallback", "input": "hello"}, CallOptions(timeout_ms=100)
        )
        await anext(events)
        await asyncio.sleep(0.15)
        with pytest.raises(NetworkError) as caught:
            await drain(events)
        assert caught.value.data.subkind == "Timeout"


async def test_no_call_timeout_leaves_the_client_default(authority: Json) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return completion_response(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream), timeout=7.0) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        await engine.create({"model": "fixture-fallback", "input": "hello"})
    assert sent[0].extensions["timeout"]["read"] == 7.0


@pytest.mark.manual
async def test_a_run_shares_one_call_timeout_across_its_model_calls(authority: Json) -> None:
    from tokedex.sdk import AsyncRouter

    class Lookup(BaseModel):
        pass

    sent: list[httpx2.Request] = []
    ran: list[bool] = []

    def lookup(_arguments: Any) -> str:
        ran.append(True)
        return "found"

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        await asyncio.sleep(SLOW_SECONDS)
        return httpx2.Response(200, json=completion(tool=len(sent) == 1))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            with pytest.raises(NetworkError) as caught:
                await run_tools(
                    router,
                    "ready?",
                    model="fixture-fallback",
                    tools=[
                        ToolDef(
                            name="lookup",
                            description="Look up one fixture key.",
                            parameters=Lookup,
                            execute=lookup,
                        )
                    ],
                    max_output_tokens=123,
                    timeout_ms=BUDGET_MS,
                )
            assert caught.value.data.subkind == "Timeout"
    assert ran == [True]
    assert len(sent) == 2
    assert sent[1].extensions["timeout"]["read"] <= BUDGET_MS / 1000 - SLOW_SECONDS + 0.05


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize("calls", [1, 2])
async def test_a_tool_that_outlives_the_call_timeout_ends_the_run(
    authority: Json, streamed: bool, calls: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    from tokedex.sdk import AsyncRouter

    class Lookup(BaseModel):
        pass

    started: list[bool] = []
    finished: list[bool] = []
    loop = asyncio.get_running_loop()
    clock = [loop.time()]
    monkeypatch.setattr(loop, "time", lambda: clock[0])
    monkeypatch.setattr("tokedex.engine.runtime.time", SimpleNamespace(monotonic=lambda: clock[0]))

    async def lookup(_arguments: Any) -> str:
        started.append(True)
        # Spend the budget in the tool, independent of model preparation and CI load.
        clock[0] += 0.2
        await asyncio.sleep(0)
        finished.append(True)
        return "found"

    tool_calls = [
        {
            "index": index,
            "id": f"fixture-call-{index}",
            "type": "function",
            "function": {"name": "lookup", "arguments": "{}"},
        }
        for index in range(calls)
    ]

    def upstream(request: httpx2.Request) -> httpx2.Response:
        if json.loads(request.content).get("stream"):
            frame = {
                "id": "native-fixture",
                "choices": [
                    {
                        "index": 0,
                        "delta": {"role": "assistant", "tool_calls": tool_calls},
                        "finish_reason": "tool_calls",
                    }
                ],
            }
            return httpx2.Response(200, text=f"data: {json.dumps(frame)}\n\ndata: [DONE]\n\n")
        payload = completion(tool=True)
        payload["choices"][0]["message"]["tool_calls"] = tool_calls
        return httpx2.Response(200, json=payload)

    tools = [
        ToolDef(
            name="lookup",
            description="Look up one fixture key.",
            parameters=Lookup,
            execute=lookup,
        )
    ]
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            if streamed:
                events = [
                    event
                    async for event in stream_tools(
                        router,
                        "ready?",
                        model="fixture-fallback",
                        tools=tools,
                        max_steps=1,
                        timeout_ms=100,
                    )
                ]
                assert events[-1].type == "run.failed"
                assert getattr(events[-1].error, "subkind", None) == "Timeout"
                assert not any(event.type == "tool.failed" for event in events)
            else:
                with pytest.raises(NetworkError) as caught:
                    await run_tools(
                        router,
                        "ready?",
                        model="fixture-fallback",
                        tools=tools,
                        max_steps=1,
                        timeout_ms=100,
                    )
                assert caught.value.data.subkind == "Timeout"
    assert started == [True], "no tool starts once the budget is gone"
    assert finished == [True], "the running tool is not interrupted"


async def test_a_callers_own_lane_gives_each_call_a_fresh_timeout(
    authority: Json, monkeypatch: pytest.MonkeyPatch
) -> None:

    clock = [1000.0]
    # Control the engine's clock without changing asyncio's clock. The budget is
    # generous for real setup work; only these logical advances decide expiry.
    monkeypatch.setattr(
        "tokedex.engine.runtime.time",
        SimpleNamespace(monotonic=lambda: clock[0], time=time.time),
    )
    budget_ms = 30_000
    budget_seconds = budget_ms / 1000
    elapsed = iter((1.0, 1.0, budget_seconds + 1))
    sent_budgets: list[float] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent_budgets.append(request.extensions["timeout"]["read"])
        clock[0] += next(elapsed)
        return completion_response(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            request = {"model": "fixture-fallback", "input": "hello"}
            for _ in range(2):
                clock[0] += budget_seconds + 1
                assert (
                    output_text(await router.create(request, CallOptions(timeout_ms=budget_ms)))
                    == "ready"
                )
            with pytest.raises(NetworkError) as caught:
                await router.create(request, CallOptions(timeout_ms=budget_ms))
            assert caught.value.data.subkind == "Timeout"
    assert sent_budgets == [budget_seconds] * 3


async def test_stored_handoff_survives_credential_rotation_and_keeps_expiry(
    authority: Json,
) -> None:
    clock = [1.0]

    def now() -> float:
        return clock[0]

    store = create_in_memory_response_continuation_store(now=now)
    leases = create_in_memory_continuation_lease_store(now=lambda: now() * 1000)
    options = ContinuationOptions(
        store=store, lease_store=leases, owner_key="fixture-owner", ttl_ms=1000
    )
    calls: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        calls.append(json.loads(request.content))
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        first = CompiledEngine(
            credentials={"OPENAI_API_KEY": "first-account"},
            http_client=client,
            continuation=options,
            now=now,
        )
        response = await first.create({"model": "fixture-alpha", "input": "one", "store": True})
        second = CompiledEngine(
            credentials={"OPENAI_API_KEY": "first-account"},
            http_client=client,
            continuation=options,
            now=now,
        )
        await second.create(
            {"model": "fixture-alpha", "input": "two", "previousResponseId": response.id}
        )
        assert [message["role"] for message in calls[-1]["messages"]] == [
            "user",
            "assistant",
            "user",
        ]
        rotated = CompiledEngine(
            credentials={"OPENAI_API_KEY": "second-account"},
            http_client=client,
            continuation=options,
            now=now,
        )
        assert (
            output_text(
                await rotated.create(
                    {"model": "fixture-alpha", "input": "two", "previousResponseId": response.id}
                )
            )
            == "ready"
        )
        clock[0] = 2.0
        with pytest.raises(GatewayError, match="expired"):
            await second.create(
                {"model": "fixture-alpha", "input": "two", "previousResponseId": response.id}
            )
        assert len(calls) == 3


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("continuation_kind", ["stored-response", "tool-affinity"])
@pytest.mark.parametrize("slot_value", [None, "", "bad/path"])
async def test_continuations_validate_slots_before_reading_provider_credentials(
    templated_deployment: Json,
    streaming: bool,
    continuation_kind: str,
    slot_value: str | None,
) -> None:
    options = ContinuationOptions(
        store=create_in_memory_response_continuation_store(),
        lease_store=create_in_memory_continuation_lease_store(),
        owner_key="fixture-owner",
    )
    values: dict[str, str | None] = {
        "OPENAI_API_KEY": "fixture-key",
        "FIXTURE_RESOURCE": "fixture-tenant",
    }
    reads: list[str] = []
    sent: list[httpx2.Request] = []
    tool_affinity = continuation_kind == "tool-affinity"

    def resolve(name: str) -> str | None:
        reads.append(name)
        return values.get(name)

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        if len(sent) == 1:
            return httpx2.Response(200, json=completion(tool=tool_affinity))
        if json.loads(request.content).get("stream"):
            chunks: list[Json] = [
                {
                    "id": "native-fixture",
                    "choices": [{"index": 0, "delta": {"role": "assistant", "content": "ready"}}],
                },
                {
                    "id": "native-fixture",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                },
            ]
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text="".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks)
                + "data: [DONE]\n\n",
            )
        return completion_response(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        first = CompiledEngine(credentials=resolve, http_client=client, continuation=options)
        initial: Json = {"model": "fixture-alpha", "input": "one", "store": not tool_affinity}
        if tool_affinity:
            initial["tools"] = [
                {"type": "function", "name": "lookup", "parameters": {"type": "object"}}
            ]
        response = await first.create(initial)
        assert len(sent) == 1
        request: Json = {"model": "fixture-alpha", "input": "two"}
        if tool_affinity:
            assert any(item["type"] == "function_call" for item in response.output)
            request["input"] = [
                {"type": "function_call_output", "callId": "fixture-call", "output": "value"}
            ]
        else:
            request["previousResponseId"] = response.id

        values["FIXTURE_RESOURCE"] = slot_value
        reads.clear()
        second = CompiledEngine(credentials=resolve, http_client=client, continuation=options)
        with pytest.raises(GatewayError) as caught:
            if streaming:
                await drain(second.stream(request))
            else:
                await second.create(request)
        assert caught.value.kind == "NotFound"
        assert reads and set(reads) == {"FIXTURE_RESOURCE"}
        assert len(sent) == 1

        values["FIXTURE_RESOURCE"] = "fixture-tenant"
        values["OPENAI_API_KEY"] = "different-fixture-key"
        reads.clear()
        if streaming:
            events = await drain(second.stream(request))
            assert events[-1].type == "response.completed"
            assert output_text(events[-1].response) == "ready"
        else:
            assert output_text(await second.create(request)) == "ready"
        assert reads[0] == "FIXTURE_RESOURCE"
        assert "OPENAI_API_KEY" in reads
        assert len(sent) == 2
        assert sent[-1].headers["authorization"] == "Bearer different-fixture-key"
        assert sent[-1].url.host == "fixture-tenant.fixture.invalid"
        messages = json.loads(sent[-1].content)["messages"]
        if tool_affinity:
            assert messages[-1]["role"] == "tool"
            assert messages[-1]["tool_call_id"] == "fixture-call"
        else:
            assert [message["role"] for message in messages] == ["user", "assistant", "user"]


async def test_response_reservation_excludes_concurrent_resume_and_releases_on_abort(
    authority: Json,
) -> None:
    entered = asyncio.Event()
    calls = 0

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        if calls == 2:
            entered.set()
            await asyncio.Event().wait()
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        first = await engine.create({"model": "fixture-alpha", "input": "one", "store": True})
        request = {"model": "fixture-alpha", "input": "two", "previousResponseId": first.id}
        token = CancelToken()
        task = asyncio.create_task(engine.create(request, CallOptions(cancel=token)))
        await asyncio.wait_for(entered.wait(), HANG_LIMIT_SECONDS)
        with pytest.raises(GatewayError, match="already being continued"):
            await engine.create(request)
        token.abort()
        with pytest.raises(NetworkError):
            await task
        assert output_text(await engine.create(request)) == "ready"
        assert calls == 3


async def test_nonstored_tool_lease_pins_replay_and_is_consumed(authority: Json) -> None:
    calls: list[Json] = []
    clock = [1000.0]

    def upstream(request: httpx2.Request) -> httpx2.Response:
        calls.append(json.loads(request.content))
        if len(calls) == 1:
            return httpx2.Response(503)
        return httpx2.Response(200, json=completion(tool=len(calls) == 2))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client, now=lambda: clock[0]
        )
        first = await engine.create(
            {
                "model": "fixture-fallback",
                "input": "lookup",
                "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}],
            }
        )
        assert (
            first.output[1 if first.output[0]["type"] == "message" else 0]["type"]
            == "function_call"
        )
        await engine.create(
            {
                "model": "fixture-fallback",
                "input": [
                    {"type": "function_call_output", "callId": "fixture-call", "output": "value"}
                ],
            }
        )
        clock[0] += 61
        await engine.create({"model": "fixture-fallback", "input": "fresh"})
        assert [call["model"] for call in calls] == [
            "fixture-alpha",
            "fixture-beta",
            "fixture-beta",
            "fixture-alpha",
        ]


async def test_completed_stream_tool_call_keeps_affinity_when_reader_stops_before_terminal(
    authority: Json,
) -> None:
    sent: list[str] = []
    lease_store = create_in_memory_continuation_lease_store()
    continuation = ContinuationOptions(
        store=create_in_memory_response_continuation_store(),
        lease_store=lease_store,
        owner_key="fixture-owner",
    )
    chunk = {
        "id": "native-tool",
        "choices": [
            {
                "index": 0,
                "delta": {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": "fixture-call",
                            "type": "function",
                            "function": {"name": "lookup", "arguments": "{}"},
                        }
                    ]
                },
                "finish_reason": "tool_calls",
            }
        ],
    }

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        if len(sent) == 1:
            return httpx2.Response(503)
        if len(sent) == 2:
            return httpx2.Response(200, text="data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n")
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        first = CompiledEngine(
            credentials={"OPENAI_API_KEY": "fixture"},
            http_client=client,
            continuation=continuation,
        )
        stream = first.stream(
            {
                "model": "fixture-fallback",
                "input": "lookup",
                "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}],
            }
        )
        assert isinstance(stream, AsyncGenerator)
        call: Mapping[str, Any] | None = None
        async for event in stream:
            if (
                event.type == "response.output_item.done"
                and event.item is not None
                and event.item["type"] == "function_call"
            ):
                call = event.item
                break
        await stream.aclose()
        assert call is not None
        second = CompiledEngine(
            credentials={"OPENAI_API_KEY": "fixture"},
            http_client=client,
            continuation=continuation,
        )
        await second.create(
            {
                "model": "fixture-fallback",
                "input": [
                    call,
                    {"type": "function_call_output", "callId": "fixture-call", "output": "value"},
                ],
            }
        )
        assert sent == ["fixture-alpha", "fixture-beta", "fixture-beta"]


async def test_model_group_filters_reviewed_variant_facts_before_ranking(authority: Json) -> None:
    groups = authority["deploymentGroups"][:2]
    for group, identity in zip(
        groups, ("fixture-quality-alpha", "fixture-quality-beta"), strict=True
    ):
        group["canonicalModelId"] = identity
    authority["modelGroups"] = [
        {
            "modelGroupId": "fixture-ranked",
            "publicModelId": "fixture-ranked",
            "enabled": True,
            "discovery": {"listed": True},
            "clientDialects": [
                {
                    "clientDialectId": "openai.chat-completions",
                    "candidates": [{"groupId": group["groupId"]} for group in groups],
                }
            ],
            "models": [
                {"modelId": group["canonicalModelId"], "rankingVariantId": "reviewed"}
                for group in groups
            ],
            "modelGroupStrategy": {
                "strategy": {
                    "pipeline": [
                        {"filter": {"and": [{"intelligence": {">=": 50}}, {"price": {"<": 10}}]}},
                        {"sort": [{"price": "asc"}]},
                    ]
                },
                "facts": {
                    "intelligence": {"metric": "fixture-metric"},
                    "price": {
                        "source": "token-blend",
                        "priceBlend": {"inputWeight": 3, "outputWeight": 1},
                    },
                },
            },
            "maxRequestNativeAttempts": 2,
            "fallbackEligibleFailureClasses": ["provider-unavailable"],
        }
    ]
    selected: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        selected.append(json.loads(request.content)["model"])
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        engine.metadata = {
            "models": [
                {
                    "modelId": "fixture-quality-alpha",
                    "variants": [
                        {
                            "variantId": "reviewed",
                            "intelligenceIndex": {"value": 99, "estimated": True},
                        }
                    ],
                },
                {
                    "modelId": "fixture-quality-beta",
                    "variants": [
                        {
                            "variantId": "reviewed",
                            "intelligenceIndex": {"value": 60, "estimated": False},
                        }
                    ],
                },
            ],
            "endpoints": [
                {
                    "endpointId": deployment["endpointId"],
                    "prices": {"input": str(index + 1), "output": str(index + 1)},
                }
                for index, deployment in enumerate(authority["deployments"])
            ],
        }
        assert (
            output_text(await engine.create({"model": "fixture-ranked", "input": "hi"})) == "ready"
        )
    assert selected == ["fixture-beta"]


def _image_router(authority: Json, groups: list[Json]) -> None:
    alpha = next(d for d in authority["deployments"] if d["deploymentId"] == "fixture-alpha")
    for operation in alpha["operations"]:
        operation["effectiveBehaviorBindings"] = [
            binding
            for binding in operation["effectiveBehaviorBindings"]
            if binding["behaviorContractId"] != "behavior.chat.image-input.v1"
        ]
    authority["modelGroups"] = [
        {
            "modelGroupId": "fixture-keyed",
            "publicModelId": "fixture-keyed",
            "enabled": True,
            "discovery": {"listed": True},
            "clientDialects": [
                {
                    "clientDialectId": "openai.chat-completions",
                    "candidates": [{"groupId": group["groupId"]} for group in groups],
                }
            ],
            "models": [{"modelId": group["canonicalModelId"]} for group in groups],
            "modelGroupStrategy": {"strategy": {"pipeline": []}, "facts": {}},
            "maxRequestNativeAttempts": 2,
            "fallbackEligibleFailureClasses": ["provider-unavailable"],
        }
    ]


async def test_every_sibling_refuses_so_the_ready_one_explains_why(
    authority: Json, monkeypatch: pytest.MonkeyPatch
) -> None:
    group = next(g for g in authority["deploymentGroups"] if g["groupId"] == "fixture-fallback")
    # The unavailable first member cannot read images. The ready one can,
    # but has a smaller output ceiling.
    _image_router(authority, [group])
    beta = next(d for d in authority["deployments"] if d["deploymentId"] == "fixture-beta")
    beta["limits"]["maxOutputTokens"] = 10

    def only_beta(member: Json) -> bool:
        return member["deploymentId"] == "fixture-beta"

    image = {"type": "input_image", "source": {"type": "url", "url": "https://example.invalid/i"}}
    async with ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}) as engine:
        monkeypatch.setattr(engine, "deployment_ready", only_beta)
        for model in ("fixture-fallback", "fixture-keyed"):
            with pytest.raises(FidelityError) as refused:
                await engine.create(
                    {
                        "model": model,
                        "input": [{"type": "message", "role": "user", "content": [image]}],
                        "maxOutputTokens": 11,
                    }
                )
            assert [issue.path for issue in refused.value.issues] == ["$.maxOutputTokens"]


async def test_model_group_answers_with_a_keyed_candidates_refusal_not_an_unavailable_model(
    authority: Json, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Alpha cannot read images and beta can; only alpha has keys.
    groups = authority["deploymentGroups"][:2]
    for group, identity in zip(groups, ("fixture-text-only", "fixture-reader"), strict=True):
        group["canonicalModelId"] = identity
    _image_router(authority, groups)
    request: Json = {
        "model": "fixture-keyed",
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_image",
                        "source": {"type": "url", "url": "https://example.invalid/image.png"},
                    }
                ],
            }
        ],
    }
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)

        def only_alpha(member: Json) -> bool:
            return member["deploymentId"] == "fixture-alpha"

        def none(_member: Json) -> bool:
            return False

        monkeypatch.setattr(engine, "deployment_ready", only_alpha)
        with pytest.raises((FidelityError, GatewayError)) as refused:
            await engine.create(request)
        assert not (isinstance(refused.value, GatewayError) and refused.value.kind == "NotFound")
        assert "image" in str(refused.value)
        request["input"][0]["content"][0] = {
            "type": "input_file",
            "source": {"type": "file_id", "fileId": "file-private"},
        }
        with pytest.raises(FidelityError) as file_refusal:
            await engine.create(request)
        assert any("file reference" in issue.feature for issue in file_refusal.value.issues)
        assert "file-private" not in str(file_refusal.value)
        # With no keyed candidate the model is unavailable.
        monkeypatch.setattr(engine, "deployment_ready", none)
        with pytest.raises(GatewayError) as unavailable:
            await engine.create(request)
        assert unavailable.value.kind == "NotFound"
    assert sent == []


async def _walk_failure(authority: Json, group_ids: list[str]) -> tuple[list[str], ProviderError]:
    """A ModelGroup over the named Groups: one call overloaded, then one refused."""
    authority["modelGroups"] = [
        {
            "modelGroupId": "fixture-pair",
            "publicModelId": "fixture-pair",
            "enabled": True,
            "discovery": {"listed": True},
            "clientDialects": [
                {
                    "clientDialectId": "openai.chat-completions",
                    "candidates": [{"groupId": group_id} for group_id in group_ids],
                }
            ],
            "models": [
                {"modelId": group["canonicalModelId"]}
                for group in authority["deploymentGroups"]
                if group["groupId"] in group_ids
            ],
            "modelGroupStrategy": {"strategy": {"pipeline": []}, "facts": {}},
            "maxRequestNativeAttempts": 2,
            "fallbackEligibleFailureClasses": ["provider-unavailable"],
        }
    ]
    replies = [
        httpx2.Response(503, json={"error": {"message": "overloaded", "type": "server_error"}}),
        httpx2.Response(
            400, json={"error": {"message": "bad request", "type": "invalid_request_error"}}
        ),
    ]
    selected: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        selected.append(json.loads(request.content)["model"])
        return replies[len(selected) - 1]

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        with pytest.raises(ProviderError) as raised:
            await engine.create({"model": "fixture-pair", "input": "hi"})
    # The later refusal still decides the answer.
    assert raised.value.data.status_code == 400
    return selected, raised.value


async def test_model_group_reports_an_earlier_models_failure_beside_the_refusal_ending_the_walk(
    authority: Json,
) -> None:
    selected, error = await _walk_failure(authority, ["fixture-alpha", "fixture-beta"])
    assert selected == ["fixture-alpha", "fixture-beta"]
    assert str(error) == "bad request; an earlier model, fixture-alpha, failed first: overloaded"


async def test_model_group_adds_nothing_for_a_retry_within_the_group_ending_the_walk(
    authority: Json,
) -> None:
    # One candidate Group retries its own second host; that failure is the Group's own.
    selected, error = await _walk_failure(authority, ["fixture-fallback"])
    assert selected == ["fixture-alpha", "fixture-beta"]
    assert str(error) == "bad request"


def _intelligence_ranked(authority: Json, pins: dict[str, str], source: str = "reviewed") -> None:
    groups = authority["deploymentGroups"][:2]
    for group, identity in zip(
        groups, ("fixture-quality-alpha", "fixture-quality-beta"), strict=True
    ):
        group["canonicalModelId"] = identity
    authority["modelGroups"] = [
        {
            "modelGroupId": "fixture-ranked",
            "publicModelId": "fixture-ranked",
            "enabled": True,
            "discovery": {"listed": True},
            "clientDialects": [
                {
                    "clientDialectId": "openai.chat-completions",
                    "candidates": [{"groupId": group["groupId"]} for group in groups],
                }
            ],
            "models": [
                {
                    "modelId": group["canonicalModelId"],
                    **(
                        {}
                        if group["canonicalModelId"] not in pins
                        else {"rankingVariantId": pins[group["canonicalModelId"]]}
                    ),
                }
                for group in groups
            ],
            "strategySource": source,
            "modelGroupStrategy": {
                "strategy": {"pipeline": [{"sort": [{"intelligence": "desc"}]}]},
                "facts": {"intelligence": {"metric": "fixture-metric"}},
            },
            "maxRequestNativeAttempts": 2,
            "fallbackEligibleFailureClasses": ["provider-unavailable"],
        }
    ]


def _variants(*entries: tuple[str, float | None, bool]) -> list[Json]:
    return [
        {
            "variantId": variant,
            "reasoning": True,
            "effort": None,
            "intelligenceIndex": None
            if value is None
            else {"value": value, "estimated": estimated},
        }
        for variant, value, estimated in entries
    ]


async def _served(metadata: list[Json]) -> list[str]:
    bodies: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        engine.metadata = {"models": metadata, "endpoints": []}
        await engine.create({"model": "fixture-ranked", "input": "hi"})
    # Pinned and unlabelled scores leave the effort to the caller/provider.
    assert all("reasoning_effort" not in body and "reasoning" not in body for body in bodies)
    return [body["model"] for body in bodies]


async def test_model_group_ranks_a_pinned_member_only_at_its_pinned_variant(
    authority: Json,
) -> None:
    _intelligence_ranked(authority, {"fixture-quality-alpha": "v-a"})
    metadata = [
        {
            "modelId": "fixture-quality-alpha",
            "variants": _variants(("v-a", 40, False), ("v-d", 70, False)),
        },
        {"modelId": "fixture-quality-beta", "variants": _variants(("v-a", 65, False))},
    ]
    assert await _served(metadata) == ["fixture-beta"]


@pytest.mark.parametrize(
    ("fact", "direction", "expected"),
    [
        ("cost-per-task", "asc", "fixture-alpha"),
        ("time-per-task", "asc", "fixture-beta"),
        ("cost-per-task", "desc", "fixture-beta"),
        ("time-per-task", "desc", "fixture-alpha"),
    ],
)
@pytest.mark.parametrize(
    "case", ["asymmetric", "tie", "missing", "unpinned", "unknown-variant", "wrong-metric"]
)
async def test_task_metric_public_dispatch_uses_only_the_pinned_measured_variant(
    authority: Json, fact: str, direction: str, expected: str, case: str
) -> None:
    pins = {"fixture-quality-alpha": "shown", "fixture-quality-beta": "shown"}
    if case == "unpinned":
        del pins["fixture-quality-alpha"]
    if case == "unknown-variant":
        pins["fixture-quality-alpha"] = "absent"
    _intelligence_ranked(authority, pins)
    strategy = authority["modelGroups"][0]["modelGroupStrategy"]
    strategy["strategy"] = {"pipeline": [{"sort": [{fact: direction}]}]}
    strategy["facts"] = {fact: {"metric": "fixture-metric"}}
    alpha: Json = {
        "variantId": "shown",
        "costPerTask": {"usd": "2"},
        "timePerTask": {"seconds": 20},
    }
    beta: Json = {"variantId": "shown", "costPerTask": {"usd": "9"}, "timePerTask": {"seconds": 3}}
    field = "costPerTask" if fact == "cost-per-task" else "timePerTask"
    if case == "missing":
        alpha[field] = None
    if case == "tie":
        beta[field] = copy.deepcopy(alpha[field])
    metadata = [
        {
            "modelId": "fixture-quality-alpha",
            "variants": [
                alpha,
                {
                    "variantId": "other",
                    "costPerTask": {"usd": "0.01"},
                    "timePerTask": {"seconds": 1},
                },
            ],
        },
        {"modelId": "fixture-quality-beta", "variants": [beta]},
    ]
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        engine.metadata = {
            "qualityMetric": "other-metric" if case == "wrong-metric" else "fixture-metric",
            "models": metadata,
            "endpoints": [],
        }
        if case == "wrong-metric":
            assert "fixture-ranked" not in engine.models()
            with pytest.raises(GatewayError):
                await engine.create({"model": "fixture-ranked", "input": "hi"})
            assert sent == []
            return
        assert "fixture-ranked" in engine.models()
        await engine.create({"model": "fixture-ranked", "input": "hi"})
    if case == "tie":
        expected = "fixture-alpha"
    elif case != "asymmetric":
        expected = "fixture-beta"
    assert sent == [expected]


async def test_model_group_keeps_an_unpinned_member_excluded_under_an_operator_strategy(
    authority: Json,
) -> None:
    # Under a reviewed strategy alpha's measured 70 would lead beta's pinned 65.
    alpha = _variants(("v-d", 70, False))
    beta = _variants(("v-a", 65, False))
    metadata = [
        {"modelId": "fixture-quality-alpha", "variants": alpha},
        {"modelId": "fixture-quality-beta", "variants": beta},
    ]
    _intelligence_ranked(authority, {"fixture-quality-beta": "v-a"})
    assert await _served(metadata) == ["fixture-alpha"]
    _intelligence_ranked(authority, {"fixture-quality-beta": "v-a"}, "operator")
    assert await _served(metadata) == ["fixture-beta"]


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("carrier", ["encryptedContent", "xai.reasoning", "openai.reasoning"])
@pytest.mark.parametrize("with_include", [False, True])
async def test_compiled_chat_include_is_native_not_a_cross_dialect_loss(
    authority: Json, policy: Literal["strict", "best_effort"], carrier: str, with_include: bool
) -> None:
    from tokedex.core.ir import CanonicalResponseRequest, FidelityDecision, FidelityError

    group = authority["deploymentGroups"][0]
    group["clientDialectId"] = "openai.responses"
    grant_degradation(
        authority,
        group,
        {
            "degradationId": "drop-foreign-reasoning-replay",
            "action": "omit",
            "when": {
                "canonicalPath": "$.input",
                "semanticFeatureId": "operational.foreign-reasoning-replay",
            },
            "resultContract": {
                "kind": "reported-degradation",
                "reportCode": "provider.degradation.fixture.foreign_reasoning_state_dropped",
            },
        },
        replace=True,
    )
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        for include in (None, [], ["reasoning.encrypted_content"]):
            request: Json = {"model": "fixture-alpha", "input": "hi"}
            if include is not None:
                request["include"] = include
            response = await engine.create(request, CallOptions(fidelity=policy))
            decision = cast(FidelityDecision, getattr(response, "_fidelity"))
            assert decision.fidelity == "native"
            assert not decision.degradations
            assert [issue.reason for issue in decision.issues or []] == (
                ["This route returns no encrypted reasoning item."] if include else []
            )
            assert "include" not in sent[-1]
        before = len(sent)
        for include in (
            ["unknown"],
            ["reasoning.encrypted_content"] * 2,
            ["reasoning.encrypted_content", "unknown"],
        ):
            with pytest.raises(FidelityError):
                await engine.create(
                    {"model": "fixture-alpha", "input": "hi", "include": include},
                    CallOptions(fidelity=policy),
                )
        reasoning: Json = {
            "type": "reasoning",
            "assistantMessageId": "assistant",
            "content": [],
            "summary": [],
        }
        if carrier == "encryptedContent":
            reasoning["encryptedContent"] = "opaque-fixture"
        else:
            reasoning["providerState"] = [
                {
                    "type": carrier,
                    "encryptedContent": "opaque-fixture",
                    **({"itemId": "fixture-reasoning"} if carrier == "openai.reasoning" else {}),
                }
            ]
        encrypted_request: Json = {
            "model": "fixture-alpha",
            "input": [{"type": "message", "role": "user", "content": "hi"}, reasoning],
        }
        if with_include:
            encrypted_request["include"] = ["reasoning.encrypted_content"]
        CanonicalResponseRequest.model_validate(encrypted_request)
        feature, source, reason = (
            (
                "unsigned reasoning",
                "reasoning",
                "This target takes back only reasoning it signed.",
            )
            if carrier == "encryptedContent"
            else (
                "foreign signed reasoning item",
                "reasoning.signed-state",
                "The item carries another provider's signed reasoning state, "
                "which this target cannot read or replay.",
            )
        )
        code = "provider.degradation.fixture.foreign_reasoning_state_dropped"
        if policy == "strict":
            with pytest.raises(FidelityError) as caught:
                await engine.create(encrypted_request, CallOptions(fidelity=policy))
            # Strict keeps the foreign item, so the codec refuses the state itself.
            assert [issue.model_dump(exclude_none=True) for issue in caught.value.issues] == [
                {
                    "path": "$.input[1].encryptedContent",
                    "feature": "encrypted reasoning history",
                    "fidelity": "unsupported",
                    "reason": "This route cannot replay encrypted reasoning history.",
                }
                if carrier == "encryptedContent"
                else {
                    "path": "$.input[1].providerState",
                    "feature": "signed reasoning state",
                    "fidelity": "unsupported",
                }
            ]
            assert len(sent) == before
        else:
            response = await engine.create(encrypted_request, CallOptions(fidelity=policy))
            decision = cast(FidelityDecision, getattr(response, "_fidelity"))
            assert decision.fidelity == "lossy_transform"
            assert [loss.model_dump(exclude_none=True) for loss in decision.degradations] == [
                {
                    "code": code,
                    "path": "$.input",
                    "feature": feature,
                    "action": "omit",
                    "source": source,
                    "target": "provider_history_without_reasoning",
                    "reason": reason,
                }
            ]
            assert [issue.model_dump(exclude_none=True) for issue in decision.issues or []] == (
                [
                    {
                        "code": "provider.openai_compatible.reasoning_not_encrypted",
                        "path": "$.include",
                        "feature": "encrypted reasoning request",
                        "fidelity": "native",
                        "reason": "This route returns no encrypted reasoning item.",
                    }
                ]
                if with_include
                else []
            )
            assert len(sent) == before + 1
            assert sent[-1]["messages"] == [{"role": "user", "content": "hi"}]
            assert "opaque-fixture" not in json.dumps(sent[-1])


async def test_only_compiled_losses_are_admitted_and_reported(authority: Json) -> None:
    group = authority["deploymentGroups"][0]
    group["clientDialectId"] = "openai.responses"
    rule = {
        "degradationId": "drop-request-metadata",
        "action": "omit",
        "when": {"canonicalPath": "$.metadata", "semanticFeatureId": "advisory.request-metadata"},
        "resultContract": {
            "kind": "reported-degradation",
            "reportCode": "provider.degradation.fixture.metadata_omitted",
        },
    }
    grant_degradation(authority, group, rule, replace=True)
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        request = {"model": "fixture-alpha", "input": "hi", "metadata": {"tag": "fixture"}}
        from tokedex.core.ir import FidelityError

        with pytest.raises(FidelityError):
            await engine.create(request, CallOptions(fidelity="strict"))
        assert sent == []
        response = await engine.create(request, CallOptions(fidelity="best_effort"))
        assert "metadata" not in sent[0]
        decision = getattr(response, "_fidelity")
        assert decision.fidelity == "lossy_transform"
        assert [loss.code for loss in decision.degradations] == [
            "provider.degradation.fixture.metadata_omitted"
        ]


def grant_custom_carrier(authority: Json) -> None:
    group = authority["deploymentGroups"][0]
    group["clientDialectId"] = "openai.responses"
    grant_degradation(
        authority,
        group,
        {
            "degradationId": "custom-tool-as-string-function",
            "operationId": single_wire_operation(group)["operationId"],
            "defaultEligible": False,
            "action": "approximate",
            "when": {"canonicalPath": "$.tools", "semanticFeatureId": "operational.custom-tool"},
            "resultContract": {
                "kind": "reported-degradation",
                "reportCode": "provider.degradation.fixture.custom_tool",
            },
        },
        replace=True,
    )


async def test_custom_tool_string_carrier_stream_preserves_split_escapes(authority: Json) -> None:
    grant_custom_carrier(authority)
    arguments = ['{"input":"line', "\\n\\uD83D", '\\uDE00"}']
    chunks: list[Json] = [
        {
            "id": "native-custom",
            "choices": [
                {
                    "index": 0,
                    "delta": {
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": "custom-fixture",
                                "type": "function",
                                "function": {"name": "custom_lookup", "arguments": ""},
                            }
                        ]
                    },
                }
            ],
        }
    ]
    chunks.extend(
        {
            "id": "native-custom",
            "choices": [
                {
                    "index": 0,
                    "delta": {"tool_calls": [{"index": 0, "function": {"arguments": fragment}}]},
                }
            ],
        }
        for fragment in arguments
    )
    chunks.append(
        {
            "id": "native-custom",
            "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
        }
    )
    payload = (
        "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
    )
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(200, text=payload))
    ) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        events = [
            event
            async for event in engine.stream(
                {
                    "model": "fixture-alpha",
                    "input": "lookup",
                    "tools": [{"type": "custom", "name": "custom_lookup"}],
                },
                CallOptions(fidelity="best_effort"),
            )
        ]
    assert (
        "".join(
            event.delta or ""
            for event in events
            if event.type == "response.custom_tool_call_input.delta"
        )
        == "line\n😀"
    )
    terminal = events[-1].response
    assert terminal is not None
    call = next(item for item in terminal.output if item["type"] == "custom_tool_call")
    assert call["input"] == "line\n😀"
    assert call["callId"] == "custom-fixture"
    assert not any(event.type == "response.function_call_arguments.delta" for event in events)


@pytest.mark.parametrize("translated", [False, True])
@pytest.mark.parametrize("provider_state", [False, True])
@pytest.mark.parametrize("choice", ["named", "allowed"])
async def test_responses_custom_carrier_follows_the_member_approval_on_both_turns(
    authority: Json,
    translated: bool,
    provider_state: bool,
    choice: str,
) -> None:
    group = authority["deploymentGroups"][0]
    member = authority["deployments"][0]
    group["clientDialectId"] = "openai.responses"
    group["operations"] = [on_responses(single_wire_operation(group))]
    member["operations"] = [on_responses(member["operations"][0])]
    if provider_state:
        group["continuationPolicyId"] = "preserve-provider-state"
        member["operations"][-1]["continuationPolicyId"] = "preserve-provider-state"
    if translated:
        grant_custom_carrier(authority)
    sent: list[Json] = []
    text = 'A "note"\nΩ'
    kind = "function" if translated else "custom"
    tools: list[Json] = [{"type": "custom", "name": "save"}]
    selector: Json = {"type": "custom", "name": "save"}
    expected: Json = {"type": kind, "name": "save"}
    if choice == "allowed":
        lookup = {"type": "function", "name": "lookup"}
        tools.append({**lookup, "parameters": {"type": "object", "properties": {}}})
        selector = {"type": "allowed_tools", "mode": "auto", "tools": [lookup, selector]}
        expected = {"type": "allowed_tools", "mode": "auto", "tools": [lookup, expected]}
    native = {
        "type": "function_call" if translated else "custom_tool_call",
        "id": "fc_fixture",
        "call_id": "call_fixture",
        "name": "save",
        **({"arguments": json.dumps({"input": text})} if translated else {"input": text}),
        "status": "completed",
    }

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": f"resp_{len(sent)}",
                "object": "response",
                "status": "completed",
                "output": [native] if len(sent) == 1 else [],
                "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
            },
        )

    options = CallOptions(fidelity="best_effort")
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:
            response = await engine.create(
                {
                    "model": "fixture-alpha",
                    "input": "save",
                    "tools": tools,
                    "toolChoice": selector,
                    "store": True,
                },
                options,
            )
            call = response.output[0]
            assert call["type"] == "custom_tool_call"
            assert call["input"] == text and call["callId"] == native["call_id"]
            losses = [loss.code for loss in getattr(response, "_fidelity").degradations]
            assert losses == (["provider.degradation.fixture.custom_tool"] if translated else [])
            await engine.create(
                {
                    "model": "fixture-alpha",
                    "previousResponseId": response.id,
                    "store": False,
                    "input": [
                        {
                            "type": "custom_tool_call_output",
                            "callId": call["callId"],
                            "output": "ok",
                        }
                    ],
                },
                options,
            )
    assert len(sent) == 2
    assert not any(key.startswith("_") for body in sent for key in body)
    assert sent[0]["tools"][0]["type"] == kind
    assert sent[0]["tool_choice"] == expected
    assert sent[1]["store"] is False
    result = sent[1]["input"][-1]
    assert result["call_id"] == native["call_id"]
    assert result["type"] == native["type"] + "_output" and result["output"] == "ok"
    if translated:
        assert sent[0]["tools"][0]["parameters"]["required"] == ["input"]
    if provider_state:
        assert sent[0]["store"] is True
        assert sent[1]["previous_response_id"] == "resp_1"
        assert sent[1]["input"] == [result]
        return
    assert "store" not in sent[0] and "previous_response_id" not in sent[1]
    replay = sent[1]["input"][-2]
    assert replay["type"] == native["type"] and replay["name"] == native["name"]
    assert replay["call_id"] == native["call_id"]
    if translated:
        assert json.loads(replay["arguments"]) == {"input": text}
    else:
        assert replay["input"] == text


@pytest.mark.parametrize("case", ["strict", "implicit", "excluded"])
async def test_custom_carrier_requires_a_permitted_translation(authority: Json, case: str) -> None:
    grant_custom_carrier(authority)
    tool: Json = {"type": "custom", "name": "save"}
    if case == "excluded":
        # A policy shared with other Groups cannot restore an excluded binding.
        group = authority["deploymentGroups"][0]
        custom = {
            row["behaviorContractId"]
            for row in authority["behaviorContractDefinitions"]
            if row["capabilityId"] == "tools.custom-roundtrip"
        }
        group["capabilities"].remove("tools.custom-roundtrip")
        operation = single_wire_operation(group)
        operation["effectiveBehaviorBindings"] = [
            binding
            for binding in operation["effectiveBehaviorBindings"]
            if binding["behaviorContractId"] not in custom
        ]
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:
            request = {"model": "fixture-alpha", "input": "save", "tools": [tool]}
            if case == "implicit":
                implicit = await engine.create(request, CallOptions())
                explicit = await engine.create(request, CallOptions(fidelity="best_effort"))
                assert getattr(implicit, "_fidelity") == getattr(explicit, "_fidelity")
                assert len(sent) == 2
                assert all(
                    json.loads(call.content)["tools"][0]["type"] == "function" for call in sent
                )
                return
            options = CallOptions(fidelity="strict" if case == "strict" else "best_effort")
            with pytest.raises(FidelityError) as error:
                await engine.create(request, options)
    assert any(issue.path.startswith("$.tools") for issue in error.value.issues)
    assert not sent


async def test_custom_carrier_describes_a_grammar_under_best_effort(authority: Json) -> None:
    # A Chat member can't enforce a grammar, so it tells the model the grammar
    # instead, as the gateway does; under strict the grammar is refused.
    grant_custom_carrier(authority)
    grammar: Json = {"type": "grammar", "syntax": "regex", "definition": "[a-z]+"}
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:
            request: Json = {
                "model": "fixture-alpha",
                "input": "save",
                "tools": [{"type": "custom", "name": "save", "format": grammar}],
            }
            with pytest.raises(FidelityError) as error:
                await engine.create(request, CallOptions(fidelity="strict"))
            assert not sent
            assert any(issue.path.startswith("$.tools") for issue in error.value.issues)
            await engine.create(request, CallOptions(fidelity="best_effort"))
    [body] = sent
    assert body["tools"][0]["function"]["parameters"]["properties"]["input"] == {
        "type": "string",
        "description": "Input constrained by the caller's custom format: "
        + json.dumps(grammar, separators=(",", ":")),
    }


async def test_tool_runs_forward_compiled_call_controls(
    authority: Json,
) -> None:

    from tokedex.core import CancelToken
    from tokedex.sdk import AsyncRouter

    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        payload = completion()
        payload["choices"][0]["message"]["content"] = '{"ready":true}'
        return httpx2.Response(200, json=payload)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            await run_tools(
                router,
                "ready?",
                model="fixture-fallback",
                tools=[],
                max_output_tokens=123,
                timeout_ms=30_000,
            )
            assert len(sent) == 1
            assert all(
                json.loads(request.content)["max_completion_tokens"] == 123 for request in sent
            )
            assert all(0 < request.extensions["timeout"]["read"] <= 30 for request in sent)
            token = CancelToken()
            token.abort()
            with pytest.raises(Exception) as failure:
                await run_tools(
                    router,
                    "ready?",
                    model="fixture-fallback",
                    tools=[],
                    cancel=token,
                )
            assert getattr(getattr(failure.value, "data", None), "subkind", None) == "Abort"
            assert len(sent) == 1


async def test_opaque_preservation_is_bound_to_projection_and_dispatch_lifetime(
    authority: Json,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from tokedex.core._ir_preservation import (
        issue_native_request_preservation_marker,
        issue_native_request_preservation_permit,
    )
    from tokedex.core.ir import (
        CanonicalResponseRequest,
        FidelityError,
        assert_native_request_preservation_permit,
    )

    group = next(
        group
        for group in authority["deploymentGroups"]
        if group["publicModelId"] == "fixture-alpha"
    )
    association = {
        "clientDialectId": group["clientDialectId"],
        "requestContractId": group["projectionContract"]["requestContractId"],
    }
    issued: list[tuple[CanonicalResponseRequest, object]] = []

    def issue(request: CanonicalResponseRequest, selected: dict[str, str]) -> object:
        permit = issue_native_request_preservation_permit(request, selected)
        issued.append((request, permit))
        return permit

    monkeypatch.setattr("tokedex.engine.runtime.issue_native_request_preservation_permit", issue)
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        typed, permit = issued[-1]
        assert_native_request_preservation_permit(typed, permit, association)
        assert typed.model == "fixture-alpha"
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            request = CanonicalResponseRequest(model="fixture-alpha", input="original")
            issue_native_request_preservation_marker(
                request, {"association": association, "publicModel": request.model}
            )
            await router.create(request, CallOptions())
            with pytest.raises(ValueError, match="admitted compiled permit"):
                assert_native_request_preservation_permit(*issued[-1], association)
            foreign = CanonicalResponseRequest(model="fixture-alpha", input="foreign")
            issue_native_request_preservation_marker(
                foreign,
                {
                    "association": {**association, "requestContractId": "foreign"},
                    "publicModel": foreign.model,
                },
            )
            with pytest.raises(FidelityError):
                await router.create(foreign, CallOptions())
            assert len(sent) == 1


@pytest.mark.parametrize("stream", [False, True])
async def test_compiled_observer_reports_canonical_stages_without_auth_and_survives_throws(
    authority: Json,
    stream: bool,
) -> None:
    seen: list[Json] = []

    def observe(event: Json) -> None:
        seen.append(event)
        if event["stage"] == "pre-submit":
            raise RuntimeError("observer failure")

    def upstream(request: httpx2.Request) -> httpx2.Response:
        if not json.loads(request.content).get("stream"):
            return httpx2.Response(200, json=completion())
        chunks: list[Json] = [
            {"id": "native-fixture", "choices": [{"index": 0, "delta": {"content": "ready"}}]},
            {
                "id": "native-fixture",
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
            },
        ]
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n",
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(
            credentials={"OPENAI_API_KEY": "fixture-secret-auth"},
            http_client=client,
            observer=observe,
        )
        request: Json = {"model": "fixture-alpha", "input": "hi"}
        if stream:
            events = [event async for event in engine.stream(request)]
            response = events[-1].response
            assert response is not None
        else:
            response = await engine.create(request)
        assert output_text(response) == "ready"
    stages = [event["stage"] for event in seen]
    if stream:
        assert stages[:3] == ["route-select", "pre-submit", "stream-start"]
        assert stages[3:-2] and set(stages[3:-2]) == {"chunk"}
        assert stages[-2:] == ["stream-end", "completion"]
    else:
        assert stages == ["route-select", "pre-submit", "completion"]
    assert len({event["requestId"] for event in seen}) == 1
    assert all(
        event["attempt"] == 0 and event["routeIndex"] == 0 and event["protocol"] == "responses"
        for event in seen
    )
    assert seen[1]["request"]["model"] == "fixture-alpha"
    assert seen[-1]["result"]["responses"][0]["output"]
    assert "fixture-secret-auth" not in json.dumps(seen)


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    ("same_origin", "role", "replay_field"),
    [(True, "system", "reasoning"), (False, "developer", "reasoning_content")],
)
async def test_chat_instruction_and_replay_conventions_follow_the_serving_origin(
    authority: Json, stream: bool, same_origin: bool, role: str, replay_field: str
) -> None:
    deployment = authority["deployments"][0]
    credential = deployment["credentialResolverRef"]["reference"]
    origin = deployment["providerApiOrigin"] if same_origin else "https://other.invalid"
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        if not stream:
            return completion_response(request)
        choice = {"index": 0, "delta": {"content": "ready"}, "finish_reason": "stop"}
        event = json.dumps({"id": "native-fixture", "choices": [choice]})
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=f"data: {event}\n\ndata: [DONE]\n\n",
        )

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        ManagedEngine(credentials={credential: "fixture"}, http_client=client) as engine,
    ):
        # A provider can serve Chat on a second API with its own conventions.
        engine.facts["openAiCompatibleHosts"].append(
            {
                "providerId": deployment["providerId"],
                "origin": origin,
                "instructionsRole": "system",
                "reasoningReplayField": "reasoning",
            }
        )
        request: Json = {
            "model": "fixture-alpha",
            "instructions": "Be brief.",
            "input": [
                {"type": "message", "role": "user", "content": "Hi"},
                {
                    "type": "reasoning",
                    "assistantMessageId": "a",
                    "content": [{"type": "reasoning_text", "text": "thought"}],
                    "summary": [],
                },
                {
                    "type": "function_call",
                    "assistantMessageId": "a",
                    "callId": "call_1",
                    "callIdSource": "provider",
                    "name": "lookup",
                    "arguments": "{}",
                },
                {"type": "function_call_output", "callId": "call_1", "output": "found"},
            ],
        }
        if stream:
            events = [event async for event in engine.stream(request)]
            response = events[-1].response
            assert response is not None
        else:
            response = await engine.create(request)
        assert output_text(response) == "ready"
    [body] = sent
    assert body["messages"][0] == {"role": role, "content": "Be brief."}
    replay = body["messages"][2]
    assert replay[replay_field] == "thought"
    assert {"reasoning", "reasoning_content"}.intersection(replay) == {replay_field}
    assert replay["tool_calls"][0]["id"] == body["messages"][3]["tool_call_id"] == "call_1"


async def test_reviewed_tenant_slots_and_native_model_path_are_bound_before_dispatch(
    authority: Json,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from tokedex.catalogue import load_provider_facts

    deployment = authority["deployments"][0]
    deployment.update(
        providerApiOrigin="https://{resource}.fixture.invalid/projects/{project}",
        slots={
            "resource": {"kind": "host-label", "pattern": "^account-[a-z]+$"},
            "project": {"kind": "path-segment", "pattern": "^project-[a-z]+$"},
            "workspace": {
                "kind": "header",
                "pattern": "^workspace-[a-z]+$",
                "headerName": "x-workspace",
            },
        },
        slotResolverRefs={
            name: {"kind": "environment", "reference": "FIXTURE_" + name.upper()}
            for name in ("resource", "project", "workspace")
        },
        nativeTransport={"basePath": "/v1", "requestPath": "/models/{model}/chat"},
        modelPathSegments=["tenant namespace", "model+revision"],
    )
    facts = load_provider_facts()
    facts["providerBindings"].append(
        {
            "providerId": deployment["providerId"],
            "trustedImplementationId": deployment["trustedImplementationId"],
            "origin": deployment["providerApiOrigin"],
            "providerTenantId": deployment["providerTenantId"],
            "credential": "OPENAI_API_KEY",
        }
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion())

    credentials = {
        "OPENAI_API_KEY": "fixture",
        "FIXTURE_RESOURCE": "account-one",
        "FIXTURE_PROJECT": "project-two",
        "FIXTURE_WORKSPACE": "workspace-three",
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=credentials, http_client=client)
        await engine.create({"model": "fixture-alpha", "input": "hello"})
        assert str(sent[0].url) == (
            "https://account-one.fixture.invalid/projects/project-two/v1/models/"
            "tenant%20namespace/model%2Brevision/chat"
        )
        assert sent[0].headers["x-workspace"] == "workspace-three"
        credentials["FIXTURE_RESOURCE"] = "private.invalid/path"
        assert "fixture-alpha" not in engine.models()
        with pytest.raises(GatewayError) as caught:
            await engine.create({"model": "fixture-alpha", "input": "hello"})
        assert caught.value.kind == "NotFound"
        assert len(sent) == 1


@pytest.mark.parametrize(
    ("inline", "static", "expected_header", "expected_value"),
    [
        (
            {"type": "api-key", "header": "x-inline-key"},
            {"type": "bearer", "header": "x-static-key"},
            "x-inline-key",
            "fixture-key",
        ),
        (
            {"type": "bearer", "header": "x-inline-key"},
            {"type": "api-key", "header": "x-static-key"},
            "x-inline-key",
            "Bearer fixture-key",
        ),
        (
            {"type": "api-key", "header": "x-static-key"},
            {"type": "bearer", "header": "x-static-key"},
            "x-static-key",
            "fixture-key",
        ),
        (None, {"type": "api-key", "header": "x-static-key"}, "x-static-key", "fixture-key"),
    ],
)
async def test_operation_inline_auth_overrides_static_profile_not_dialect_defaults(
    authority: Json,
    monkeypatch: pytest.MonkeyPatch,
    inline: Json | None,
    static: Json,
    expected_header: str,
    expected_value: str,
) -> None:
    from tokedex.catalogue import load_provider_facts

    operation = authority["deployments"][0]["operations"][0]
    operation["authProfileId"] = "fixture.static"
    if inline is not None:
        operation["authProfile"] = inline
    facts = load_provider_facts()
    facts["staticAuthProfiles"]["fixture.static"] = static
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return completion_response(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture-key"}, http_client=client)
        assert (
            output_text(await engine.create({"model": "fixture-alpha", "input": "hi"})) == "ready"
        )
    assert len(sent) == 1
    assert sent[0].headers[expected_header] == expected_value
    for header in {"authorization", "x-static-key", "x-inline-key"} - {expected_header}:
        assert header not in sent[0].headers


@pytest.mark.parametrize("key", [None, "fixture-key"])
async def test_custom_auth_without_inline_profile_retains_optional_bearer_fallback(
    authority: Json, key: str | None
) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return completion_response(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(
            credentials={},
            custom_models=[
                CustomModel("fixture-custom", "https://custom.fixture.invalid", api_key=key)
            ],
            http_client=client,
        )
        await engine.create({"model": "fixture-custom", "input": "hi"})
    assert len(sent) == 1
    assert sent[0].headers.get("authorization") == ("Bearer " + key if key else None)


@pytest.mark.parametrize("boundary", ["models", "create", "stream"])
@pytest.mark.parametrize(
    "value",
    [
        None,
        "",
        "bad.example",
        "bad/path",
        "bad@host",
        "upper\u212aase",
        "fixture-tenant-",
        "-fixture-tenant",
        "a",
        "a" * 64,
    ],
)
async def test_invalid_tenant_slots_are_unready_before_any_credential_read_or_dispatch(
    templated_deployment: Json, value: str | None, boundary: str
) -> None:
    reads: list[str] = []
    sent: list[httpx2.Request] = []

    def resolve(name: str) -> str | None:
        reads.append(name)
        return value if name == "FIXTURE_RESOURCE" else "fixture-key"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return completion_response(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=resolve, http_client=client)
        if boundary == "models":
            assert "fixture-alpha" not in engine.models()
        else:
            with pytest.raises(GatewayError) as caught:
                request = {"model": "fixture-alpha", "input": "hi"}
                if boundary == "stream":
                    await drain(engine.stream(request))
                else:
                    await engine.create(request)
            assert caught.value.kind == "NotFound"
        assert reads and set(reads) == {"FIXTURE_RESOURCE"}
        assert sent == []


@pytest.mark.parametrize(
    ("pattern", "value", "ready"),
    [
        ("^synthetic-resource$", "fixture-tenant", False),
        ("^.*$", "fixture-tenant-", False),
        ("^.*$", "-fixture-tenant", False),
        ("^.*$", "a" * 64, False),
        ("^[a-z0-9][a-z0-9-]{1,62}$", "ab", True),
        ("^[a-z0-9][a-z0-9-]{1,62}$", "a" * 63, True),
        ("^synthetic-resource$", "synthetic-resource", True),
    ],
)
async def test_readiness_requires_both_reviewed_grammar_and_safe_host_label(
    templated_deployment: Json, pattern: str, value: str, ready: bool
) -> None:
    templated_deployment["slots"]["resource"]["pattern"] = pattern
    reads: list[str] = []
    sent: list[httpx2.Request] = []

    def resolve(name: str) -> str:
        reads.append(name)
        return value if name == "FIXTURE_RESOURCE" else "fixture-key"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return completion_response(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=resolve, http_client=client)
        assert ("fixture-alpha" in engine.models()) is ready
        if ready:
            assert (
                output_text(await engine.create({"model": "fixture-alpha", "input": "hi"}))
                == "ready"
            )
            assert len(sent) == 1
            assert sent[0].url.host == value + ".fixture.invalid"
            assert reads[0] == "FIXTURE_RESOURCE"
        else:
            with pytest.raises(GatewayError) as caught:
                await engine.create({"model": "fixture-alpha", "input": "hi"})
            assert caught.value.kind == "NotFound"
            assert set(reads) == {"FIXTURE_RESOURCE"}
            assert sent == []


@pytest.mark.parametrize("invalid", ["credential-reference", "reserved-reference", "placement"])
async def test_invalid_slot_bindings_are_unready_without_resolving_credentials(
    templated_deployment: Json, invalid: str
) -> None:
    if invalid == "placement":
        templated_deployment["slots"]["resource"]["kind"] = "path-segment"
    else:
        templated_deployment["slotResolverRefs"]["resource"]["reference"] = (
            "OPENAI_API_KEY" if invalid == "credential-reference" else "TOKEDEX_FIXTURE"
        )
    reads: list[str] = []

    def resolve(name: str) -> str:
        reads.append(name)
        return "fixture-tenant"

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("invalid slot bindings must not dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        engine = CompiledEngine(credentials=resolve, http_client=client)
        assert "fixture-alpha" not in engine.models()
        with pytest.raises(GatewayError) as caught:
            await engine.create({"model": "fixture-alpha", "input": "hi"})
        assert caught.value.kind == "NotFound"
    assert reads == []


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("kind", ["host-label", "path-segment", "header"])
@pytest.mark.parametrize(
    ("status", "subkind"),
    [
        (400, "BadRequest"),
        (401, "Authentication"),
        (403, "PermissionDenied"),
        (404, "BadRequest"),
        (429, "RateLimit"),
        (503, "ServiceUnavailable"),
    ],
)
async def test_upstream_errors_scrub_dispatch_resolved_slots_and_header_credentials(
    templated_deployment: Json, status: int, subkind: str, streaming: bool, kind: str
) -> None:
    from tokedex.engine.runtime import load_provider_facts

    slot = templated_deployment["slots"]["resource"]
    slot["kind"] = kind
    if kind == "path-segment":
        templated_deployment["providerApiOrigin"] = "https://fixed.fixture.invalid/{resource}"
    elif kind == "header":
        templated_deployment["providerApiOrigin"] = "https://fixed.fixture.invalid"
        slot["headerName"] = "x-workspace"
    facts = load_provider_facts()
    facts["providerBindings"][-1]["origin"] = templated_deployment["providerApiOrigin"]
    reads: list[str] = []
    resource_values: list[str] = []
    sent: list[httpx2.Request] = []
    dispatched_secrets: list[str] = []
    reads_at_dispatch: list[str] = []

    def resolve(name: str) -> str:
        reads.append(name)
        if name == "FIXTURE_RESOURCE":
            value = ("fixture-tenant", "synthetic-resource")[len(resource_values) % 2]
            resource_values.append(value)
            return value
        assert name == "OPENAI_API_KEY"
        return "fixture-key"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        reads_at_dispatch.extend(reads)
        value = (
            request.url.host.split(".")[0]
            if kind == "host-label"
            else request.url.path.split("/")[1]
            if kind == "path-segment"
            else request.headers["x-workspace"]
        )
        assert value == resource_values[-1]
        dispatched_secrets.extend([value, request.headers["authorization"].removeprefix("Bearer ")])
        prose = " ".join(dispatched_secrets)
        other = "synthetic-resource" if value == "fixture-tenant" else "fixture-tenant"
        return httpx2.Response(
            status,
            json={
                "error": {"message": prose, "type": prose, "code": prose, "target": prose},
                "control": other,
            },
            headers={"x-request-id": prose},
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=resolve, http_client=client)
        with pytest.raises(ProviderError) as caught:
            request = {"model": "fixture-alpha", "input": "hi"}
            if streaming:
                await drain(engine.stream(request))
            else:
                await engine.create(request)
    assert len(sent) == 1
    assert reads == reads_at_dispatch
    data = caught.value.data
    assert data.subkind == subkind
    assert data.status_code == status
    assert data.upstream is not None
    other = "synthetic-resource" if dispatched_secrets[0] == "fixture-tenant" else "fixture-tenant"
    assert json.loads(data.upstream["body"])["control"] == other
    surfaces = str(caught.value) + data.model_dump_json(by_alias=True)
    for secret in dispatched_secrets:
        assert secret not in surfaces


@pytest.mark.parametrize("streaming", [False, True])
async def test_a_native_finish_reason_is_scrubbed_of_dispatched_credentials(
    templated_deployment: Json, streaming: bool
) -> None:
    """The upstream's own finish reason reaches the caller as the native termination reason, so
    it is scrubbed of every credential the attempt sent."""
    key = "sk-tokedex-sentinel-000000000000"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert request.headers["authorization"] == "Bearer " + key
        message = {"role": "assistant", "content": "done"}
        usage = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}
        if not streaming:
            choice = {"index": 0, "message": message, "finish_reason": key}
            return httpx2.Response(
                200,
                json={
                    "id": "chatcmpl-fixture",
                    "object": "chat.completion",
                    "created": 1,
                    "model": "fixture-alpha",
                    "choices": [choice],
                    "usage": usage,
                },
            )
        chunks: list[dict[str, Any]] = [
            {"index": 0, "delta": message, "finish_reason": None},
            {"index": 0, "delta": {}, "finish_reason": key},
        ]
        frames: list[dict[str, Any]] = [
            {
                "id": "chatcmpl-fixture",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": "fixture-alpha",
                "choices": [chunk],
                **({"usage": usage} if chunk["finish_reason"] else {}),
            }
            for chunk in chunks
        ]
        body = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames) + "data: [DONE]\n\n"
        return httpx2.Response(200, content=body, headers={"content-type": "text/event-stream"})

    def credential(name: str) -> str:
        return "fixture-tenant" if name == "FIXTURE_RESOURCE" else key

    surfaces: list[str] = []
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=credential, http_client=client)
        request = {"model": "fixture-alpha", "input": "hi"}
        try:
            if streaming:
                async for event in engine.stream(request):
                    surfaces.append(repr(event))
            else:
                surfaces.append(repr(await engine.create(request)))
        except Exception as error:  # noqa: BLE001 - the failure's own fields are what is checked
            surfaces.append(repr(error) + str(error))
            data = getattr(error, "data", None)
            if data is not None:
                surfaces.append(data.model_dump_json(by_alias=True))
    assert surfaces
    assert key not in "\n".join(surfaces)


@pytest.mark.parametrize("streaming", [False, True])
async def test_concurrent_attempts_keep_endpoint_credentials_and_error_redaction_local(
    templated_deployment: Json, streaming: bool
) -> None:
    tenant = contextvars.ContextVar[str]("test_attempt_tenant")
    dispatched: dict[str, httpx2.Request] = {}
    both_dispatched = asyncio.Event()

    def credential(name: str) -> str:
        return tenant.get() if name == "FIXTURE_RESOURCE" else "fixture-auth-" + tenant.get()

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        current = tenant.get()
        dispatched[current] = request
        if len(dispatched) == 2:
            both_dispatched.set()
        await asyncio.wait_for(both_dispatched.wait(), timeout=HANG_LIMIT_SECONDS)
        return httpx2.Response(
            400,
            json={"error": {"message": f"{current} fixture-auth-{current}"}},
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=credential, http_client=client)
        installed = copy.deepcopy(engine.authority)

        async def invoke(current: str) -> None:
            token = tenant.set(current)
            try:
                with pytest.raises(ProviderError) as caught:
                    request = {"model": "fixture-alpha", "input": current, "store": False}
                    if streaming:
                        await drain(engine.stream(request))
                    else:
                        await engine.create(request)
                assert caught.value.data.subkind == "BadRequest"
                assert current not in str(caught.value) + caught.value.data.model_dump_json()
            finally:
                tenant.reset(token)

        await asyncio.gather(invoke("fixture-tenant-a"), invoke("fixture-tenant-b"))
        assert engine.authority == installed
    for current, request in dispatched.items():
        assert request.url.host == current + ".fixture.invalid"
        assert request.headers["authorization"] == "Bearer fixture-auth-" + current


async def test_compiled_cache_header_is_scoped_by_owner_model_and_public_key() -> None:
    from tokedex.core.ir import FidelityError

    compiled = load_runtime()["compiled"]
    deployments = {
        row["deploymentId"]: row
        for row in compiled["deployments"]
        if row["trustedImplementationId"] == "fireworks.openai-compatible" and row["enabled"]
    }
    models = {
        deployments[identifier]["upstreamModelId"]: group["publicModelId"]
        for group in compiled["deploymentGroups"]
        if group["enabled"] and group["clientDialectId"] == "openai.responses"
        for identifier in group["deploymentIds"]
        if identifier in deployments
    }
    first, second = list(models.values())[:2]
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:

        async def invoke(
            owner: str, model: str, cache: Json, options: CallOptions | None = None
        ) -> None:
            engine = CompiledEngine(
                credentials={"FIREWORKS_API_KEY": "fixture"},
                http_client=client,
                continuation=ContinuationOptions(owner_key=owner),
            )
            await engine.create({"model": model, "input": "hi", "promptCache": cache}, options)

        for owner, model, key in [
            ("owner-one", first, "cache-one"),
            ("owner-one", first, "cache-one"),
            ("owner-two", first, "cache-one"),
            ("owner-one", second, "cache-one"),
            ("owner-one", first, "cache-two"),
        ]:
            await invoke(owner, model, {"key": key})
        # Strict refuses a retention the deployment can't honour; best effort would drop it.
        with pytest.raises(FidelityError, match=r"\$\.promptCache"):
            await invoke(
                "owner-one",
                first,
                {"key": "cache-one", "retention": "24h"},
                CallOptions(fidelity="strict"),
            )
    affinity = [request.headers["x-session-affinity"] for request in sent]
    assert len(affinity) == 5
    assert affinity[0] == affinity[1]
    assert len({affinity[0], *affinity[2:]}) == 4
    assert all(len(value) == 64 for value in affinity)
    assert all("prompt_cache_key" not in json.loads(request.content) for request in sent)


@pytest.mark.parametrize("kind", ["host-label", "path-segment", "header"])
def test_tenant_slots_cannot_widen_reviewed_placement_or_read_credentials(kind: str) -> None:
    from tokedex.engine.endpoint import resolve_endpoint

    slot = {"kind": kind, "pattern": "^.*$"}
    if kind == "header":
        slot["headerName"] = "authorization"
    deployment = {
        "providerApiOrigin": "https://fixed.fixture.invalid/prefix{tenant}",
        "slots": {"tenant": slot},
        "slotResolverRefs": {"tenant": {"kind": "environment", "reference": "FIXTURE_VALUE"}},
    }
    with pytest.raises(GatewayError):
        resolve_endpoint(deployment, lambda name: "arbitrary", set())
    deployment["providerApiOrigin"] = "https://{tenant}.fixture.invalid"
    deployment["slots"] = {"tenant": {"kind": "host-label", "pattern": "^.*$"}}
    with pytest.raises(GatewayError):
        resolve_endpoint(deployment, lambda name: "safe", {"FIXTURE_VALUE"})


@pytest.mark.parametrize(
    ("lane", "delta", "falls_back"),
    [
        ("chat", {"role": "assistant"}, True),
        ("chat", {"reasoning_content": "visible"}, False),
        ("responses", {"role": "assistant"}, False),
    ],
)
async def test_stream_commitment_follows_actual_engine_projection(
    authority: Json, lane: str, delta: Json, falls_back: bool
) -> None:

    closed: list[int] = []
    calls = 0

    class Body(httpx2.AsyncByteStream):
        def __init__(self, attempt: int) -> None:
            self.attempt = attempt

        async def __aiter__(self) -> AsyncGenerator[bytes, None]:
            if self.attempt == 1:
                yield (
                    "data: "
                    + json.dumps({"id": "first", "choices": [{"index": 0, "delta": delta}]})
                    + "\n\n"
                ).encode()
                raise httpx2.ReadError("fixture transport detail must stay private")
            packets: list[Json] = [
                {"id": "second", "choices": [{"index": 0, "delta": {"content": "ready"}}]},
                {"id": "second", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
            ]
            for packet in packets:
                yield ("data: " + json.dumps(packet) + "\n\n").encode()
            yield b"data: [DONE]\n\n"

        async def aclose(self) -> None:
            closed.append(self.attempt)

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(200, stream=Body(calls))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        stream = (
            helper_lane(
                router,
                ChatRequest.model_validate(
                    {
                        "model": "fixture-fallback",
                        "messages": [{"role": "user", "content": "hello"}],
                    }
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).stream(
                ChatRequest.model_validate(
                    {
                        "model": "fixture-fallback",
                        "messages": [{"role": "user", "content": "hello"}],
                    }
                ),
                None,
                None,
            )
            if lane == "chat"
            else router.stream({"model": "fixture-fallback", "input": "hello"}, CallOptions())
        )
        if falls_back:
            values = [value async for value in stream]
            assert (
                "".join(
                    value if isinstance(value, str) else getattr(value, "text", "") or ""
                    for value in values
                )
                == "ready"
            )
            assert calls == 2
        else:
            with pytest.raises(NetworkError) as caught:
                _ = [value async for value in stream]
            assert "fixture transport detail" not in str(caught.value)
            assert calls == 1
        assert sorted(closed) == list(range(1, calls + 1))


async def test_sdk_run_early_return_closes_native_body_immediately(authority: Json) -> None:
    from tokedex.sdk import AsyncRouter

    closed = asyncio.Event()

    class Body(httpx2.AsyncByteStream):
        async def __aiter__(self) -> AsyncGenerator[bytes, None]:
            yield b'data: {"id":"first","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
            await asyncio.Event().wait()

        async def aclose(self) -> None:
            closed.set()

    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(200, stream=Body()))
    ) as client:
        router = AsyncRouter(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client)
        stream = stream_tools(router, "hello", model="fixture-fallback", tools=[])
        async for event in stream:
            if event.type == "model.delta":
                break
        await cast(AsyncGenerator[Any, None], stream).aclose()
        assert closed.is_set()


async def test_member_without_streaming_refuses_delivery_before_local_effort(
    authority: Json,
) -> None:
    operation = authority["deployments"][0]["operations"][0]
    operation["effectiveBehaviorBindings"] = [
        binding
        for binding in operation["effectiveBehaviorBindings"]
        if binding["behaviorContractId"] != "behavior.openai.chat-completions.streaming.v1"
    ]
    request: Json = {
        "model": "fixture-alpha",
        "input": "hello",
        "stream": True,
        "reasoning": {"effort": "medium"},
    }

    def unexpected(_: httpx2.Request) -> httpx2.Response:
        pytest.fail("incompatible request was dispatched")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client,
        ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as engine,
    ):
        with pytest.raises(FidelityError) as error:
            await drain(engine.stream(request))
        assert error.value.issues[0].path == "$.stream"


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("control", ["disabled", "redacted"])
async def test_stream_refusal_comes_from_the_ready_member_before_reasoning(
    authority: Json, monkeypatch: pytest.MonkeyPatch, control: str, policy: FidelityPolicy
) -> None:
    # Alpha cannot fit the output. Beta fits it but cannot stream. Neither
    # can preserve the reasoning request, even with buffered delivery.
    alpha, beta = authority["deployments"][:2]
    alpha["limits"]["maxOutputTokens"] = 10
    for operation in beta["operations"]:
        operation["effectiveBehaviorBindings"] = [
            binding
            for binding in operation["effectiveBehaviorBindings"]
            if binding["behaviorContractId"] != "behavior.openai.chat-completions.streaming.v1"
        ]
    request: Json = {"model": "fixture-fallback", "input": "hello", "maxOutputTokens": 11}
    if control == "disabled":
        request["reasoning"] = {"effort": "none"}
    else:
        request["input"] = [
            {
                "type": "reasoning",
                "id": "rs_history",
                "assistantMessageId": "assistant",
                "content": [],
                "summary": [],
                "providerState": [{"type": "anthropic.redacted_thinking", "data": "fixture"}],
            },
            {"type": "message", "role": "user", "content": "hello"},
        ]

    def unexpected(_: httpx2.Request) -> httpx2.Response:
        pytest.fail("incompatible request was dispatched")

    def only_beta(member: Json) -> bool:
        return member["deploymentId"] == beta["deploymentId"]

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client,
        ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as engine,
    ):
        monkeypatch.setattr(engine, "deployment_ready", only_beta)
        options = CallOptions(fidelity=policy)
        with pytest.raises(FidelityError) as error:
            await drain(engine.stream(request, options))
        assert [issue.path for issue in error.value.issues] == ["$.stream"]
        with pytest.raises((FidelityError, GatewayError), match="reasoning"):
            await engine.create(request, options)


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("requires_choice", [True, False])
async def test_chat_without_a_custom_carrier_identifies_the_declaration(
    authority: Json, policy: FidelityPolicy, requires_choice: bool
) -> None:
    operation = authority["deployments"][0]["operations"][0]
    operation["fidelityAdmission"]["degradationDecisions"] = []
    operation["requiresExplicitToolChoice"] = requires_choice
    request: Json = {
        "model": "fixture-alpha",
        "input": "Edit the file.",
        "tools": [
            {"type": "function", "name": "lookup", "parameters": {"type": "object"}},
            {"type": "custom", "name": "patch"},
        ],
    }

    def unexpected(_: httpx2.Request) -> httpx2.Response:
        pytest.fail("unsupported tool reached the host")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client,
        ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as engine,
    ):
        with pytest.raises(FidelityError) as caught:
            await engine.create(request, CallOptions(fidelity=policy))
    (issue,) = caught.value.issues
    if requires_choice:
        assert issue.path == "$.toolChoice"
    else:
        assert issue.path == "$.tools[1]"
        assert "custom" in issue.feature
