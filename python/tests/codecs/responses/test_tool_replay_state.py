"""What a Responses provider has no field for on a replayed tool call, its result and its text."""

from __future__ import annotations

import copy
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import RESPONSES, encode_request
from tokedex.core.ir import CanonicalResponseRequest, FidelityError, FidelityPolicy
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]
POLICIES: tuple[FidelityPolicy, ...] = ("strict", "best_effort")
USER: Json = {"type": "message", "role": "user", "content": "Look it up."}
CALL: Json = {
    "type": "function_call",
    "assistantMessageId": "a1",
    "callId": "call_1",
    "callIdSource": "provider",
    "name": "lookup",
    "arguments": "{}",
}
SIGNED: Json = {
    "providerState": [
        {"type": "google.thought_signature", "signature": "b3BhcXVl", "encoding": "base64"}
    ]
}


def _failed(output: Any, flag: bool | None = True) -> Json:
    return {"type": "function_call_output", "callId": "call_1", "output": output, "isError": flag}


def _analyze(policy: FidelityPolicy, *items: Json, **fields: Any) -> list[Json]:
    request = {"model": "target", "maxOutputTokens": 64, "input": list(items), **fields}
    analysis = RequestAnalysis(name="openai", dialect=RESPONSES)
    return analysis.analyze_request(CanonicalResponseRequest.model_validate(request), policy)[
        "issues"
    ]


def _encode(*items: Json, fidelity: FidelityPolicy = "strict") -> list[Json]:
    deployment: Json = {
        "providerId": "openai",
        "upstreamModelId": "target",
        "operation": {"providerDialectId": RESPONSES},
    }
    request = {"model": "target", "maxOutputTokens": 64, "input": copy.deepcopy(list(items))}
    facts = load_provider_facts()
    return encode_request(request, deployment, facts, fidelity=fidelity)["input"]


@pytest.mark.parametrize(
    ("output", "sent"),
    [
        ("not found", "Error: not found"),
        ("", "Error"),
        (
            [{"type": "input_text", "text": "not found"}],
            [{"type": "input_text", "text": "Error:"}, {"type": "input_text", "text": "not found"}],
        ),
    ],
)
def test_a_failed_tool_result_says_so_in_its_text(output: Any, sent: Any) -> None:
    result = _encode(USER, CALL, _failed(output))[2]
    assert result["output"] == sent
    assert "is_error" not in result


@pytest.mark.parametrize("policy", POLICIES)
def test_failed_tool_results_are_reported_once(policy: FidelityPolicy) -> None:
    second: Json = {**CALL, "assistantMessageId": "a2", "callId": "call_2"}
    items = [USER, CALL, _failed("a"), second, {**_failed("b"), "callId": "call_2"}]
    noted = [
        (issue["code"], issue["path"], issue["fidelity"]) for issue in _analyze(policy, *items)
    ]
    assert noted == [
        ("provider.openai.tool_error_flag_inlined", "$.input[2].isError", "lossless_transform")
    ]
    opening = _analyze(policy, USER, instructions=[CALL, _failed("a")])
    assert [issue["path"] for issue in opening] == ["$.instructions[1].isError"]


@pytest.mark.parametrize("flag", [False, None])
def test_a_tool_result_that_did_not_fail_is_left_as_it_is(flag: bool | None) -> None:
    items = [USER, CALL, _failed("found", flag)]
    assert _analyze("strict", *items) == []
    assert _encode(*items)[2]["output"] == "found"


def test_strict_refuses_a_signed_tool_call_by_name() -> None:
    call = {**CALL, **SIGNED}
    refused = [(issue["path"], issue["feature"]) for issue in _analyze("strict", USER, call)]
    assert refused == [("$.input[1].providerState", "signed tool call")]
    with pytest.raises(FidelityError) as raised:
        _encode(USER, call)
    assert [issue.path for issue in raised.value.issues] == ["$.input[1].providerState"]


def test_best_effort_sends_a_signed_tool_call_without_its_signature_and_reports_it_once() -> None:
    call = {**CALL, **SIGNED}
    result: Json = {"type": "function_call_output", "callId": "call_1", "output": "found"}
    items = [USER, call, result, {**call, "assistantMessageId": "a2", "callId": "call_2"}]
    (noted,) = _analyze("best_effort", *items)
    assert (noted["code"], noted["path"], noted["fidelity"]) == (
        "provider.openai.tool_call_signature_omitted",
        "$.input[1].providerState",
        "lossless_transform",
    )
    assert "2 signed tool calls are sent without it" in noted["reason"]
    assert _encode(*items, fidelity="best_effort")[1] == {
        "type": "function_call",
        "call_id": "call_1",
        "name": "lookup",
        "arguments": "{}",
    }


@pytest.mark.parametrize("policy", POLICIES)
def test_a_signature_left_off_text_is_reported_once(policy: FidelityPolicy) -> None:
    part: Json = {"type": "output_text", "text": "Looking.", "annotations": [], **SIGNED}
    text: Json = {
        "type": "message",
        "role": "assistant",
        "assistantMessageId": "a1",
        "content": [part],
    }
    later = {**text, "assistantMessageId": "a2"}
    noted = [(issue["code"], issue["path"]) for issue in _analyze(policy, USER, text, USER, later)]
    assert noted == [
        ("provider.openai.text_signature_omitted", "$.input[1].content[0].providerState")
    ]
    assert "b3BhcXVl" not in str(_encode(USER, text))
