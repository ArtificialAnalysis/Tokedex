"""A follow-up turn retries its deployment in place before it moves on; a first turn does not."""

from __future__ import annotations

import copy
import json
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx2
import pytest
from tests.engine.support import install_invented_providers, omit_installed_router_rows

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.codecs.canonical import MESSAGES
from tokedex.codecs.public import messages_request
from tokedex.core._internal.runner_shared import default_sleep
from tokedex.core.errors import NetworkError, ProviderError
from tokedex.core.ir import output_text
from tokedex.core.provider import CancelToken
from tokedex.engine import (
    CompiledEngine,
    ContinuationOptions,
    create_in_memory_continuation_lease_store,
    create_in_memory_response_continuation_store,
)
from tokedex.engine.native_fallback import authority_targets, same_account
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]
MODEL = "fixture/retrying"
MEMBERS = [("alpha-1", "alpha"), ("beta-1", "beta")]
# An ordered Messages Group whose first member runs a provider-managed fallback chain.
PROVIDER_FALLBACK = "fixture/provider-fallback"
FIRST_TURN: Json = {"model": MODEL, "input": "What is the answer?"}
FOLLOW_UP: Json = {
    "model": MODEL,
    "input": [
        {"type": "message", "role": "user", "content": "What is the answer?"},
        {
            "type": "message",
            "role": "assistant",
            "assistantMessageId": "msg_fixture",
            "content": [{"type": "output_text", "text": "Let me check.", "annotations": []}],
        },
        {"type": "message", "role": "user", "content": "And then?"},
    ],
}


def completion(*, tool: bool = False) -> Json:
    message: Json = {"role": "assistant", "content": "" if tool else "ready"}
    if tool:
        message["tool_calls"] = [
            {
                "id": "fixture-call",
                "type": "function",
                "function": {"name": "lookup", "arguments": "{}"},
            }
        ]
    return {
        "id": "native-fixture",
        "choices": [{"message": message, "finish_reason": "tool_calls" if tool else "stop"}],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
    }


def chunks() -> httpx2.Response:
    packets: list[Json] = [
        {
            "id": "native-fixture",
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": "ready"}}],
        },
        {"id": "native-fixture", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
    ]
    return httpx2.Response(
        200,
        headers={"content-type": "text/event-stream"},
        text="".join("data: " + json.dumps(packet) + "\n\n" for packet in packets)
        + "data: [DONE]\n\n",
    )


def failure(status: int, headers: dict[str, str] | None = None) -> httpx2.Response:
    return httpx2.Response(
        status, json={"error": {"message": "fixture failure"}}, headers=headers or {}
    )


class Upstream:
    """Answer each deployment from its own queue of responses, then succeed."""

    def __init__(self, script: dict[str, list[httpx2.Response]]) -> None:
        self.script = script
        self.sent: list[str] = []

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        self.sent.append(body["model"])
        queue = self.script.get(body["model"], [])
        if queue:
            return queue.pop(0)
        return chunks() if body.get("stream") else httpx2.Response(200, json=completion())


@pytest.fixture
def authority(monkeypatch: pytest.MonkeyPatch) -> Json:
    return install_invented_providers(monkeypatch, {MODEL: MEMBERS})


@pytest.fixture
def provider_fallback(monkeypatch: pytest.MonkeyPatch) -> tuple[Json, Json]:
    """An ordered Messages Group whose first member runs a provider-managed fallback chain.

    The Group and a model its chain may fall back to, on the member's own account, are
    found in the installed catalogue by what they offer, not by name. The Group is served
    as ``PROVIDER_FALLBACK``; the member and the target are returned.
    """
    runtime = load_runtime()
    compiled = runtime["compiled"]
    contracts = {
        entry["behaviorContractId"]: entry for entry in compiled["behaviorContractDefinitions"]
    }
    domains = {
        entry["parameterDomainId"]: entry for entry in compiled["parameterDomainDefinitions"]
    }
    deployments = {entry["deploymentId"]: entry for entry in compiled["deployments"]}

    def targets(group: Json) -> set[str]:
        """The named fallback targets both the Group and its first member offer."""
        operation = next(
            (
                operation
                for operation in deployments[group["deploymentIds"][0]]["operations"]
                if operation["operationId"] == single_wire_operation(group)["operationId"]
            ),
            None,
        )
        if operation is None:
            return set()
        return authority_targets(
            single_wire_operation(group), contracts, domains
        ) & authority_targets(operation, contracts, domains)

    group = next(
        group
        for group in compiled["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == MESSAGES
        and single_wire_operation(group)["providerDialectId"] == MESSAGES
        and group.get("routingStrategy", {}).get("followUpRetry") is not None
        and len(group["deploymentIds"]) > 1
        and targets(group)
    )
    primary = deployments[group["deploymentIds"][0]]
    target = next(
        deployment
        for deployment in compiled["deployments"]
        if deployment["enabled"]
        and deployment["modelId"] in targets(group)
        and same_account(primary, deployment)
        and deployment["upstreamModelId"] != primary["upstreamModelId"]
    )
    compiled["deploymentGroups"].append(
        {
            **copy.deepcopy(group),
            "groupId": "fixture-provider-fallback",
            "publicModelId": PROVIDER_FALLBACK,
        }
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return primary, target


class Engine:
    """One engine over a fixture Group, recording its waits and lifecycle events."""

    def __init__(
        self, upstream: Callable[[httpx2.Request], httpx2.Response], **options: Any
    ) -> None:
        self.waits: list[float] = []
        self.events: list[Json] = []
        self.client = httpx2.AsyncClient(transport=httpx2.MockTransport(upstream))

        async def sleep(ms: float, cancel: CancelToken | None) -> None:
            self.waits.append(ms)

        self.engine = CompiledEngine(
            credentials=options.pop("credentials", {"OPENAI_API_KEY": "fixture-key"}),
            http_client=self.client,
            observer=self.events.append,
            sleep=options.pop("sleep", sleep),
            **options,
        )

    async def __aenter__(self) -> CompiledEngine:
        return self.engine

    async def __aexit__(self, *args: object) -> None:
        await self.engine.close()
        await self.client.aclose()


async def serve(engine: CompiledEngine, request: Json, *, stream: bool, **options: Any) -> str:
    if not stream:
        return output_text(await engine.create(copy.deepcopy(request), CallOptions(**options)))
    events: AsyncIterator[Any] = engine.stream(copy.deepcopy(request), CallOptions(**options))
    last: Any = None
    async for event in events:
        last = event
    assert last is not None and last.type == "response.completed"
    return output_text(last.response)


@pytest.mark.parametrize("stream", [False, True])
async def test_a_first_turn_moves_to_the_next_provider_after_one_failed_attempt(
    authority: Json, stream: bool
) -> None:
    upstream = Upstream({"alpha-1": [failure(503)]})
    harness = Engine(upstream)
    async with harness as engine:
        assert await serve(engine, FIRST_TURN, stream=stream) == "ready"
    assert upstream.sent == ["alpha-1", "beta-1"]
    assert harness.waits == []


@pytest.mark.parametrize("stream", [False, True])
async def test_a_follow_up_turn_retries_the_same_provider_before_moving_to_the_next(
    authority: Json, stream: bool
) -> None:
    upstream = Upstream({"alpha-1": [failure(503), failure(503), failure(503)]})
    harness = Engine(upstream)
    async with harness as engine:
        assert await serve(engine, FOLLOW_UP, stream=stream) == "ready"
    assert upstream.sent == ["alpha-1", "alpha-1", "alpha-1", "beta-1"]
    # The strategy's backoff before each retry; none before moving on.
    assert harness.waits == [500, 1000]
    retries = [event for event in harness.events if event["stage"] == "retry-attempt"]
    assert [(event["deploymentId"], event["backoffMs"]) for event in retries] == [
        ("alpha-1", 500),
        ("alpha-1", 1000),
    ]


async def test_a_follow_up_turn_keeps_the_provider_that_recovers(authority: Json) -> None:
    upstream = Upstream({"alpha-1": [failure(503)]})
    harness = Engine(upstream)
    async with harness as engine:
        assert await serve(engine, FOLLOW_UP, stream=False) == "ready"
    assert upstream.sent == ["alpha-1", "alpha-1"]
    assert harness.waits == [500]


async def test_in_place_retries_are_not_charged_to_the_groups_visit_budget(
    authority: Json,
) -> None:
    # Two visits, each of three calls: the Group's budget of two counts deployments.
    upstream = Upstream({"alpha-1": [failure(503)] * 3, "beta-1": [failure(502)] * 3})
    harness = Engine(upstream)
    async with harness as engine:
        with pytest.raises(ProviderError) as raised:
            await serve(engine, FOLLOW_UP, stream=False)
    assert upstream.sent == ["alpha-1"] * 3 + ["beta-1"] * 3
    assert raised.value.data.status_code == 502


@pytest.mark.parametrize("status", [401, 402, 403, 412])
async def test_a_credential_or_account_refusal_moves_a_follow_up_turn_to_the_next_provider_at_once(
    authority: Json, status: int
) -> None:
    upstream = Upstream({"alpha-1": [failure(status)]})
    harness = Engine(upstream)
    async with harness as engine:
        assert await serve(engine, FOLLOW_UP, stream=False) == "ready"
    assert upstream.sent == ["alpha-1", "beta-1"]
    assert harness.waits == []


async def test_a_request_refusal_ends_a_follow_up_turn_without_a_retry(authority: Json) -> None:
    upstream = Upstream({"alpha-1": [failure(400)]})
    harness = Engine(upstream)
    async with harness as engine:
        with pytest.raises(ProviderError):
            await serve(engine, FOLLOW_UP, stream=False)
    assert upstream.sent == ["alpha-1"]


async def test_a_retry_after_within_the_cap_is_waited_out_on_the_same_provider(
    authority: Json,
) -> None:
    upstream = Upstream({"alpha-1": [failure(429, {"retry-after": "2"})]})
    harness = Engine(upstream)
    async with harness as engine:
        assert await serve(engine, FOLLOW_UP, stream=False) == "ready"
    assert upstream.sent == ["alpha-1", "alpha-1"]
    assert harness.waits == [2000]


async def test_a_retry_after_above_the_cap_moves_a_follow_up_turn_to_the_next_provider(
    authority: Json,
) -> None:
    upstream = Upstream({"alpha-1": [failure(429, {"retry-after": "11"})]})
    harness = Engine(upstream)
    async with harness as engine:
        assert await serve(engine, FOLLOW_UP, stream=False) == "ready"
    assert upstream.sent == ["alpha-1", "beta-1"]
    assert harness.waits == []


async def test_an_aborted_wait_ends_a_follow_up_turn_without_another_attempt(
    authority: Json,
) -> None:
    upstream = Upstream({"alpha-1": [failure(503)]})
    cancel = CancelToken()

    async def sleep(ms: float, token: CancelToken | None) -> None:
        # The caller aborts while the engine waits its backoff.
        cancel.abort()
        assert token is cancel
        await default_sleep(ms, cancel)

    harness = Engine(upstream, sleep=sleep)
    async with harness as engine:
        with pytest.raises(NetworkError) as raised:
            await serve(engine, FOLLOW_UP, stream=False, cancel=cancel)
    assert raised.value.data.subkind == "Abort"
    assert upstream.sent == ["alpha-1"]


async def test_a_continuation_pinned_to_a_deployment_retries_in_place_and_never_fails_over(
    authority: Json,
) -> None:
    upstream = Upstream({})
    harness = Engine(
        upstream,
        continuation=ContinuationOptions(
            store=create_in_memory_response_continuation_store(),
            lease_store=create_in_memory_continuation_lease_store(),
            owner_key="fixture-owner",
        ),
    )
    tools = [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}]
    async with harness as engine:
        upstream.script["alpha-1"] = [httpx2.Response(200, json=completion(tool=True))]
        response = await engine.create({"model": MODEL, "input": "one", "tools": tools})
        assert any(item["type"] == "function_call" for item in response.output)
        upstream.script["alpha-1"] = [failure(503)] * 3
        with pytest.raises(ProviderError) as raised:
            await engine.create(
                {
                    "model": MODEL,
                    "tools": tools,
                    "input": [
                        {"type": "function_call_output", "callId": "fixture-call", "output": "42"}
                    ],
                }
            )
    assert raised.value.data.status_code == 503
    assert upstream.sent == ["alpha-1"] * 4
    assert harness.waits == [500, 1000]


async def test_a_follow_up_turn_on_a_single_provider_model_is_tried_once(
    authority: Json,
) -> None:
    single = next(
        strategy
        for strategy in load_runtime()["registries"]["routingStrategy"]["strategies"]
        if strategy["routingStrategyId"] == "routing.single.v1"
    )
    group = authority["deploymentGroups"][0]
    group.update(routingStrategy=single, deploymentIds=["alpha-1"], totalNativeAttemptCeiling=1)
    group["routing"]["maxTotalNativeAttempts"] = 1
    upstream = Upstream({"alpha-1": [failure(503)]})
    harness = Engine(upstream)
    async with harness as engine:
        with pytest.raises(ProviderError):
            await serve(engine, FOLLOW_UP, stream=False)
    assert upstream.sent == ["alpha-1"]
    assert harness.waits == []


@pytest.mark.parametrize("stream", [False, True])
async def test_a_provider_managed_fallback_chain_is_not_retried_in_place(
    provider_fallback: tuple[Json, Json], stream: bool
) -> None:
    primary, target = provider_fallback
    sent: list[Json] = []

    def overloaded(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            503,
            json={
                "type": "error",
                "error": {"type": "overloaded_error", "message": "fixture failure"},
            },
        )

    # A native Messages follow-up turn, decoded as the SDK's Messages resource does.
    follow_up = messages_request(
        {
            "model": PROVIDER_FALLBACK,
            "max_tokens": 128,
            "fallbacks": [{"model": target["upstreamModelId"]}],
            "messages": [
                {"role": "user", "content": "What is the answer?"},
                {"role": "assistant", "content": "Let me check."},
                {"role": "user", "content": "And then?"},
            ],
            **({"stream": True} if stream else {}),
        }
    )
    harness = Engine(
        overloaded,
        credentials={primary["credentialResolverRef"]["reference"]: "obvious-fixture-key"},
    )
    async with harness as engine:
        with pytest.raises(ProviderError) as raised:
            if stream:
                async for _ in engine.stream(follow_up, dialects=(MESSAGES,)):
                    pass
            else:
                await engine.create(follow_up, dialects=(MESSAGES,))
    # The chain's failure ends the visit at once: one native call, no wait.
    assert raised.value.data.status_code == 503
    assert [body["model"] for body in sent] == [primary["upstreamModelId"]]
    assert sent[0]["fallbacks"] == [{"model": target["upstreamModelId"]}]
    assert harness.waits == []
