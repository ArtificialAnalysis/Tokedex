"""Two tools with one name are refused through the Router before a Messages provider is called."""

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


def _model() -> str:
    """A Responses model only Messages providers serve, with functions and custom tools."""
    return next(
        group["publicModelId"]
        for group in load_runtime()["compiled"]["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.responses"
        and {wire["providerDialectId"] for wire in group["operations"]} == {"anthropic.messages"}
        and len(group["deploymentIds"]) == 1
        and "custom-tool-as-string-function"
        in {
            rule["degradationId"]
            for wire in group["operations"]
            for rule in wire["fidelityAdmission"]["degradationDecisions"]
        }
    )


async def _send(policy: FidelityPolicy, stream: bool, *tools: Json) -> tuple[list[Json], Any]:
    """What reaches the provider, and what the Router refused."""
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        sent.append(body)
        message: Json = {
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": body["model"],
            "content": [],
            "stop_reason": "end_turn",
            "stop_sequence": None,
            "usage": {"input_tokens": 1, "output_tokens": 1},
        }
        if not body.get("stream"):
            return httpx2.Response(200, json=message)
        ended = {"stop_reason": "end_turn", "stop_sequence": None}
        events: list[Json] = [
            {"type": "message_start", "message": {**message, "stop_reason": None}},
            {"type": "message_delta", "delta": ended, "usage": {"output_tokens": 1}},
            {"type": "message_stop"},
        ]
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events),
        )

    request: Json = {"model": _model(), "input": "Hi", "tools": list(tools)}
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
    sent, refused = await _send(policy, stream, *tools)
    assert refused == [("$.tools[1].name", "tool name declared twice")]
    assert sent == []


@pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])
@pytest.mark.parametrize("first", [FUNCTION, CUSTOM], ids=["function", "custom"])
async def test_tools_whose_names_differ_are_still_sent(first: Json, stream: bool) -> None:
    sent, refused = await _send("best_effort", stream, first, OTHER)
    assert refused is None
    assert [tool["name"] for tool in sent[0]["tools"]] == ["a", "b"]
