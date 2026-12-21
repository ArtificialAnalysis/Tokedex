"""Native Messages delegation retains compiled admission and owned replay custody."""

from __future__ import annotations

import copy
import json
from typing import Any, cast

import httpx2
import pytest
from tests.engine.support import omit_installed_router_rows

from tokedex import Router
from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core.ir import FidelityError
from tokedex.engine.native_fallback import authority_targets, same_account
from tokedex.sdk.wire import Message, MessageParam

Json = dict[str, Any]


@pytest.fixture
def native_authority(monkeypatch: pytest.MonkeyPatch) -> tuple[Json, Json, Json]:
    runtime = load_runtime()
    compiled = runtime["compiled"]
    contracts = {
        entry["behaviorContractId"]: entry for entry in compiled["behaviorContractDefinitions"]
    }
    domains = {
        entry["parameterDomainId"]: entry for entry in compiled["parameterDomainDefinitions"]
    }
    deployments = {entry["deploymentId"]: entry for entry in compiled["deployments"]}
    source = next(
        group
        for group in compiled["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "anthropic.messages"
        and authority_targets(single_wire_operation(group), contracts, domains)
        and any(
            contracts[binding["behaviorContractId"]]["capabilityId"]
            == "reasoning.per-message-effort"
            for binding in single_wire_operation(group)["effectiveBehaviorBindings"]
        )
    )
    primary = deployments[source["deploymentIds"][0]]
    allowed = authority_targets(single_wire_operation(source), contracts, domains)
    destination = next(
        group
        for group in compiled["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "anthropic.messages"
        and any(
            deployments[key]["modelId"] in allowed
            and same_account(primary, deployments[key])
            and deployments[key]["upstreamModelId"] != primary["upstreamModelId"]
            for key in group["deploymentIds"]
        )
    )
    target = next(
        deployments[key]
        for key in destination["deploymentIds"]
        if deployments[key]["modelId"] in allowed
        and same_account(primary, deployments[key])
        and deployments[key]["upstreamModelId"] != primary["upstreamModelId"]
    )
    source.update(publicModelId="fixture-messages", deploymentIds=[primary["deploymentId"]])
    destination.update(publicModelId="fixture-target", deploymentIds=[target["deploymentId"]])
    compiled["deploymentGroups"] = [source, destination]
    compiled["deployments"] = [primary, target]
    compiled["modelGroups"] = []
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return runtime, primary, target


def message(model: str, content: list[Json] | None = None, *, stop: str = "end_turn") -> Json:
    return {
        "id": "msg_fixture",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": content if content is not None else [{"type": "text", "text": "ok"}],
        "stop_reason": stop,
        "stop_sequence": None,
        "usage": {"input_tokens": 2, "output_tokens": 1},
    }


def boundary(primary: Json, target: Json) -> Json:
    return {
        "type": "fallback",
        "from": {"model": primary["upstreamModelId"]},
        "to": {"model": target["upstreamModelId"]},
        "trigger": {"type": "refusal", "category": "general_harms"},
    }


def stream(response: Json) -> str:
    events: list[Json] = [
        {
            "type": "message_start",
            "message": {
                **response,
                "content": [],
                "stop_reason": None,
                "usage": {"input_tokens": 2, "output_tokens": 0},
            },
        }
    ]
    for index, block in enumerate(response["content"]):
        events.append({"type": "content_block_start", "index": index, "content_block": block})
        events.append({"type": "content_block_stop", "index": index})
    events.extend(
        [
            {
                "type": "message_delta",
                "delta": {"stop_reason": response["stop_reason"], "stop_sequence": None},
                "usage": {"output_tokens": 1},
            },
            {"type": "message_stop"},
        ]
    )
    return "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events)


@pytest.mark.parametrize("streaming", [False, True])
def test_native_named_fallback_preserves_observed_handoff(
    native_authority: tuple[Json, Json, Json], streaming: bool
) -> None:
    _, primary, target = native_authority
    sent: list[Json] = []
    response = message(
        target["upstreamModelId"], [boundary(primary, target), {"type": "text", "text": "ok"}]
    )
    response.update(stop_details=None, container=None, diagnostics=None)
    response["usage"]["iterations"] = [
        {
            "type": "message",
            "model": None,
            "input_tokens": 2,
            "output_tokens": 1,
            "cache_creation_input_tokens": 0,
            "cache_read_input_tokens": 0,
        }
    ]

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        assert "server-side-fallback-2026-07-01" in request.headers["anthropic-beta"]
        return (
            httpx2.Response(
                200, text=stream(response), headers={"content-type": "text/event-stream"}
            )
            if streaming
            else httpx2.Response(200, json=response)
        )

    with (
        httpx2.Client(transport=httpx2.MockTransport(dispatch)) as client,
        Router(
            credentials={primary["credentialResolverRef"]["reference"]: "obvious-fixture-key"},
            http_client=client,
        ) as router,
    ):
        options: Json = {
            "model": "fixture-messages",
            "messages": [{"role": "user", "content": "hello"}],
            "max_tokens": 64,
            "fallbacks": [{"model": target["upstreamModelId"]}],
        }
        if streaming:
            with router.messages.stream(**options) as source:
                events = [event.model_dump(exclude_unset=True) for event in source]
            assert events[0]["message"]["model"] == target["upstreamModelId"]
            assert events[1]["content_block"] == boundary(primary, target)
            assert events[-1] == {"type": "message_stop"}
        else:
            result = cast(Message, router.messages.create(**options))
            assert result.model == target["upstreamModelId"]
            assert result.model_dump(exclude_unset=True)["stop_details"] is None
            assert result.model_dump(exclude_unset=True)["content"][0] == boundary(primary, target)
    assert len(sent) == 1
    assert sent[0]["fallbacks"] == [{"model": target["upstreamModelId"]}]


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize(
    ("reviewed", "fallbacks", "kept"),
    [
        (("primary", "target"), "named", True),
        (("primary",), "named", False),
        (("target",), "named", False),
        # A default target is the provider's choice, so no reviewed fact covers it.
        (("primary", "target"), "default", False),
    ],
)
def test_fallback_keeps_stop_sequences_only_when_every_model_in_the_chain_ends_just_its_answer(
    native_authority: tuple[Json, Json, Json],
    streaming: bool,
    reviewed: tuple[str, ...],
    fallbacks: str,
    kept: bool,
) -> None:
    _, primary, target = native_authority
    for name, deployment in (("primary", primary), ("target", target)):
        for operation in deployment["operations"]:
            operation.pop("stopSequencesAnswerOnly", None)
            if name in reviewed:
                operation["stopSequencesAnswerOnly"] = True
    sent: list[Json] = []
    response = message(primary["upstreamModelId"])

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return (
            httpx2.Response(
                200, text=stream(response), headers={"content-type": "text/event-stream"}
            )
            if streaming
            else httpx2.Response(200, json=response)
        )

    options: Json = {
        "model": "fixture-messages",
        "messages": [{"role": "user", "content": "hello"}],
        "max_tokens": 64,
        "stop_sequences": ["END"],
        "fallbacks": [{"model": target["upstreamModelId"]}] if fallbacks == "named" else "default",
    }

    def call(router: Router) -> None:
        if streaming:
            with router.messages.stream(**options) as source:
                assert [event for event in source]
        else:
            router.messages.create(**options)

    with (
        httpx2.Client(transport=httpx2.MockTransport(dispatch)) as client,
        Router(
            credentials={primary["credentialResolverRef"]["reference"]: "obvious-fixture-key"},
            http_client=client,
        ) as router,
    ):
        if kept:
            call(router)
        else:
            with pytest.raises(FidelityError) as refused:
                call(router)
            assert refused.value.issues[0].path == "$.stop"
            assert "provider-managed fallback" in refused.value.issues[0].feature
    if kept:
        assert len(sent) == 1
        assert sent[0]["stop_sequences"] == ["END"]
        assert sent[0]["fallbacks"] == options["fallbacks"]
    else:
        assert sent == []


@pytest.mark.parametrize("edited", [False, True])
def test_fallback_owned_tool_history_requires_unchanged_exact_prefix(
    native_authority: tuple[Json, Json, Json], edited: bool
) -> None:
    _, primary, target = native_authority
    sent: list[Json] = []

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json=message(
                target["upstreamModelId"],
                [
                    boundary(primary, target),
                    {
                        "type": "tool_use",
                        "id": "call_fixture",
                        "name": "echo",
                        "input": {"value": "x"},
                    },
                ],
                stop="tool_use",
            )
            if len(sent) == 1
            else message(target["upstreamModelId"]),
        )

    with (
        httpx2.Client(transport=httpx2.MockTransport(dispatch)) as client,
        Router(
            credentials={primary["credentialResolverRef"]["reference"]: "obvious-fixture-key"},
            http_client=client,
        ) as router,
    ):
        messages: list[MessageParam] = [{"role": "user", "content": "hello"}]
        options: Json = {
            "model": "fixture-messages",
            "max_tokens": 64,
            "tools": [{"name": "echo", "input_schema": {"type": "object"}}],
            "fallbacks": [{"model": target["upstreamModelId"]}],
        }
        result = cast(Message, router.messages.create(messages=messages, **options))
        messages.extend(
            [
                {"role": "assistant", "content": result.model_dump(exclude_unset=True)["content"]},
                {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": "call_fixture", "content": "done"}
                    ],
                },
            ]
        )
        if edited:
            messages[0]["content"] = "changed history"
            with pytest.raises(FidelityError, match="exact-prefix"):
                router.messages.create(messages=messages, **options)
        else:
            result = cast(Message, router.messages.create(messages=messages, **options))
            assert result.content[0].type == "text"
    assert len(sent) == (1 if edited else 2)


@pytest.mark.parametrize(
    "control", ["other-account", "target-limit", "unknown-target", "cache", "top-k"]
)
def test_fallback_refuses_unadmitted_targets_and_effective_controls_before_dispatch(
    native_authority: tuple[Json, Json, Json], control: str
) -> None:
    _, primary, target = native_authority
    options: Json = {
        "model": "fixture-messages",
        "messages": [{"role": "user", "content": "hello"}],
        "max_tokens": 64,
        "fallbacks": [{"model": target["upstreamModelId"]}],
    }
    if control == "other-account":
        target["providerApiOrigin"] = "https://other-account.example.invalid"
    elif control == "target-limit":
        target["limits"]["maxOutputTokens"] = 32
    elif control == "unknown-target":
        options["fallbacks"][0]["model"] = "not-installed"
    elif control == "cache":
        options["messages"][0]["content"] = [
            {"type": "text", "text": "hello", "cache_control": {"type": "ephemeral"}}
        ]
    else:
        options["top_k"] = 1
    sent: list[httpx2.Request] = []

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=message(primary["upstreamModelId"]))

    with (
        httpx2.Client(transport=httpx2.MockTransport(dispatch)) as client,
        pytest.raises((ValueError, FidelityError)),
        Router(
            credentials={primary["credentialResolverRef"]["reference"]: "obvious-fixture-key"},
            http_client=client,
        ) as router,
    ):
        router.messages.create(**options)
    assert sent == []


def test_per_message_effort_uses_compiled_capability_and_automatic_beta(
    native_authority: tuple[Json, Json, Json],
) -> None:
    _, primary, _ = native_authority
    sent: list[Json] = []

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        assert "mid-conversation-output-config-2026-07-01" in request.headers["anthropic-beta"]
        return httpx2.Response(200, json=message(primary["upstreamModelId"]))

    with (
        httpx2.Client(transport=httpx2.MockTransport(dispatch)) as client,
        Router(
            credentials={primary["credentialResolverRef"]["reference"]: "obvious-fixture-key"},
            http_client=client,
        ) as router,
    ):
        router.messages.create(
            model="fixture-messages",
            max_tokens=64,
            messages=[
                {"role": "system", "content": "instruction", "output_config": {"effort": "xhigh"}},
                {"role": "user", "content": "hello"},
            ],
        )
    assert sent[0]["messages"][0]["output_config"] == {"effort": "xhigh"}


@pytest.mark.parametrize(
    "invalid", ["fractional-count", "negative-count", "applied-context", "server-caller"]
)
def test_fallback_native_projection_refuses_unrepresentable_provider_evidence(
    native_authority: tuple[Json, Json, Json], invalid: str
) -> None:
    from tokedex.core.errors import ServerError

    _, primary, target = native_authority
    response = message(primary["upstreamModelId"])
    if invalid in {"fractional-count", "negative-count"}:
        response["usage"]["input_tokens"] = 1.5 if invalid == "fractional-count" else -1
    elif invalid == "applied-context":
        response["context_management"] = {"applied_edits": [{"type": "fixture"}]}
    else:
        response["content"] = [
            {
                "type": "tool_use",
                "id": "call_fixture",
                "name": "lookup",
                "input": {},
                "caller": {"type": "server"},
            }
        ]
        response["stop_reason"] = "tool_use"
    with httpx2.Client(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(200, json=response))
    ) as client:
        with Router(
            credentials=lambda name: (
                None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"
            ),
            http_client=client,
        ) as router:
            with pytest.raises(ServerError):
                router.messages.create(
                    model="fixture-messages",
                    max_tokens=64,
                    messages=[{"role": "user", "content": "hello"}],
                    fallbacks=[{"model": target["upstreamModelId"]}],
                )


def test_a_member_on_another_account_that_offers_no_named_target_is_passed_over(
    native_authority: tuple[Json, Json, Json], monkeypatch: pytest.MonkeyPatch
) -> None:
    from tokedex.catalogue import load_provider_facts

    runtime, primary, target = native_authority
    compiled = runtime["compiled"]
    contracts = {
        entry["behaviorContractId"]: entry["capabilityId"]
        for entry in compiled["behaviorContractDefinitions"]
    }
    # The first member is on its own provider tenant with its own credential, and offers no
    # named fallback target at all.
    other = copy.deepcopy(primary)
    other.update(
        deploymentId="fixture-other",
        endpointId="fixture-other",
        providerTenantId="fixture-other-tenant",
        credentialResolverRef={"kind": "environment", "reference": "FIXTURE_OTHER_KEY"},
    )
    for operation in other["operations"]:
        operation["effectiveBehaviorBindings"] = [
            binding
            for binding in operation["effectiveBehaviorBindings"]
            if contracts[binding["behaviorContractId"]] != "routing.provider-managed-fallback.named"
        ]
    compiled["deployments"].append(other)
    facts = load_provider_facts()
    facts["providerBindings"].append(
        {
            "providerId": other["providerId"],
            "trustedImplementationId": other["trustedImplementationId"],
            "origin": other["providerApiOrigin"],
            "providerTenantId": other["providerTenantId"],
            "credential": "FIXTURE_OTHER_KEY",
        }
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    source = compiled["deploymentGroups"][0]
    source["deploymentIds"] = ["fixture-other", primary["deploymentId"]]
    keys: list[str] = []

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        keys.append(request.headers["x-api-key"])
        return httpx2.Response(200, json=message(primary["upstreamModelId"]))

    with (
        httpx2.Client(transport=httpx2.MockTransport(dispatch)) as client,
        Router(
            credentials={
                primary["credentialResolverRef"]["reference"]: "obvious-fixture-key",
                "FIXTURE_OTHER_KEY": "obvious-other-key",
            },
            http_client=client,
        ) as router,
    ):
        router.messages.create(
            model="fixture-messages",
            messages=[{"role": "user", "content": "hello"}],
            max_tokens=64,
            fallbacks=[{"model": target["upstreamModelId"]}],
        )
    assert keys == ["obvious-fixture-key"]


@pytest.mark.parametrize("with_other_api", [True, False])
def test_a_member_whose_api_names_the_target_otherwise_is_passed_over(
    native_authority: tuple[Json, Json, Json],
    monkeypatch: pytest.MonkeyPatch,
    with_other_api: bool,
) -> None:
    from tokedex.catalogue import load_provider_facts

    runtime, primary, target = native_authority
    compiled = runtime["compiled"]
    facts = load_provider_facts()
    if with_other_api:
        # Member B, ordered first, is on another ProviderAPI and offers the same canonical
        # target, which its API names otherwise; it has no deployment of A's wire name.
        account = {
            "providerApiId": primary["providerApiId"] + "-other",
            "providerApiOrigin": "https://other-api.fixture.invalid",
            "providerTenantId": "fixture-other-tenant",
            "credentialResolverRef": {"kind": "environment", "reference": "FIXTURE_OTHER_KEY"},
        }
        other = {**copy.deepcopy(primary), **account}
        other.update(deploymentId="fixture-other", endpointId="fixture-other")
        renamed = {**copy.deepcopy(target), **account}
        renamed.update(
            deploymentId="fixture-other-target",
            endpointId="fixture-other-target",
            upstreamModelId=target["upstreamModelId"] + "-other-name",
        )
        compiled["deployments"].extend([other, renamed])
        source, destination = compiled["deploymentGroups"]
        source["deploymentIds"] = ["fixture-other", primary["deploymentId"]]
        destination["deploymentIds"].append("fixture-other-target")
        for row in (other, renamed):
            facts["providerBindings"].append(
                {
                    "providerId": row["providerId"],
                    "trustedImplementationId": row["trustedImplementationId"],
                    "origin": row["providerApiOrigin"],
                    "providerTenantId": row["providerTenantId"],
                    "credential": "FIXTURE_OTHER_KEY",
                }
            )
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    keys: list[str] = []

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        keys.append(request.headers["x-api-key"])
        return httpx2.Response(200, json=message(primary["upstreamModelId"]))

    with (
        httpx2.Client(transport=httpx2.MockTransport(dispatch)) as client,
        Router(
            credentials={
                primary["credentialResolverRef"]["reference"]: "obvious-fixture-key",
                "FIXTURE_OTHER_KEY": "obvious-other-key",
            },
            http_client=client,
        ) as router,
    ):
        router.messages.create(
            model="fixture-messages",
            messages=[{"role": "user", "content": "hello"}],
            max_tokens=64,
            fallbacks=[{"model": target["upstreamModelId"]}],
        )
    assert keys == ["obvious-fixture-key"]
