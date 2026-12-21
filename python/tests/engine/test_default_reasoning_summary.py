"""A Group's default reasoning summary reaches each member whose own route admits it.

The invented authority is the generic one with its single-member Groups moved onto a Responses
operation and given a default summary; only ``fixture-alpha``'s member binds a summary domain.
The TypeScript reference is the gateway's ``a Group's default reasoning summary`` cases.
"""

from __future__ import annotations

import copy
import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import (
    GENERIC_AUTHORITY,
    ManagedEngine,
    omit_installed_router_rows,
    on_responses,
)

from tokedex.catalogue import load_runtime, single_wire_operation

Json = dict[str, Any]
SUMMARY = "behavior.openai.responses.reasoning-summary.v1"
ADMITTING, SILENT = "fixture-alpha", "fixture-beta"


def summary_binding(domain: str) -> Json:
    return {
        "behaviorContractId": SUMMARY,
        "parameterBindings": [{"parameterId": "reasoning.summary", "parameterDomainId": domain}],
    }


def install(monkeypatch: pytest.MonkeyPatch) -> None:
    document: Json = json.loads(GENERIC_AUTHORITY.read_text())
    document["behaviorContractDefinitions"].append(
        {
            "behaviorContractId": SUMMARY,
            "capabilityId": "reasoning.control",
            "semanticOperationId": "responses",
            "phase": "cross-phase",
            "area": "reasoning",
            "parameterRequirements": [{"parameterId": "reasoning.summary", "required": True}],
            "requiredBehaviorContractIds": [],
        }
    )
    for domain, values in (
        ("domain.fixture.summary.ceiling.v1", ["auto", "concise", "detailed"]),
        ("domain.fixture.summary.member.v1", ["auto", "detailed"]),
    ):
        document["parameterDomainDefinitions"].append(
            {
                "parameterDomainId": domain,
                "parameterId": "reasoning.summary",
                "bindingScope": {"kind": "ceiling-only"},
                "domain": {"kind": "enum", "values": values},
            }
        )
    for model in (ADMITTING, SILENT):
        group = next(row for row in document["deploymentGroups"] if row["groupId"] == model)
        member = next(row for row in document["deployments"] if row["deploymentId"] == model)
        group["operations"] = [on_responses(single_wire_operation(group))]
        group["defaultReasoningSummary"] = "detailed"
        single_wire_operation(group)["effectiveBehaviorBindings"].append(
            summary_binding("domain.fixture.summary.ceiling.v1")
        )
        operation = on_responses(member["operations"][0])
        if model == ADMITTING:
            operation["effectiveBehaviorBindings"].append(
                summary_binding("domain.fixture.summary.member.v1")
            )
        member["operations"].append(operation)
    runtime = load_runtime()
    runtime["compiled"] = document
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)


async def serve(requests: list[Json]) -> list[Json]:
    bodies: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        bodies.append(body)
        return httpx2.Response(
            200,
            json={
                "id": "resp_summary",
                "object": "response",
                "model": body["model"],
                "created_at": 1,
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "id": "msg_summary",
                        "role": "assistant",
                        "status": "completed",
                        "content": [{"type": "output_text", "text": "Hi.", "annotations": []}],
                    }
                ],
                "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:
            for request in requests:
                await engine.create({"input": "hi", **request})
    return bodies


async def test_the_default_reaches_a_member_that_admits_it_and_no_other(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install(monkeypatch)
    bodies = await serve([{"model": ADMITTING}, {"model": SILENT}])
    assert [body.get("reasoning") for body in bodies] == [{"summary": "detailed"}, None]


async def test_the_callers_own_summary_wins_even_when_null(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install(monkeypatch)
    bodies = await serve(
        [
            {"model": ADMITTING, "reasoning": {"summary": "auto"}},
            {"model": ADMITTING, "reasoning": {"summary": None}},
        ]
    )
    assert [body["reasoning"].get("summary") for body in bodies] == ["auto", None]
