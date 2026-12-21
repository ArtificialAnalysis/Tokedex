"""The cached Responses search binding never authorizes access to the public web."""

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import load_provider_facts, load_runtime
from tokedex.codecs.canonical import RESPONSES, encode_request
from tokedex.codecs.hosted_search import hosted_search_path
from tokedex.codecs.public import responses_request
from tokedex.core.errors import ProviderError
from tokedex.core.ir import FidelityError, FidelityPolicy
from tokedex.engine.fidelity import project_request
from tokedex.engine.request_admission import required_tool_capabilities

Json = dict[str, Any]
CACHED = "tools.cached-web-search"
FULL = "tools.web-search"
SEARCH = {"type": "web_search", "external_web_access": False}
CALL = {"type": "web_search_call", "action": {"type": "search", "query": "fixture"}}


def test_only_protocol_owned_search_is_hosted() -> None:
    requests: list[Json] = [
        {"tools": [{"googleSearch": {}}]},
        {"tool_choice": {"type": "allowed_tools", "tools": [{"type": "web_search_preview"}]}},
        {"input": [CALL]},
        {"input": [{"type": "tool_search_output", "tools": [SEARCH]}]},
        {"messages": [{"content": [{"type": "web_search_tool_result"}]}]},
    ]
    for request in requests:
        assert hosted_search_path(request) is not None
    client: Json = {
        "tools": [
            {
                "type": "function",
                "name": "web_search",
                "parameters": {"properties": {"googleSearch": {}}},
            }
        ],
        "tool_choice": "none",
        "messages": [{"content": [{"type": "tool_use", "name": "web_search"}]}],
    }
    assert hosted_search_path(client) is None


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_search_history_alone_cannot_cross_an_unsupported_dialect(policy: FidelityPolicy) -> None:
    request = {"input": [CALL]}
    operation: Json = {"providerDialectId": "openai.chat-completions", "fidelityAdmission": {}}
    with pytest.raises(FidelityError, match="Choose a compatible model"):
        project_request(
            request,
            {"operation": operation},
            {"clientDialectId": RESPONSES, "operations": [operation]},
            operation,
            {FULL},
            policy,
            defaulted=False,
        )


@pytest.fixture
def cached_with_fallback(monkeypatch: pytest.MonkeyPatch) -> str:
    """Put a native cached-search route before one that needs an unavailable translation."""
    runtime = load_runtime()
    authority = runtime["compiled"]
    deployments = {d["deploymentId"]: d for d in authority["deployments"]}

    def find(provider: str) -> Json:
        return next(
            group
            for group in authority["deploymentGroups"]
            if group["enabled"]
            and group.get("addressable", True)
            and group["clientDialectId"] == RESPONSES
            and len(group["deploymentIds"]) == 1
            and deployments[group["deploymentIds"][0]]["providerId"] == provider
            and (provider != "openai" or CACHED in group["capabilities"])
        )

    root, backup = find("openai"), find("anthropic")
    root["routing"]["fallbackRules"] = [
        {"failureClassId": "provider-unavailable", "fallbackGroupIds": [backup["groupId"]]}
    ]
    root["routing"]["maxRequestNativeAttempts"] = root["totalNativeAttemptCeiling"] = 2
    authority["deploymentGroups"] = [root, backup]
    authority["deployments"] = [deployments[g["deploymentIds"][0]] for g in (root, backup)]
    authority["modelGroups"] = []
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: runtime)
    omit_installed_router_rows(monkeypatch)
    return str(root["publicModelId"])


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
async def test_cached_search_cannot_fall_back_or_be_lost_on_a_follow_up(
    cached_with_fallback: str, policy: FidelityPolicy
) -> None:
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        if len(sent) == 1:
            return httpx2.Response(503, json={"error": {"message": "fixture unavailable"}})
        return httpx2.Response(200, json={"id": "native", "status": "completed", "output": []})

    request = responses_request(
        {"model": cached_with_fallback, "input": "hello", "tools": [SEARCH], "tool_choice": "auto"}
    )
    request["fidelity"] = policy
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture", "ANTHROPIC_API_KEY": "fixture"},
            http_client=client,
        ) as engine,
    ):
        with pytest.raises(ProviderError) as unavailable:
            await engine.create({**request, "store": False})
        assert unavailable.value.data.status_code == 503
        assert len(sent) == 1
        first = await engine.create(request)
        follow_up = {**request, "input": "next", "previousResponseId": first.id}
        with pytest.raises(FidelityError, match="Choose a compatible model"):
            await engine.create({**follow_up, "toolChoice": "none"})
        assert len(sent) == 2
        await engine.create(follow_up)
    assert len(sent) == 3
    assert all(body["tools"] == [SEARCH] and body["tool_choice"] == "auto" for body in sent)
    assert sent[-1]["previous_response_id"] == "native"


@pytest.mark.parametrize("capability", [CACHED, FULL])
async def test_hosted_search_must_not_be_hidden_inside_tool_lookup(capability: str) -> None:
    authority = load_runtime()["compiled"]
    deployments = {d["deploymentId"]: d for d in authority["deployments"]}
    model = next(
        group["publicModelId"]
        for group in authority["deploymentGroups"]
        if group["enabled"]
        and group.get("addressable", True)
        and group["clientDialectId"] == RESPONSES
        and {capability, "tools.tool-search"}.issubset(group["capabilities"])
        and all(deployments[key]["providerId"] == "openai" for key in group["deploymentIds"])
    )
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json={"id": "native", "status": "completed", "output": []})

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        ManagedEngine(credentials={"OPENAI_API_KEY": "fixture"}, http_client=client) as engine,
    ):
        base: Json = {"model": model, "input": "hello", "store": False}
        members = {"tools": [{"type": "web_search"}]}
        for policy in ("strict", "best_effort"):
            for tool in (
                {"type": "tool_search", **members},
                {"type": "tool_search", "config": members},
            ):
                request = responses_request({**base, "tools": [tool]})
                with pytest.raises(FidelityError, match="Choose a compatible model"):
                    await engine.create({**request, "fidelity": policy})
        assert not sent
        tools = [{"type": "tool_search"}, SEARCH]
        await engine.create(responses_request({**base, "tools": tools}))
        assert [body["tools"] for body in sent] == [tools]


def _required(request: Json, capability: str = CACHED) -> set[str]:
    required, _ = required_tool_capabilities(
        request,
        load_provider_facts()["toolFamilies"],
        native_responses=True,
        capabilities={capability},
    )
    return set(required)


def test_native_search_keeps_cached_access_on_the_wire_and_in_history() -> None:
    tools = [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}, SEARCH]
    canonical = responses_request(
        {"model": "fixture", "input": "hello", "tools": tools, "tool_choice": "auto"}
    )
    operation: Json = {
        "providerDialectId": RESPONSES,
        "continuationDomainId": "openai.responses.conversation",
        "fidelityAdmission": {},
    }
    deployment = {"operation": operation, "upstreamModelId": "fixture"}
    group = {"operations": [operation], "clientDialectId": RESPONSES}
    for capability in (CACHED, FULL):
        request, losses = project_request(
            canonical, deployment, group, operation, {capability}, "strict", defaulted=False
        )
        assert not losses
        assert _required(request, capability) == {capability, "tools.function-roundtrip"}
        assert encode_request(request, deployment, load_provider_facts())["tools"] == tools
        assert _required({"input": [CALL]}, capability) == {capability}
    assert _required(canonical, "tools.function-roundtrip") == {FULL, "tools.function-roundtrip"}
    cached = canonical["tools"][1]
    assert _required({"tools": [cached], "toolChoice": None}) == {CACHED}
    replay = {"input": [{"type": "tool_search_output", "tools": [cached]}]}
    assert _required(replay) == {CACHED, "tools.tool-search"}


@pytest.mark.parametrize(
    "other",
    [
        {"type": "web_search"},
        {"type": "web_search", "external_web_access": True},
        {"type": "web_search", "external_web_access": None},
        {"type": "web_search_preview", "external_web_access": False},
    ],
)
def test_every_search_declaration_must_be_cached(other: Json) -> None:
    request = responses_request({"model": "fixture", "input": "hi", "tools": [other, SEARCH]})
    assert _required(request) == {FULL}
    replayed = request["tools"].pop(0)
    request["input"] = [{"type": "tool_search_output", "tools": [replayed]}]
    assert _required(request) == {FULL, "tools.tool-search"}


@pytest.mark.parametrize(
    "choice",
    [
        "none",
        "required",
        {"type": "web_search"},
        {"type": "allowed_tools", "mode": "auto", "tools": [{"type": "web_search"}]},
    ],
)
def test_only_automatic_choice_can_use_the_cached_binding(choice: object) -> None:
    request = responses_request({"model": "fixture", "input": "hi", "tools": [SEARCH]})
    assert FULL in _required({**request, "toolChoice": choice})
    assert FULL in _required({"input": [CALL], "toolChoice": choice})


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    "tool",
    [
        {"type": "web_search"},
        {"type": "web_search", "external_web_access": True},
        {"type": "web_search", "external_web_access": None},
        {"type": "web_search_preview"},
        {"type": "web_search_preview", "external_web_access": False},
    ],
)
def test_cache_only_member_cannot_project_live_or_preview_search(
    tool: Json, policy: FidelityPolicy
) -> None:
    request = responses_request({"model": "fixture", "input": "hello", "tools": [tool]})
    operation: Json = {
        "providerDialectId": RESPONSES,
        "continuationDomainId": "openai.responses.conversation",
        "fidelityAdmission": {},
    }
    deployment = {"operation": operation, "upstreamModelId": "fixture"}
    group = {"operations": [operation], "clientDialectId": RESPONSES}
    with pytest.raises(FidelityError):
        project_request(request, deployment, group, operation, {CACHED}, policy, defaulted=False)
    projected, losses = project_request(
        request, deployment, group, operation, {FULL}, policy, defaulted=False
    )
    assert projected["tools"] == request["tools"]
    assert not losses


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("choice", ["none", "auto"])
def test_declared_search_survives_with_its_choice_or_fails_before_dispatch(
    policy: FidelityPolicy, choice: str
) -> None:
    request = responses_request(
        {"model": "fixture", "input": "hi", "tools": [SEARCH], "tool_choice": choice}
    )
    operation: Json = {
        "providerDialectId": RESPONSES,
        "continuationDomainId": "openai.responses.conversation",
        "fidelityAdmission": {},
    }
    deployment = {"operation": operation, "upstreamModelId": "fixture"}
    group = {"operations": [operation], "clientDialectId": RESPONSES}
    for caps in [set[str](), {CACHED}, {FULL}, {FULL, "tools.hosted-tool-choice"}]:
        if not caps or (choice == "none" and "tools.hosted-tool-choice" not in caps):
            with pytest.raises(FidelityError, match="Choose a compatible model"):
                project_request(
                    request, deployment, group, operation, caps, policy, defaulted=False
                )
        else:
            projected, losses = project_request(
                request, deployment, group, operation, caps, policy, defaulted=False
            )
            assert not losses
            wire = encode_request(projected, deployment, load_provider_facts())
            assert wire["tools"] == [SEARCH]
            assert wire["tool_choice"] == choice
