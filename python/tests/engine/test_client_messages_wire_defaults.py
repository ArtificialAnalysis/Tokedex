"""Compiled Messages defaults come from the selected deployment's reviewed wire facts."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import content_digest, load_runtime
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]


def _credential(name: str) -> str | None:
    return None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"


def _inventory() -> list[tuple[Json, Json]]:
    compiled = load_runtime()["compiled"]
    deployments = {entry["deploymentId"]: entry for entry in compiled["deployments"]}
    return [
        (group, deployments[group["deploymentIds"][0]])
        for group in compiled["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "anthropic.messages"
        and len(group["deploymentIds"]) == 1
        and "messagesWire" in deployments[group["deploymentIds"][0]].get("native", {})
    ]


INVENTORY = [
    (group, deployment, off)
    for group, deployment in _inventory()
    for off in [False, True]
    if not off or deployment["native"]["messagesWire"].get("omittedReasoning") == "adaptive"
]


@pytest.mark.parametrize(
    "group,deployment,off",
    INVENTORY,
    ids=[group["groupId"] + ("/off" if off else "/default") for group, _, off in INVENTORY],
)
@pytest.mark.parametrize("streamed", [False, True])
async def test_compiled_messages_omitted_reasoning_and_caller_cache_placement(
    group: Json, deployment: Json, off: bool, streamed: bool
) -> None:
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        native = {
            "id": "msg_fixture",
            "type": "message",
            "role": "assistant",
            "model": deployment["upstreamModelId"],
            "content": [{"type": "text", "text": "ready"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 1, "output_tokens": 1},
        }
        if not streamed:
            return httpx2.Response(200, json=native)
        events = [
            {"type": "message_start", "message": {**native, "content": [], "stop_reason": None}},
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": ""},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "ready"},
            },
            {"type": "content_block_stop", "index": 0},
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn"},
                "usage": {"output_tokens": 1},
            },
            {"type": "message_stop"},
        ]
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="".join(f"data: {json.dumps(event)}\n\n" for event in events),
        )

    request: Json = {
        "model": "fixture-messages-wire",
        "input": [
            {
                "type": "message",
                "role": "system",
                "content": [{"type": "input_text", "text": "ordinary instruction"}],
            },
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "next"}],
            },
        ],
        "maxOutputTokens": 8192,
    }
    if "tools.function-roundtrip" in group["capabilities"]:
        request["tools"] = [
            {"type": "function", "name": "lookup", "parameters": {"type": "object"}}
        ]
    if off:
        request["reasoning"] = {"effort": "none"}
    authority = load_runtime()["compiled"]
    selected = next(
        entry for entry in authority["deploymentGroups"] if entry["groupId"] == group["groupId"]
    )
    selected["publicModelId"] = request["model"]
    authority["contentDigest"] = content_digest(
        authority["schemaVersion"] + "/content",
        {key: value for key, value in authority.items() if key != "contentDigest"},
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            authority=authority, credentials=_credential, http_client=client
        ) as router:
            if streamed:
                events = [event async for event in router.stream(request, CallOptions())]
                assert events[-1].type == "response.completed"
            else:
                result = await router.create(request, CallOptions())
                assert result.status == "completed"
    assert len(sent) == 1
    if off:
        assert sent[0].get("thinking") == {"type": "disabled"}
    elif deployment["native"]["messagesWire"].get("omittedReasoning") == "adaptive":
        assert sent[0].get("thinking") == {"type": "adaptive"}
    else:
        assert "thinking" not in sent[0]
    assert "cache_control" not in json.dumps(sent[0])
    assert request.get("reasoning") == ({"effort": "none"} if off else None)
