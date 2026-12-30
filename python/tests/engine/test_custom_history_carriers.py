from __future__ import annotations

import copy
import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import load_runtime, member_slice
from tokedex.codecs.public import responses_request
from tokedex.core.ir import FidelityDecision, FidelityError, FidelityPolicy
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]
RESPONSES = "openai.responses"
HISTORY: list[Json] = [
    {"type": "custom_tool_call", "call_id": "call_1", "name": "patch", "input": "a patch"},
    {"type": "custom_tool_call_output", "call_id": "call_1", "output": "applied"},
]
USER: Json = {"type": "message", "role": "user", "content": "Apply it."}


def _approved_member() -> tuple[str, str]:
    authority: Json = load_runtime()["compiled"]
    deployments = {row["deploymentId"]: row for row in authority["deployments"]}
    for group in authority["deploymentGroups"]:
        if not group["enabled"] or group["clientDialectId"] != RESPONSES:
            continue
        for member in group["deploymentIds"]:
            deployment = deployments[member]
            wire = member_slice(group, deployment)
            if not (
                wire["providerDialectId"] == "anthropic.messages"
                and "strict" in wire["fidelityAdmission"]["requestModes"]
            ):
                continue
            if deployment.get("slots") or deployment["providerId"] == "amazon-bedrock":
                continue
            if any(
                rule["when"].get("semanticFeatureId") == "operational.custom-tool"
                and rule["clientDialectId"] == RESPONSES
                for operation in deployment["operations"]
                for rule in operation["fidelityAdmission"]["degradationDecisions"]
            ):
                return group["publicModelId"], deployment["providerId"]
    raise AssertionError(
        "a Responses Group on Messages with a keyed member approved for custom tools"
    )


async def _send(
    monkeypatch: pytest.MonkeyPatch,
    fields: Json,
    policy: FidelityPolicy,
    refused: list[FidelityError] | None = None,
) -> tuple[int, list[FidelityDecision]]:
    model, provider = _approved_member()
    calls: list[str] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        calls.append(request.url.host)
        body: Json = json.loads(request.content)
        return httpx2.Response(
            200,
            json={
                "id": "msg_fixture",
                "type": "message",
                "role": "assistant",
                "model": body["model"],
                "content": [{"type": "text", "text": "done"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    omit_installed_router_rows(monkeypatch)
    decisions: list[FidelityDecision] = []
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        async with ManagedEngine(
            credentials=lambda name: (
                None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"
            ),
            http_client=client,
        ) as engine:
            try:
                await engine.create(
                    responses_request({"model": model, "store": False, **copy.deepcopy(fields)}),
                    CallOptions(
                        fidelity=policy,
                        providers=(provider,),
                        on_fidelity_decision=decisions.append,
                    ),
                    dialects=(RESPONSES,),
                )
            except FidelityError as error:
                if refused is not None:
                    refused.append(error)
    return len(calls), decisions


@pytest.mark.parametrize(
    ("fields", "path"),
    [
        ({"input": [USER, *HISTORY]}, "$.input[1]"),
        ({"input": [USER], "instructions": HISTORY}, "$.instructions[0]"),
    ],
)
async def test_custom_history_is_one_approximation_in_input_or_instructions(
    monkeypatch: pytest.MonkeyPatch, fields: Json, path: str
) -> None:
    assert (await _send(monkeypatch, fields, "strict"))[0] == 0
    calls, decisions = await _send(monkeypatch, fields, "best_effort")
    assert calls == 1
    assert [loss.path for loss in decisions[-1].degradations] == [path]


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("item", [0, 1])
async def test_a_custom_calls_caller_is_left_out_and_reported_where_only_responses_has_it(
    monkeypatch: pytest.MonkeyPatch, policy: FidelityPolicy, item: int
) -> None:
    history: list[Json] = copy.deepcopy(HISTORY)
    history[item]["caller"] = {"type": "program", "caller_id": "caller_1"}
    refused: list[FidelityError] = []
    calls, decisions = await _send(monkeypatch, {"input": [USER, *history]}, policy, refused)
    if policy == "strict":
        assert calls == 0
        assert [(issue.path, issue.feature) for issue in refused[0].issues] == [
            ("$.input[1]", "custom tool")
        ]
        return
    assert calls == 1
    assert [(loss.feature, loss.related_paths) for loss in decisions[-1].degradations] == [
        ("custom tool", ["$.tools"]),
        ("conversation detail", ["$.input[*].caller"]),
    ]


async def test_a_custom_call_the_model_made_itself_is_translated_like_any_other(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    history: list[Json] = [{**item, "caller": {"type": "direct"}} for item in HISTORY]
    calls, decisions = await _send(monkeypatch, {"input": [USER, *history]}, "best_effort")
    assert (calls, decisions) == await _send(
        monkeypatch, {"input": [USER, *HISTORY]}, "best_effort"
    )
    assert calls == 1
