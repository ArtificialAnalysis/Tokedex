"""A Chat member that honours a forced tool choice only with a loss never receives one.

No reviewed loss can stand in for a required or named tool choice, so a member whose own binding
admits only ``LOSS_REQUIRED`` is refused under either policy, even when its Group binds nothing
stricter. A sibling that honours the choice exactly still serves it. The invented authority is the
generic one with one member's choice bindings moved to a loss domain. The TypeScript reference is
the engine's ``compiled-groups.test.ts``.
"""

from __future__ import annotations

import copy
import json
from typing import Any, Literal, cast

import httpx2
import pytest
from tests.engine.support import GENERIC_AUTHORITY, ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core.ir import FidelityDecision, FidelityError
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]
LOSS_DOMAIN = "domain.control.honoring.fixture-loss.v1"
CEILING_DOMAIN = "domain.control.honoring.ceiling.v1"
CHOICES = ("chat.tools.required-choice", "chat.tools.named-function-choice")
TOOLS: list[Json] = [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}]
FORCED: list[Json] = [
    {"tools": TOOLS, "toolChoice": "required"},
    {"tools": TOOLS, "toolChoice": {"type": "function", "name": "lookup"}},
]


def install(monkeypatch: pytest.MonkeyPatch, group_id: str, lossy: str) -> None:
    """Serve ``group_id`` with ``lossy`` honouring both forced choices only with a loss."""
    document: Json = json.loads(GENERIC_AUTHORITY.read_text())
    member = next(row for row in document["deployments"] if row["deploymentId"] == lossy)
    document["parameterDomainDefinitions"].append(
        {
            "parameterDomainId": LOSS_DOMAIN,
            "parameterId": "control.honoring",
            "bindingScope": {
                "kind": "upstreams",
                "upstreams": [
                    {
                        "providerApiId": member["providerApiId"],
                        "upstreamModelId": member["upstreamModelId"],
                    }
                ],
            },
            "domain": {"kind": "enum", "values": ["LOSS_REQUIRED"]},
        }
    )
    for operation in member["operations"]:
        for binding in operation["effectiveBehaviorBindings"]:
            if binding["behaviorContractId"] in CHOICES:
                binding["parameterBindings"][0]["parameterDomainId"] = LOSS_DOMAIN
    # The Group binds the choices to the union of its members' domains, as a compiled
    # Group does, so nothing stricter than its members holds them to exact honouring.
    group = next(row for row in document["deploymentGroups"] if row["groupId"] == group_id)
    for binding in single_wire_operation(group)["effectiveBehaviorBindings"]:
        if binding["behaviorContractId"] in CHOICES:
            binding["parameterBindings"][0]["parameterDomainId"] = (
                LOSS_DOMAIN if group["deploymentIds"] == [lossy] else CEILING_DOMAIN
            )
    runtime = load_runtime()
    runtime["compiled"] = document
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)


async def serve(
    model: str, requests: list[tuple[Json, CallOptions]]
) -> tuple[list[Json], list[Any]]:
    bodies: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        bodies.append(body)
        return httpx2.Response(
            200,
            json={
                "id": "chatcmpl_native",
                "object": "chat.completion",
                "created": 1,
                "model": body["model"],
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "call_1",
                                    "type": "function",
                                    "function": {"name": "lookup", "arguments": "{}"},
                                }
                            ],
                        },
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    outcomes: list[Any] = []
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:
            for request, options in requests:
                try:
                    response = await engine.create(
                        {"model": model, "input": "hi", **request}, options
                    )
                    outcomes.append(cast(FidelityDecision, getattr(response, "_fidelity")))
                except FidelityError as error:
                    outcomes.append(error)
    return bodies, outcomes


@pytest.mark.parametrize("fidelity", ["strict", "best_effort"])
async def test_a_member_that_honours_a_forced_choice_only_with_a_loss_is_refused(
    monkeypatch: pytest.MonkeyPatch, fidelity: Literal["strict", "best_effort"]
) -> None:
    install(monkeypatch, "fixture-alpha", "fixture-alpha")
    bodies, outcomes = await serve(
        "fixture-alpha", [(request, CallOptions(fidelity=fidelity)) for request in FORCED]
    )
    for outcome in outcomes:
        assert isinstance(outcome, FidelityError)
        assert [issue.path for issue in outcome.issues] == ["$.toolChoice"]
    assert bodies == [], "no provider receives a forced choice it does not honour"


async def test_a_forced_choice_falls_back_to_the_member_that_honours_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install(monkeypatch, "fixture-fallback", "fixture-alpha")
    bodies, outcomes = await serve(
        "fixture-fallback",
        [(request, CallOptions(fidelity="best_effort")) for request in FORCED],
    )
    assert all(isinstance(outcome, FidelityDecision) for outcome in outcomes)
    assert [body["model"] for body in bodies] == ["fixture-beta", "fixture-beta"]


async def test_explicit_and_default_best_effort_use_the_same_reviewed_schema_loss(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document: Json = json.loads(GENERIC_AUTHORITY.read_text())
    members = ["fixture-alpha", "fixture-beta"]
    document["deploymentGroups"] = [
        row for row in document["deploymentGroups"] if row["deploymentIds"] == members
    ]
    group = document["deploymentGroups"][0]
    rows = [row for row in document["deployments"] if row["deploymentId"] in members]
    document["parameterDomainDefinitions"].append(
        {
            "parameterDomainId": LOSS_DOMAIN,
            "parameterId": "control.honoring",
            "bindingScope": {
                "kind": "upstreams",
                "upstreams": [
                    {
                        "providerApiId": row["providerApiId"],
                        "upstreamModelId": row["upstreamModelId"],
                    }
                    for row in rows
                ],
            },
            "domain": {"kind": "enum", "values": ["LOSS_REQUIRED"]},
        }
    )
    default_eligible: Json = {
        "degradationId": "forward-unhonoured-json-schema",
        "operationId": "chat.completions",
        "when": {
            "semanticFeatureId": "operational.json-schema-format",
            "canonicalPath": "$.text.format.type",
        },
        "action": "forward_unhonoured",
        "semanticClass": "operational",
        "resultContract": {
            "kind": "reported-degradation",
            "reportCode": "provider.degradation.output.json_schema_unhonoured",
        },
        "clientDialectId": "openai.chat-completions",
        "reportCarrierId": "fidelity-report-header",
    }
    grouped = single_wire_operation(group)
    served = [(row["operations"][0], row["deploymentId"] == members[0]) for row in rows]
    for operation, permission_only in [*served, (grouped, False)]:
        for binding in operation["effectiveBehaviorBindings"]:
            if binding["behaviorContractId"] == "chat.output.json-schema":
                binding["parameterBindings"][0]["parameterDomainId"] = LOSS_DOMAIN
        rule = {**default_eligible, **({"defaultEligible": False} if permission_only else {})}
        for rules in (
            operation["fidelityAdmission"]["degradationDecisions"],
            operation.setdefault("reviewedDegradationApprovals", []),
        ):
            rules.append(copy.deepcopy(rule))
    grouped["fidelityAdmission"].update(
        defaultMode="best_effort", requestModes=["strict", "best_effort"]
    )
    runtime = load_runtime()
    runtime["compiled"] = document
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)

    schema: Json = {
        "text": {"format": {"type": "json_schema", "name": "city", "schema": {"type": "object"}}}
    }
    bodies, outcomes = await serve(
        "fixture-fallback",
        [
            (schema, CallOptions(fidelity="best_effort")),
            (schema, CallOptions()),
            (schema, CallOptions(fidelity="strict")),
        ],
    )
    assert [body["model"] for body in bodies] == [members[0], members[0]]
    assert isinstance(outcomes[2], FidelityError)
    assert outcomes[2].issues[0].path == "$.text.format.type"
    for outcome in outcomes[:2]:
        assert isinstance(outcome, FidelityDecision)
        assert [loss.code for loss in outcome.degradations] == [
            "provider.degradation.output.json_schema_unhonoured"
        ]
