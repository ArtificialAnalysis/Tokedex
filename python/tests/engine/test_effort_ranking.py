"""Measured reasoning slots drive public routing without inventing provider facts."""

from __future__ import annotations

# These focused strategy checks also inspect private planning before native dispatch.
# pyright: reportPrivateUsage=false
import copy
import json
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, grant_degradation, omit_installed_router_rows

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core._ir_preservation import issue_native_request_preservation_marker
from tokedex.core.ir import (
    CanonicalResponseRequest,
    FidelityDecision,
    FidelityError,
    FidelityIssue,
    FidelityPolicy,
)
from tokedex.engine import CompiledEngine, GatewayError
from tokedex.engine.runtime import CallOptions
from tokedex.engine.strategy import Basis, Placement, accepted_efforts, placement, select
from tokedex.sdk import Router

Json = dict[str, Any]


SHARED_EFFORT_CASES: list[Json] = json.loads(
    (Path(__file__).parents[3] / "conformance/sdk-runtime/effort-ranking.v1.json").read_text()
)["cases"]


@pytest.mark.parametrize("case", SHARED_EFFORT_CASES, ids=lambda case: case["id"])
def test_shared_effort_slot_contract(case: Json) -> None:
    # A case without a pipeline ranks by Intelligence Index alone. A case with one reads
    # exactly the facts it names, each measured at the same variant.
    pipeline: list[Json] = case.get("pipeline", [{"sort": [{"intelligence": "desc"}]}])
    tasks = [
        key for key in ("cost-per-task", "time-per-task") if f'"{key}"' in json.dumps(pipeline)
    ]
    expected_key = "timePerTask" if "time-per-task" in tasks else "costPerTask"

    def fact(slot: Placement, key: str) -> float | None:
        return slot.value if key == "intelligence" else dict(slot.tasks).get(key)

    def first(slots: Sequence[Placement]) -> int | None:
        ranked = select(pipeline, range(len(slots)), lambda index, key: fact(slots[index], key))
        return ranked[0] if ranked else None

    selected = placement(
        case["member"],
        case["variants"],
        case["reviewed"],
        set(case["acceptedEfforts"]),
        Basis(case["basis"]["kind"], case["basis"].get("effort")),
        tasks,
        first if tasks else None,
    )
    ranked = bool(select(pipeline, [selected], fact))
    # Excluded members never emit selected-effort disclosures.
    assert {
        **(
            {"score": selected.value if ranked else None}
            if "pipeline" not in case
            else {
                expected_key: dict(selected.tasks).get(
                    "time-per-task" if expected_key == "timePerTask" else "cost-per-task"
                )
                if ranked
                else None
            }
        ),
        "send": selected.send if ranked else None,
        "note": selected.note if ranked else False,
    } == case["expected"]


def variant(
    effort: str | None, score: float, *, reasoning: bool = True, estimated: bool = False
) -> Json:
    return {
        "variantId": f"fixture-{effort}-{reasoning}",
        "reasoning": reasoning,
        "effort": effort,
        "intelligenceIndex": {"value": score, "estimated": estimated},
    }


def test_slot_selection_preserves_domains_estimates_ambiguity_and_ties() -> None:
    member: Json = {"modelId": "invented"}
    variants = [variant("low", 10), variant("high", 70), variant("xhigh", 70), variant("max", 60)]
    accepted = {"low", "high", "xhigh", "max"}
    assert placement(member, variants, True, accepted, Basis()) == Placement(70, "high")
    assert placement(member, variants, True, {"max"}, Basis()) == Placement(60, "max")
    assert placement(member, variants, True, accepted, Basis("effort", "low")) == Placement(10)
    for basis in (Basis("disabled"), Basis("default"), Basis("effort", "minimal")):
        assert placement(member, variants, True, accepted, basis).value is None
    assert placement(member, variants, False, accepted, Basis()).value is None
    pinned = {**member, "rankingVariantId": variants[0]["variantId"]}
    assert placement(pinned, variants, False, accepted, Basis("disabled")) == Placement(10)
    variants[1]["intelligenceIndex"]["estimated"] = True
    assert placement(member, variants, True, {"high", "max"}, Basis()) == Placement(60, "max")
    variants.append(copy.deepcopy(variants[-1]))
    assert placement(member, variants, True, {"high", "max"}, Basis()).value is None


def test_default_and_disabled_slots_do_not_borrow_a_labelled_score() -> None:
    member: Json = {"modelId": "invented"}
    off, default = variant(None, 90, reasoning=False), variant(None, 80)
    assert placement(member, [off], True, set(), Basis("effort", "low")) == Placement(90)
    assert placement(member, [off, off], True, set(), Basis()).value is None
    assert placement(member, [default, off], True, set(), Basis()) == Placement(80, note=True)
    assert placement(member, [default, off], True, set(), Basis("disabled")) == Placement(90)
    assert placement(member, [default], True, {"low"}, Basis("effort", "low")).value is None


def test_preserved_native_default_uses_its_measured_slot_without_setting_effort() -> None:
    member: Json = {"modelId": "invented"}
    variants = [variant("low", 90), variant("high", 40)]
    assert placement(member, variants, True, {"low", "high"}, Basis()) == Placement(90, "low")
    assert placement(member, variants, True, {"low"}, Basis("default", "high")) == Placement(
        40, note=True
    )
    assert placement(member, variants, True, {"high"}, Basis("default", "max")).value is None


def test_ranking_uses_the_efforts_of_selected_members_within_the_group_ceiling() -> None:
    def operation(*domains: str) -> Json:
        return {
            "operationId": "fixture",
            "providerDialectId": "fixture",
            "effectiveBehaviorBindings": [
                {
                    "parameterBindings": [
                        {"parameterId": "reasoning.effort", "parameterDomainId": domain}
                        for domain in domains
                    ],
                }
            ],
        }

    domains: Json = {
        key: {"domain": {"kind": "enum", "values": values}}
        for key, values in (
            ("ceiling", ["low", "high", "max"]),
            ("first", ["low", "high"]),
            ("second", ["low", "max"]),
        )
    }
    group: Json = {
        "groupId": "fixture",
        "operations": [operation("ceiling")],
        "deploymentIds": ["first", "second"],
    }
    deployments: Json = {
        key: {"deploymentId": key, "operations": [operation(key)]} for key in ("first", "second")
    }
    assert accepted_efforts(group, deployments, domains) == {"low", "high", "max"}
    assert accepted_efforts(group, deployments, domains, ["first"]) == {"low", "high"}
    assert accepted_efforts(group, deployments, domains, ["second"]) == {"low", "max"}
    deployments["second"]["operations"] = [operation()]
    assert accepted_efforts(group, deployments, domains, ["second"]) == set()
    domains["first"]["domain"]["values"].append("none")
    assert accepted_efforts(group, deployments, domains) == {"low", "high"}
    domains["ceiling"]["domain"]["values"].append("none")
    assert accepted_efforts(group, deployments, domains) == {"none", "low", "high"}


@pytest.fixture
def ranked_runtime(monkeypatch: pytest.MonkeyPatch) -> Json:
    runtime = load_runtime()
    compiled = runtime["compiled"]
    domains = {d["parameterDomainId"]: d["domain"] for d in compiled["parameterDomainDefinitions"]}
    source_group = next(
        group
        for group in compiled["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.responses"
        and len(group["operations"]) == 1
        and any(
            binding["parameterId"] == "reasoning.effort"
            and {"low", "high"} <= set(domains[binding["parameterDomainId"]].get("values", []))
            for behavior in single_wire_operation(group)["effectiveBehaviorBindings"]
            for binding in behavior["parameterBindings"]
        )
        and any(
            d["providerId"] == "openai" and d["deploymentId"] in group["deploymentIds"]
            for d in compiled["deployments"]
        )
    )
    source = next(
        d for d in compiled["deployments"] if d["deploymentId"] in source_group["deploymentIds"]
    )
    groups: list[Json] = []
    deployments: list[Json] = []
    for name in ("alpha", "beta"):
        deployment = copy.deepcopy(source)
        deployment.update(
            deploymentId=f"fixture-{name}", upstreamModelId=f"fixture-{name}", modelId=name
        )
        group = copy.deepcopy(source_group)
        group.update(
            groupId=f"group-{name}",
            publicModelId=name,
            canonicalModelId=name,
            deploymentIds=[deployment["deploymentId"]],
        )
        single_wire_operation(group)["fidelityAdmission"]["defaultMode"] = "strict"
        deployments.append(deployment)
        groups.append(group)
    compiled["deployments"] = deployments
    compiled["deploymentGroups"] = groups
    compiled["modelGroups"] = [
        {
            "modelGroupId": "ranked",
            "publicModelId": "ranked",
            "enabled": True,
            "discovery": {"listed": True},
            "strategySource": "reviewed",
            "clientDialects": [
                {
                    "clientDialectId": "openai.responses",
                    "candidates": [{"groupId": g["groupId"]} for g in groups],
                }
            ],
            "models": [{"modelId": "alpha"}, {"modelId": "beta"}],
            "modelGroupStrategy": {
                "facts": {"intelligence": {"metric": "fixture-metric"}},
                "strategy": {"pipeline": [{"sort": [{"intelligence": "desc"}]}]},
            },
            "maxRequestNativeAttempts": 2,
            "fallbackEligibleFailureClasses": ["provider-unavailable"],
        }
    ]
    runtime["modelMetadata"]["models"] = [
        {"modelId": "alpha", "variants": [variant("low", 20), variant("high", 80)]},
        {"modelId": "beta", "variants": [variant("low", 60), variant("high", 50)]},
    ]
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return runtime


def test_discovery_keeps_supported_batch_operations_without_credentials(
    ranked_runtime: Json,
) -> None:
    compiled = ranked_runtime["compiled"]
    model_group = compiled["modelGroups"][0]
    model_group["modelGroupStrategy"]["strategy"]["pipeline"] = []
    for deployment in compiled["deployments"]:
        deployment["nativeBatch"] = {"status": "supported"}
        deployment.pop("wireModelId", None)
    unready = compiled["deployments"][1]
    unready["credentialResolverRef"]["reference"] = "MISSING_FIXTURE_KEY"
    operation_id = single_wire_operation(compiled["deploymentGroups"][1])["operationId"]
    operation = next(op for op in unready["operations"] if op["operationId"] == operation_id)
    operation["nativeOperationId"] = "openai.chat-completions.create"
    unready["nativeBatchTransport"]["operations"] = [
        {
            "nativeOperationId": operation["nativeOperationId"],
            "fileRequestPath": "/v1/chat/completions",
        }
    ]

    with Router(credentials={"OPENAI_API_KEY": "fixture"}) as router:
        row = next(row for row in router.models.list() if row.id == "ranked")
    capabilities = {item.operation: item for item in row.native_batch}
    assert capabilities["responses"].available
    assert not capabilities["chat.completions"].available
    assert capabilities["chat.completions"].unavailable_reason == "credentials-unavailable"


def upstream(request: httpx2.Request) -> httpx2.Response:
    body = json.loads(request.content)
    response: Json = {
        "id": "response-fixture",
        "model": body["model"],
        "status": "completed",
        "output": [],
    }
    if not body.get("stream"):
        return httpx2.Response(200, json=response)
    packets: list[Json] = [
        {"type": "response.created", "response": {**response, "status": "in_progress"}},
        {"type": "response.completed", "response": response},
    ]
    return httpx2.Response(
        200,
        headers={"content-type": "text/event-stream"},
        text="".join("data: " + json.dumps(p) + "\n\n" for p in packets),
    )


@pytest.mark.parametrize(
    "effort,model,sent_effort,noted",
    [
        (None, "fixture-alpha", "high", True),
        ("low", "fixture-beta", "low", False),
        ("high", "fixture-alpha", "high", False),
    ],
)
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("per_dialect", [False, True])
async def test_async_router_selects_and_sends_the_score_slot(
    ranked_runtime: Json,
    effort: str | None,
    model: str,
    sent_effort: str,
    noted: bool,
    stream: bool,
    per_dialect: bool,
) -> None:
    if per_dialect:
        ranked_runtime["compiled"]["modelGroups"][0]["candidateCoverage"] = "per-dialect"
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []

    def capture(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return upstream(request)

    request: Json = {"model": "ranked", "input": "hello"}
    if effort is not None:
        request["reasoning"] = {"effort": effort}
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(capture)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            assert "ranked" in router.models()
            if stream:
                events = [
                    e
                    async for e in router.stream(
                        request, CallOptions(on_fidelity_decision=decisions.append)
                    )
                ]
                assert events[-1].type == "response.completed"
            else:
                await router.create(request, CallOptions(on_fidelity_decision=decisions.append))
    assert [(b["model"], b["reasoning"]["effort"]) for b in sent] == [(model, sent_effort)]
    assert (
        bool([i for i in decisions[0].issues or [] if i.code == "router.reasoning_effort.selected"])
        is noted
    )
    assert decisions[0].fidelity == "native"


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_ranked_effort_uses_only_the_selected_members_approvals(
    ranked_runtime: Json, policy: FidelityPolicy
) -> None:
    compiled = ranked_runtime["compiled"]
    group = compiled["deploymentGroups"][0]
    sibling = copy.deepcopy(compiled["deployments"][0])
    sibling["deploymentId"] = "fixture-sibling"
    sibling["credentialResolverRef"]["reference"] = "MISSING_FIXTURE_KEY"
    compiled["deployments"].append(sibling)
    # Another host pins effort to none for forced tool choice. The ready host
    # has no such rule and must send the router's measured effort exactly.
    group["deploymentIds"] = [sibling["deploymentId"]]
    grant_degradation(
        compiled,
        group,
        {
            "degradationId": "pin-reasoning-effort-none-with-forced-tool-choice",
            "action": "approximate",
            "when": {"canonicalPath": "$.reasoning.effort"},
            "resultContract": {"reportCode": "provider.degradation.fixture.forced-choice"},
        },
    )
    group["deploymentIds"].insert(0, "fixture-alpha")
    sent: list[Json] = []

    def capture(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return upstream(request)

    with httpx2.Client(transport=httpx2.MockTransport(capture)) as client:
        with Router(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as router:
            router.responses.create(model="ranked", input="prompt", fidelity=policy)
    assert [(r["model"], r["reasoning"]["effort"]) for r in sent] == [("fixture-alpha", "high")]


def test_sync_router_uses_the_same_effort_aware_ranking(ranked_runtime: Json) -> None:
    sent: list[Json] = []

    def capture(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return upstream(request)

    with httpx2.Client(transport=httpx2.MockTransport(capture)) as client:
        with Router(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as router:
            router.responses.create(model="ranked", input="hello", reasoning={"effort": "low"})
    assert sent[0]["model"] == "fixture-beta"


@pytest.mark.parametrize("other_ready", [False, True])
def test_omitted_effort_uses_none_only_when_it_is_the_only_ready_score(
    ranked_runtime: Json, other_ready: bool
) -> None:
    alpha, _ = ranked_runtime["modelMetadata"]["models"]
    alpha["variants"] = [variant("high", 10, estimated=True), variant(None, 90, reasoning=False)]
    if not other_ready:
        ranked_runtime["compiled"]["deployments"][1]["credentialResolverRef"]["reference"] = (
            "MISSING_FIXTURE_KEY"
        )
    sent: list[Json] = []

    def capture(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return upstream(request)

    with httpx2.Client(transport=httpx2.MockTransport(capture)) as client:
        with Router(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as router:
            router.responses.create(model="ranked", input="hello")
    assert [(r["model"], r["reasoning"]["effort"]) for r in sent] == [
        ("fixture-beta", "low") if other_ready else ("fixture-alpha", "none")
    ]


def test_continuation_keeps_the_pinned_deployments_only_verified_effort(
    ranked_runtime: Json,
) -> None:
    alpha, _ = ranked_runtime["modelMetadata"]["models"]
    alpha["variants"] = [variant("high", 10, estimated=True), variant(None, 90, reasoning=False)]
    engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"})
    groups, model_group = engine._plan("ranked", ("openai.responses",))
    ranked = engine._rank(
        groups, model_group, request={"model": "ranked", "input": "again"}, pinned="fixture-alpha"
    )
    pinned = next(group for group in ranked if "fixture-alpha" in group["deploymentIds"])
    assert pinned.get("_rankedEffort") == "none"


async def test_unmeasured_effort_refuses_before_dispatch_and_lists_offered_slots(
    ranked_runtime: Json,
) -> None:
    def unexpected(_: httpx2.Request) -> httpx2.Response:
        raise AssertionError("unmeasured effort must not dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            with pytest.raises(GatewayError, match="offered efforts: low, high") as error:
                await router.create(
                    {"model": "ranked", "input": "hello", "reasoning": {"effort": "minimal"}},
                    CallOptions(),
                )
    assert error.value.code == "reasoning-effort-value-unadmitted"


async def test_generation_with_no_qualifying_effort_slot_is_not_found(ranked_runtime: Json) -> None:
    for model in ranked_runtime["modelMetadata"]["models"]:
        model["variants"] = [variant("low", 10, estimated=True)]
    async with ManagedEngine(credentials={}) as engine:
        with pytest.raises(GatewayError, match="no qualifying member") as error:
            await engine.create({"model": "ranked", "input": "hello"})
    assert error.value.kind == "NotFound"


def test_ranked_slots_control_discovery_and_preserve_continuation_members(
    ranked_runtime: Json,
) -> None:
    model_group = ranked_runtime["compiled"]["modelGroups"][0]
    model_group["modelGroupStrategy"]["strategy"]["pipeline"].insert(
        0, {"filter": {"intelligence": {"<": 70}}}
    )
    engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"})
    groups, model_group = engine._plan("ranked", ("openai.responses",))
    assert {g["groupId"] for g in engine._rank(groups, model_group)} == {
        "group-alpha",
        "group-beta",
    }
    assert "ranked" in engine.models()
    request: Json = {"model": "ranked", "input": "hello", "reasoning": {"effort": "high"}}
    assert [g["groupId"] for g in engine._rank(groups, model_group, request=request)] == [
        "group-beta"
    ]
    assert {
        g["groupId"]
        for g in engine._rank(groups, model_group, request=request, pinned="fixture-beta")
    } == {"group-alpha", "group-beta"}


@pytest.mark.parametrize("effort_only", [False, True])
def test_reviewed_drop_reranks_only_after_the_stated_slot_cannot_serve(
    ranked_runtime: Json, monkeypatch: pytest.MonkeyPatch, effort_only: bool
) -> None:
    ranked_runtime["compiled"]["modelGroups"][0]["models"][0]["rankingVariantId"] = (
        "fixture-low-True"
    )
    engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"})
    groups, model_group = engine._plan("ranked", ("openai.responses",))

    inspected: list[str] = []

    def prepare(group: Json, request: Json) -> Json:
        inspected.append(group["canonicalModelId"])
        if group["canonicalModelId"] == "alpha":
            raise FidelityError(
                [
                    FidelityIssue(
                        path="$.reasoning.effort" if effort_only else "$.tools",
                        feature="reasoning control is outside the selected deployment domain"
                        if effort_only
                        else "unadmitted tool family",
                    )
                ],
                "request",
            )
        prepared = copy.deepcopy(request)
        prepared["reasoning"].pop("effort")
        return prepared

    monkeypatch.setattr(engine, "_prepare_group_ranking_request", prepare)
    ranked = engine._rank(
        groups,
        model_group,
        request={"input": "hello", "reasoning": {"effort": "minimal"}, "fidelity": "best_effort"},
    )
    assert any(g["canonicalModelId"] == "beta" for g in ranked) is effort_only
    assert any(g.get("_rankedEffort") for g in ranked) is effort_only
    assert inspected == (["alpha", "beta"] if effort_only else ["alpha"])


async def test_per_dialect_ranking_respects_default_eligibility_when_dropping_effort(
    ranked_runtime: Json,
) -> None:
    compiled = ranked_runtime["compiled"]
    compiled["modelGroups"][0]["candidateCoverage"] = "per-dialect"
    # Neither member can disable thinking. Only beta allows ordinary effort drops by default.
    for definition in compiled["parameterDomainDefinitions"]:
        if definition["parameterId"] == "reasoning.effort":
            definition["domain"]["values"] = ["low", "high"]
    for group, deployment in zip(
        compiled["deploymentGroups"], compiled["deployments"], strict=True
    ):
        grant_degradation(
            compiled,
            group,
            {
                "degradationId": "fixture-drop-effort",
                "action": "omit",
                "defaultEligible": group["canonicalModelId"] == "beta",
                "when": {"canonicalPath": "$.reasoning.effort"},
                "resultContract": {"reportCode": "provider.degradation.fixture.effort-dropped"},
            },
        )
        single_wire_operation(group)["fidelityAdmission"]["defaultMode"] = "best_effort"
        for operation in deployment["operations"]:
            operation["fidelityAdmission"]["defaultMode"] = "best_effort"

    sent: list[Json] = []

    def capture(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return upstream(request)

    request: Json = {"model": "ranked", "input": "hello", "reasoning": {"effort": "none"}}
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(capture)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            for options in (
                CallOptions(fidelity="strict"),
                CallOptions(),
                CallOptions(fidelity="best_effort"),
            ):
                with pytest.raises(GatewayError) as error:
                    await router.create(request, options)
                assert error.value.code == "reasoning-effort-value-unadmitted"
                assert not sent


async def test_manual_budget_approved_for_omission_ranks_at_the_served_effort(
    ranked_runtime: Json,
) -> None:
    for group in ranked_runtime["compiled"]["deploymentGroups"]:
        grant_degradation(
            ranked_runtime["compiled"],
            group,
            {
                "degradationId": "fixture-drop-budget",
                "action": "omit",
                "when": {"canonicalPath": "$.reasoning.budgetTokens"},
                "resultContract": {"reportCode": "provider.degradation.fixture.budget-dropped"},
            },
        )
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []

    def capture(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return upstream(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(capture)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            await router.create(
                {
                    "model": "ranked",
                    "input": "hello",
                    "reasoning": {"mode": "manual", "budgetTokens": 1024},
                },
                CallOptions(fidelity="best_effort", on_fidelity_decision=decisions.append),
            )
    assert sent[0]["reasoning"] == {"effort": "high"}
    assert any(
        d.code == "provider.degradation.fixture.budget-dropped" for d in decisions[0].degradations
    )
    assert any(i.code == "router.reasoning_effort.selected" for i in decisions[0].issues or [])


async def test_selected_effort_cannot_be_approximated_by_member_admission(
    ranked_runtime: Json,
) -> None:
    for group in ranked_runtime["compiled"]["deploymentGroups"]:
        grant_degradation(
            ranked_runtime["compiled"],
            group,
            {
                "degradationId": "fixture-approximate-effort",
                "action": "approximate",
                "when": {"canonicalPath": "$.reasoning.effort"},
                "resultContract": {
                    "reportCode": "provider.degradation.fixture.effort-approximated"
                },
            },
        )

    def unexpected(_: httpx2.Request) -> httpx2.Response:
        raise AssertionError("ranked effort must not be approximated")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            with pytest.raises(FidelityError, match="must be served exactly"):
                await router.create(
                    {"model": "ranked", "input": "hello"}, CallOptions(fidelity="best_effort")
                )


async def test_ranked_effort_never_modifies_a_preserved_native_request(
    ranked_runtime: Json,
) -> None:
    group = ranked_runtime["compiled"]["deploymentGroups"][0]
    request = CanonicalResponseRequest(model="ranked", input="hello")
    issue_native_request_preservation_marker(
        request,
        {
            "association": {
                "clientDialectId": group["clientDialectId"],
                "requestContractId": group["projectionContract"]["requestContractId"],
            },
            "publicModel": "ranked",
        },
    )

    def unexpected(_: httpx2.Request) -> httpx2.Response:
        raise AssertionError("ranked effort must not mutate native preservation")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            with pytest.raises(FidelityError, match="preserve"):
                await router.create(request, CallOptions())


@pytest.mark.parametrize("stream", [False, True])
async def test_continued_turn_keeps_the_member_and_uses_the_new_explicit_effort(
    ranked_runtime: Json,
    stream: bool,
) -> None:
    sent: list[Json] = []

    def capture(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return upstream(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(capture)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            if stream:
                events = [
                    event
                    async for event in router.stream(
                        {"model": "ranked", "input": "first"}, CallOptions()
                    )
                ]
                first = events[-1].response
                assert first is not None
            else:
                first = await router.create({"model": "ranked", "input": "first"}, CallOptions())
            await router.create(
                {
                    "model": "ranked",
                    "input": "next",
                    "previousResponseId": first.id,
                    "reasoning": {"effort": "low"},
                },
                CallOptions(),
            )
    assert [(body["model"], body["reasoning"]["effort"]) for body in sent] == [
        ("fixture-alpha", "high"),
        ("fixture-alpha", "low"),
    ]


def test_threshold_then_cost_serves_each_member_at_its_cheapest_qualifying_effort(
    ranked_runtime: Json,
) -> None:
    model_group = ranked_runtime["compiled"]["modelGroups"][0]
    model_group["modelGroupStrategy"] = {
        "facts": {
            "intelligence": {"metric": "fixture-metric"},
            "cost-per-task": {"metric": "fixture-metric"},
        },
        "strategy": {
            "pipeline": [
                {"filter": {"intelligence": {">=": 55}}},
                {"sort": [{"cost-per-task": "asc"}]},
            ]
        },
    }
    metadata = ranked_runtime["modelMetadata"]
    metadata["qualityMetric"] = "fixture-metric"
    for model, costs in zip(metadata["models"], (("1", "3"), ("2", "0.5")), strict=True):
        for selected, cost in zip(model["variants"], costs, strict=True):
            selected["costPerTask"] = {"usd": cost}
    engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"})
    groups, model_group = engine._plan("ranked", ("openai.responses",))

    def ranked(request: Json) -> list[tuple[str, str | None]]:
        return [
            (g["canonicalModelId"], g["_rankedEffort"])
            for g in engine._rank(groups, model_group, request={"input": "hello", **request})
        ]

    # Alpha's cheap low effort misses the threshold; beta's cheaper high effort does too.
    assert ranked({}) == [("beta", "low"), ("alpha", "high")]
    assert ranked({"reasoning": {"effort": "high"}}) == [("alpha", None)]
    assert ranked({"reasoning": {"effort": "low"}}) == [("beta", None)]
    assert model_group is not None
    model_group["modelGroupStrategy"]["strategy"]["pipeline"][0]["filter"]["intelligence"] = {
        ">=": 90
    }
    with pytest.raises(GatewayError, match="no qualifying member"):
        ranked({})


def test_cost_ceiling_then_time_ranks_unpinned_members_without_an_intelligence_fact(
    ranked_runtime: Json,
) -> None:
    model_group = ranked_runtime["compiled"]["modelGroups"][0]
    model_group["modelGroupStrategy"] = {
        "facts": {
            "cost-per-task": {"metric": "fixture-metric"},
            "time-per-task": {"metric": "fixture-metric"},
        },
        "strategy": {
            "pipeline": [
                {"filter": {"cost-per-task": {"<=": 2}}},
                {"sort": [{"time-per-task": "asc"}]},
            ]
        },
    }
    metadata = ranked_runtime["modelMetadata"]
    metadata["qualityMetric"] = "fixture-metric"
    # (low, high) as (USD, seconds). Alpha's faster high costs too much; beta's low has no time.
    measured = (((1, 40), (3, 10)), ((0.5, None), (2, 30)))
    for model, slots in zip(metadata["models"], measured, strict=True):
        for selected, (usd, seconds) in zip(model["variants"], slots, strict=True):
            selected["costPerTask"] = {"usd": str(usd)}
            selected["timePerTask"] = None if seconds is None else {"seconds": seconds}
    engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"})
    groups, model_group = engine._plan("ranked", ("openai.responses",))

    def ranked(request: Json) -> list[tuple[str, str | None]]:
        return [
            (g["canonicalModelId"], g["_rankedEffort"])
            for g in engine._rank(groups, model_group, request={"input": "hello", **request})
        ]

    assert ranked({}) == [("beta", "high"), ("alpha", "low")]
    assert ranked({"reasoning": {"effort": "high"}}) == [("beta", None)]
    assert ranked({"reasoning": {"effort": "low"}}) == [("alpha", None)]


async def test_continued_turn_is_refused_where_its_member_fails_the_strategy_filter(
    ranked_runtime: Json,
) -> None:
    model_group = ranked_runtime["compiled"]["modelGroups"][0]
    model_group["modelGroupStrategy"]["strategy"]["pipeline"].insert(
        0, {"filter": {"intelligence": {">=": 55}}}
    )
    sent: list[Json] = []

    def capture(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return upstream(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(capture)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            high: Json = {"model": "ranked", "reasoning": {"effort": "high"}}
            first = await router.create({**high, "input": "first"}, CallOptions())
            # Alpha meets the threshold at high but not at low.
            with pytest.raises(GatewayError, match="continued member alpha fails") as error:
                await router.create(
                    {
                        "model": "ranked",
                        "input": "next",
                        "previousResponseId": first.id,
                        "reasoning": {"effort": "low"},
                    },
                    CallOptions(),
                )
            await router.create(
                {**high, "input": "next", "previousResponseId": first.id}, CallOptions()
            )
    assert error.value.code == "reasoning-effort-value-unadmitted"
    assert [(body["model"], body["reasoning"]["effort"]) for body in sent] == [
        ("fixture-alpha", "high"),
        ("fixture-alpha", "high"),
    ]


def test_non_intelligence_strategy_does_not_inject_effort(ranked_runtime: Json) -> None:
    strategy = ranked_runtime["compiled"]["modelGroups"][0]["modelGroupStrategy"]
    strategy["facts"] = {}
    strategy["strategy"]["pipeline"] = []
    engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture"})
    groups, model_group = engine._plan("ranked", ("openai.responses",))
    ranked = engine._rank(groups, model_group, request={"input": "hello"})
    assert all(group.get("_rankedEffort") is None for group in ranked)


async def test_unlabelled_score_leaves_effort_unset_and_discloses_it(ranked_runtime: Json) -> None:
    ranked_runtime["modelMetadata"]["models"][0]["variants"] = [
        variant(None, 80),
        variant(None, 90, reasoning=False),
    ]
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []

    def capture(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return upstream(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(capture)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            await router.create(
                {"model": "ranked", "input": "hello"},
                CallOptions(on_fidelity_decision=decisions.append),
            )
    assert sent[0]["model"] == "fixture-alpha" and "reasoning" not in sent[0]
    assert any(i.code == "router.reasoning_effort.not_set" for i in decisions[0].issues or [])


@pytest.mark.parametrize("changed", ["cachedInput", "input", "output"])
def test_operator_token_blend_compares_only_consumed_prices_across_dialects(
    ranked_runtime: Json, changed: str
) -> None:
    source = ranked_runtime["compiled"]
    group, other = source["deploymentGroups"]
    member, alternate = source["deployments"]
    model_group = source["modelGroups"][0]
    model_group["strategySource"] = "operator"
    model_group["models"] = [
        {
            "modelId": member["modelId"],
            "deploymentGroups": [
                {"groupId": group["groupId"]},
                {"groupId": other["groupId"]},
            ],
        }
    ]
    model_group["clientDialects"][0]["candidates"] = [{"groupId": group["groupId"]}]
    other.update(canonicalModelId=group["canonicalModelId"], clientDialectId="anthropic.messages")
    alternate.update(modelId=member["modelId"], endpointId="fixture-alternate-endpoint")
    model_group["modelGroupStrategy"] = {
        "facts": {
            "price": {"source": "token-blend", "priceBlend": {"inputWeight": 3, "outputWeight": 1}}
        },
        "strategy": {"pipeline": [{"filter": {"price": {"<=": 1.5}}}]},
    }
    prices = {"input": "1", "output": "3", "cachedInput": "0"}
    ranked_runtime["modelMetadata"]["endpoints"] = [
        {"endpointId": member["endpointId"], "prices": prices},
        {"endpointId": alternate["endpointId"], "prices": {**prices, changed: "2"}},
    ]
    with Router(credentials={"OPENAI_API_KEY": "fixture"}) as router:
        assert ("ranked" in {row.id for row in router.models.list()}) == (changed == "cachedInput")


@pytest.mark.parametrize(
    "fact,metric,unit",
    [("cost-per-task", "costPerTask", "usd"), ("time-per-task", "timePerTask", "seconds")],
)
async def test_operator_task_metrics_require_published_pinned_values_and_keep_authored_ties(
    ranked_runtime: Json, fact: str, metric: str, unit: str
) -> None:
    source = ranked_runtime["compiled"]
    model_group = source["modelGroups"][0]
    model_group["strategySource"] = "operator"
    model_group["modelGroupStrategy"] = {
        "facts": {fact: {"metric": "fixture-tasks"}},
        "strategy": {
            "pipeline": [
                {"filter": {"and": [{fact: {"<=": 2}}, {fact: {">": 1}}]}},
                {"sort": [{fact: "desc"}]},
            ]
        },
    }
    metadata = ranked_runtime["modelMetadata"]
    metadata["qualityMetric"] = "fixture-tasks"
    for model, member in zip(metadata["models"], model_group["models"], strict=True):
        selected = model["variants"][-1]
        member["rankingVariantId"] = selected["variantId"]
        selected[metric] = {unit: "2" if unit == "usd" else 2}

    async def ordered() -> list[str]:
        # Address resolution is shared with Batch. Inspect its order independently of health.
        async with ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}) as engine:
            return [d["modelId"] for d in engine.address_deployments("ranked", "openai.responses")]

    assert await ordered() == ["alpha", "beta"]
    metadata["models"][0]["variants"][-1][metric] = None
    assert await ordered() == ["beta"]
    model_group["models"][1].pop("rankingVariantId")
    with pytest.raises(GatewayError, match="no qualifying member"):
        await ordered()
    model_group["models"][1]["rankingVariantId"] = metadata["models"][1]["variants"][-1][
        "variantId"
    ]
    model_group["modelGroupStrategy"]["facts"][fact]["metric"] = "unpublished"
    with pytest.raises(GatewayError, match="no qualifying member"):
        await ordered()


@pytest.mark.parametrize("allow_fallback", [False, True])
async def test_member_provider_limit_applies_to_fallback_and_its_continuation(
    ranked_runtime: Json, allow_fallback: bool
) -> None:
    source = ranked_runtime["compiled"]
    first, second = source["deployments"]
    primary, fallback = source["deploymentGroups"]
    model_group = source["modelGroups"][0]
    # Give the fallback another installed identity to exercise actual provider confinement.
    installed = load_runtime()["compiled"]
    installed_deployments = {d["deploymentId"]: d for d in installed["deployments"]}
    other_group, other = next(
        (group, deployment)
        for group in installed["deploymentGroups"]
        if group["clientDialectId"] == "openai.responses"
        and [wire["providerDialectId"] for wire in group["operations"]] == ["openai.responses"]
        for key in group["deploymentIds"]
        if (deployment := installed_deployments[key])["providerId"] != first["providerId"]
        and deployment["enabled"]
        and not deployment.get("slots")
    )
    second.update(
        {
            k: copy.deepcopy(v)
            for k, v in other.items()
            if k not in {"deploymentId", "modelId", "upstreamModelId"}
        }
    )
    second["modelId"] = first["modelId"]
    fallback["canonicalModelId"] = primary["canonicalModelId"]
    fallback["operations"] = [single_wire_operation(other_group)]
    fallback["capabilities"] = other_group["capabilities"]
    permitted = (
        [first["providerId"], second["providerId"]] if allow_fallback else [first["providerId"]]
    )
    model_group.update(
        strategySource="operator",
        models=[{"modelId": primary["canonicalModelId"], "providers": permitted}],
        modelGroupStrategy={"facts": {}, "strategy": {"pipeline": []}},
    )
    model_group["clientDialects"][0]["candidates"] = [{"groupId": primary["groupId"]}]
    # Another ranked model is ready, but same-model fallback gets the first chance to serve.
    next_deployment = {
        **first,
        "deploymentId": "next",
        "modelId": "next",
        "upstreamModelId": "next",
    }
    next_group = {
        **primary,
        "groupId": "next",
        "publicModelId": "next",
        "canonicalModelId": "next",
        "deploymentIds": ["next"],
        "operations": [single_wire_operation(primary)],
        "routing": copy.deepcopy(primary["routing"]),
    }
    source["deployments"].append(next_deployment)
    source["deploymentGroups"].append(next_group)
    model_group["models"].append({"modelId": "next"})
    model_group["clientDialects"][0]["candidates"].append({"groupId": "next"})
    if not allow_fallback:
        model_group["fallbackEligibleFailureClasses"] = []
    primary["totalNativeAttemptCeiling"] = 2
    primary["routing"]["fallbackRules"] = [
        {"failureClassId": "provider-unavailable", "fallbackGroupIds": [fallback["groupId"]]}
    ]
    sent: list[str] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        return (
            httpx2.Response(503, json={"error": {"message": "fixture outage"}})
            if len(sent) == 1
            else upstream(request)
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        async with ManagedEngine(
            credentials=lambda name: None if name.endswith("_WORKLOAD_IDENTITY") else "fixture",
            http_client=client,
        ) as engine:
            request = {"model": "ranked", "input": "first"}
            if allow_fallback:
                reply = await engine.create(request)
                follow = {**request, "input": "next", "previousResponseId": reply.id}
                await engine.create(follow)
                # Keep a valid local receipt while narrowing its operator scope at this loader seam.
                engine._model_groups[0]["providers"] = [first["providerId"]]
                with pytest.raises(FidelityError) as confined:
                    await engine.create(follow)
                assert confined.value.issues[0].code == "router.provider.confined"
                assert sent == [
                    first["upstreamModelId"],
                    second["upstreamModelId"],
                    second["upstreamModelId"],
                ]
            else:
                from tokedex.core.errors import ProviderError

                with pytest.raises(ProviderError) as terminal:
                    await engine.create(request)
                assert terminal.value.data.status_code == 503
                assert sent == [first["upstreamModelId"]]


@pytest.mark.parametrize("effort", ["high", None])
async def test_same_model_fallback_keeps_ranked_effort_and_disclosure(
    ranked_runtime: Json, effort: str | None
) -> None:
    compiled = ranked_runtime["compiled"]
    primary, fallback = compiled["deploymentGroups"]
    fallback["canonicalModelId"] = primary["canonicalModelId"]
    compiled["deployments"][1]["modelId"] = primary["canonicalModelId"]
    model_group = compiled["modelGroups"][0]
    model_group["models"] = model_group["models"][:1]
    model_group["clientDialects"][0]["candidates"] = [{"groupId": primary["groupId"]}]
    primary["routing"]["fallbackRules"] = [
        {"failureClassId": "provider-unavailable", "fallbackGroupIds": [fallback["groupId"]]}
    ]
    primary["routing"]["maxRequestNativeAttempts"] = primary["totalNativeAttemptCeiling"] = 2
    ranked_runtime["modelMetadata"]["models"][0]["variants"] = [variant(effort, 80)]

    attempts: list[tuple[str, str | None]] = []
    decisions: list[FidelityDecision] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        attempts.append((body["model"], body.get("reasoning", {}).get("effort")))
        if len(attempts) == 1:
            return httpx2.Response(503, json={"error": {"message": "fixture outage"}})
        return upstream(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:
            await engine.create(
                {"model": "ranked", "input": "hello"},
                CallOptions(on_fidelity_decision=decisions.append),
            )
    assert attempts == [("fixture-alpha", effort), ("fixture-beta", effort)]
    code = (
        "router.reasoning_effort.not_set" if effort is None else "router.reasoning_effort.selected"
    )
    assert [
        any(issue.code == code for issue in decision.issues or []) for decision in decisions
    ] == [True, True]
