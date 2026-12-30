"""Public routing honors compiled enablement, capacity and semantic-loss approval."""

from __future__ import annotations

import copy
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, grant_degradation, omit_installed_router_rows

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core.ir import CanonicalResponse, FidelityError, FidelityPolicy
from tokedex.engine.errors import GatewayError
from tokedex.engine.runtime import CallOptions
from tokedex.engine.token_count import estimate_input_tokens, prefer_context_fits

Json = dict[str, Any]


@pytest.fixture
def authority(monkeypatch: pytest.MonkeyPatch) -> Json:
    runtime = load_runtime()
    compiled: Json = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    for definitions in ("behaviorContractDefinitions", "parameterDomainDefinitions"):
        compiled[definitions] = copy.deepcopy(runtime["compiled"][definitions])
    native = next(
        deployment
        for deployment in runtime["compiled"]["deployments"]
        if deployment["providerId"] == "openai"
        and any(op["providerDialectId"] == "openai.responses" for op in deployment["operations"])
    )
    native_group = next(
        group
        for group in runtime["compiled"]["deploymentGroups"]
        if group["clientDialectId"] == "openai.responses"
        and native["deploymentId"] in group["deploymentIds"]
    )
    operation = next(
        op for op in native["operations"] if op["providerDialectId"] == "openai.responses"
    )
    deployments: list[Json] = []
    for invented in compiled["deployments"]:
        deployment = copy.deepcopy(native)
        deployment.update(
            {
                key: invented[key]
                for key in ("deploymentId", "modelId", "endpointId", "upstreamModelId", "limits")
            }
        )
        deployment["operations"] = [copy.deepcopy(operation)]
        deployments.append(deployment)
    compiled["deployments"] = deployments
    for group in compiled["deploymentGroups"]:
        group["clientDialectId"] = "openai.responses"
        group["projectionContract"] = copy.deepcopy(native_group["projectionContract"])
        group["continuationPolicyId"] = native_group["continuationPolicyId"]
        group["operations"] = copy.deepcopy(native_group["operations"])
        single_wire_operation(group)["fidelityAdmission"] = {
            "defaultMode": "strict",
            "requestModes": ["strict", "best_effort"],
            "degradationDecisions": [],
        }
        group["capabilities"] = list(native_group["capabilities"])
    # The engine loader seam supplies invented models with reviewed protocol
    # operations, so these tests exercise Router without replacing production authority.
    runtime["compiled"] = compiled
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return compiled


def _without_capability(authority: Json, group: Json, capability: str) -> None:
    behavior_ids = {
        item["behaviorContractId"]
        for item in authority["behaviorContractDefinitions"]
        if item["capabilityId"] == capability
    }
    group["capabilities"] = [value for value in group["capabilities"] if value != capability]
    single_wire_operation(group)["effectiveBehaviorBindings"] = [
        value
        for value in single_wire_operation(group)["effectiveBehaviorBindings"]
        if value["behaviorContractId"] not in behavior_ids
    ]


def _upstream(request: httpx2.Request) -> httpx2.Response:
    body: Json = json.loads(request.content)
    response: Json = {
        "id": "native_fixture",
        "model": body["model"],
        "status": "completed",
        "output": [],
        "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
    }
    if not body.get("stream"):
        return httpx2.Response(200, json=response)
    packets = [
        {"type": "response.created", "response": {**response, "status": "in_progress"}},
        {"type": "response.completed", "response": response},
    ]
    return httpx2.Response(
        200,
        headers={"content-type": "text/event-stream"},
        text="".join("data: " + json.dumps(value) + "\n\n" for value in packets),
    )


async def _invoke(
    router: ManagedEngine, request: Json, policy: FidelityPolicy, stream: bool
) -> CanonicalResponse:
    options = CallOptions(fidelity=policy)
    if not stream:
        return await router.create(request, CallOptions(fidelity=options.fidelity))
    events = [
        event async for event in router.stream(request, CallOptions(fidelity=options.fidelity))
    ]
    assert events[-1].type == "response.completed" and events[-1].response is not None
    return events[-1].response


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("enabled", [False, True])
async def test_capability_routes_never_dispatch_a_disabled_target_group(
    authority: Json, enabled: bool, stream: bool
) -> None:
    source, target = authority["deploymentGroups"][:2]
    _without_capability(authority, source, "input.file")
    source["routing"]["capabilityRoutes"] = [
        {"capabilityId": "input.file", "groupId": target["groupId"]}
    ]
    target["enabled"] = enabled
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return _upstream(request)

    request: Json = {
        "model": source["publicModelId"],
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_file",
                        "source": {
                            "type": "base64",
                            "mediaType": "application/pdf",
                            "data": "JVBERi0xLjQ=",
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
            if enabled:
                await _invoke(router, request, "strict", stream)
            else:
                with pytest.raises(FidelityError) as caught:
                    await _invoke(router, request, "strict", stream)
                assert caught.value.phase == "request"
    assert [body["model"] for body in sent] == (["fixture-beta"] if enabled else [])


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("maximum", [4096, 4097, 8193])
async def test_compiled_output_capacity_skips_insufficient_members_before_dispatch(
    authority: Json, maximum: int, policy: FidelityPolicy, stream: bool
) -> None:
    authority["deployments"][1]["limits"]["maxOutputTokens"] = 8192
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        sent.append(body)
        ceiling = 4096 if body["model"] == "fixture-alpha" else 8192
        if body["max_output_tokens"] > ceiling:
            return httpx2.Response(400, json={"error": {"message": "output exceeds capacity"}})
        return _upstream(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            request = {"model": "fixture-fallback", "input": "hello", "maxOutputTokens": maximum}
            if maximum > 8192:
                with pytest.raises(FidelityError) as caught:
                    await _invoke(router, request, policy, stream)
                assert caught.value.phase == "request"
                assert all(issue.path == "$.maxOutputTokens" for issue in caught.value.issues)
            else:
                await _invoke(router, request, policy, stream)
    expected = [] if maximum > 8192 else ["fixture-alpha" if maximum == 4096 else "fixture-beta"]
    assert [body["model"] for body in sent] == expected
    assert all(body["max_output_tokens"] == maximum for body in sent)


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("approved", [False, True])
@pytest.mark.parametrize("declared", [False, True])
async def test_namespaced_history_is_flattened_only_with_its_declaration_and_reported_once(
    authority: Json, declared: bool, approved: bool, policy: FidelityPolicy, stream: bool
) -> None:
    group = authority["deploymentGroups"][0]
    _without_capability(authority, group, "tools.namespace")
    if approved:
        grant_degradation(
            authority,
            group,
            {
                "degradationId": "flatten-tool-namespace",
                "action": "approximate",
                "when": {
                    "canonicalPath": "$.tools",
                    "semanticFeatureId": "operational.tool-namespace",
                },
                "resultContract": {
                    "kind": "reported-degradation",
                    "reportCode": "provider.degradation.fixture.namespace_flattened",
                },
            },
            replace=True,
        )
    sent: list[Json] = []
    observed: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return _upstream(request)

    request: Json = {
        "model": group["publicModelId"],
        "input": [
            {
                "type": "function_call",
                "assistantMessageId": "turn_fixture",
                "callId": "call_fixture",
                "callIdSource": "provider",
                "namespace": "workspace",
                "name": "lookup",
                "arguments": "{}",
            },
            {
                "type": "function_call_output",
                "callId": "call_fixture",
                "namespace": "workspace",
                "name": "lookup",
                "output": "found",
            },
        ],
    }
    if declared:
        lookup = {"type": "function", "name": "lookup", "parameters": {"type": "object"}}
        request["tools"] = [
            {"type": "namespace", "config": {"name": "workspace", "tools": [lookup]}}
        ]
    # A same-protocol Group flattens a namespace it reviews, and history only alongside one.
    allowed = declared and approved and policy == "best_effort"
    # Best effort sends an earlier call of a tool this turn doesn't offer as text.
    as_text = not declared and not approved and policy == "best_effort"
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client, observer=observed.append
        ) as router:
            if allowed or as_text:
                await _invoke(router, request, policy, stream)
            elif declared and approved:
                with pytest.raises(GatewayError) as strict:
                    await _invoke(router, request, policy, stream)
                assert getattr(strict.value, "code", None) == "tool-requires-best-effort"
                assert getattr(strict.value, "path", None) == "$.tools[0]"
            else:
                with pytest.raises(FidelityError) as caught:
                    await _invoke(router, request, policy, stream)
                assert caught.value.phase == "request"
                assert [issue.path for issue in caught.value.issues] == [
                    "$.tools[0]" if declared else "$.input[0]"
                ]
    assert len(sent) == (1 if allowed or as_text else 0)
    if as_text:
        assert {item.get("type", "message") for item in sent[0]["input"]} == {"message"}
        assert "found" in json.dumps(sent[0]["input"])
    if allowed:
        assert sent[0]["tools"][0]["name"] == "workspace__lookup"
        assert sent[0]["input"][0]["name"] == "workspace__lookup"
        assert all("namespace" not in item for item in sent[0]["input"])
        completion = next(event for event in observed if event["stage"] == "completion")
        decision = completion["result"]["fidelity"]
        assert decision["fidelity"] == "lossy_transform"
        assert [(loss["path"], loss["code"]) for loss in decision["degradations"]] == [
            ("$.tools", "provider.degradation.fixture.namespace_flattened")
        ]


@pytest.mark.parametrize("unknown_admits", [True, False])
async def test_only_an_eligible_unknown_window_suppresses_context_preference(
    authority: Json, unknown_admits: bool
) -> None:
    alpha, beta = authority["deployments"]
    alpha["limits"]["contextWindowTokens"] = 5
    beta["limits"]["contextWindowTokens"] = 4096
    unknown = copy.deepcopy(alpha)
    unknown["deploymentId"] = "fixture-unknown"
    unknown["upstreamModelId"] = "fixture-unknown"
    unknown["limits"].pop("contextWindowTokens")
    unknown["limits"]["maxOutputTokens"] = 32 if unknown_admits else 8
    group = authority["deploymentGroups"][-1]
    group["deploymentIds"].append(unknown["deploymentId"])
    group["routing"]["maxTotalNativeAttempts"] = 1
    authority["deployments"].append(unknown)
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        return _upstream(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            await router.create(
                {"model": group["publicModelId"], "input": "😀", "maxOutputTokens": 16}
            )
    assert sent == [alpha["upstreamModelId"] if unknown_admits else beta["upstreamModelId"]]


_QUESTION = "Distinct text input 0123456789. " * 20
_IMAGE: Json = {
    "type": "input_image",
    "source": {"type": "url", "url": "https://fixture.invalid/fit.png"},
}
_REASONING: Json = {
    "type": "reasoning",
    "assistantMessageId": "msg_fit",
    "content": [{"type": "reasoning_text", "text": "Look it up."}],
    "summary": [{"type": "summary_text", "text": "Lookup."}],
}


def _tool_history(content: str | list[Json], *more: Json) -> Json:
    return {
        "model": "fixture",
        "maxOutputTokens": 7,
        "input": [
            {"type": "message", "role": "user", "content": content},
            *more,
            {
                "type": "function_call",
                "callId": "call_fit",
                "callIdSource": "provider",
                "name": "lookup",
                "arguments": '{"key":"fit"}',
                "assistantMessageId": "msg_fit",
            },
            {
                "type": "function_call_output",
                "callId": "call_fit",
                "output": "Distinct tool output.",
            },
        ],
        "tools": [
            {
                "type": "function",
                "name": "lookup",
                "parameters": {"type": "object", "properties": {"key": {"type": "string"}}},
            }
        ],
    }


@pytest.mark.parametrize("image", [False, True])
async def test_context_preference_counts_tool_call_history_as_text_but_not_an_image_beside_it(
    authority: Json, image: bool
) -> None:
    alpha, beta = authority["deployments"]
    required = estimate_input_tokens(_tool_history(_QUESTION)) + 7
    # Only beta fits once the output reserve is counted; with an image the size
    # is unknown, so authored order stands.
    alpha["limits"]["contextWindowTokens"] = required - 1
    beta["limits"]["contextWindowTokens"] = required + 10_000
    group = authority["deploymentGroups"][-1]
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        return _upstream(request)

    request = _tool_history(
        [{"type": "input_text", "text": _QUESTION}, _IMAGE] if image else _QUESTION
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            await router.create({**request, "model": group["publicModelId"]})
    assert sent == [(alpha if image else beta)["upstreamModelId"]]


def test_context_preference_reads_text_tool_call_and_reasoning_history_never_media_or_state() -> (
    None
):
    required = estimate_input_tokens(_tool_history(_QUESTION)) + 7
    # The second window fits any of these requests; the first fits none of them.
    windows = (required - 1, required + 10_000)

    def fitted(request: Json) -> list[str]:
        members: list[Json] = [
            {"deploymentId": f"fixture-{index}", "limits": {"contextWindowTokens": window}}
            for index, window in enumerate(windows)
        ]
        prefer_context_fits(request, members, lambda _member: True)
        return [member["deploymentId"] for member in members]

    assert fitted(_tool_history(_QUESTION)) == ["fixture-1"]
    assert fitted(_tool_history(_QUESTION, _REASONING)) == ["fixture-1"]
    signed = {"type": "google.thought_signature", "signature": "b3BhcXVl", "encoding": "base64"}
    for opaque in (
        _tool_history([{"type": "input_text", "text": _QUESTION}, _IMAGE]),
        _tool_history(_QUESTION, {**_REASONING, "encryptedContent": "opaque"}),
        _tool_history(
            _QUESTION,
            {**_REASONING, "content": [{**_REASONING["content"][0], "providerState": [signed]}]},
        ),
        _tool_history(
            _QUESTION,
            {"type": "function_call_output", "callId": "call_earlier", "output": [_IMAGE]},
        ),
    ):
        assert fitted(opaque) == ["fixture-0", "fixture-1"]


@pytest.mark.parametrize("check_ownership", [False, True])
async def test_shared_fallback_groups_are_inspected_only_as_needed(
    authority: Json, check_ownership: bool
) -> None:
    inspected: list[str] = []

    class ObservedRules(list[Json]):
        def __init__(self, group_id: str, rules: list[Json]):
            super().__init__(rules)
            self.group_id = group_id

        def __iter__(self) -> Iterator[Json]:
            inspected.append(self.group_id)
            return super().__iter__()

    groups = [
        (name, copy.deepcopy(authority["deploymentGroups"][0]))
        for name in ("root", "unavailable", "limited", "shared")
    ]
    edges = {
        "root": [("provider-unavailable", "unavailable"), ("rate-limited", "limited")],
        "unavailable": [("provider-unavailable", "shared")],
        "limited": [("provider-unavailable", "shared")],
    }
    for name, group in groups:
        group["groupId"] = group["publicModelId"] = name
        group["routing"]["fallbackRules"] = ObservedRules(
            name,
            [
                {"failureClassId": failure, "fallbackGroupIds": [target]}
                for failure, target in edges.get(name, [])
            ],
        )
        if name in edges:
            group["routing"]["maxRequestNativeAttempts"] = 3 if name == "root" else 2
    authority["deploymentGroups"] = [group for _, group in groups]

    request: Json = {"model": "root", "input": "hello"}
    if check_ownership:
        request["input"] = [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_file",
                        "source": {"type": "file_id", "fileId": "fixture", "provider": "openai"},
                    }
                ],
            }
        ]
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(_upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as router:
            inspected.clear()
            await _invoke(router, request, "strict", False)
    assert sorted(inspected) == (sorted(name for name, _ in groups) if check_ownership else [])
