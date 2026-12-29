"""The Router refuses the tools and choices xAI does not serve, and omits those that ask nothing."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import load_runtime
from tokedex.core.ir import FidelityError, FidelityPolicy
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]
FUNCTION: Json = {"type": "function", "name": "a", "parameters": {"type": "object"}}
CUSTOM: Json = {"type": "custom", "name": "a"}
OTHER: Json = {**FUNCTION, "name": "b"}
POLICIES: tuple[FidelityPolicy, ...] = ("strict", "best_effort")


def _model() -> str:
    """A Responses model only xAI serves, with functions, custom tools and web search."""
    return next(
        group["publicModelId"]
        for group in load_runtime()["compiled"]["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.responses"
        and [wire["continuationDomainId"] for wire in group["operations"]]
        == ["xai.responses.conversation"]
        and len(group["deploymentIds"]) == 1
        and {"custom-tool-as-string-function", "translate-hosted-web-search"}
        <= {
            rule["degradationId"]
            for rule in group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
        }
    )


async def _send(policy: FidelityPolicy, stream: bool, **fields: Any) -> tuple[list[Json], Any]:
    """What reaches xAI, and what the Router refused. Only the call names the policy."""
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        sent.append(body)
        response: Json = {"id": "resp_1", "model": "fixture", "status": "completed", "output": []}
        if not body.get("stream"):
            return httpx2.Response(200, json=response)
        created = {"type": "response.created", "response": {**response, "status": "in_progress"}}
        completed = {"type": "response.completed", "response": response}
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="".join(f"data: {json.dumps(event)}\n\n" for event in (created, completed)),
        )

    request: Json = {"model": _model(), "input": "Hi", **fields}
    options = CallOptions(fidelity=policy)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials=lambda name: None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key",
            http_client=client,
        ) as router:
            try:
                if stream:
                    async for _ in router.stream(request, options):
                        pass
                else:
                    await router.create(request, options)
            except FidelityError as error:
                return sent, [(issue.path, issue.feature) for issue in error.issues]
    return sent, None


@pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])
@pytest.mark.parametrize("policy", POLICIES)
async def test_a_choice_among_allowed_tools_is_not_sent(
    policy: FidelityPolicy, stream: bool
) -> None:
    choice = {"type": "allowed_tools", "mode": "auto", "tools": [{"type": "function", "name": "a"}]}
    sent, refused = await _send(policy, stream, tools=[FUNCTION, OTHER], toolChoice=choice)
    assert refused == [("$.toolChoice", "allowed_tools tool choice")]
    assert sent == []


@pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])
@pytest.mark.parametrize(
    ("policy", "tools"),
    [
        ("strict", [FUNCTION, FUNCTION]),
        ("best_effort", [FUNCTION, FUNCTION]),
        ("best_effort", [FUNCTION, CUSTOM]),
        ("best_effort", [CUSTOM, FUNCTION]),
        ("best_effort", [CUSTOM, CUSTOM]),
    ],
)
async def test_two_tools_with_one_name_are_refused_at_the_second(
    policy: FidelityPolicy, tools: list[Json], stream: bool
) -> None:
    sent, refused = await _send(policy, stream, tools=tools)
    assert refused == [("$.tools[1].name", "tool name declared twice")]
    assert sent == []


@pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])
async def test_a_named_custom_tool_and_a_plain_web_search_are_still_sent(stream: bool) -> None:
    named = {"type": "custom", "name": "a"}
    sent, refused = await _send("best_effort", stream, tools=[CUSTOM, OTHER], toolChoice=named)
    assert refused is None
    assert [(tool["type"], tool["name"]) for tool in sent[0]["tools"]] == [
        ("function", "a"),
        ("function", "b"),
    ]
    assert sent[0]["tool_choice"] == {"type": "function", "name": "a"}
    sent, refused = await _send("best_effort", stream, tools=[OTHER, {"type": "web_search"}])
    assert refused is None
    assert [tool["type"] for tool in sent[0]["tools"]] == ["function", "web_search"]


@pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])
@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("declared", [{}, {"tools": []}], ids=["no list", "an empty list"])
async def test_an_auto_choice_and_the_parallel_switch_are_left_out_without_tools(
    declared: Json, policy: FidelityPolicy, stream: bool
) -> None:
    unused: Json = {"toolChoice": "auto", "parallelToolCalls": True}
    sent, refused = await _send(policy, stream, **declared, **unused)
    assert refused is None
    assert sent[0].get("tools") == declared.get("tools")
    assert not {"tool_choice", "parallel_tool_calls"} & sent[0].keys()


@pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])
@pytest.mark.parametrize("policy", POLICIES)
async def test_the_choice_and_parallel_switch_are_sent_beside_a_tool(
    policy: FidelityPolicy, stream: bool
) -> None:
    sent, refused = await _send(
        policy, stream, tools=[FUNCTION], toolChoice="auto", parallelToolCalls=True
    )
    assert refused is None
    assert sent[0]["tool_choice"] == "auto"
    assert sent[0]["parallel_tool_calls"] is True
