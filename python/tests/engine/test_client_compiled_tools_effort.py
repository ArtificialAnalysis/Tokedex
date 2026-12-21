"""The selected member's reviewed tool/effort policy governs public execution."""

from __future__ import annotations

import copy
import json
from typing import Any, Literal

import httpx2
import pytest
from pydantic import BaseModel
from tests.engine.support import GENERIC_AUTHORITY, ManagedEngine, omit_installed_router_rows

from tokedex import AsyncRouter, run_tools, stream_tools
from tokedex.catalogue import content_digest, load_runtime, single_wire_operation
from tokedex.core import ChatRequest, tool
from tokedex.core.ir import (
    CanonicalResponseRequest,
    FidelityDecision,
    FidelityError,
    FidelityPolicy,
    output_text,
)
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.runtime import CallDeadline, CallOptions

Json = dict[str, Any]
PIN = "pin-reasoning-effort-none-with-tools"
CODE = "provider.degradation.openai.chat_tools_reasoning_effort_none"
EFFORT_DOMAIN = "domain.fixture.chat-effort.v1"


PIN_RULE: Json = {
    "degradationId": PIN,
    "operationId": "chat.completions",
    "action": "approximate",
    "semanticClass": "advisory",
    "when": {
        "semanticFeatureId": "advisory.reasoning-effort",
        "canonicalPath": "$.reasoning.effort",
    },
    "resultContract": {"kind": "reported-degradation", "reportCode": CODE},
}


def _pinned_authority() -> Json:
    """The generic authority with a member that takes tools only at effort none. The member
    claims the pin and defaults to best effort; each Group on it admits what it derives from
    its members, as the compiler would."""
    authority: Json = json.loads(GENERIC_AUTHORITY.read_text())
    authority["parameterDomainDefinitions"].append(
        {
            "parameterDomainId": EFFORT_DOMAIN,
            "parameterId": "reasoning.effort",
            "bindingScope": {"kind": "ceiling-only"},
            "domain": {"kind": "enum", "values": ["none", "low", "medium", "high"]},
        }
    )
    effort: Json = {
        "behaviorContractId": "behavior.openai.chat-completions.reasoning.v1",
        "parameterBindings": [
            {"parameterId": "reasoning.effort", "parameterDomainId": EFFORT_DOMAIN}
        ],
    }
    member = next(row for row in authority["deployments"] if row["deploymentId"] == "fixture-alpha")
    operation = member["operations"][0]
    carrier = authority["deploymentGroups"][0]["projectionContract"]["fidelityCeiling"][
        "reportCarriers"
    ][0]
    rule: Json = {
        **PIN_RULE,
        "clientDialectId": carrier["clientDialectId"],
        "reportCarrierId": carrier["reportCarrierId"],
    }
    operation["effectiveBehaviorBindings"].append(copy.deepcopy(effort))
    admission = operation["fidelityAdmission"]
    admission.update(defaultMode="best_effort", requestModes=["strict", "best_effort"])
    admission["degradationDecisions"].append(rule)
    for group in authority["deploymentGroups"]:
        if "fixture-alpha" not in group["deploymentIds"]:
            continue
        single_wire_operation(group)["fidelityAdmission"] = {
            "defaultMode": "best_effort",
            "requestModes": ["strict", "best_effort"],
            "degradationDecisions": [copy.deepcopy(rule)],
        }
        if group["groupId"] == "fixture-alpha":
            single_wire_operation(group)["effectiveBehaviorBindings"].append(copy.deepcopy(effort))
            group["capabilities"] = sorted({*group["capabilities"], "reasoning.control"})
    return authority


def _claiming_groups() -> list[tuple[Json, Json]]:
    compiled = _pinned_authority()
    deployments = {row["deploymentId"]: row for row in compiled["deployments"]}
    return [
        (deployments["fixture-alpha"], group)
        for group in compiled["deploymentGroups"]
        if group["groupId"] == "fixture-alpha"
    ]


CLAIMING = _claiming_groups()


@pytest.fixture(autouse=True)
def _serve_pinned_authority(monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = load_runtime()
    runtime["compiled"] = _pinned_authority()
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)


class Lookup(BaseModel):
    key: str


LOOKUP = tool("lookup", "Look up one fixture key.", parameters=Lookup)


def _upstream(request: httpx2.Request) -> httpx2.Response:
    body: Json = json.loads(request.content)
    usage = {"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3}
    if not body.get("stream"):
        return httpx2.Response(
            200,
            json={
                "id": "fixture-upstream",
                "model": body["model"],
                "choices": [
                    {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
                ],
                "usage": usage,
            },
        )
    packets: list[Json] = [
        {"choices": [{"index": 0, "delta": {"content": "ready"}, "finish_reason": None}]},
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
        {"choices": [], "usage": usage},
    ]
    return httpx2.Response(
        200,
        headers={"content-type": "text/event-stream"},
        text="".join("data: " + json.dumps(packet) + "\n\n" for packet in packets)
        + "data: [DONE]\n\n",
    )


async def _invoke(
    router: ManagedEngine, request: Json, policy: FidelityPolicy | None, stream: bool
) -> FidelityDecision:
    if not stream:
        response = await helper_lane(
            router,
            ChatRequest.model_validate(request).model,
            CallOptions(fidelity=policy),
            deadline=CallDeadline(None, None),
        ).chat(ChatRequest.model_validate(request), None)
        assert response.text == "ready" and response.usage.total_tokens == 3
        assert response.fidelity is not None
        return response.fidelity
    events = [
        event
        async for event in helper_lane(
            router,
            ChatRequest.model_validate(request).model,
            CallOptions(fidelity=policy),
            deadline=CallDeadline(None, None),
        ).stream(ChatRequest.model_validate(request), None, None)
    ]
    assert "".join(event.text or "" for event in events) == "ready"
    assert any(event.finish_reason == "stop" for event in events)
    assert any(event.usage and event.usage.total_tokens == 3 for event in events)
    return next(event.fidelity for event in events if event.fidelity is not None)


@pytest.mark.parametrize("deployment,group", CLAIMING, ids=[g["groupId"] for _, g in CLAIMING])
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    ("policy", "effort"),
    # max is outside the claiming Groups' Chat effort domains: the pin, not
    # domain admission, decides these requests.
    [(None, None), ("best_effort", "max"), ("strict", None), ("strict", "max")],
)
async def test_reviewed_tools_effort_pin_precedes_domain_admission(
    deployment: Json, group: Json, stream: bool, policy: FidelityPolicy | None, effort: str | None
) -> None:
    if effort is not None:
        domains = {
            item["parameterDomainId"]: item["domain"]
            for item in _pinned_authority()["parameterDomainDefinitions"]
        }
        efforts = [
            domains[parameter["parameterDomainId"]]
            for binding in single_wire_operation(group)["effectiveBehaviorBindings"]
            for parameter in binding["parameterBindings"]
            if parameter["parameterId"] == "reasoning.effort"
        ]
        assert efforts and all(effort not in domain["values"] for domain in efforts)
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return _upstream(request)

    request: Json = {
        "model": group["publicModelId"],
        "messages": [{"role": "user", "content": "Look up a fixture key."}],
        "tools": [LOOKUP],
        "maxOutputTokens": 128,
    }
    if effort is not None:
        request["reasoning"] = {"effort": effort}
    original = copy.deepcopy(request)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={deployment["credentialResolverRef"]["reference"]: "fixture"},
            http_client=client,
        ) as router:
            if policy == "strict":
                with pytest.raises(FidelityError) as caught:
                    await _invoke(router, request, policy, stream)
                assert [(issue.code, issue.path) for issue in caught.value.issues] == [
                    (CODE, "$.reasoning.effort")
                ]
                assert caught.value.phase == "request"
            else:
                assert (
                    single_wire_operation(group)["fidelityAdmission"]["defaultMode"]
                    == "best_effort"
                )
                decision = await _invoke(router, request, policy, stream)
                assert decision.policy == "best_effort" and decision.fidelity == "lossy_transform"
                assert len(decision.degradations) == 1
                loss = decision.degradations[0]
                assert loss.reasoning is not None
                assert loss.reasoning.requested.effort == effort
                assert loss.reasoning.effective.effort == "none"
                assert (loss.code, loss.path, loss.action, loss.source, loss.target) == (
                    CODE,
                    "$.reasoning.effort",
                    "approximate",
                    effort or "provider_default",
                    "none",
                )
    assert request == original
    assert len(sent) == (0 if policy == "strict" else 1)
    if sent:
        assert sent[0]["model"] == deployment["upstreamModelId"]
        assert sent[0]["reasoning_effort"] == "none"


@pytest.mark.parametrize("deployment,group", CLAIMING, ids=[g["groupId"] for _, g in CLAIMING])
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("with_tools", [False, True])
async def test_explicit_none_and_no_tools_remain_native(
    deployment: Json, group: Json, stream: bool, with_tools: bool
) -> None:
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return _upstream(request)

    request: Json = {
        "model": group["publicModelId"],
        "messages": [{"role": "user", "content": "hello"}],
        "maxOutputTokens": 128,
    }
    if with_tools:
        request.update(tools=[LOOKUP], reasoning={"effort": "none"})
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={deployment["credentialResolverRef"]["reference"]: "fixture"},
            http_client=client,
        ) as router:
            decision = await _invoke(router, request, "strict", stream)
    assert len(sent) == 1 and decision.degradations == [] and decision.fidelity == "native"
    if with_tools:
        assert sent[0]["reasoning_effort"] == "none"
    else:
        assert "reasoning_effort" not in sent[0]


@pytest.mark.parametrize("stream", [False, True])
async def test_tool_history_without_declarations_still_requires_the_member_pin(
    stream: bool,
) -> None:
    deployment, group = CLAIMING[0]
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return _upstream(request)

    request: Json = {
        "model": group["publicModelId"],
        "messages": [
            {"role": "user", "content": "look up a fixture"},
            {
                "role": "assistant",
                "content": "",
                "toolCalls": [{"id": "call_fixture", "name": "lookup", "arguments": {"key": "x"}}],
            },
            {"role": "tool", "toolCallId": "call_fixture", "content": "found"},
        ],
        "maxOutputTokens": 128,
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={deployment["credentialResolverRef"]["reference"]: "fixture"},
            http_client=client,
        ) as router:
            decision = await _invoke(router, request, None, stream)
    assert len(sent) == 1 and sent[0]["reasoning_effort"] == "none"
    assert [message["role"] for message in sent[0]["messages"]] == ["user", "assistant", "tool"]
    assert sent[0]["messages"][1]["tool_calls"][0]["id"] == "call_fixture"
    assert sent[0]["messages"][2]["tool_call_id"] == "call_fixture"
    assert [loss.code for loss in decision.degradations] == [CODE]


@pytest.mark.parametrize("claim", [False, True])
async def test_the_effort_domain_cannot_substitute_for_member_claim_and_group_approval(
    monkeypatch: pytest.MonkeyPatch, claim: bool
) -> None:
    runtime = load_runtime()
    runtime["compiled"] = _pinned_authority()
    deployment, group = copy.deepcopy(CLAIMING[0])
    member = next(
        item
        for item in runtime["compiled"]["deployments"]
        if item["deploymentId"] == deployment["deploymentId"]
    )
    if not claim:
        for operation in member["operations"]:
            operation["fidelityAdmission"]["degradationDecisions"] = [
                value
                for value in operation["fidelityAdmission"]["degradationDecisions"]
                if value["degradationId"] != PIN
            ]
    else:
        target = next(
            item
            for item in runtime["compiled"]["deploymentGroups"]
            if item["groupId"] == group["groupId"]
        )
        single_wire_operation(target)["fidelityAdmission"]["degradationDecisions"] = []
        # A Group approves what its members claim within its projection's ceiling, so the
        # approval is withheld at the ceiling.
        ceiling = target["projectionContract"]["fidelityCeiling"]
        ceiling["allowedDegradationIds"] = [
            value for value in ceiling["allowedDegradationIds"] if value != PIN
        ]
    # Invented policy controls retain the same reviewed effort domains and
    # native carrier; only the member claim or Group approval is absent.
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return _upstream(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={deployment["credentialResolverRef"]["reference"]: "fixture"},
            http_client=client,
        ) as router:
            request: Json = {
                "model": group["publicModelId"],
                "messages": [{"role": "user", "content": "hello"}],
                "tools": [LOOKUP],
                "maxOutputTokens": 128,
            }
            if claim:
                with pytest.raises(FidelityError) as caught:
                    await _invoke(router, request, "best_effort", False)
                assert caught.value.issues[0].path == "$.reasoning.effort"
            else:
                decision = await _invoke(router, request, "best_effort", False)
                assert decision.degradations == []
    assert len(sent) == (0 if claim else 1)
    if sent:
        assert "reasoning_effort" not in sent[0]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    ("effort", "expected_source"),
    [
        (None, "null"),
        (1.0, "1"),
        (-0.0, "0"),
        (1e-7, "1e-7"),
        (1e-6, "0.000001"),
        (1e20, "100000000000000000000"),
        (1e21, "1e+21"),
    ],
)
async def test_canonical_numeric_and_null_effort_reports_preserve_ecmascript_sources(
    stream: bool, effort: float | None, expected_source: str
) -> None:
    deployment, group = CLAIMING[0]
    authority = _pinned_authority()
    selected = next(
        value for value in authority["deploymentGroups"] if value["groupId"] == group["groupId"]
    )
    # Give the reviewed Chat Group an independent public address so the
    # canonical Responses facade selects this exact member and its policy.
    selected["publicModelId"] = "fixture-reviewed-tool-effort"
    authority["contentDigest"] = content_digest(
        authority["schemaVersion"] + "/content",
        {key: value for key, value in authority.items() if key != "contentDigest"},
    )
    request = CanonicalResponseRequest.model_validate(
        {
            "model": selected["publicModelId"],
            "input": "Look up a fixture key.",
            "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}],
            "reasoning": {"effort": effort},
            "maxOutputTokens": 128,
        }
    )
    original = request.model_dump(by_alias=True, exclude_unset=True)
    sent: list[Json] = []
    observed: list[Json] = []

    def upstream(value: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(value.content))
        return _upstream(value)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={deployment["credentialResolverRef"]["reference"]: "fixture"},
            authority=authority,
            observer=observed.append,
            http_client=client,
        ) as router:
            if stream:
                events = [event async for event in router.stream(request, CallOptions())]
                assert events[-1].type == "response.completed"
                response = events[-1].response
                assert response is not None
            else:
                response = await router.create(request, CallOptions())
            assert output_text(response) == "ready"
    assert request.model_dump(by_alias=True, exclude_unset=True) == original
    assert len(sent) == 1 and sent[0]["reasoning_effort"] == "none"
    completed = [event for event in observed if event["stage"] == "completion"]
    assert len(completed) == 1
    losses = completed[0]["result"]["fidelity"]["degradations"]
    assert [(loss["code"], loss["path"], loss["source"]) for loss in losses] == [
        (CODE, "$.reasoning.effort", expected_source)
    ]


@pytest.mark.parametrize("deployment,group", CLAIMING, ids=[g["groupId"] for _, g in CLAIMING])
@pytest.mark.parametrize("helper", ["run", "run_stream"])
async def test_orchestration_keeps_explicit_strict_member_policy_before_any_side_effect(
    deployment: Json, group: Json, helper: Literal["run", "run_stream"]
) -> None:
    sent: list[Json] = []
    executed: list[Lookup] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return _upstream(request)

    def execute(arguments: Lookup) -> str:
        executed.append(arguments)
        raise AssertionError("strict admission must precede tool execution")

    executable = tool("lookup", "Look up one fixture key.", parameters=Lookup, execute=execute)
    request = ChatRequest.model_validate(
        {
            "model": group["publicModelId"],
            "messages": [
                {"role": "user", "content": "Look up a fixture key."},
                {
                    "role": "assistant",
                    "content": "",
                    "toolCalls": [
                        {"id": "call_fixture", "name": "lookup", "arguments": {"key": "x"}}
                    ],
                },
                {"role": "tool", "toolCallId": "call_fixture", "content": "found"},
            ],
            "tools": [executable],
        }
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={deployment["credentialResolverRef"]["reference"]: "fixture"},
            http_client=client,
        ) as router:
            with pytest.raises(FidelityError) as caught:
                if helper == "run":
                    await run_tools(
                        router,
                        request.messages,
                        model=request.model,
                        tools=[executable],
                        fidelity="strict",
                    )
                else:
                    _ = [
                        event
                        async for event in stream_tools(
                            router,
                            request.messages,
                            model=request.model,
                            tools=[executable],
                            fidelity="strict",
                        )
                    ]
    assert caught.value.phase == "request"
    assert [(issue.code, issue.path) for issue in caught.value.issues] == [
        (CODE, "$.reasoning.effort")
    ]
    assert sent == [] and executed == []
