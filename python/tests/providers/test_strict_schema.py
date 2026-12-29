"""What asking for a strict schema, or for encrypted reasoning, gets where no field says so.

The TypeScript reference is ``codecs/src/shared/strict-schema.test.ts``.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import bedrock_converse, cohere
from tokedex.codecs.canonical import GOOGLE, MESSAGES, encode_request
from tokedex.core.ir import CanonicalResponseRequest, FidelityPolicy
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]
Analyze = Callable[[Json, FidelityPolicy], Json]

BASE: Json = {"model": "target", "maxOutputTokens": 64, "input": "Hi"}


def _shared(name: str, dialect: str) -> Analyze:
    return lambda request, policy: RequestAnalysis(name=name, dialect=dialect).analyze_request(
        CanonicalResponseRequest.model_validate(request), policy
    )


messages = _shared("anthropic", MESSAGES)
gemini = _shared("google", GOOGLE)


def _tool(name: str, **strict: bool) -> Json:
    return {"type": "function", "name": name, "parameters": {"type": "object"}, **strict}


def _notes(report: Json) -> list[tuple[str, str]]:
    assert report["decision"] is not None, report["issues"]
    return [
        (issue["code"], issue["path"])
        for issue in report["issues"]
        if issue["fidelity"] == "native"
    ]


def test_gemini_loses_a_strict_tools_promise_and_reports_it_under_best_effort() -> None:
    request = {**BASE, "tools": [_tool("first"), _tool("second", strict=True)]}
    report = gemini(request, "best_effort")
    assert [(loss["code"], loss["path"]) for loss in report["decision"]["degradations"]] == [
        ("provider.degradation.google.strict_tool_schema_omitted", "$.strictTools")
    ]
    sent = encode_request(
        request,
        {
            "providerId": "google",
            "upstreamModelId": "target",
            "operation": {"providerDialectId": GOOGLE},
        },
        load_provider_facts(),
        fidelity="best_effort",
    )
    assert "strict" not in json.dumps(sent)


def test_gemini_refuses_a_strict_tool_under_strict_and_serves_the_others() -> None:
    request = {**BASE, "tools": [_tool("first"), _tool("second", strict=True)]}
    refused = gemini(request, "strict")
    assert refused["decision"] is None
    assert [(issue["feature"], issue["relatedPaths"]) for issue in refused["issues"]] == [
        ("strict tool schema", ["$.tools[1].strict"])
    ]
    for tool in (_tool("run"), _tool("run", strict=False)):
        assert gemini({**BASE, "tools": [tool]}, "strict")["decision"] is not None


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    ("family", "analyze"),
    [("anthropic", messages), ("google", gemini), ("cohere", cohere.analysis)],
    ids=["messages", "gemini", "cohere"],
)
def test_a_strict_json_format_is_noted_where_sending_a_schema_already_asks_for_it(
    family: str, analyze: Analyze, policy: FidelityPolicy
) -> None:
    def request(**strict: bool) -> Json:
        schema = {
            "type": "object",
            "properties": {"ok": {"type": "boolean"}},
            "required": ["ok"],
            "additionalProperties": False,
        }
        form = {"type": "json_schema", "name": "answer", "schema": schema, **strict}
        return {**BASE, "text": {"format": form}}

    assert _notes(analyze(request(strict=True), policy)) == [
        (f"provider.{family}.json_schema_strict_implied", "$.text.format.strict")
    ]
    assert _notes(analyze(request(), policy)) == []
    assert _notes(analyze(request(strict=False), policy)) == []


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    ("family", "analyze"),
    [("anthropic", messages), ("bedrock", bedrock_converse.analysis)],
    ids=["messages", "converse"],
)
def test_asking_for_encrypted_reasoning_is_noted_where_reasoning_is_signed_either_way(
    family: str, analyze: Analyze, policy: FidelityPolicy
) -> None:
    asked = {**BASE, "include": ["reasoning.encrypted_content"]}
    assert _notes(analyze(asked, policy)) == [
        (f"provider.{family}.reasoning_state_in_signatures", "$.include")
    ]
    assert _notes(analyze(BASE, policy)) == []


def test_converse_loses_a_strict_tools_promise_and_reports_it_under_best_effort() -> None:
    request = {**BASE, "tools": [_tool("first"), _tool("second", strict=True)]}
    report = bedrock_converse.analysis(request, "best_effort")
    assert [(loss["code"], loss["path"]) for loss in report["decision"]["degradations"]] == [
        ("provider.degradation.bedrock.strict_tool_schema_omitted", "$.strictTools")
    ]
    assert "strict" not in json.dumps(bedrock_converse.encode(request))


def test_converse_refuses_a_strict_tool_under_strict_and_serves_the_others() -> None:
    request = {**BASE, "tools": [_tool("first"), _tool("second", strict=True)]}
    refused = bedrock_converse.analysis(request, "strict")
    assert refused["decision"] is None
    assert [(issue["feature"], issue["relatedPaths"]) for issue in refused["issues"]] == [
        ("strict tool schema", ["$.tools[1].strict"])
    ]
    for tool in (_tool("run"), _tool("run", strict=False)):
        report = bedrock_converse.analysis({**BASE, "tools": [tool]}, "strict")
        assert report["decision"] is not None


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_converse_only_notes_a_tool_that_the_helper_marked_strict(policy: FidelityPolicy) -> None:
    request = {**BASE, "tools": [_tool("first"), _tool("second", strict=True)]}
    report = bedrock_converse.analysis(request, policy, flat_chat=True)
    assert _notes(report) == [("request.legacy_chat_shape", "$.strictTools")]
    assert report["decision"]["degradations"] == []
    assert "strict" not in json.dumps(bedrock_converse.encode(request, flat_chat=True))
