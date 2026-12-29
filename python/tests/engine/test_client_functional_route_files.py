"""File custody covers structural routes independently of credential readiness."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core.ir import FidelityError, output_text
from tokedex.core.provider import FidelityAdmissionVeto
from tokedex.core.types import ChatRequest
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.file_affinity import bind_file_references
from tokedex.engine.provider_pin import ProviderNotServedError
from tokedex.engine.runtime import CallDeadline, CallOptions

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
    alpha, beta, _ = document["deploymentGroups"]
    alpha["routing"]["fallbackRules"] = [
        {"failureClassId": "rate-limited", "fallbackGroupIds": [beta["groupId"]]},
        {"failureClassId": "provider-unavailable", "fallbackGroupIds": [beta["groupId"]]},
    ]
    alpha["totalNativeAttemptCeiling"] = 2
    return document


def test_unavailable_file_owner_cannot_be_replaced_by_a_ready_sibling(authority: Json) -> None:
    first, second = authority["deployments"][:2]
    second["providerId"] = "other"
    request = {
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_file",
                        "source": {
                            "type": "file_id",
                            "fileId": "fixture",
                            "provider": first["providerId"],
                        },
                    }
                ],
            }
        ],
    }
    members = {row["deploymentId"]: row for row in (first, second)}
    groups = authority["deploymentGroups"][:2]
    with pytest.raises(FidelityError) as caught:
        bind_file_references(request, groups, members, None, lambda member: member is second)
    assert caught.value.issues[0].code == "router.file_reference.incompatible_route"
    # With no available credentials the caller can report model unavailability.
    assert bind_file_references(request, groups, members, None, lambda _: False) == {
        first["deploymentId"]
    }


def install_model_group(authority: Json) -> None:
    authority["modelGroups"] = [
        {
            "enabled": True,
            "publicModelId": "fixture-model-group",
            "modelGroupId": "fixture-model-group",
            "clientDialects": [
                {
                    "clientDialectId": "openai.chat-completions",
                    "candidates": [{"groupId": "fixture-alpha"}],
                }
            ],
            "modelGroupStrategy": {"strategy": {"pipeline": []}},
            "models": [{"modelId": authority["deploymentGroups"][0]["canonicalModelId"]}],
            "fallbackEligibleFailureClasses": ["provider-unavailable"],
            "maxRequestNativeAttempts": 2,
        }
    ]


@pytest.mark.parametrize("identity", ["same", "credential", "slots"])
@pytest.mark.parametrize("model_group", [False, True])
async def test_unready_cross_group_account_is_still_part_of_file_ownership(
    authority: Json, identity: str, model_group: bool
) -> None:
    if model_group:
        install_model_group(authority)
    beta = authority["deployments"][1]
    if identity == "credential":
        beta["credentialResolverRef"]["reference"] = "UNREADY_FIXTURE_KEY"
    elif identity == "slots":
        beta["slots"] = {"resource": "fixture-other-resource"}
    calls: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        calls.append(json.loads(request.content))
        return (
            httpx2.Response(503, json={"error": {"message": "unavailable"}})
            if len(calls) == 1
            else httpx2.Response(
                200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
            )
        )

    request: Json = {
        "model": "fixture-model-group" if model_group else "fixture-alpha",
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_file",
                        "source": {
                            "type": "file_id",
                            "fileId": "file_fixture",
                            "provider": "openai",
                            "mediaType": "application/pdf",
                        },
                    }
                ],
            }
        ],
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            if identity == "same":
                assert output_text(await router.create(request, CallOptions())) == "ready"
            else:
                with pytest.raises(FidelityError) as caught:
                    await router.create(request, CallOptions())
                assert caught.value.phase == "request"
                assert caught.value.issues[0].code == "router.file_reference.ambiguous_owner"
                assert "relatedPaths" not in caught.value.issues[0].model_dump(
                    by_alias=True, exclude_unset=True
                )
    assert [body["model"] for body in calls] == (
        ["fixture-alpha", "fixture-beta"] if identity == "same" else []
    )


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("veto", [False, True])
async def test_inline_only_images_use_isolated_fetch_before_native_dispatch(
    monkeypatch: pytest.MonkeyPatch, stream: bool, veto: bool
) -> None:
    runtime = load_runtime()
    compiled = runtime["compiled"]
    contracts = {
        row["behaviorContractId"]: row["capabilityId"]
        for row in compiled["behaviorContractDefinitions"]
    }
    member = next(
        d
        for d in compiled["deployments"]
        if any(
            contracts[b["behaviorContractId"]] == "input.image.inline-only"
            for op in d["operations"]
            for b in op["effectiveBehaviorBindings"]
        )
    )
    group = next(
        g
        for g in compiled["deploymentGroups"]
        if g["enabled"]
        and member["deploymentId"] in g["deploymentIds"]
        and g["clientDialectId"] == "openai.chat-completions"
    )
    fetches: list[httpx2.Request] = []
    dispatched: list[Json] = []

    def fetched(request: httpx2.Request) -> httpx2.Response:
        fetches.append(request)
        assert "authorization" not in request.headers and "cookie" not in request.headers
        return httpx2.Response(200, content=b"image-fixture", headers={"content-type": "image/png"})

    def upstream(request: httpx2.Request) -> httpx2.Response:
        dispatched.append(json.loads(request.content))
        if stream:
            return httpx2.Response(
                200,
                text='data: {"choices":[{"index":0,"delta":{"content":"ready"},'
                '"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            )
        return httpx2.Response(
            200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
        )

    request: Json = {
        "model": group["publicModelId"],
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {"type": "url", "url": "https://93.184.216.34/fixture.png"},
                    }
                ],
            }
        ],
    }
    credentials = {member["credentialResolverRef"]["reference"]: "fixture"}
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(upstream),
        headers={"authorization": "Bearer provider-fixture"},
    ) as client:
        async with ManagedEngine(
            credentials=credentials,
            http_client=client,
            fetch_document=httpx2.MockTransport(fetched),
        ) as router:
            refusal = RuntimeError("fixture admission refused")

            def refuse(decision: Any) -> None:
                raise refusal

            async def execute() -> None:
                if stream:
                    _ = [
                        event
                        async for event in helper_lane(
                            router,
                            ChatRequest.model_validate(request).model,
                            CallOptions(admit_fidelity=refuse if veto else None),
                            deadline=CallDeadline(None, None),
                        ).stream(ChatRequest.model_validate(request), None, None)
                    ]
                else:
                    assert (
                        await helper_lane(
                            router,
                            ChatRequest.model_validate(request).model,
                            CallOptions(admit_fidelity=refuse if veto else None),
                            deadline=CallDeadline(None, None),
                        ).chat(ChatRequest.model_validate(request), None)
                    ).text == "ready"

            if veto:
                with pytest.raises(FidelityAdmissionVeto) as caught:
                    await execute()
                assert caught.value.vetoed is refusal
            else:
                await execute()
    assert len(fetches) == len(dispatched) == (0 if veto else 1)
    if veto:
        return
    assert (
        dispatched[0]["messages"][0]["content"][0]["image_url"]["url"]
        == "data:image/png;base64,aW1hZ2UtZml4dHVyZQ=="
    )


async def test_file_refusal_preserves_prompt_and_nested_tool_reference_order(
    authority: Json,
) -> None:
    request: Json = {
        "model": "fixture-alpha",
        "input": "hello",
        "prompt": {
            "id": "fixture-prompt",
            "variables": {
                "attachment": {"type": "input_file", "file_id": "file_prompt"},
            },
        },
        "tools": [
            {
                "type": "code_interpreter",
                "container": {
                    "type": "auto",
                    "fileIds": ["file_tool"],
                },
            }
        ],
    }
    async with ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}) as router:
        with pytest.raises(FidelityError) as caught:
            await router.create(request, CallOptions())
    issue = caught.value.issues[0]
    assert issue.code == "router.file_reference.incompatible_route"
    assert issue.path == '$.prompt.variables["attachment"]'
    assert issue.related_paths == ["$.tools[0].container.fileIds[0]"]


@pytest.mark.parametrize("carrier", ["message", "tool_output", "text_file", "image_file"])
async def test_capability_routes_classify_every_source_and_keep_admitted_input(
    authority: Json, carrier: str
) -> None:
    source, target, _ = authority["deploymentGroups"]
    source["capabilities"].remove("input.file")
    contracts = {
        row["behaviorContractId"]: row["capabilityId"]
        for row in authority["behaviorContractDefinitions"]
    }
    single_wire_operation(source)["effectiveBehaviorBindings"] = [
        binding
        for binding in single_wire_operation(source)["effectiveBehaviorBindings"]
        if contracts[binding["behaviorContractId"]] != "input.file"
    ]
    source["routing"]["fallbackRules"] = []
    source["routing"]["capabilityRoutes"] = [
        {"capabilityId": "input.file", "groupId": target["groupId"]}
    ]
    part: Json = {
        "type": "input_file",
        "source": {
            "type": "file_id",
            "fileId": "file_fixture",
            "provider": "openai",
            "mediaType": "application/pdf",
        },
    }
    if carrier in {"text_file", "image_file"}:
        part["source"] = {
            "type": "base64",
            "mediaType": "text/plain" if carrier == "text_file" else "image/png",
            "data": "aGVsbG8=",
        }
    item: Json = (
        {"type": "function_call_output", "callId": "call_fixture", "output": [part]}
        if carrier == "tool_output"
        else {"type": "message", "role": "user", "content": [part]}
    )
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            assert (
                output_text(
                    await router.create(
                        {"model": source["publicModelId"], "input": [item]}, CallOptions()
                    )
                )
                == "ready"
            )
    assert [body["model"] for body in sent] == [
        "fixture-alpha" if carrier in {"text_file", "image_file"} else "fixture-beta"
    ]


@pytest.mark.parametrize("stream", [False, True])
async def test_provider_owned_image_url_is_sent_without_an_isolated_http_fetch(
    stream: bool,
) -> None:
    from tokedex.catalogue import load_provider_facts

    facts = load_provider_facts()
    scheme, owner = next(iter(facts["providerFileUrlSchemes"].items()))
    host = next(row for row in facts["openAiCompatibleHosts"] if row["providerId"] == owner)
    compiled = load_runtime()["compiled"]

    # Only a member that admits image input can carry the image part.
    def admits_image(row: Json) -> bool:
        capabilities = {
            definition["behaviorContractId"]: definition["capabilityId"]
            for definition in compiled["behaviorContractDefinitions"]
        }
        return any(
            capabilities[binding["behaviorContractId"]] == "input.image"
            for operation in row["operations"]
            for binding in operation.get("effectiveBehaviorBindings", [])
        )

    member = next(
        row
        for row in compiled["deployments"]
        if row["providerId"] == host["providerId"] and admits_image(row)
    )
    group = next(
        row
        for row in compiled["deploymentGroups"]
        if row["enabled"]
        and row["clientDialectId"] == "openai.chat-completions"
        and member["deploymentId"] in row["deploymentIds"]
    )
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        if stream:
            return httpx2.Response(
                200,
                text='data: {"choices":[{"index":0,"delta":{"content":"ready"},'
                '"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            )
        return httpx2.Response(
            200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
        )

    def unexpected_fetch(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("the provider owns this URL; it is not a public HTTP resource")

    request: Json = {
        "model": group["publicModelId"],
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_image",
                        "source": {
                            "type": "url",
                            "url": f"{scheme}://fixture-owned-file",
                            "mediaType": "image/png",
                        },
                    }
                ],
            }
        ],
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={member["credentialResolverRef"]["reference"]: "fixture"},
            http_client=client,
            fetch_document=httpx2.MockTransport(unexpected_fetch),
        ) as router:
            if stream:
                _ = [event async for event in router.stream(request, CallOptions())]
            else:
                assert output_text(await router.create(request, CallOptions())) == "ready"
    assert len(sent) == 1
    assert (
        sent[0]["messages"][0]["content"][0]["image_url"]["url"] == f"{scheme}://fixture-owned-file"
    )


async def test_a_capability_route_keeps_the_requests_provider_pin(authority: Json) -> None:
    """A request routed to another Group for an input stays on the providers it pinned."""
    source, _, target = authority["deploymentGroups"]
    other = authority["deployments"][1]
    # The second deployment moves to another installed OpenAI-compatible provider.
    other.update(
        providerId="deepinfra",
        trustedImplementationId="deepinfra.openai-compatible",
        providerApiOrigin="https://api.deepinfra.com",
        providerTenantId="deepinfra-default",
        credentialResolverRef={"kind": "environment", "reference": "DEEPINFRA_API_KEY"},
    )
    # The routed Group lists the provider the pin leaves out first.
    target["deploymentIds"] = [other["deploymentId"], authority["deployments"][0]["deploymentId"]]
    source["capabilities"].remove("input.image")
    contracts = {
        row["behaviorContractId"]: row["capabilityId"]
        for row in authority["behaviorContractDefinitions"]
    }
    single_wire_operation(source)["effectiveBehaviorBindings"] = [
        binding
        for binding in single_wire_operation(source)["effectiveBehaviorBindings"]
        if contracts[binding["behaviorContractId"]] != "input.image"
    ]
    source["routing"]["fallbackRules"] = []
    source["routing"]["capabilityRoutes"] = [
        {"capabilityId": "input.image", "groupId": target["groupId"]}
    ]
    image: Json = {
        "type": "input_image",
        "source": {"type": "base64", "mediaType": "image/png", "data": "aGVsbG8="},
    }
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture", "DEEPINFRA_API_KEY": "fixture"},
            http_client=client,
        ) as router:
            await router.create(
                {
                    "model": source["publicModelId"],
                    "input": [{"type": "message", "role": "user", "content": [image]}],
                },
                CallOptions(providers=("openai",)),
            )
            # A pin to a provider only the routed Group has is judged on that Group, so the
            # input reaches it; a request the source Group keeps is still refused.
            await router.create(
                {
                    "model": source["publicModelId"],
                    "input": [{"type": "message", "role": "user", "content": [image]}],
                },
                CallOptions(providers=("deepinfra",)),
            )
            with pytest.raises(ProviderNotServedError) as kept:
                await router.create(
                    {"model": source["publicModelId"], "input": "Hi"},
                    CallOptions(providers=("deepinfra",)),
                )
    assert [body["model"] for body in sent] == ["fixture-alpha", other["upstreamModelId"]]
    assert kept.value.providers == ("openai",)
    # A pin the routed Group has no member for is refused, naming the providers that can
    # take the input.
    target["deploymentIds"] = [other["deploymentId"]]
    async with ManagedEngine(
        credentials={"OPENAI_API_KEY": "fixture", "DEEPINFRA_API_KEY": "fixture"}
    ) as router:
        with pytest.raises(ProviderNotServedError) as refused:
            await router.create(
                {
                    "model": source["publicModelId"],
                    "input": [{"type": "message", "role": "user", "content": [image]}],
                },
                CallOptions(providers=("openai",)),
            )
    assert refused.value.providers == ("deepinfra",)


async def test_ranked_members_can_be_ready_without_reaching_the_file_account(
    authority: Json,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from tokedex.catalogue import load_provider_facts

    install_model_group(authority)
    # Only the fallback account owns the file. The ranked group has its key.
    ranked = authority["deployments"][0]
    ranked["providerId"] = "other"
    facts = load_provider_facts()
    facts["providerBindings"].append(
        {
            "providerId": ranked["providerId"],
            "trustedImplementationId": ranked["trustedImplementationId"],
            "origin": ranked["providerApiOrigin"],
            "providerTenantId": ranked["providerTenantId"],
            "credential": "OPENAI_API_KEY",
        }
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    request: Json = {
        "model": "fixture-model-group",
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_file",
                        "source": {
                            "type": "file_id",
                            "provider": "openai",
                            "fileId": "fixture",
                            "mediaType": "application/pdf",
                        },
                    }
                ],
            }
        ],
    }

    def unexpected(_: httpx2.Request) -> httpx2.Response:
        pytest.fail("the file escaped its account")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client,
        ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as engine,
    ):
        with pytest.raises(FidelityError) as caught:
            await engine.create(request)
    (issue,) = caught.value.issues
    assert issue.code == "router.file_reference.incompatible_route"
    assert issue.path == "$.input[0].content[0].source"
