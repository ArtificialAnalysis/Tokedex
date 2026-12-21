"""Which members describe a custom tool's grammar and which refuse it.

A member whose codec describes the format to the model (Chat, Messages,
Gemini, xAI) takes a grammar under best effort. A member that sends custom
tools to another Responses API, Cohere or Bedrock Converse cannot carry one,
so it refuses it at admission, where routing passes over it.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from tokedex.catalogue import single_wire_operation
from tokedex.core.ir import FidelityError, FidelityPolicy
from tokedex.engine.fidelity import project_request

Json = dict[str, Any]
CHAT = "openai.chat-completions"
GRAMMAR: Json = {"type": "grammar", "syntax": "lark", "definition": 'start: "patch"'}
PREFIX = "Input constrained by the caller's custom format: "


def _member(dialect: str, domain: str) -> tuple[Json, Json]:
    rule: Json = {
        "degradationId": "custom-tool-as-string-function",
        "operationId": "fixture-operation",
        "clientDialectId": CHAT,
        "action": "approximate",
        "when": {"semanticFeatureId": "operational.custom-tool", "canonicalPath": "$.tools"},
        "resultContract": {"reportCode": "provider.degradation.fixture.custom_tool"},
    }
    admission: Json = {"degradationDecisions": [rule]}
    operation: Json = {
        "operationId": "fixture-operation",
        "providerDialectId": dialect,
        "continuationDomainId": domain,
        "fidelityAdmission": admission,
    }
    group: Json = {"groupId": "fixture", "clientDialectId": CHAT, "operations": [operation]}
    return {"operation": operation, "upstreamModelId": "fixture"}, group


def _project(dialect: str, domain: str, fmt: Json | None, policy: FidelityPolicy) -> Json:
    deployment, group = _member(dialect, domain)
    tool: Json = {"type": "custom", "name": "patch", **({} if fmt is None else {"format": fmt})}
    request: Json = {"model": "fixture", "input": "Edit the file.", "tools": [tool]}
    projected, _ = project_request(
        request,
        deployment,
        group,
        single_wire_operation(group),
        {"tools.custom-roundtrip", "tools.function-roundtrip"},
        policy,
        defaulted=False,
    )
    return projected["tools"][0]["parameters"]["properties"]["input"]


DESCRIBING = [
    ("openai.chat-completions", "openai.chat-completions.conversation"),
    ("anthropic.messages", "anthropic.messages.conversation"),
    ("google.generate-content", "google.generate-content.conversation"),
    ("openai.responses", "xai.responses.conversation"),
]
REFUSING = [
    ("openai.responses", "openai.responses.conversation"),
    ("cohere.chat", "cohere.chat.conversation"),
    ("bedrock.converse", "bedrock.converse.conversation"),
]


@pytest.mark.parametrize(("dialect", "domain"), DESCRIBING)
def test_a_member_that_describes_the_format_takes_a_grammar_under_best_effort(
    dialect: str, domain: str
) -> None:
    described = _project(dialect, domain, GRAMMAR, "best_effort")
    assert described["description"] == PREFIX + json.dumps(GRAMMAR, separators=(",", ":"))
    assert _project(dialect, domain, {"type": "text"}, "best_effort")["description"] == (
        PREFIX + '{"type":"text"}'
    )
    assert "description" not in _project(dialect, domain, None, "best_effort")
    with pytest.raises(FidelityError) as caught:
        _project(dialect, domain, GRAMMAR, "strict")
    assert [issue.path for issue in caught.value.issues] == ["$.tools[0].format"]


@pytest.mark.parametrize(("dialect", "domain"), REFUSING)
def test_a_member_that_cannot_carry_a_grammar_refuses_it_at_its_format(
    dialect: str, domain: str
) -> None:
    with pytest.raises(FidelityError) as caught:
        _project(dialect, domain, GRAMMAR, "best_effort")
    assert caught.value.phase == "request"
    assert [issue.path for issue in caught.value.issues] == ["$.tools[0].format"]
    assert _project(dialect, domain, {"type": "text"}, "best_effort")["description"] == (
        PREFIX + '{"type":"text"}'
    )


def test_a_chat_grammar_is_described_in_its_flattened_responses_form() -> None:
    nested: Json = {"type": "grammar", "grammar": {"syntax": "lark", "definition": "start: x"}}
    described = _project(*DESCRIBING[0], nested, "best_effort")
    assert described["description"] == (
        PREFIX + '{"syntax":"lark","definition":"start: x","type":"grammar"}'
    )
