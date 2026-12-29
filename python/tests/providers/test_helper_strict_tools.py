"""The ``tool()`` helper marks a schema that fits a strict mode, which no caller asked for.

Gemini has no strict mode, so a helper tool is served there under either policy with a note. A
tool the caller marked strict on a public API is still refused or reported, as
``test_strict_schema.py`` covers.
"""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from pydantic import BaseModel

from tokedex.catalogue import load_runtime
from tokedex.codecs.canonical import GOOGLE, MESSAGES
from tokedex.codecs.chat_scope import scope_chat_request
from tokedex.core import CancelToken, ChatRequest, RequestContext
from tokedex.core.ir import FidelityDecision, FidelityPolicy
from tokedex.core.tools import ToolDef, tool
from tokedex.providers.google import google
from tokedex.sdk import AsyncRouter, run_tools

Json = dict[str, Any]
NOTE = ("request.legacy_chat_shape", "$.strictTools", "native")
STRICT_TOOL: Json = {
    "type": "function",
    "name": "lookup",
    "parameters": {"type": "object"},
    "strict": True,
}


class Lookup(BaseModel):
    key: str


def _lookup() -> ToolDef:
    made = tool(
        name="lookup", description="Look it up.", parameters=Lookup, execute=lambda _: "found"
    )
    assert made.strict_compatible is True
    return made


def _notes(decision: FidelityDecision) -> list[tuple[str | None, str, str]]:
    assert decision.degradations == []
    return [(issue.code, issue.path, issue.fidelity) for issue in decision.issues or []]


def _gemini(sent: list[Json]) -> httpx2.AsyncClient:
    def answer(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        content = {"role": "model", "parts": [{"text": "ready"}]}
        return httpx2.Response(
            200,
            json={
                "candidates": [{"content": content, "finishReason": "STOP", "index": 0}],
                "responseId": "fixture",
            },
        )

    return httpx2.AsyncClient(transport=httpx2.MockTransport(answer))


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_the_chat_view_drops_the_flag_only_for_a_provider_without_a_strict_mode(
    policy: FidelityPolicy,
) -> None:
    message = {
        "type": "message",
        "role": "user",
        "content": [{"type": "input_text", "text": "Hi"}],
    }
    request: Json = {"model": "fixture", "input": [message], "tools": [STRICT_TOOL]}
    scoped, issues = scope_chat_request(request, GOOGLE, "google", policy)
    assert scoped["tools"] == [{k: v for k, v in STRICT_TOOL.items() if k != "strict"}]
    assert [(issue.code, issue.path, issue.fidelity) for issue in issues] == [NOTE]
    kept, issues = scope_chat_request(request, MESSAGES, "anthropic", policy)
    assert kept["tools"] == [STRICT_TOOL]
    assert issues == []


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
async def test_the_direct_client_serves_a_helper_tool(policy: FidelityPolicy) -> None:
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []
    request = ChatRequest.model_validate(
        {"model": "fixture", "messages": [{"role": "user", "content": "Hi"}], "tools": [_lookup()]}
    )
    async with _gemini(sent) as client:
        await google(api_key="obvious-fixture-key", http_client=client).chat(
            request,
            RequestContext(cancel=CancelToken(), fidelity=policy, admit_fidelity=decisions.append),
        )
    assert [_notes(decision) for decision in decisions] == [[NOTE]]
    assert "strict" not in json.dumps(sent[0]["tools"])


@pytest.mark.parametrize("fidelity", ["strict", "best_effort"])
async def test_the_router_serves_a_helper_tool_on_a_gemini_group(fidelity: FidelityPolicy) -> None:
    compiled = load_runtime()["compiled"]
    providers = {row["deploymentId"]: row["providerId"] for row in compiled["deployments"]}
    model = next(
        group["publicModelId"]
        for group in compiled["deploymentGroups"]
        if group["enabled"]
        and group.get("addressable", True)
        and group["clientDialectId"] == GOOGLE
        and [providers[member] for member in group["deploymentIds"]] == ["google"]
        and "tools.function-roundtrip" in group["capabilities"]
    )
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []
    async with (
        _gemini(sent) as client,
        AsyncRouter(
            credentials=lambda name: (
                None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"
            ),
            http_client=client,
        ) as router,
    ):
        answer = await run_tools(
            router,
            "Hi",
            model=model,
            tools=[_lookup()],
            client_dialect_id=GOOGLE,
            fidelity=fidelity,
            on_fidelity_decision=decisions.append,
        )
    assert answer.final_response.text == "ready"
    assert [_notes(decision) for decision in decisions] == [[NOTE]]
    assert "strict" not in json.dumps(sent[0]["tools"])
