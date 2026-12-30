from __future__ import annotations

import copy
import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.codecs.public import responses_request
from tokedex.core.ir import FidelityError, FidelityPolicy
from tokedex.engine.fidelity import project_request
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]
CHAT = "openai.chat-completions"
MESSAGES = "anthropic.messages"
FEATURE = "operational.custom-tool"
HISTORY: list[Json] = [
    {"type": "message", "role": "user", "content": "Apply it."},
    {"type": "custom_tool_call", "call_id": "call_1", "name": "patch", "input": "a patch"},
    {"type": "custom_tool_call_output", "call_id": "call_1", "output": "applied"},
]


def _strip(operation: Json) -> None:
    admission = operation["fidelityAdmission"]
    admission["degradationDecisions"] = [
        rule
        for rule in admission["degradationDecisions"]
        if rule["when"].get("semanticFeatureId") != FEATURE
    ]


def _authority() -> tuple[Json, str, str, str]:
    authority: Json = load_runtime()["compiled"]
    deployments = {row["deploymentId"]: row for row in authority["deployments"]}
    for group in authority["deploymentGroups"]:
        members = [
            deployments[member]
            for member in group["deploymentIds"]
            if not deployments[member].get("slots")
            and deployments[member]["providerId"] != "amazon-bedrock"
        ]
        if (
            group["enabled"]
            and group["clientDialectId"] == CHAT
            and [wire["providerDialectId"] for wire in group["operations"]] == [MESSAGES]
            and "tools.custom-roundtrip" in group["capabilities"]
            and len(members) >= 2
        ):
            unapproved, approved = members[:2]
            for operation in unapproved["operations"]:
                _strip(operation)
            return (
                authority,
                group["publicModelId"],
                unapproved["providerId"],
                approved["providerId"],
            )
    raise AssertionError("a Chat Group on Messages with two keyed members that send custom tools")


def _message(body: Json) -> httpx2.Response:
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


async def _calls(
    monkeypatch: pytest.MonkeyPatch,
    authority: Json,
    model: str,
    policy: FidelityPolicy,
    providers: tuple[str, ...],
    failing: str | None = None,
) -> list[tuple[str, bool]]:
    """Each host the turn reached, and whether it was sent the past call as a function call."""
    calls: list[tuple[str, bool]] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        calls.append((request.url.host, '"tool_use"' in json.dumps(body)))
        assert "a patch" in json.dumps(body)
        if request.url.host == failing:
            return httpx2.Response(401, json={"error": {"message": "fixture invalid key"}})
        return _message(body)

    runtime = load_runtime()
    runtime["compiled"] = authority
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        async with ManagedEngine(
            credentials=lambda name: (
                None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"
            ),
            http_client=client,
        ) as engine:
            try:
                await engine.create(
                    responses_request({"model": model, "store": False, "input": HISTORY}),
                    CallOptions(fidelity=policy, providers=providers, provider_order=providers),
                    dialects=(CHAT,),
                    chat_lane=True,
                )
            except FidelityError:
                pass
    return calls


async def test_custom_history_is_a_function_call_only_for_a_member_approved_to_send_it_so(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, model, unapproved, approved = _authority()
    origin = {
        row["providerId"]: httpx2.URL(row["providerApiOrigin"]).host
        for row in authority["deployments"]
    }
    as_text, as_call = (origin[unapproved], False), (origin[approved], True)
    both = (unapproved, approved)
    assert await _calls(monkeypatch, authority, model, "best_effort", both) == [as_text]
    assert await _calls(monkeypatch, authority, model, "best_effort", (approved,)) == [as_call]
    # Neither form keeps the turn from the other member when the first one fails.
    for order, expected in ((both, [as_text, as_call]), (both[::-1], [as_call, as_text])):
        failing = expected[0][0]
        calls = await _calls(monkeypatch, authority, model, "best_effort", order, failing)
        assert calls == expected
    for providers in (both, (unapproved,)):
        assert await _calls(monkeypatch, authority, model, "strict", providers) == []


def _member(dialect: str, domain: str) -> tuple[Json, Json]:
    rule: Json = {
        "degradationId": "custom-tool-as-string-function",
        "operationId": "fixture-operation",
        "clientDialectId": CHAT,
        "action": "approximate",
        "when": {"semanticFeatureId": FEATURE, "canonicalPath": "$.tools"},
        "resultContract": {"reportCode": "provider.degradation.fixture.custom_tool"},
    }
    operation: Json = {
        "operationId": "fixture-operation",
        "providerDialectId": dialect,
        "continuationDomainId": domain,
        "fidelityAdmission": {"degradationDecisions": [rule]},
    }
    group: Json = {"groupId": "fixture", "clientDialectId": CHAT, "operations": [operation]}
    return {"operation": operation, "upstreamModelId": "fixture"}, group


REQUESTS: list[tuple[Json, str]] = [
    ({"tools": [{"type": "custom", "name": "patch"}]}, "$.tools[0]"),
    (
        {
            "tools": [{"type": "function", "name": "patch", "parameters": {"type": "object"}}],
            "toolChoice": {"type": "custom", "name": "patch"},
        },
        "$.toolChoice",
    ),
    ({"input": HISTORY}, "$.input[1]"),
    ({"input": "Apply it.", "instructions": HISTORY[1:]}, "$.instructions[0]"),
]


@pytest.mark.parametrize(
    ("dialect", "domain"),
    [
        (MESSAGES, "anthropic.messages.conversation"),
        ("openai.responses", "xai.responses.conversation"),
    ],
)
@pytest.mark.parametrize(("fields", "path"), REQUESTS)
@pytest.mark.parametrize("policy", ["best_effort", "strict"])
def test_a_member_without_its_own_approval_refuses_every_custom_tool_form(
    dialect: str, domain: str, fields: Json, path: str, policy: FidelityPolicy
) -> None:
    deployment, group = _member(dialect, domain)
    with pytest.raises(FidelityError) as caught:
        project_request(
            {"model": "fixture", "input": "Apply it.", **fields},
            deployment,
            group,
            single_wire_operation(group),
            {"tools.custom-roundtrip", "tools.function-roundtrip"},
            policy,
            member_admission={"degradationDecisions": []},
        )
    assert [issue.path for issue in caught.value.issues] == [path]
