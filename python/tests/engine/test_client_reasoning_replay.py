"""Compiled Chat replay distinguishes visible text from foreign opaque custody."""

from __future__ import annotations

import copy
import json
from typing import Any, Literal

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import (
    content_digest,
    load_provider_facts,
    load_runtime,
    single_wire_operation,
)
from tokedex.core.errors import ProviderError
from tokedex.core.ir import CanonicalResponseRequest, FidelityDecision, FidelityError
from tokedex.engine import GatewayError
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]


def _deployment(deployment_id: str) -> Json:
    return next(
        deployment
        for deployment in load_runtime()["compiled"]["deployments"]
        if deployment["deploymentId"] == deployment_id
    )


@pytest.mark.parametrize("implementation", ["absent", "reviewed", "suffix-only"])
@pytest.mark.parametrize("mismatch", [False, True])
async def test_operator_chat_plain_replay_requires_reviewed_execution(
    implementation: str, mismatch: bool
) -> None:
    from tokedex.core.provider import CancelToken, RequestContext
    from tokedex.providers.canonical import CanonicalClient

    reviewed = implementation == "reviewed"
    host = load_provider_facts()["openAiCompatibleHosts"][0]
    deployment: Json = {
        "providerId": "fixture-operator",
        "upstreamModelId": "fixture-model",
        "operation": {"providerDialectId": "openai.chat-completions"},
    }
    if implementation != "absent":
        deployment["trustedImplementationId"] = (
            f"{host['providerId']}.openai-compatible" if reviewed else "fixture.openai-compatible"
        )
    request: Json = {
        "model": "fixture-model",
        "include": ["reasoning.encrypted_content"],
        "input": [
            {
                "type": "reasoning",
                "id": "rs_fixture",
                "assistantMessageId": "assistant",
                "content": [
                    {"type": "reasoning_text", "text": "different" if mismatch else "thought"}
                ],
                "summary": [],
                "encryptedContent": "tokedex.plain-reasoning.v1:dGhvdWdodA==",
            }
        ],
    }
    bodies: list[Json] = []

    def transport(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "done"},
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    # Public compiled client composition, not a new arbitrary Router authority.
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(transport)) as http:
        client = CanonicalClient(
            name="fixture-operator",
            dialect="openai.chat-completions",
            api_key=None,
            base_url="https://fixture.invalid",
            http_client=http,
            runtime={
                "compiled": {
                    "behaviorContractDefinitions": [],
                    "deployments": [{**deployment, "operations": [deployment["operation"]]}],
                }
            },
        )
        canonical = CanonicalResponseRequest.model_validate(request)
        context = RequestContext(cancel=CancelToken(), fidelity="strict")
        if reviewed and not mismatch:
            await client.invoke(canonical, context)
            assert len(bodies) == 1
            assert bodies[0]["messages"][0]["reasoning_content"] == "thought"
            assert "tokedex.plain-reasoning" not in json.dumps(bodies)
        else:
            with pytest.raises(FidelityError) as caught:
                await client.invoke(canonical, context)
            assert caught.value.issues[0].path == (
                "$.input[0].encryptedContent" if reviewed else "$.input[0]"
            )
            assert bodies == []


@pytest.mark.parametrize("implementation", ["absent", "reviewed", "suffix-only"])
@pytest.mark.parametrize("mismatch", [False, True])
@pytest.mark.parametrize("policy", ["strict", "best_effort"])
async def test_compiled_no_host_chat_plain_replay_requires_reviewed_execution(
    implementation: str, mismatch: bool, policy: Literal["strict", "best_effort"]
) -> None:
    from tokedex.engine.runtime import CompiledEngine

    bodies: list[Json] = []
    decisions: list[FidelityDecision] = []

    def transport(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": "done",
                        },
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(transport)) as http:
        engine = CompiledEngine(
            credentials=lambda name: None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key",
            http_client=http,
        )
        reviewed_ids = {
            f"{host['providerId']}.openai-compatible"
            for host in engine.facts["openAiCompatibleHosts"]
        }
        deployments = {row["deploymentId"]: row for row in engine.authority["deployments"]}
        group = next(
            group
            for group in engine.authority["deploymentGroups"]
            if group["enabled"]
            and group.get("addressable") is not False
            and group["clientDialectId"] == "openai.responses"
            and [wire["providerDialectId"] for wire in group["operations"]]
            == ["openai.chat-completions"]
            and len(group["deploymentIds"]) == 1
            and "conversation.history" in group["capabilities"]
            and deployments[group["deploymentIds"][0]]["trustedImplementationId"] in reviewed_ids
        )
        deployment = deployments[group["deploymentIds"][0]]
        # Normal construction happened first. Only this fresh engine's local
        # catalogue is altered; serving authority admission remains unchanged.
        deployment["providerId"] = "fixture-no-host"
        assert not any(
            host["providerId"] == deployment["providerId"]
            for host in load_provider_facts()["openAiCompatibleHosts"]
        )
        if implementation == "suffix-only":
            deployment["trustedImplementationId"] = "fixture.openai-compatible"
        elif implementation == "absent":
            deployment.pop("trustedImplementationId")
        group["publicModelId"] = "fixture-no-host-replay"
        authority = copy.deepcopy(engine.authority)
        authority.pop("contentDigest")
        authority["contentDigest"] = content_digest(
            "compiled-provider-configuration.v1/content", authority
        )
        with pytest.raises(ValueError, match="changes reviewed provider execution facts"):
            CompiledEngine(authority=authority, http_client=http)
        request = CanonicalResponseRequest.model_validate(
            {
                "model": group["publicModelId"],
                "fidelity": policy,
                "include": ["reasoning.encrypted_content"],
                "input": [
                    {"type": "message", "role": "user", "content": "Continue."},
                    {
                        "type": "reasoning",
                        "id": "rs_fixture",
                        "assistantMessageId": "assistant",
                        "content": [
                            {
                                "type": "reasoning_text",
                                "text": "different" if mismatch else "thought",
                            }
                        ],
                        "summary": [],
                        "encryptedContent": "tokedex.plain-reasoning.v1:dGhvdWdodA==",
                        "providerState": [
                            {
                                "type": "openai.reasoning",
                                "itemId": "rs_fixture",
                                "encryptedContent": "tokedex.plain-reasoning.v1:dGhvdWdodA==",
                            }
                        ],
                    },
                ],
            }
        )
        if implementation == "reviewed" and not mismatch:
            await engine.create(request, CallOptions(on_fidelity_decision=decisions.append))
            assert len(decisions) == 1 and decisions[0].fidelity == "native"
            assert decisions[0].degradations == []
            assert len(bodies) == 1 and bodies[0]["messages"][1]["reasoning_content"] == "thought"
            assert "tokedex.plain-reasoning" not in json.dumps(bodies)
            assert "providerState" not in json.dumps(bodies)
        else:
            with pytest.raises(FidelityError) as caught:
                await engine.create(request, CallOptions(on_fidelity_decision=decisions.append))
            assert caught.value.issues[0].path == (
                "$.input[1].encryptedContent" if implementation == "reviewed" else "$.input[1]"
            )
            assert decisions == [] and bodies == []


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    "carrier",
    [
        "dual",
        "visible",
        "plain",
        "mismatch",
        "mismatch-pair",
        "mismatch-summary",
        "bom-top",
        "bom-state",
    ],
)
async def test_compiled_chat_replay_custody_and_text(
    policy: Literal["strict", "best_effort"], carrier: str
) -> None:
    authority = load_runtime()["compiled"]
    group = next(
        group
        for group in authority["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.responses"
        and [wire["providerDialectId"] for wire in group["operations"]]
        == ["openai.chat-completions"]
        and len(group["deploymentIds"]) == 1
        and any(
            rule["degradationId"] == "drop-foreign-reasoning-replay"
            for rule in single_wire_operation(group)["fidelityAdmission"]["degradationDecisions"]
        )
    )
    group["publicModelId"] = "fixture-replay"
    authority.pop("contentDigest")
    authority["contentDigest"] = content_digest(
        "compiled-provider-configuration.v1/content", authority
    )
    item: Json = {
        "type": "reasoning",
        "id": "rs_fixture",
        "assistantMessageId": "assistant",
        "content": [{"type": "reasoning_text", "text": "thought"}],
        "summary": [],
        "providerState": [{"type": "openai.reasoning", "itemId": "rs_fixture"}],
    }
    mismatch = carrier.startswith("mismatch")
    foreign = carrier in {"dual", "bom-state"}
    if carrier not in {"visible"}:
        encrypted = (
            "opaque-fixture" if carrier == "dual" else "tokedex.plain-reasoning.v1:dGhvdWdodA=="
        )
        if carrier.startswith("bom"):
            encrypted = "tokedex.plain-reasoning.v1:77u/dGhvdWdodA=="
        item["encryptedContent"] = encrypted
        item["providerState"][0]["encryptedContent"] = encrypted
    if carrier == "bom-top":
        item.pop("providerState")
    if mismatch:
        item["content"][0]["text"] = "different thought"
    request: Json = {
        "model": "fixture-replay",
        "input": [{"type": "message", "role": "user", "content": "Continue."}, item],
        "include": ["reasoning.encrypted_content"],
    }
    if carrier in {"mismatch-pair", "mismatch-summary"}:
        second = copy.deepcopy(item)
        second["id"] = "rs_second"
        second["assistantMessageId"] = "assistant-second"
        second["providerState"][0]["itemId"] = "rs_second"
        if carrier == "mismatch-summary":
            second.pop("encryptedContent")
            second.pop("providerState")
            second["content"] = []
            second["summary"] = [{"type": "summary_text", "text": "summary"}]
        request["input"].append(second)
    CanonicalResponseRequest.model_validate(request)
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "native-fixture",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "ready"},
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    def credential(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            authority=authority, credentials=credential, http_client=client
        ) as router:
            decisions: list[FidelityDecision] = []
            if mismatch or (foreign or carrier == "bom-top") and policy == "strict":
                with pytest.raises(FidelityError) as caught:
                    await router.create(
                        request, CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
                    )
                # Strict keeps a foreign item, so the codec refuses its encrypted
                # history as it refuses a top-level carrier's.
                path = "$.input[1].encryptedContent"
                feature = (
                    "reasoning encrypted content mismatch"
                    if mismatch
                    else "encrypted reasoning history"
                )
                issue: Json = {"path": path, "feature": feature, "fidelity": "unsupported"}
                if not mismatch:
                    issue["reason"] = "This route cannot replay encrypted reasoning history."
                assert [
                    value.model_dump(by_alias=True, exclude_unset=True)
                    for value in caught.value.issues
                ] == [issue]
                assert str(caught.value) == f"Canonical mapping is unsupported ({path}: {feature})"
                assert decisions == []
                assert sent == []
            else:
                await router.create(
                    request, CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
                )
                assert len(decisions) == 1
                dropped = foreign or carrier == "bom-top"
                assert decisions[0].fidelity == ("lossy_transform" if dropped else "native")
                if dropped:
                    assert decisions[0].degradations[0].code == (
                        "provider.degradation.openai.foreign_reasoning_state_dropped"
                    )
                    assert decisions[0].degradations[0].path == "$.input"
                    assert sent[0]["messages"] == [{"role": "user", "content": "Continue."}]
                else:
                    assert not decisions[0].degradations
                    assert sent[0]["messages"][1]["reasoning_content"] == "thought"
                assert "opaque-fixture" not in json.dumps(sent)
                assert "tokedex.plain-reasoning" not in json.dumps(sent)


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    "include", [None, ["reasoning.encrypted_content"], ["reasoning.encrypted_content", "unknown"]]
)
async def test_native_responses_signed_state_admission_precedes_fidelity_observation(
    policy: Literal["strict", "best_effort"], include: list[str] | None
) -> None:
    authority = load_runtime()["compiled"]
    group = next(
        group
        for group in authority["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.responses"
        and [wire["continuationDomainId"] for wire in group["operations"]]
        == ["openai.responses.conversation"]
        and len(group["deploymentIds"]) == 1
        # The fixture credential fills no endpoint slot (a region, a resource),
        # so the sole member must be one that needs none.
        and not _deployment(group["deploymentIds"][0]).get("slotResolverRefs")
        and "reasoning.signed-state" not in group["capabilities"]
    )
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json={"id": "fixture", "status": "completed", "output": []})

    decisions: list[FidelityDecision] = []
    request: Json = {
        "model": group["publicModelId"],
        "input": [
            {"type": "message", "role": "user", "content": "Continue."},
            {
                "type": "reasoning",
                "id": "rs_fixture",
                "assistantMessageId": "assistant",
                "content": [{"type": "reasoning_text", "text": "thought"}],
                "summary": [],
                "providerState": [{"type": "anthropic.thinking", "signature": "signature-fixture"}],
            },
        ],
        **({"include": include} if include is not None else {}),
    }
    CanonicalResponseRequest.model_validate(request)

    def credential(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            options = CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
            if policy == "best_effort":
                await router.create(request, options)
                assert [wire["input"] for wire in sent] == [request["input"][:1]]
                assert [
                    loss.code for decision in decisions for loss in decision.degradations or []
                ] == ["provider.degradation.openai.foreign_reasoning_state_dropped"]
                return
            with pytest.raises(GatewayError) as caught:
                await router.create(request, options)
    assert caught.value.kind == "UnsupportedRequest"
    assert not hasattr(caught.value, "code")
    assert not hasattr(caught.value, "path")
    assert str(caught.value) == (
        f"compiled public group: Group {group['groupId']} "
        "does not admit requested behavior reasoning.signed-state"
    )
    assert decisions == []
    assert sent == []


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("identity", ["public", "nested", "both"])
@pytest.mark.parametrize("history", ["visible", "empty", "summary"])
async def test_native_xai_reference_identity_precedes_public_state_kind(
    policy: Literal["strict", "best_effort"], identity: str, history: str
) -> None:
    group = next(
        group
        for group in load_runtime()["compiled"]["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.responses"
        and [wire["providerDialectId"] for wire in group["operations"]] == ["openai.responses"]
        and [wire["continuationDomainId"] for wire in group["operations"]]
        == ["xai.responses.conversation"]
        and len(group["deploymentIds"]) == 1
        and "conversation.history" in group["capabilities"]
    )
    item: Json = {
        "type": "reasoning",
        "id": "rs_fixture" if identity == "nested" else "rs_xai_fixture",
        "assistantMessageId": "assistant",
        "content": [{"type": "reasoning_text", "text": "thought"}] if history == "visible" else [],
        "summary": [{"type": "summary_text", "text": "summary"}] if history == "summary" else [],
    }
    if identity != "public":
        item["providerState"] = [{"type": "openai.reasoning", "itemId": "rs_xai_fixture"}]
    request: Json = {
        "model": group["publicModelId"],
        "input": [{"type": "message", "role": "user", "content": "Continue."}, item],
        "include": ["reasoning.encrypted_content"],
    }
    CanonicalResponseRequest.model_validate(request)
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200, json={"id": "fixture-native", "status": "completed", "output": []}
        )

    def credential(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            await router.create(
                request, CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
            )
    assert len(decisions) == 1
    assert decisions[0].fidelity == "native"
    assert decisions[0].degradations == []
    assert not decisions[0].issues
    expected: list[Json] = [{"type": "message", "role": "user", "content": "Continue."}]
    if history != "empty":
        expected.append({"type": "reasoning", "summary": item["summary"]})
        if history == "visible":
            expected[-1]["content"] = item["content"]
    assert len(sent) == 1
    assert sent[0]["input"] == expected
    assert "rs_xai_fixture" not in json.dumps(sent)
    assert "providerState" not in json.dumps(sent)


@pytest.mark.parametrize("dialect", ["openai.chat-completions", "anthropic.messages"])
async def test_best_effort_leaves_out_reasoning_the_target_cannot_take_back(dialect: str) -> None:
    group = next(
        group
        for group in load_runtime()["compiled"]["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.responses"
        and [wire["providerDialectId"] for wire in group["operations"]] == [dialect]
        and len(group["deploymentIds"]) == 1
        and any(
            rule["degradationId"] == "drop-foreign-reasoning-replay"
            for rule in single_wire_operation(group)["fidelityAdmission"]["degradationDecisions"]
        )
    )
    reasoning: Json = {"type": "reasoning", "id": "rs_fixture", "content": [], "summary": []}
    sealed = {**reasoning, "assistantMessageId": "one", "encryptedContent": "opaque-fixture"}
    summary = {"type": "summary_text", "text": "summary-fixture"}
    summarized = {**reasoning, "assistantMessageId": "two", "summary": [summary]}
    sent: list[str] = []
    decisions: list[FidelityDecision] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request.content.decode())
        return httpx2.Response(400, json={"error": {"message": "stop"}})

    def credential(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            for item in (sealed, summarized):
                request: Json = {
                    "model": group["publicModelId"],
                    "input": [{"type": "message", "role": "user", "content": "Continue."}, item],
                }
                with pytest.raises(ProviderError):
                    await router.create(
                        request,
                        CallOptions(fidelity="best_effort", on_fidelity_decision=decisions.append),
                    )
    assert len(sent) == 2 and "Continue." in sent[0] and "Continue." in sent[1]
    assert "opaque-fixture" not in sent[0] and "summary-fixture" not in sent[1]
    assert [[(loss.path, loss.action) for loss in told.degradations] for told in decisions] == [
        [("$.input", "omit")]
    ] * 2


REFUSED_REPLAYS = [
    "filtered-forward",
    "filtered-reverse",
    "metadata-forward",
    "metadata-reverse",
    "input-string",
    "input-message-array",
    "instruction-array",
    "independent-obfuscation",
    "independent-combined",
    "messages-input-string",
    "messages-instruction-array",
    "background",
]
# Best effort leaves these items out and serves the turn.
LEFT_OUT_REPLAYS = {"filtered-forward", "filtered-reverse", "messages-input-string"}


@pytest.mark.parametrize(
    ("policy", "case"),
    [("strict", case) for case in REFUSED_REPLAYS]
    + [("best_effort", case) for case in REFUSED_REPLAYS if case not in LEFT_OUT_REPLAYS],
)
async def test_compiled_replay_diagnostics_follow_projection_fields_and_analysis_phases(
    policy: Literal["strict", "best_effort"], case: str
) -> None:
    metadata = case.startswith("metadata")
    messages = case.startswith("messages")
    dialect = (
        "openai.responses"
        if metadata
        else "anthropic.messages"
        if messages
        else "openai.chat-completions"
    )
    group = next(
        group
        for group in load_runtime()["compiled"]["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.responses"
        and [wire["providerDialectId"] for wire in group["operations"]] == [dialect]
        and len(group["deploymentIds"]) == 1
        and (
            [wire["continuationDomainId"] for wire in group["operations"]]
            == ["xai.responses.conversation"]
            if metadata
            else dialect != "openai.chat-completions"
            or any(
                rule["degradationId"] == "drop-foreign-reasoning-replay"
                for rule in single_wire_operation(group)["fidelityAdmission"][
                    "degradationDecisions"
                ]
            )
        )
    )
    plain = "tokedex.plain-reasoning.v1:dGhvdWdodA=="
    item: Json = {
        "type": "reasoning",
        "id": "rs_fixture",
        "assistantMessageId": "assistant",
        "content": [{"type": "reasoning_text", "text": "different thought"}],
        "summary": [],
        "encryptedContent": plain,
        "providerState": [
            {"type": "openai.reasoning", "itemId": "rs_fixture", "encryptedContent": plain}
        ],
    }
    path = "$.input[1].encryptedContent"
    issue: Json = {
        "path": path,
        "feature": "reasoning encrypted content mismatch",
        "fidelity": "unsupported",
    }
    if metadata or case.startswith("filtered"):
        item["content"] = []
        item["encryptedContent"] = "opaque-fixture"
        item.pop("providerState")
        if metadata:
            item["id"] = "rs_xai_fixture"
            item["providerState"] = [
                {"type": "xai.reasoning", "encryptedContent": "opaque-fixture"}
            ]
        else:
            issue = {
                "path": path,
                "feature": "encrypted reasoning history",
                "fidelity": "unsupported",
                "reason": "This route cannot replay encrypted reasoning history.",
            }
    elif messages:
        item.pop("encryptedContent")
        item.pop("providerState")
        item["content"] = []
        item["summary"] = [{"type": "summary_text", "text": "summary"}]
        issue = {
            "code": "provider.fidelity.anthropic.reasoning_summary_replay",
            "path": "$.input[1].summary",
            "relatedPaths": ["$.input[1].id"],
            "feature": "OpenAI reasoning-summary replay",
            "fidelity": "unsupported",
            "reason": (
                "Anthropic cannot replay an OpenAI Responses reasoning-summary "
                "item as native history."
            ),
        }
    request: Json = {
        "model": group["publicModelId"],
        "input": [{"type": "message", "role": "user", "content": "Continue."}, item],
        "include": ["reasoning.encrypted_content"],
    }
    if metadata or case.startswith("filtered"):
        foreign: Json = {
            "type": "reasoning",
            "id": "rs_foreign",
            "assistantMessageId": "assistant-foreign",
            "content": [],
            "summary": [],
            "providerState": [{"type": "anthropic.thinking", "signature": "signature-fixture"}],
        }
        request["input"][1:] = [foreign, item] if case.endswith("forward") else [item, foreign]
    if case == "background":
        request["background"] = True
    if case.endswith("input-string"):
        request["instructions"] = "Be concise."
        if messages:
            issue["path"] = "$.input[2].summary"
            issue["relatedPaths"] = ["$.input[2].id"]
    elif case == "input-message-array":
        request["instructions"] = [
            {"type": "message", "role": "developer", "content": "Be concise."}
        ]
    elif case.endswith("instruction-array"):
        request["instructions"] = [request["input"].pop()]
        base = "$.input[0]" if messages else "$.instructions[0]"
        issue["path"] = issue["path"].replace("$.input[1]", base)
        if "relatedPaths" in issue:
            issue["relatedPaths"] = [base + ".id"]
    expected = [issue]
    if case.startswith("independent"):
        request["streamOptions"] = {"includeObfuscation": True}
        expected.append(
            {
                "path": "$.streamOptions.includeObfuscation",
                "feature": "stream obfuscation",
                "fidelity": "unsupported",
            }
        )
        if case.endswith("combined"):
            request["streamOptions"]["includeUsage"] = False
            expected.append(
                {
                    "path": "$.streamOptions.includeUsage",
                    "feature": "usage stream option on non-stream request",
                    "fidelity": "unsupported",
                }
            )
    CanonicalResponseRequest.model_validate(request)
    sent: list[httpx2.Request] = []
    decisions: list[FidelityDecision] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        raise AssertionError("diagnostic refusal must precede dispatch")

    def credential(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            # Strict keeps the foreign item a filtered case puts first or last, so
            # the Group refuses the capability it lacks before the codec runs.
            kept = case.startswith("filtered")
            with pytest.raises(
                GatewayError if metadata or case == "background" or kept else FidelityError
            ) as caught:
                await router.create(
                    request, CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
                )
    if case == "background":
        assert isinstance(caught.value, GatewayError)
        assert caught.value.kind == "BadRequest"
        assert caught.value.code == "BadRequest"
        assert str(caught.value) == "background execution is not implemented by this release"
    elif kept:
        assert isinstance(caught.value, GatewayError)
        assert caught.value.kind == "UnsupportedRequest"
        assert str(caught.value).endswith(
            "does not admit requested behavior reasoning.signed-state"
        )
    elif metadata:
        assert isinstance(caught.value, GatewayError)
        assert caught.value.kind == "UnsupportedRequest"
        assert (
            str(caught.value)
            == "compiled public group: Group request has incoherent provider continuation metadata"
        )
    else:
        assert isinstance(caught.value, FidelityError)
        assert [
            issue.model_dump(by_alias=True, exclude_unset=True) for issue in caught.value.issues
        ] == expected
        assert (
            str(caught.value)
            == "Canonical mapping is unsupported ("
            + ", ".join(f"{issue['path']}: {issue['feature']}" for issue in expected)
            + ")"
        )
    assert decisions == []
    assert sent == []


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("instructions", [None, "Be concise.", "array"])
@pytest.mark.parametrize("reverse", [False, True])
async def test_native_responses_accumulates_independent_reference_issues(
    policy: Literal["strict", "best_effort"], instructions: str | None, reverse: bool
) -> None:
    group = next(
        group
        for group in load_runtime()["compiled"]["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.responses"
        and [wire["continuationDomainId"] for wire in group["operations"]]
        == ["openai.responses.conversation"]
        and len(group["deploymentIds"]) == 1
        # The fixture credential fills no endpoint slot (a region, a resource),
        # so the sole member must be one that needs none.
        and not _deployment(group["deploymentIds"][0]).get("slotResolverRefs")
    )
    references = [
        {
            "type": "reasoning",
            "assistantMessageId": f"assistant-{name}",
            "content": [{"type": "reasoning_text", "text": "thought"}],
            "summary": [],
            "providerState": [{"type": "openai.reasoning", "itemId": f"rs_xai_{name}"}],
        }
        for name in ("one", "two")
    ]
    request: Json = {
        "model": group["publicModelId"],
        "input": [
            {"type": "message", "role": "user", "content": "Continue."},
            *(reversed(references) if reverse else references),
        ],
        "include": ["reasoning.encrypted_content"],
    }
    if instructions == "array":
        # The items open the input that is sent, and each issue keeps the path the caller wrote.
        request["instructions"] = [
            {"type": "message", "role": "developer", "content": "Be concise."}
        ]
    elif instructions is not None:
        request["instructions"] = instructions
    expected: list[Json] = [
        {
            "code": "provider.fidelity.openai.foreign_reasoning_state",
            "path": f"$.input[{index}]",
            "feature": "xAI reasoning reference",
            "fidelity": "unsupported",
            "reason": (
                "The item refers to reasoning xAI returned; OpenAI Responses is never sent its id."
            ),
        }
        for index in (1, 2)
    ]
    CanonicalResponseRequest.model_validate(request)
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json={"id": "fixture", "status": "completed", "output": []})

    def credential(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            options = CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
            if policy == "best_effort":
                await router.create(request, options)
                assert "rs_xai_" not in json.dumps(sent)
                assert [
                    loss.code for decision in decisions for loss in decision.degradations or []
                ] == ["provider.degradation.openai.foreign_reasoning_state_dropped"]
                return
            with pytest.raises(FidelityError) as caught:
                await router.create(request, options)
    assert caught.value.phase == "request"
    assert [
        issue.model_dump(by_alias=True, exclude_unset=True) for issue in caught.value.issues
    ] == expected
    assert (
        str(caught.value)
        == "Canonical mapping is unsupported ("
        + ", ".join(f"{issue['path']}: {issue['feature']}" for issue in expected)
        + ")"
    )
    assert decisions == []
    assert sent == []
