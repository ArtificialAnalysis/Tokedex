"""A Responses route that binds the classified controls is held to them as a Chat route is.

The invented authority is the generic one with its single-member Group moved onto a Responses
operation that binds the ``responses.*`` controls. The TypeScript reference is the engine's
``compiled-groups.test.ts`` case for the same behavior.
"""

from __future__ import annotations

import copy
import json
from typing import Any, cast

import httpx2
import pytest
from tests.engine.support import (
    GENERIC_AUTHORITY,
    ManagedEngine,
    grant_degradation,
    omit_installed_router_rows,
    on_responses,
)

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core.ir import FidelityDecision, FidelityError
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]
MODEL = "fixture-alpha"
LOSS_DOMAIN = "domain.control.honoring.fixture-loss.v1"
TOOLS: list[Json] = [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}]
REQUESTS: list[Json] = [
    {"tools": TOOLS, "toolChoice": {"type": "function", "name": "lookup"}},
    {"tools": TOOLS, "toolChoice": "required"},
    {"tools": TOOLS, "parallelToolCalls": False},
    {"text": {"format": {"type": "json_object"}}},
    {
        "text": {
            "format": {
                "type": "json_schema",
                "name": "answer",
                "schema": {"type": "object", "properties": {}},
            }
        }
    },
]
FORWARD: Json = {
    "degradationId": "forward-unhonoured-parallel-false",
    "operationId": "responses",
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
}


def install(monkeypatch: pytest.MonkeyPatch, *, lossy: str | None, unbound: str | None) -> None:
    """Serve the Responses route; ``lossy`` honours one control only lossily, with an approved
    forward, and ``unbound`` is a control the member does not bind."""
    document: Json = json.loads(GENERIC_AUTHORITY.read_text())
    group = next(row for row in document["deploymentGroups"] if row["groupId"] == MODEL)
    member = next(row for row in document["deployments"] if row["deploymentId"] == MODEL)
    group["operations"] = [on_responses(single_wire_operation(group))]
    operation = on_responses(member["operations"][0])
    member["operations"].append(operation)
    for binding in single_wire_operation(group)["effectiveBehaviorBindings"]:
        if binding["behaviorContractId"].startswith("responses."):
            binding["parameterBindings"][0]["parameterDomainId"] = (
                "domain.control.honoring.ceiling.v1"
            )
    operation["effectiveBehaviorBindings"] = [
        binding
        for binding in operation["effectiveBehaviorBindings"]
        if binding["behaviorContractId"] != f"responses.{unbound}"
    ]
    if lossy is not None:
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
        for binding in operation["effectiveBehaviorBindings"]:
            if binding["behaviorContractId"] == f"responses.{lossy}":
                binding["parameterBindings"][0]["parameterDomainId"] = LOSS_DOMAIN
        rule = grant_degradation(document, group, FORWARD)
        for approved in (single_wire_operation(group), operation):
            approved.setdefault("reviewedDegradationApprovals", []).append(rule)
    runtime = load_runtime()
    runtime["compiled"] = document
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)


async def serve(requests: list[tuple[Json, CallOptions]]) -> tuple[list[Json], list[Any]]:
    bodies: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "resp_native",
                "object": "response",
                "model": MODEL,
                "created_at": 1,
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "id": "msg_1",
                        "role": "assistant",
                        "status": "completed",
                        "content": [{"type": "output_text", "text": "{}", "annotations": []}],
                    }
                ],
                "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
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
                        {"model": MODEL, "input": "hi", **request}, options
                    )
                    outcomes.append(cast(FidelityDecision, getattr(response, "_fidelity")))
                except FidelityError as error:
                    outcomes.append(error)
    return bodies, outcomes


async def test_a_lossy_control_is_refused_strict_and_forwarded_unhonoured_at_best_effort(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install(monkeypatch, lossy="tools.parallel-calls-disabled", unbound=None)
    bodies, (strict, best) = await serve(
        [
            (REQUESTS[2], CallOptions(fidelity="strict")),
            (REQUESTS[2], CallOptions(fidelity="best_effort")),
        ]
    )
    assert isinstance(strict, FidelityError)
    assert isinstance(best, FidelityDecision)
    assert [loss.code for loss in best.degradations] == [
        "provider.degradation.tools.parallel_false_unhonoured"
    ]
    assert len(bodies) == 1
    assert bodies[0]["parallel_tool_calls"] is False


async def test_a_control_the_member_does_not_bind_is_refused_and_the_bound_ones_served(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install(monkeypatch, lossy=None, unbound="output.json-object")
    bodies, outcomes = await serve(
        [(request, CallOptions(fidelity="best_effort")) for request in REQUESTS]
    )
    refused = outcomes[3]
    assert isinstance(refused, FidelityError)
    assert any(issue.feature == "output.json-object" for issue in refused.issues)
    assert all(isinstance(outcome, FidelityDecision) for outcome in outcomes[:3] + outcomes[4:])
    assert len(bodies) == 4, "the bound controls are served"
