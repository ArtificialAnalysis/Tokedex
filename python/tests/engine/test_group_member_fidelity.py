"""A Group admits what any member admits; each member serves only its own admission."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any, cast

import httpx2
import pytest
from tests.engine.support import ManagedEngine, grant_degradation, omit_installed_router_rows

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.catalogue.resolved_routers import Json
from tokedex.core.ir import FidelityDecision, FidelityError
from tokedex.engine.runtime import (
    CallOptions,
    _exact_control_features,  # pyright: ignore[reportPrivateUsage]
    _group_operation_fidelity,  # pyright: ignore[reportPrivateUsage]
    _member_admission,  # pyright: ignore[reportPrivateUsage]
)

DIALECT = "invented.client"
CARRIER = "invented-carrier"
CEILING: dict[str, Any] = {
    "allowedRequestModes": ["strict", "best_effort"],
    "allowedDegradationIds": ["drop-left", "drop-right", "drop-shared"],
    "reportCarriers": [{"clientDialectId": DIALECT, "reportCarrierId": CARRIER}],
}
PROJECTION: dict[str, Any] = {"clientDialectId": DIALECT, "fidelityCeiling": CEILING}


def decision(identifier: str, *, eligible: bool = True, action: str = "omit") -> dict[str, Any]:
    return {
        "degradationId": identifier,
        "clientDialectId": DIALECT,
        "reportCarrierId": CARRIER,
        "action": action,
        "when": {"canonicalPath": f"$.{identifier}"},
        "resultContract": {"reportCode": f"provider.degradation.invented.{identifier}"},
        **({} if eligible else {"defaultEligible": False}),
    }


def member(default: str, modes: list[str], decisions: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "fidelityAdmission": {
            "defaultMode": default,
            "requestModes": modes,
            "degradationDecisions": decisions,
        }
    }


STRICT = member("strict", ["strict"], [])
LOSSY = member("best_effort", ["strict", "best_effort"], [decision("drop-left")])


def test_a_group_takes_the_union_of_its_members_narrowed_admissions() -> None:
    outside = decision("drop-outside")
    right = member(
        "strict",
        ["strict", "best_effort"],
        [decision("drop-right", eligible=False), decision("drop-shared"), outside],
    )
    left = member("best_effort", ["strict", "best_effort"], [decision("drop-left")])
    fidelity, approvals = _group_operation_fidelity([STRICT, right, left], PROJECTION)
    assert approvals is None
    # A best-effort default in any member makes it the Group's; the ceiling still drops
    # what it does not allow, and the decisions are sorted by their identity.
    assert fidelity == {
        "defaultMode": "best_effort",
        "requestModes": ["strict", "best_effort"],
        "degradationDecisions": [
            decision("drop-left"),
            decision("drop-right", eligible=False),
            decision("drop-shared"),
        ],
    }
    # Member order never changes the result.
    assert _group_operation_fidelity([left, right, STRICT], PROJECTION)[0] == fidelity


def test_members_merge_a_shared_decision_and_refuse_a_conflicting_one() -> None:
    eligible = member("strict", ["strict", "best_effort"], [decision("drop-shared")])
    ineligible = member(
        "strict", ["strict", "best_effort"], [decision("drop-shared", eligible=False)]
    )
    for members in ([eligible, ineligible], [ineligible, eligible]):
        fidelity, _ = _group_operation_fidelity(members, PROJECTION)
        assert fidelity["degradationDecisions"] == [decision("drop-shared")]
    other = member(
        "strict", ["strict", "best_effort"], [decision("drop-shared", action="approximate")]
    )
    with pytest.raises(ValueError, match="members disagree on degradation drop-shared"):
        _group_operation_fidelity([eligible, other], PROJECTION)


def test_a_defaulted_request_reaches_a_member_only_through_its_own_best_effort_default() -> None:
    lossy_strict_default = member("strict", ["strict", "best_effort"], [decision("drop-right")])
    mixed = member(
        "best_effort",
        ["strict", "best_effort"],
        [decision("drop-left"), decision("drop-right", eligible=False)],
    )
    # A caller naming best effort gets each member's own narrowed decisions.
    assert _member_admission(lossy_strict_default, CEILING, defaulted=False)[
        "degradationDecisions"
    ] == [decision("drop-right")]
    # A caller naming no mode gets none from a member that defaults to strict, and only the
    # default-eligible ones from a member that defaults to best effort.
    assert (
        _member_admission(lossy_strict_default, CEILING, defaulted=True)["degradationDecisions"]
        == []
    )
    assert _member_admission(mixed, CEILING, defaulted=True)["degradationDecisions"] == [
        decision("drop-left")
    ]


@pytest.fixture
def two_member_group(monkeypatch: pytest.MonkeyPatch) -> Json:
    """The invented two-member Group, on the Responses lane, where request metadata is lost."""
    document = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    runtime = load_runtime()
    runtime["compiled"] = document
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    group = next(
        row for row in document["deploymentGroups"] if row["groupId"] == "fixture-fallback"
    )
    group["clientDialectId"] = "openai.responses"
    return document


def metadata_rule(code: str, *, eligible: bool = True) -> Json:
    return {
        "degradationId": "drop-request-metadata",
        "action": "omit",
        "when": {"canonicalPath": "$.metadata", "semanticFeatureId": "advisory.request-metadata"},
        "resultContract": {
            "kind": "reported-degradation",
            "reportCode": f"provider.degradation.fixture.{code}",
        },
        **({} if eligible else {"defaultEligible": False}),
    }


def admit(authority: Json, deployment_id: str, default: str, rules: list[Json]) -> None:
    """Give one member its own admission; the Group's is whatever the test sets."""
    group = next(
        row for row in authority["deploymentGroups"] if row["groupId"] == "fixture-fallback"
    )
    row = next(row for row in authority["deployments"] if row["deploymentId"] == deployment_id)
    identity = {
        "clientDialectId": group["clientDialectId"],
        "reportCarrierId": group["projectionContract"]["fidelityCeiling"]["reportCarriers"][0][
            "reportCarrierId"
        ],
    }
    row["operations"][0]["fidelityAdmission"] = {
        "defaultMode": default,
        "requestModes": ["strict", "best_effort"] if rules else ["strict"],
        "degradationDecisions": [{**rule, **identity} for rule in rules],
    }


def grant_group(authority: Json, rules: list[Json], default: str = "strict") -> None:
    group = next(
        row for row in authority["deploymentGroups"] if row["groupId"] == "fixture-fallback"
    )
    for rule in rules:
        grant_degradation(authority, group, rule)
    single_wire_operation(group)["fidelityAdmission"]["defaultMode"] = default


async def served(
    authority: Json,
    options: CallOptions,
    status: int = 200,
    *,
    metadata: bool = True,
    text: str = "hi",
) -> tuple[list[str], FidelityDecision | Exception]:
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        if status != 200:
            return httpx2.Response(status, json={"error": {"message": "unavailable"}})
        return httpx2.Response(
            200,
            json={
                "id": "native-fixture",
                "choices": [
                    {
                        "message": {"role": "assistant", "content": "ready"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    request: Json = {"model": "fixture-fallback", "input": text}
    if metadata:
        request["metadata"] = {"tag": "fixture"}
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:
            try:
                response = await engine.create(request, options)
            except Exception as error:  # noqa: BLE001 - the refusal is the result under test
                return sent, error
            return sent, cast(FidelityDecision, getattr(response, "_fidelity"))


async def test_a_member_is_judged_by_its_own_admission_and_a_defaulted_request_by_its_default(
    two_member_group: Json,
) -> None:
    grant_group(two_member_group, [metadata_rule("beta_dropped")], default="best_effort")
    admit(two_member_group, "fixture-alpha", "strict", [])
    admit(two_member_group, "fixture-beta", "best_effort", [metadata_rule("beta_dropped")])
    # Best effort, named or defaulted, passes over the member that approves no loss.
    for options in (CallOptions(fidelity="best_effort"), CallOptions()):
        sent, decision = await served(two_member_group, options)
        assert sent == ["fixture-beta"]
        assert isinstance(decision, FidelityDecision)
        assert [loss.code for loss in decision.degradations] == [
            "provider.degradation.fixture.beta_dropped"
        ]
    # A defaulted request takes no decision a member keeps out of its default.
    admit(
        two_member_group,
        "fixture-beta",
        "best_effort",
        [metadata_rule("beta_dropped", eligible=False)],
    )
    sent, refused = await served(two_member_group, CallOptions())
    assert sent == [] and isinstance(refused, FidelityError)


async def test_a_retry_goes_only_to_a_member_reporting_the_same_degradations(
    two_member_group: Json,
) -> None:
    for beta_code, expected in (
        ("dropped", ["fixture-alpha", "fixture-beta"]),
        ("dropped_otherwise", ["fixture-alpha"]),
    ):
        grant_group(two_member_group, [metadata_rule("dropped")])
        admit(two_member_group, "fixture-alpha", "strict", [metadata_rule("dropped")])
        admit(two_member_group, "fixture-beta", "strict", [metadata_rule(beta_code)])
        sent, result = await served(two_member_group, CallOptions(fidelity="best_effort"), 503)
        assert sent == expected
        assert isinstance(result, Exception)


async def test_a_fallback_group_serves_a_defaulted_request_in_the_root_groups_mode(
    two_member_group: Json,
) -> None:
    groups = {row["groupId"]: row for row in two_member_group["deploymentGroups"]}
    root, fallback = groups["fixture-alpha"], groups["fixture-beta"]
    root["routing"]["fallbackRules"] = [
        {"failureClassId": "provider-unavailable", "fallbackGroupIds": ["fixture-beta"]}
    ]
    root["routing"]["maxTotalNativeAttempts"] = 2
    root["routing"]["maxRequestNativeAttempts"] = 2
    root["totalNativeAttemptCeiling"] = 2
    # The fallback Group, and its member, would default to best effort on their own.
    grant_degradation(two_member_group, fallback, metadata_rule("dropped"))
    single_wire_operation(fallback)["fidelityAdmission"]["defaultMode"] = "best_effort"
    for row in two_member_group["deployments"]:
        if row["deploymentId"] == "fixture-beta":
            row["operations"][0]["fidelityAdmission"]["defaultMode"] = "best_effort"
    sent: list[str] = []
    decisions: list[FidelityDecision] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        model = json.loads(request.content)["model"]
        sent.append(model)
        if model == "fixture-alpha":
            return httpx2.Response(503, json={"error": {"message": "unavailable"}})
        return httpx2.Response(
            200,
            json={
                "id": "native-fixture",
                "choices": [
                    {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:
            await engine.create(
                {"model": "fixture-alpha", "input": "hi"},
                CallOptions(on_fidelity_decision=decisions.append),
            )
    assert sent == ["fixture-alpha", "fixture-beta"]
    assert decisions[-1].policy == "strict"


async def test_a_lossless_strict_only_member_serves_a_defaulted_request_in_the_groups_mode(
    two_member_group: Json,
) -> None:
    grant_group(two_member_group, [metadata_rule("beta_dropped")], default="best_effort")
    admit(two_member_group, "fixture-alpha", "strict", [])
    admit(two_member_group, "fixture-beta", "best_effort", [metadata_rule("beta_dropped")])
    observed: list[FidelityDecision] = []
    sent, decision = await served(
        two_member_group, CallOptions(on_fidelity_decision=observed.append), metadata=False
    )
    # The member's own strict-only admission vetoes losses; it does not change the mode.
    assert sent == ["fixture-alpha"]
    assert isinstance(decision, FidelityDecision)
    assert decision.policy == "best_effort" and decision.degradations == []
    assert [entry.policy for entry in observed] == ["best_effort"]


async def test_a_member_reporting_other_degradations_is_passed_over_before_any_hook(
    two_member_group: Json,
) -> None:
    grant_group(two_member_group, [metadata_rule("dropped")])
    admit(two_member_group, "fixture-alpha", "strict", [metadata_rule("dropped")])
    admit(two_member_group, "fixture-beta", "strict", [metadata_rule("dropped_otherwise")])
    observed: list[FidelityDecision] = []
    sent, result = await served(
        two_member_group,
        CallOptions(fidelity="best_effort", on_fidelity_decision=observed.append),
        503,
    )
    assert sent == ["fixture-alpha"]
    assert isinstance(result, Exception)
    assert [[loss.code for loss in entry.degradations] for entry in observed] == [
        ["provider.degradation.fixture.dropped"]
    ]


async def test_the_report_is_fixed_by_the_member_chosen_after_context_fitting(
    two_member_group: Json,
) -> None:
    grant_group(two_member_group, [metadata_rule("dropped")])
    admit(two_member_group, "fixture-alpha", "strict", [metadata_rule("dropped")])
    admit(two_member_group, "fixture-beta", "strict", [metadata_rule("dropped_otherwise")])
    # Alpha comes first but the request does not fit its window; beta, the only member that
    # fits, reports another degradation and still serves.
    for row in two_member_group["deployments"]:
        if row["deploymentId"] == "fixture-alpha":
            row["limits"]["contextWindowTokens"] = 1
    observed: list[FidelityDecision] = []
    sent, decision = await served(
        two_member_group,
        CallOptions(fidelity="best_effort", on_fidelity_decision=observed.append),
        text="a prompt longer than alpha's one-token window",
    )
    assert sent == ["fixture-beta"]
    assert isinstance(decision, FidelityDecision)
    assert [loss.code for loss in decision.degradations] == [
        "provider.degradation.fixture.dropped_otherwise"
    ]
    assert len(observed) == 1


async def test_an_exact_chat_control_binding_excludes_a_member_that_honours_it_lossily(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    group = next(
        row for row in document["deploymentGroups"] if row["groupId"] == "fixture-fallback"
    )
    deployments = {row["deploymentId"]: row for row in document["deployments"]}
    exact_domain = next(
        row
        for row in document["parameterDomainDefinitions"]
        if row["parameterDomainId"] == "domain.control.honoring.exact.v1"
    )
    # Three members honour parallel_tool_calls=false exactly; the lossy one is ordered first.
    for name in ("fixture-gamma", "fixture-delta"):
        copied = copy.deepcopy(deployments["fixture-beta"])
        copied.update(deploymentId=name, endpointId=name, upstreamModelId=name)
        document["deployments"].append(copied)
        exact_domain["bindingScope"]["upstreams"].append(
            {"providerApiId": copied["providerApiId"], "upstreamModelId": name}
        )
    lossy = deployments["fixture-alpha"]
    document["parameterDomainDefinitions"].append(
        {
            "parameterDomainId": "domain.control.honoring.fixture-loss.v1",
            "parameterId": "control.honoring",
            "bindingScope": {
                "kind": "upstreams",
                "upstreams": [
                    {
                        "providerApiId": lossy["providerApiId"],
                        "upstreamModelId": lossy["upstreamModelId"],
                    }
                ],
            },
            "domain": {"kind": "enum", "values": ["LOSS_REQUIRED"]},
        }
    )
    operation = lossy["operations"][0]
    for binding in operation["effectiveBehaviorBindings"]:
        if binding["behaviorContractId"] == "chat.tools.parallel-calls-disabled":
            binding["parameterBindings"][0]["parameterDomainId"] = (
                "domain.control.honoring.fixture-loss.v1"
            )
    loss = {
        "degradationId": "forward-unhonoured-parallel-false",
        "operationId": operation["operationId"],
        "when": {
            "semanticFeatureId": "operational.parallel-tool-calls-false",
            "canonicalPath": "$.parallelToolCalls",
        },
        "action": "forward_unhonoured",
        "semanticClass": "operational",
        "resultContract": {
            "kind": "reported-degradation",
            "reportCode": "provider.degradation.tools.parallel_false_unhonoured",
        },
        "clientDialectId": group["clientDialectId"],
        "reportCarrierId": "fidelity-report-header",
    }
    operation["fidelityAdmission"]["degradationDecisions"].append(loss)
    group["deploymentIds"] = ["fixture-alpha", "fixture-beta", "fixture-gamma", "fixture-delta"]
    runtime = load_runtime()
    runtime["compiled"] = document
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)

    # The Group binds the control EXACT, so its derived decisions leave the member's loss out.
    contracts = {row["behaviorContractId"]: row for row in document["behaviorContractDefinitions"]}
    domains = {row["parameterDomainId"]: row for row in document["parameterDomainDefinitions"]}
    exact = _exact_control_features(
        single_wire_operation(group)["effectiveBehaviorBindings"], contracts, domains
    )
    assert "operational.parallel-tool-calls-false" in exact
    members = [
        deployments.get(key)
        or next(row for row in document["deployments"] if row["deploymentId"] == key)
        for key in group["deploymentIds"]
    ]
    derived, _ = _group_operation_fidelity(
        [member["operations"][0] for member in members], group["projectionContract"], exact
    )
    assert loss["degradationId"] not in {
        row["degradationId"] for row in derived["degradationDecisions"]
    }
    included, _ = _group_operation_fidelity(
        [member["operations"][0] for member in members], group["projectionContract"]
    )
    assert loss in included["degradationDecisions"]

    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        return httpx2.Response(
            200,
            json={
                "id": "native-fixture",
                "choices": [
                    {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    tools = [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}]
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:
            for policy in ("strict", "best_effort"):
                response = await engine.create(
                    {
                        "model": "fixture-fallback",
                        "input": "hi",
                        "tools": tools,
                        "parallelToolCalls": False,
                    },
                    CallOptions(fidelity=policy),
                )
                decision = cast(FidelityDecision, getattr(response, "_fidelity"))
                assert sent[-1] != "fixture-alpha"
                assert decision.degradations == []
            await engine.create(
                {"model": "fixture-fallback", "input": "hi", "tools": tools},
                CallOptions(fidelity="best_effort"),
            )
            assert sent[-1] == "fixture-alpha"
    assert sent.count("fixture-alpha") == 1


async def test_context_fitting_chooses_among_ready_members_and_keeps_them_when_none_fits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from tokedex.catalogue import load_provider_facts

    document = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    rows = {row["deploymentId"]: row for row in document["deployments"]}
    # A ~1,230-token request: the ready member's window is 1,000; the larger member has no key.
    rows["fixture-alpha"]["limits"]["contextWindowTokens"] = 1_000
    rows["fixture-beta"]["limits"]["contextWindowTokens"] = 2_000
    rows["fixture-beta"]["credentialResolverRef"] = {
        "kind": "environment",
        "reference": "FIXTURE_MISSING_KEY",
    }
    facts = load_provider_facts()
    binding = next(
        row
        for row in facts["providerBindings"]
        if row["providerId"] == rows["fixture-beta"]["providerId"]
        and row["trustedImplementationId"] == rows["fixture-beta"]["trustedImplementationId"]
    )
    facts["providerBindings"].append({**binding, "credential": "FIXTURE_MISSING_KEY"})
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    runtime = load_runtime()
    runtime["compiled"] = document
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        return httpx2.Response(
            200,
            json={
                "id": "native-fixture",
                "choices": [
                    {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    def credential(name: str) -> str | None:
        return "obvious-fixture-key" if name == "OPENAI_API_KEY" else None

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as engine:
            await engine.create({"model": "fixture-fallback", "input": "x" * 4_920})
    assert sent == ["fixture-alpha"]
