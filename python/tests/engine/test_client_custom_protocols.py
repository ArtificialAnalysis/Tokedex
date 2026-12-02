"""Public clients consume the same custom-endpoint wire fixtures as TypeScript and Rust."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex import AsyncRouter, Router, RouterContinuationOptions, RouterCustomModel
from tokedex.core._internal.streams import closing_stream
from tokedex.core._ir_preservation import issue_native_request_preservation_marker
from tokedex.core.ir import CanonicalResponseRequest, FidelityDecision, FidelityError, output_text
from tokedex.core.types import ChatRequest
from tokedex.engine import (
    create_in_memory_continuation_lease_store,
    create_in_memory_response_continuation_store,
)
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.custom import CustomProtocol, MessagesConfig
from tokedex.engine.errors import GatewayError
from tokedex.engine.runtime import CallDeadline, CallOptions

Json = dict[str, Any]
CONTRACT: Json = json.loads(
    (Path(__file__).parents[3] / "conformance/sdk-runtime/custom-endpoints.v1.json").read_text()
)
CASES: list[Json] = CONTRACT["cases"]
for case in CASES:
    if "expectedPromptCacheKeyBytes" in case:
        case["expected"]["body"]["prompt_cache_key"] = bytes(
            case["expectedPromptCacheKeyBytes"]
        ).hex()


def model_for(declaration: Json) -> RouterCustomModel:
    messages = declaration.get("messages")
    return RouterCustomModel(
        declaration["model"],
        declaration["baseUrl"],
        upstream_model=declaration["upstreamModel"],
        api_key=declaration.get("apiKey"),
        protocol=declaration["protocol"],
        messages=(
            MessagesConfig(
                api_version=messages["apiVersion"], max_output_tokens=messages["maxOutputTokens"]
            )
            if messages is not None
            else None
        ),
    )


def transport_for(scenario: Json, sent: list[Json]) -> httpx2.MockTransport:
    def respond(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        sent.append(
            {
                "url": str(request.url),
                "body": body,
                "headers": {
                    key: value
                    for key, value in request.headers.items()
                    if key in {"content-type", "authorization", "x-api-key", "anthropic-version"}
                },
            }
        )
        assert "anthropic-beta" not in request.headers
        fixture = CONTRACT["responses"][scenario["customModel"]["protocol"]][
            "streamed" if body.get("stream") else "buffered"
        ]
        return (
            httpx2.Response(
                200, text=fixture["text"], headers={"content-type": "text/event-stream"}
            )
            if "text" in fixture
            else httpx2.Response(200, json=fixture["json"])
        )

    return httpx2.MockTransport(respond)


def input_for(scenario: Json, resource: str) -> Json:
    value = scenario["input"]
    if resource == "responses":
        return value
    return {
        "model": value["model"],
        "messages": [{"role": item["role"], "content": item["content"]} for item in value["input"]],
        **({"maxOutputTokens": value["maxOutputTokens"]} if "maxOutputTokens" in value else {}),
    }


PUBLIC_CASES = [
    (case, resource) for case in CASES for resource in case.get("resources", ["responses", "chat"])
]


@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("streaming", [False, True])
async def test_router_cache_scope_is_local_unless_explicit(
    asynchronous: bool, streaming: bool
) -> None:
    scenario = next(
        case
        for case in CASES
        if case["id"] == f"openai.responses/{'streamed' if streaming else 'buffered'}/cache-key"
    )
    body: Json = {
        "model": scenario["input"]["model"],
        "input": "hello",
        "store": False,
        "prompt_cache_key": scenario["input"]["promptCache"]["key"],
    }
    affinities: list[str] = []
    for owner in (None, None, "fixture-owner", "fixture-owner"):
        sent: list[Json] = []
        continuation = RouterContinuationOptions(owner_key=owner)
        if asynchronous:
            async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
                async with AsyncRouter(
                    credentials={},
                    custom_models=[model_for(scenario["customModel"])],
                    http_client=client,
                    continuation=continuation,
                ) as router:
                    for _ in range(2):
                        if streaming:
                            async with router.responses.stream(**body) as stream:
                                async for _ in stream:
                                    pass
                        else:
                            await router.responses.create(**body)
        else:
            with httpx2.Client(transport=transport_for(scenario, sent)) as client:
                with Router(
                    credentials={},
                    custom_models=[model_for(scenario["customModel"])],
                    http_client=client,
                    continuation=continuation,
                ) as router:
                    for _ in range(2):
                        if streaming:
                            with router.responses.stream(**body) as stream:
                                list(stream)
                        else:
                            router.responses.create(**body)
        first = sent[0]["body"]["prompt_cache_key"]
        assert isinstance(first, str) and len(first) == 64
        assert sent[1]["body"]["prompt_cache_key"] == first
        affinities.append(first)
    assert affinities[0] != affinities[1]
    framed = bytearray()
    for part in (
        "prompt-cache-affinity.v1",
        "operator",
        "fixture-upstream",
        "fixture-owner",
        "fixture-cache",
    ):
        encoded = part.encode("utf-16-be")
        framed.extend((len(encoded) // 2).to_bytes(4, "big"))
        framed.extend(encoded)
    assert affinities[2] == affinities[3] == hashlib.sha256(framed).hexdigest()


@pytest.mark.parametrize(("scenario", "resource"), PUBLIC_CASES)
async def test_custom_endpoint_wire_and_owned_streams(scenario: Json, resource: str) -> None:
    sent: list[Json] = []
    model = model_for(scenario["customModel"])
    value = input_for(scenario, resource)
    events: list[Any] = []
    result: Any = None
    async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
        async with ManagedEngine(
            credentials={},
            custom_models=[model],
            http_client=client,
            continuation=RouterContinuationOptions(owner_key="fixture-owner"),
        ) as router:
            if resource == "responses":
                if scenario["streaming"]:
                    events = [event async for event in router.stream(value, CallOptions())]
                else:
                    result = await router.create(value, CallOptions())
            elif scenario["streaming"]:
                events = [
                    event
                    async for event in helper_lane(
                        router,
                        ChatRequest.model_validate(value).model,
                        CallOptions(),
                        deadline=CallDeadline(None, None),
                    ).stream(ChatRequest.model_validate(value), None, None)
                ]
            else:
                result = await helper_lane(
                    router,
                    ChatRequest.model_validate(value).model,
                    CallOptions(),
                    deadline=CallDeadline(None, None),
                ).chat(ChatRequest.model_validate(value), None)
    if scenario["streaming"]:
        text = "".join(
            (event.delta or "")
            if resource == "responses" and event.type == "response.output_text.delta"
            else (event.text or "")
            if resource == "chat"
            else ""
            for event in events
        )
    else:
        text = output_text(result) if resource == "responses" else result.text
    assert text == CONTRACT["responseText"]
    assert sent == [scenario["expected"]]


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("hosted", [False, True], ids=["server", "provider-hosted"])
async def test_custom_responses_refuses_extensions_beside_typed_reasoning(
    streaming: bool, hosted: bool
) -> None:
    protocol = "openai.responses"
    scenario = next(case for case in CASES if case["customModel"]["protocol"] == protocol)
    model = (
        RouterCustomModel(
            "fixture/hosted", provider="openai", upstream_model="fixture-remote", protocol=protocol
        )
        if hosted
        else model_for(scenario["customModel"])
    )
    request = CanonicalResponseRequest.model_validate(
        {
            "model": model.model,
            "input": "hello",
            "reasoning": {"effort": "low", "extensions": {protocol: {"vendor_hint": "fixture"}}},
        }
    )
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture-key"}, custom_models=[model], http_client=client
        ) as engine:
            with pytest.raises(FidelityError) as refused:
                if streaming:
                    async with closing_stream(engine.stream(request)) as stream:
                        await anext(stream)
                else:
                    await engine.create(request)
    assert [issue.path for issue in refused.value.issues] == ["$.reasoning.extensions"]
    assert sent == []


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("typed", [False, True])
async def test_custom_responses_continuation_stays_local(streaming: bool, typed: bool) -> None:
    scenario = next(case for case in CASES if case["customModel"]["protocol"] == "openai.responses")
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[model_for(scenario["customModel"])], http_client=client
        ) as router:
            value: Json = {**scenario["input"], "store": True}
            request = CanonicalResponseRequest.model_validate(value) if typed else value
            if streaming:
                async with closing_stream(router.stream(request, CallOptions())) as stream:
                    events = [event async for event in stream]
                first = next(
                    event.response for event in events if event.type == "response.completed"
                )
                assert first is not None
            else:
                first = await router.create(request, CallOptions())
            await router.create(
                {"model": value["model"], "input": "next", "previousResponseId": first.id},
                CallOptions(),
            )
    assert len(sent) == 2
    for request in sent:
        assert request["body"]["store"] is False
        assert "previous_response_id" not in request["body"]
    assert [item["role"] for item in sent[-1]["body"]["input"]] == ["user", "assistant", "user"]


@pytest.mark.parametrize("change", ["unchanged", "ceiling", "protocol"])
async def test_shared_custom_messages_continuation_belongs_to_its_declaration(change: str) -> None:
    scenario = next(
        case for case in CASES if case["customModel"]["protocol"] == "anthropic.messages"
    )
    continuation = RouterContinuationOptions(
        store=create_in_memory_response_continuation_store(),
        lease_store=create_in_memory_continuation_lease_store(),
        owner_key="fixture-owner",
    )
    declaration = scenario["customModel"]
    updated = dict(declaration)
    if change == "ceiling":
        updated["messages"] = {**declaration["messages"], "maxOutputTokens": 128}
    elif change == "protocol":
        updated["protocol"] = "openai.responses"
        updated.pop("messages")
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
        async with ManagedEngine(
            credentials={},
            custom_models=[model_for(declaration)],
            http_client=client,
            continuation=continuation,
        ) as first_router:
            first = await first_router.create({**scenario["input"], "store": True}, CallOptions())
        async with ManagedEngine(
            credentials={},
            custom_models=[model_for(updated)],
            http_client=client,
            continuation=continuation,
        ) as next_router:
            followup: Json = {
                "model": declaration["model"],
                "input": "next",
                "previousResponseId": first.id,
            }
            if change == "unchanged":
                await next_router.create(followup, CallOptions())
                assert [item["role"] for item in sent[-1]["body"]["messages"]] == [
                    "user",
                    "assistant",
                    "user",
                ]
            else:
                with pytest.raises(GatewayError) as caught:
                    await next_router.create(followup, CallOptions())
                assert caught.value.kind == "PreviousResponseNotFound"
    assert len(sent) == (2 if change == "unchanged" else 1)


@pytest.mark.parametrize(
    "control",
    [
        {"conversation": "fixture-conversation"},
        {"conversation": None},
        {"previousResponseId": None},
        *[
            {"extensions": {"openai.responses": {key: value}}}
            for key, value in [
                ("previous_response_id", "fixture-native"),
                ("conversation", "fixture-conversation"),
                ("store", True),
                ("background", True),
            ]
        ],
    ],
)
async def test_custom_responses_refuses_native_storage_before_key_resolution(control: Json) -> None:
    scenario = next(case for case in CASES if case["customModel"]["protocol"] == "openai.responses")
    sent: list[Json] = []

    def unexpected_key() -> str:
        pytest.fail("rejected input must not resolve credentials")

    declaration = {**scenario["customModel"], "apiKey": unexpected_key}
    async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[model_for(declaration)], http_client=client
        ) as router:
            with pytest.raises(
                (FidelityError, GatewayError), match="(explicit history|stored state|background)"
            ):
                await router.create({**scenario["input"], **control}, CallOptions())
    assert sent == []


@pytest.mark.parametrize(
    ("protocol", "policy"),
    [
        ("openai.chat-completions", "best_effort"),
        ("openai.responses", "strict"),
        ("anthropic.messages", "strict"),
    ],
)
async def test_custom_protocols_preserve_legacy_policy_and_constrain_new_profiles(
    protocol: CustomProtocol, policy: str
) -> None:
    scenario = next(case for case in CASES if case["customModel"]["protocol"] == protocol)
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []
    async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[model_for(scenario["customModel"])], http_client=client
        ) as router:
            await router.create(
                scenario["input"],
                CallOptions(fidelity="best_effort", on_fidelity_decision=decisions.append),
            )
    assert len(decisions) == 1 and decisions[0].policy == policy
    assert len(sent) == 1


@pytest.mark.parametrize("instructions", [None, "stable"])
async def test_custom_messages_cache_hint_handles_empty_input(instructions: str | None) -> None:
    scenario = next(
        case for case in CASES if case["customModel"]["protocol"] == "anthropic.messages"
    )
    sent: list[Json] = []
    value: Json = {
        "model": scenario["customModel"]["model"],
        "input": [],
        "promptCache": {"ttl": "5m"},
    }
    if instructions is not None:
        value["instructions"] = instructions
    async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[model_for(scenario["customModel"])], http_client=client
        ) as router:
            await router.create(value, CallOptions())
    assert len(sent) == 1
    body = sent[0]["body"]
    assert body["messages"] == []
    if instructions is None:
        assert "system" not in body
    else:
        assert body["system"] == [
            {"type": "text", "text": "stable", "cache_control": {"type": "ephemeral", "ttl": "5m"}}
        ]


@pytest.mark.parametrize("scenario", CONTRACT["refusals"], ids=lambda case: case["id"])
async def test_shared_custom_refusals_precede_dispatch(scenario: Json) -> None:
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[model_for(scenario["customModel"])], http_client=client
        ) as router:
            with pytest.raises((FidelityError, GatewayError)):
                if scenario["streaming"]:
                    async with closing_stream(
                        router.stream(scenario["input"], CallOptions())
                    ) as stream:
                        async for _ in stream:
                            pass
                else:
                    await router.create(scenario["input"], CallOptions())
    assert sent == []


@pytest.mark.parametrize(
    "messages",
    [
        None,
        {},
        {"api_version": "future", "max_output_tokens": 64},
        {"api_version": "2023-06-01", "max_output_tokens": True},
        {"api_version": "2023-06-01", "max_output_tokens": 0},
        {"api_version": "2023-06-01", "max_output_tokens": 1_000_001},
    ],
)
def test_custom_messages_requires_installed_version_and_valid_ceiling(messages: Any) -> None:
    with pytest.raises(ValueError, match="custom Messages"):
        RouterCustomModel(
            "fixture", "https://fixture.invalid", protocol="anthropic.messages", messages=messages
        )


@pytest.mark.parametrize(
    "protocol", ["openai.chat-completions", "openai.responses", "anthropic.messages"]
)
@pytest.mark.parametrize("streaming", [False, True])
async def test_custom_endpoints_refuse_native_preservation_before_credentials(
    protocol: CustomProtocol,
    streaming: bool,
) -> None:
    scenario = next(case for case in CASES if case["customModel"]["protocol"] == protocol)
    sent: list[Json] = []

    def unexpected_key() -> str:
        pytest.fail("native preservation refusal must not resolve credentials")

    model = model_for({**scenario["customModel"], "apiKey": unexpected_key})
    request = CanonicalResponseRequest(model=model.model, input="ordinary text")
    issue_native_request_preservation_marker(
        request,
        {
            "association": {
                "clientDialectId": protocol,
                "requestContractId": f"{protocol}.request.v1",
            },
            "publicModel": model.model,
        },
    )
    async with httpx2.AsyncClient(transport=transport_for(scenario, sent)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[model], http_client=client
        ) as router:
            with pytest.raises(FidelityError, match="no installed native request preservation"):
                if streaming:
                    async with closing_stream(router.stream(request, CallOptions())) as stream:
                        async for _ in stream:
                            pass
                else:
                    await router.create(request, CallOptions())
    assert sent == []
