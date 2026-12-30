"""An earlier turn can hold what only some APIs have a place for.

Best effort leaves it out, keeps its text and says where it was. Strict refuses the target.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import bedrock_converse
from tokedex.codecs.canonical import CHAT, GOOGLE, MESSAGES, RESPONSES, encode_request
from tokedex.codecs.conversation_details import conversation_as_text
from tokedex.codecs.request_fields import COHERE, CONVERSE
from tokedex.codecs.responses_cache import without_cache_marks
from tokedex.core.ir import CanonicalResponseRequest, FidelityError, FidelityPolicy
from tokedex.providers.bedrock_converse import ADAPTER_ID
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]

TARGETS = {
    "chat": (CHAT, "fixture-host"),
    "messages": (MESSAGES, "anthropic"),
    "gemini": (GOOGLE, "google"),
    "converse": (CONVERSE, "amazon-bedrock"),
    "cohere": (COHERE, "cohere"),
    "responses": (RESPONSES, "openai"),
    "xai": (RESPONSES, "xai"),
}
CONVERSE_HOST: Json = {
    "adapterId": ADAPTER_ID,
    "converseWire": {"namedToolChoice": "absent", "toolResultStatus": "absent"},
}
POLICIES: tuple[FidelityPolicy, ...] = ("strict", "best_effort")
PAGE = "https://example.test/rain"


def _said(*content: Json) -> Json:
    return {
        "type": "message",
        "role": "assistant",
        "assistantMessageId": "a1",
        "content": list(content),
    }


def _text(text: str, **fields: Any) -> Json:
    return {"type": "output_text", "text": text, "annotations": [], **fields}


SEARCH: Json = {
    "type": "web_search_call",
    "id": "ws_1",
    "assistantMessageId": "a1",
    "status": "completed",
    "action": {
        "type": "search",
        "query": "rain",
        "sources": [
            {"type": "url", "url": PAGE},
            {"type": "url", "url": "https://user:secret@example.test/"},
        ],
    },
}
CITED = _said(
    _text(
        "It rained.",
        annotations=[
            {"type": "url_citation", "url": PAGE, "title": "Rain", "startIndex": 0, "endIndex": 10}
        ],
    )
)
OPAQUE: Json = {
    "type": "opaque",
    "id": "item_1",
    "dialect": "fixture.api",
    "nativeType": "fixture",
    "data": {"type": "fixture", "secret": "state"},
}

# A part of an earlier turn, the targets with no place for it, where it was, and what is kept of it.
DETAILS: dict[str, tuple[Json, set[str], str, str]] = {
    "refusal": (
        _said({"type": "refusal", "refusal": "I would rather not."}),
        {"messages", "gemini", "converse", "cohere"},
        "$.input[*].content[*]",
        "I would rather not.",
    ),
    "cited-page": (
        CITED,
        {"chat", "messages", "gemini", "converse", "cohere"},
        "$.input[*].content[*]",
        PAGE,
    ),
    "search": (SEARCH, set(TARGETS) - {"responses"}, "$.input[*]", PAGE),
    "reasoning-in-a-message": (
        _said({"type": "reasoning_text", "text": "A thought."}, _text("Done.")),
        set(TARGETS) - {"gemini"},
        "$.input[*].content[*]",
        "Done.",
    ),
    "another-apis-block": (OPAQUE, set(TARGETS), "$.input[*]", "Next."),
}


def _request(item: Json, **fields: Any) -> Json:
    turns = [{"type": "message", "role": "user", "content": text} for text in ("First.", "Next.")]
    request: Json = {"model": "target", "maxOutputTokens": 64, **fields}
    return {**request, "input": [turns[0], item, turns[1]]}


def _analysis(target: str, request: Json, policy: FidelityPolicy) -> Json:
    dialect, name = TARGETS[target]
    if dialect == CONVERSE:
        return bedrock_converse.analysis(request, policy)
    analysis = RequestAnalysis(name=name, dialect=dialect)
    return analysis.analyze_request(CanonicalResponseRequest.model_validate(request), policy)


def _encode(target: str, request: Json, policy: FidelityPolicy) -> Json:
    dialect, provider = TARGETS[target]
    deployment = {
        "providerId": provider,
        "upstreamModelId": "target",
        "operation": {"providerDialectId": dialect},
        "native": CONVERSE_HOST if dialect == CONVERSE else {},
    }
    return encode_request(request, deployment, load_provider_facts(), fidelity=policy)


@pytest.mark.parametrize(
    ("detail", "target"),
    [(detail, target) for detail, row in DETAILS.items() for target in TARGETS if target in row[1]],
)
def test_a_target_without_a_place_for_it_is_sent_the_turn_without_it(
    detail: str, target: str
) -> None:
    item, _, place, kept = DETAILS[detail]
    report = _analysis(target, _request(item), "best_effort")
    assert [
        (loss["path"], loss["relatedPaths"])
        for loss in report["decision"]["degradations"]
        if loss["feature"] == "conversation detail"
    ] == [("$.input", [place])]
    body = json.dumps(_encode(target, _request(item), "best_effort"))
    assert kept in body
    assert "secret" not in body
    assert "A thought." not in body
    assert _analysis(target, _request(item), "strict")["decision"] is None
    with pytest.raises(FidelityError):
        _encode(target, _request(item), "strict")


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    ("detail", "target"),
    [
        (detail, target)
        for detail, row in DETAILS.items()
        for target in TARGETS
        if target not in row[1]
    ],
)
def test_a_target_with_a_place_for_it_is_sent_it_whole(
    detail: str, target: str, policy: FidelityPolicy
) -> None:
    decision = _analysis(target, _request(DETAILS[detail][0]), policy)["decision"]
    assert decision["degradations"] == []


def test_a_search_or_tool_call_becomes_text_with_its_result_failure_order_and_cache_mark() -> None:
    mark = {"type": "prompt_cache_breakpoint", "ttl": "1h"}
    unsaid = {key: value for key, value in SEARCH.items() if key != "status"}
    native = {"anthropic.messages": {"cache_control": {"type": "ephemeral", "ttl": "1h"}}}
    call: Json = {
        "type": "function_call",
        "assistantMessageId": "a1",
        "callId": "c1",
        "callIdSource": "provider",
        "name": "lookup",
        "arguments": '{"key":"a"}',
    }
    result: Json = {
        "type": "function_call_output",
        "callId": "c1",
        "output": [{"type": "input_text", "text": "not found"}],
        "isError": True,
    }
    searched = f'Web search (completed): {{"type":"search","query":"rain","urls":["{PAGE}"]}}'
    called = 'Tool call c1 (lookup): {"key":"a"}'
    label = {"type": "input_text", "text": "Tool result c1 (failed): "}
    found = {"type": "input_text", "text": "not found"}

    def as_text(*history: Json) -> list[Any]:
        request, paths = conversation_as_text({"input": list(history)}, lambda _: True)
        assert paths == ["$.input[*]"]
        assert "prompt_cache_breakpoint" not in json.dumps(without_cache_marks(request))
        return [item["content"] for item in request["input"]]

    assert as_text(unsaid, call, result) == [searched, called, [label, found]]
    marked = [{**item, "promptCacheBreakpoint": mark} for item in (call, result)]
    assert as_text({**SEARCH, "extensions": native}, *marked) == [
        [_text(searched, promptCacheBreakpoint=mark)],
        [_text(called, promptCacheBreakpoint=mark)],
        [label, {**found, "promptCacheBreakpoint": mark}],
    ]
    untouched = {"input": [SEARCH, call, result]}
    assert conversation_as_text(untouched, lambda _: False) == (untouched, [])


# What an API does without being told, and a setting left to it, are no reason to refuse.
NOTHING: list[Json] = [
    {"background": False},
    {"candidateCount": 1},
    {"modalities": ["text"]},
    {"truncation": "disabled"},
    {"include": []},
    {"logitBias": {}},
    {"contextManagement": []},
    {"logprobs": {"enabled": False}},
    {"background": None},
    {"promptCache": None},
    {"text": None},
    {"reasoning": {"effort": None, "summary": None, "context": None, "display": None}},
    {"promptCache": {"key": None, "retention": None, "mode": None, "ttl": None}},
    {"providerOptions": {"openai": {"moderation": None, "safetyIdentifier": None}}},
    {"providerOptions": {"other": {}}},
]


@pytest.mark.parametrize("target", TARGETS)
@pytest.mark.parametrize("setting", NOTHING, ids=json.dumps)
def test_a_setting_that_asks_for_nothing_is_served_under_strict_too(
    setting: Json, target: str
) -> None:
    turn = {"type": "message", "role": "user", "content": "Again."}
    for policy in POLICIES:
        asked = _analysis(target, _request(turn, **setting), policy)["decision"]
        plain = _analysis(target, _request(turn), policy)["decision"]
        assert asked is not None and asked["degradations"] == plain["degradations"]
        assert _encode(target, _request(turn, **setting), policy)
