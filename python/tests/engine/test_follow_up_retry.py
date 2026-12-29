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
from tokedex.core.errors import NetworkError, ProviderError, ProviderErrorData
from tokedex.core.ir import output_text
from tokedex.core.provider import CancelToken
from tokedex.engine import (
    CompiledEngine,
    ContinuationOptions,
    CustomModel,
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
        and [wire["providerDialectId"] for wire in group["operations"]] == [MESSAGES]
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


# How hosts answer a model they do not serve; the fixture's first member sends ``alpha-1``.
RETRYABLE_404: list[Any] = [
    {"message": "no Route matched with those values", "request_id": "fixture"},
    {"error_code": "ENDPOINT_NOT_FOUND"},
    {"error": {"message": "x" * 4096, "model_id": "alpha-1"}},
    {
        "error": {
            "type": "invalid_request_error",
            "code": "model_not_found",
            "message": "Model not found: alpha-1",
        }
    },
    {
        "error": {
            "type": "error",
            "code": "NOT_FOUND",
            "param": "model",
            "message": "Model not found, inaccessible, and/or not deployed",
        }
    },
    {"code": 404, "reason": "MODEL_NOT_FOUND", "message": "model not found"},
    {"type": "error", "error": {"type": "not_found_error", "message": "Model not available."}},
    {"type": "error", "error": {"type": "not_found_error", "message": "model: alpha-1"}},
    {"error": {"type": "not_found_error", "message": "The model `alpha-1` does not exist"}},
    {
        "error": {
            "type": "resource_not_found_error",
            "message": "Not found the model alpha-1 or Permission denied",
        }
    },
    {"error": {"code": "not-found", "message": "The model alpha-1 does not exist or your team"}},
    {
        "error": {
            "code": 404,
            "status": "NOT_FOUND",
            "message": "models/alpha-1 is not found for API version v1beta",
        }
    },
    [
        {
            "error": {
                "code": 404,
                "status": "NOT_FOUND",
                "message": "Publisher model `projects/fixture/locations/global/"
                "publishers/"
                "fixture/models/alpha-1` was not found",
            }
        }
    ],
    {"error": {"type": "not_found_error", "message": "File `file_fixture` not found."}},
    {"error": {"type": "not_found_error", "message": "Invalid URL (POST /v1/messages)"}},
    {"error": {"status": "NOT_FOUND", "message": "Not found: cached content metadata for 1."}},
    {"error": "please check the model you provided"},
    {},
]
OTHER_NOT_FOUND: list[tuple[int, Any]] = [
    (404, {"error": {"code": "route_not_found"}}),
    (404, {"path": "/wrong"}),
    (404, {"error": {"model_id": "other", "message": "x" * 4096}}),
    (404, {"error": {"message": "x" * 4096, "param": "file"}}),
    (404, {"error": {"type": "not_found_error", "model_id": "another-model"}}),
    (404, {"error": {"code": "previous_response_not_found", "param": "previous_response_id"}}),
    (400, {"error": {"code": "model_not_found", "message": "fixture"}}),
]


@pytest.mark.parametrize("stream", [False, True])
async def test_a_model_the_provider_does_not_serve_moves_to_the_next_provider_at_once(
    authority: Json, stream: bool
) -> None:
    for body in RETRYABLE_404:
        upstream = Upstream({"alpha-1": [httpx2.Response(404, json=body)]})
        harness = Engine(upstream)
        async with harness as engine:
            assert await serve(engine, FOLLOW_UP, stream=stream) == "ready"
        assert upstream.sent == ["alpha-1", "beta-1"], body
        assert harness.waits == []
        failed = [event["deploymentId"] for event in harness.events if event["stage"] == "error"]
        assert failed == ["alpha-1"], "the failed attempt stays in the trace"


@pytest.mark.parametrize("stream", [False, True])
async def test_another_model_or_parameter_or_status_ends_the_call(
    authority: Json, stream: bool
) -> None:
    for status, body in OTHER_NOT_FOUND:
        upstream = Upstream({"alpha-1": [httpx2.Response(status, json=body)]})
        async with Engine(upstream) as engine:
            with pytest.raises(ProviderError) as raised:
                await serve(engine, FOLLOW_UP, stream=stream)
        assert raised.value.data.status_code == status
        assert upstream.sent == ["alpha-1"], body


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
        # Exercise the first catalogue member before retirement windows reorder the Group.
        now=lambda: 1_767_312_000,  # 2026-01-02 UTC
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


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    "resource",
    [
        {"model": "ft:fixture:owner:id"},
        {"previousResponseId": "resp_fixture"},
        {
            "input": [
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        {
                            "type": "input_file",
                            "source": {"type": "file_id", "fileId": "file_fixture"},
                        }
                    ],
                }
            ]
        },
        {"input": [{"type": "item_reference", "id": "item_fixture"}]},
        {"conversation": "conv_fixture"},
        {"prompt": {"id": "pmpt_fixture"}},
        {"tools": [{"type": "file_search", "vectorStoreIds": ["vs_fixture"]}]},
        {"tools": [{"type": "code_interpreter", "container": "cntr_fixture"}]},
        {"batchId": "batch_fixture"},
        {"providerOptions": {"anthropic": {"container": {"id": "cntr_fixture"}}}},
        {
            "tools": [
                {
                    "type": "image_generation",
                    "extensions": {
                        "openai.responses": {"input_image_mask": {"file_id": "file_fixture"}}
                    },
                }
            ]
        },
        {
            "tools": [
                {
                    "type": "function_shell",
                    "config": {
                        "environment": {"type": "container_auto", "file_ids": ["file_fixture"]}
                    },
                }
            ]
        },
        {"extensions": {"anthropic.messages": {"container": "cntr_fixture"}}},
        {"providerOptions": {"other": {"anthropic": {"container": "cntr_fixture"}}}},
        {"providerOptions": {"google": {"cachedContent": "cachedContents/fixture"}}},
        {"providerOptions": {"other": {"google": {"cachedContent": "cachedContents/fixture"}}}},
        {"extensions": {"google.gemini": {"cachedContent": "cachedContents/fixture"}}},
        {
            "providerOptions": {
                "anthropic": {
                    "container": {"skills": [{"type": "custom", "skill_id": "skill_fixture"}]}
                }
            }
        },
        {
            "instructions": [
                {
                    "type": "additional_tools",
                    "tools": [
                        {
                            "type": "namespace",
                            "config": {
                                "tools": [
                                    {"type": "file_search", "vector_store_ids": ["vs_fixture"]}
                                ]
                            },
                        }
                    ],
                }
            ]
        },
        {"input": [{"type": "code_interpreter_call", "containerId": "cntr_fixture"}]},
        {
            "tools": [
                {
                    "type": "code_interpreter",
                    "container": {"type": "auto", "fileIds": ["file_fixture"]},
                }
            ]
        },
    ],
)
def test_model_404_with_a_provider_resource_ends_the_call(resource: Json, stream: bool) -> None:
    for error in [
        {"code": "model_not_found", "message": "Model not found: native"},
        {},
        {"type": "not_found_error", "message": "File `file_fixture` not found."},
        {"status": "NOT_FOUND", "message": "Not found: cached content metadata for 1."},
    ]:
        assert _classify_404({"stream": stream, **resource}, error) != "provider-unavailable"


def test_model_404_ignores_caller_fields_in_schemas_and_metadata() -> None:
    fields = {"prompt": "text", "batch": "text", "file_id": "text", "conversation": "text"}
    schema = {"type": "object", "properties": {key: {"type": "string"} for key in fields}}
    for caller_data in [
        {"tools": [{"type": "function", "name": "run", "parameters": schema}]},
        {"metadata": fields},
        {"text": {"format": {"type": "json_schema", "name": "result", "schema": schema}}},
    ]:
        assert _classify_404(caller_data, {}) == "provider-unavailable"


@pytest.mark.parametrize(
    "message",
    [
        'Model ID "other-2" not found',
        "Model not found: double-check the model name",
        "Model not found: other-2",
    ],
)
def test_404_ignores_free_text(message: str) -> None:
    assert _classify_404({}, {"message": message}) == "provider-unavailable"


@pytest.mark.parametrize("stream", [False, True])
async def test_unreadable_404_stops_before_the_second_provider(
    authority: Json, stream: bool
) -> None:
    for text in ['{"error":', "x" * 65537]:
        upstream = Upstream({"alpha-1": [httpx2.Response(404, text=text)]})
        async with Engine(upstream) as engine:
            with pytest.raises(ProviderError):
                await serve(engine, FOLLOW_UP, stream=stream)
        assert upstream.sent == ["alpha-1"]


@pytest.mark.parametrize("stream", [False, True])
async def test_custom_server_plain_404_stops_before_the_second_provider(
    authority: Json, stream: bool
) -> None:
    custom = CustomModel("fixture-local", "https://fixture.invalid/wrong")
    sent: list[str] = []
    reply = httpx2.Response(404, text="Not found")

    def respond(request: httpx2.Request) -> httpx2.Response:
        sent.append(str(request.url))
        if request.url.host == "fixture.invalid":
            return reply
        return chunks() if stream else httpx2.Response(200, json=completion())

    async with Engine(respond, custom_models=[custom]) as engine:
        # Give the server a second eligible provider so a mistaken fallback is observable.
        engine.authority["deploymentGroups"][0]["deploymentIds"][0] = "operator:" + custom.model
        with pytest.raises(ProviderError) as caught:
            await serve(engine, FIRST_TURN, stream=stream)
        assert caught.value.data.status_code == 404
        assert sent == ["https://fixture.invalid/wrong/v1/chat/completions"]

        reply = httpx2.Response(404, json={"code": "model_not_found"})
        assert await serve(engine, FIRST_TURN, stream=stream) == "ready"
        assert len(sent) == 3 and sent[1] == sent[0] and sent[2] != sent[0]


def test_custom_server_404_needs_a_structured_model_signal() -> None:
    for detail in [{}, {"message": "model not found"}, {"code": "ENDPOINT_NOT_FOUND"}]:
        assert _classify_404({}, detail, custom=True) != "provider-unavailable"
        assert _classify_404({}, detail) == "provider-unavailable"
    assert _classify_404({}, {"code": "model_not_found"}, custom=True) == "provider-unavailable"


def _classify_404(overrides: Json, error: Json, *, custom: bool = False) -> str:
    data = ProviderErrorData(
        provider="fixture",
        model="native",
        subkind="BadRequest",
        status_code=404,
        message="missing",
        upstream={"body": json.dumps({"error": error})},
    )
    request = {"model": "fixture", "input": "next", **overrides}
    return CompiledEngine._failure(ProviderError(data), {"_custom": custom}, request)  # pyright: ignore[reportPrivateUsage]
