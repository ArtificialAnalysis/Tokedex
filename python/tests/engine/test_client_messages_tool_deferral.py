"""Messages defer_loading reaches Anthropic, and every other target loads each tool eagerly."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import content_digest, load_runtime, single_wire_operation
from tokedex.codecs.public import messages_request
from tokedex.core.ir import FidelityDecision, FidelityError
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]

MESSAGES = "anthropic.messages"


def _body(model: str) -> Json:
    # Claude Code declares tools it would load on demand with defer_loading.
    return {
        "model": model,
        "max_tokens": 32,
        "messages": [{"role": "user", "content": "Hi"}],
        "tools": [
            {"name": "Read", "input_schema": {"type": "object"}},
            {"name": "Placeholder", "input_schema": {"type": "object"}, "defer_loading": True},
        ],
    }


def _upstream(sent: list[Json]) -> httpx2.MockTransport:
    def respond(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        sent.append(body)
        if "messages" in body:
            return httpx2.Response(
                200,
                json={
                    "id": "msg_fixture",
                    "type": "message",
                    "role": "assistant",
                    "model": body["model"],
                    "content": [{"type": "text", "text": "ready"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                },
            )
        return httpx2.Response(
            200,
            json={
                "id": "resp_fixture",
                "object": "response",
                "model": body["model"],
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "id": "msg_fixture",
                        "role": "assistant",
                        "status": "completed",
                        "content": [{"type": "output_text", "text": "ready", "annotations": []}],
                    }
                ],
                "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
            },
        )

    return httpx2.MockTransport(respond)


async def test_messages_defer_loading_reaches_anthropic_and_drops_elsewhere() -> None:
    authority = load_runtime()["compiled"]
    deployments = {row["deploymentId"]: row for row in authority["deployments"]}
    messages_groups = [
        group
        for group in authority["deploymentGroups"]
        if group["enabled"] and group["clientDialectId"] == MESSAGES
    ]
    native = next(
        group
        for group in messages_groups
        if [wire["providerDialectId"] for wire in group["operations"]] == [MESSAGES]
        and deployments[group["deploymentIds"][0]]["providerId"] == "anthropic"
    )
    crossed = next(
        group
        for group in messages_groups
        if [wire["providerDialectId"] for wire in group["operations"]] == ["openai.responses"]
        and deployments[group["deploymentIds"][0]]["providerId"] == "openai"
        and {"drop-anthropic-tool-deferral", "default-adaptive-reasoning"}
        <= {
            rule["degradationId"]
            for rule in single_wire_operation(group)["fidelityAdmission"]["degradationDecisions"]
        }
    )
    native["publicModelId"], crossed["publicModelId"] = "fixture-native", "fixture-crossed"
    authority["contentDigest"] = content_digest(
        authority["schemaVersion"] + "/content",
        {key: value for key, value in authority.items() if key != "contentDigest"},
    )
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []
    async with httpx2.AsyncClient(transport=_upstream(sent)) as client:
        async with ManagedEngine(
            authority=authority,
            credentials=lambda name: (
                None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"
            ),
            http_client=client,
        ) as router:
            await router.create(
                messages_request(_body("fixture-native")), CallOptions(), dialects=(MESSAGES,)
            )
            assert [tool.get("defer_loading") for tool in sent[0]["tools"]] == [None, True]

            await router.create(
                messages_request({**_body("fixture-crossed"), "thinking": {"type": "adaptive"}}),
                CallOptions(fidelity="best_effort", on_fidelity_decision=decisions.append),
                dialects=(MESSAGES,),
            )
            assert len(sent) == 2
            assert "Placeholder" in json.dumps(sent[1]["tools"]), "the deferred tool is sent"
            assert "defer_loading" not in json.dumps(sent[1])
            reasoning, deferral = decisions[-1].degradations
            assert reasoning.code.endswith(".reasoning_control_omitted")
            assert deferral.code.endswith(".tool_deferral_omitted")
            assert deferral.related_paths == ["$.tools[1].defer_loading"]

            with pytest.raises(FidelityError) as refused:
                await router.create(
                    messages_request(_body("fixture-crossed")),
                    CallOptions(fidelity="strict"),
                    dialects=(MESSAGES,),
                )
            assert [issue.path for issue in refused.value.issues] == ["$.tools[1].defer_loading"]
            assert len(sent) == 2, "strict refuses before dispatch"
