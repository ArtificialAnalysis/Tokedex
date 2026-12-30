"""No codec leaves out a field of the request without saying so.

Every provider API is held to the same rule, so each case runs on all of them, through the encoder
a client sends with. ``test_canonical_requests`` compares the same fields with TypeScript.
"""

from __future__ import annotations

import copy
import json
import re
from collections.abc import Iterator
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import bedrock_converse, cohere
from tokedex.codecs.canonical import CHAT, GOOGLE, MESSAGES, RESPONSES, encode_request
from tokedex.codecs.request_fields import COHERE, CONVERSE
from tokedex.core.ir import CanonicalResponseRequest, FidelityError, FidelityIssue
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]

PROVIDERS = {CHAT: "fixture-host", RESPONSES: "openai", MESSAGES: "anthropic", GOOGLE: "google"}
# The name each API's raw fields go by in ``extensions``.
NAMESPACES = {
    CHAT: "openai.chat",
    RESPONSES: "openai.responses",
    MESSAGES: "anthropic.messages",
    GOOGLE: "google.gemini",
}
FUNCTION: Json = {"type": "function", "name": "lookup", "parameters": {"type": "object"}}
REQUEST: Json = {
    "reasoning": {"effort": "low"},
    "promptCache": {},
    "text": {"format": {"type": "text"}},
    "tools": [FUNCTION],
    "input": [
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Go."}]},
        {
            "type": "function_call",
            "assistantMessageId": "a1",
            "callId": "call_1",
            "callIdSource": "provider",
            "name": "lookup",
            "arguments": "{}",
        },
        {"type": "function_call_output", "callId": "call_1", "output": "found"},
    ],
}
NODES: dict[str, tuple[str | int, ...]] = {
    "$": (),
    "$.reasoning": ("reasoning",),
    "$.promptCache": ("promptCache",),
    "$.text": ("text",),
    "$.tools[0]": ("tools", 0),
    "$.input[0]": ("input", 0),
    "$.input[0].content[0]": ("input", 0, "content", 0),
    "$.input[1]": ("input", 1),
    "$.input[2]": ("input", 2),
}


def _encode(dialect: str, request: Json, provider: str | None = None) -> Json:
    deployment = {
        "providerId": provider or PROVIDERS[dialect],
        "upstreamModelId": "target",
        "operation": {"providerDialectId": dialect},
    }
    body = {"model": "target", "maxOutputTokens": 64, **request}
    return encode_request(body, deployment, load_provider_facts(), fidelity="best_effort")


def _refused(dialect: str, request: Json) -> list[str]:
    if dialect in {CONVERSE, COHERE}:
        body = {"model": "target", "maxOutputTokens": 64, **request}
        found = cohere.analyze(body) if dialect == COHERE else bedrock_converse.analyze(body)[0]
        return [issue["path"] for issue in found if issue["fidelity"] == "unsupported"]
    with pytest.raises(FidelityError) as raised:
        _encode(dialect, request)
    return [issue.path for issue in raised.value.issues]


def _with(node: tuple[str | int, ...], **fields: Any) -> Json:
    request: Any = copy.deepcopy(REQUEST)
    target = request
    for step in node:
        target = target[step]
    target.update(fields)
    return request


def _holds(value: Any, wanted: str) -> bool:
    return json.dumps(wanted) in json.dumps(value)


@pytest.mark.parametrize("path", NODES)
@pytest.mark.parametrize("dialect", [CHAT, MESSAGES, GOOGLE])
def test_a_field_the_codec_does_not_know_is_refused_by_name(dialect: str, path: str) -> None:
    """A field added to the canonical request is refused until the codec sends it."""
    assert f"{path}.fieldAddedLater" in _refused(dialect, _with(NODES[path], fieldAddedLater=1))


@pytest.mark.parametrize("path", NODES)
@pytest.mark.parametrize("dialect", [CONVERSE, COHERE])
def test_converse_and_cohere_refuse_a_field_they_do_not_know(dialect: str, path: str) -> None:
    assert f"{path}.fieldAddedLater" in _refused(dialect, _with(NODES[path], fieldAddedLater=1))


@pytest.mark.parametrize("path", NODES)
def test_responses_sends_or_refuses_a_field_it_does_not_know(path: str) -> None:
    request = _with(NODES[path], fieldAddedLater="a value")
    try:
        body = _encode(RESPONSES, request)
    except FidelityError as error:
        assert [issue.path for issue in error.issues] == [f"{path}.fieldAddedLater"]
    else:
        assert _holds(body, "a value"), body


def _raw_nodes() -> Iterator[tuple[str, str]]:
    for dialect in NAMESPACES:
        for path in NODES:
            # The raw fields of a cache hint have a rule of their own, below.
            if path != "$.promptCache":
                yield dialect, path


def test_a_raw_prompt_cache_field_is_reported_on_messages() -> None:
    def hinted(**fields: Any) -> Json:
        return {**REQUEST, "promptCache": {"extensions": {MESSAGES: fields}}}

    raw = hinted(fixture_field=1, unset=None)
    assert _encode(MESSAGES, raw) == _encode(MESSAGES, hinted())
    request = CanonicalResponseRequest.model_validate({"model": "target", **raw})
    issues = RequestAnalysis(name="anthropic", dialect=MESSAGES).analyze_request(request)["issues"]
    noted = [
        issue["path"]
        for issue in issues
        if issue["code"] == "provider.anthropic.cache_field_omitted"
    ]
    assert noted == [f"$.promptCache.extensions.{MESSAGES}.fixture_field"]


def test_an_automatic_summary_is_lost_only_where_the_model_gives_none_by_default() -> None:
    wire = {
        "midConversationSystem": "absent",
        "thinkingBlock": "accepted",
        "adaptiveThinking": "absent",
        "outputEffort": "absent",
        "disabledThinking": "accepted",
    }
    request = CanonicalResponseRequest.model_validate(
        {"model": "target", "input": "Go.", "reasoning": {"summary": "auto"}}
    )

    def reported(wire: Json) -> list[str]:
        analysis = RequestAnalysis(name="anthropic", dialect=MESSAGES, messages_wire=wire)
        issues = analysis.analyze_request(request)["issues"]
        return [issue["path"] for issue in issues if issue["path"] == "$.reasoning.summary"]

    # A model with only a manual budget summarizes its thinking by default.
    assert reported(wire) == []
    assert reported({**wire, "adaptiveThinking": "accepted"}) == ["$.reasoning.summary"]
    # One that takes a budget without honouring it makes no such promise.
    assert reported({**wire, "thinkingBudget": "ignored"}) == ["$.reasoning.summary"]


def _found(dialect: str, request: Json) -> list[tuple[str, list[str] | None]]:
    """What the request asks for that the provider API lacks, with the places it names."""
    body = {"model": "target", "maxOutputTokens": 64, **request}
    issues: list[Any]
    if dialect == CONVERSE:
        issues = bedrock_converse.analyze(body)[0]
    elif dialect == COHERE:
        issues = cohere.analyze_report(body, "strict")["issues"]
    else:
        analysis = RequestAnalysis(name=PROVIDERS[dialect], dialect=dialect)
        issues = analysis.analyze_request(CanonicalResponseRequest.model_validate(body))["issues"]
    found = [FidelityIssue.model_validate(issue) for issue in issues]
    return [(issue.path, issue.related_paths) for issue in found if issue.fidelity == "unsupported"]


@pytest.mark.parametrize(("dialect", "path"), list(_raw_nodes()))
def test_a_raw_field_is_sent_reported_or_refused_by_name(dialect: str, path: str) -> None:
    namespace = NAMESPACES[dialect]

    def raw(value: str | None) -> Json:
        return _with(NODES[path], extensions={namespace: {"fixture_field": value}})

    request = raw("raw value")
    try:
        body = _encode(dialect, request)
    except FidelityError as error:
        (issue,) = error.issues
        assert not path.startswith("$.input")
        assert issue.path.startswith(f"{path}.extensions.{namespace}"), issue
        return
    if _holds(body, "raw value"):
        return
    # The conversation goes without it, and the report names it.
    assert body == _encode(dialect, REQUEST)
    reported = re.sub(r"\[\d+\]", "[*]", path) + ".fixture_field"
    assert ("$.input", [reported]) in _found(dialect, request)
    assert _found(dialect, raw(None)) == _found(dialect, REQUEST)


@pytest.mark.parametrize("path", [path for path in NODES if path.startswith("$.input")])
@pytest.mark.parametrize("dialect", [CONVERSE, COHERE])
def test_converse_and_cohere_report_a_raw_field_of_the_conversation(
    dialect: str, path: str
) -> None:
    found = _found(dialect, _with(NODES[path], extensions={dialect: {"fixture_field": 1}}))
    reported = re.sub(r"\[\d+\]", "[*]", path) + ".fixture_field"
    assert [issue for issue in found if issue not in _found(dialect, REQUEST)] == [
        ("$.input", [reported])
    ]


@pytest.mark.parametrize("dialect", [*NAMESPACES, CONVERSE, COHERE])
def test_a_raw_field_of_a_cache_hint_is_not_refused(dialect: str) -> None:
    def hinted(**extensions: Any) -> list[tuple[str, list[str] | None]]:
        return _found(dialect, {**REQUEST, "promptCache": {"ttl": "1h", **extensions}})

    namespace = NAMESPACES.get(dialect, dialect)
    assert hinted(extensions={namespace: {"fixture_field": 1}}) == hinted()


@pytest.mark.parametrize("dialect", [*NAMESPACES, CONVERSE, COHERE])
def test_the_automatic_service_tier_asks_for_nothing(dialect: str) -> None:
    assert _found(dialect, {**REQUEST, "serviceTier": "auto"}) == _found(dialect, REQUEST)
    if dialect in NAMESPACES:
        body = _encode(dialect, {**REQUEST, "serviceTier": "auto"})
        assert body.pop("service_tier", "auto") == "auto"
        assert body == _encode(dialect, REQUEST)


def test_claude_is_sent_the_location_of_a_search_and_no_control_it_lacks() -> None:
    def search(**fields: Any) -> Json:
        return {**REQUEST, "tools": [{"type": "web_search", **fields}]}

    location = {"type": "approximate", "country": "US", "city": "Austin"}
    plain = {"type": "web_search_20250305", "name": "web_search"}
    limited = {"extensions": {MESSAGES: {"max_uses": 2}}}
    for fields, sent in (
        ({"userLocation": location}, {"user_location": location}),
        ({"userLocation": None}, {}),
        ({"userLocation": location, **limited}, {"max_uses": 2, "user_location": location}),
    ):
        assert _encode(MESSAGES, search(**fields))["tools"] == [{**plain, **sent}]
    for control, value in (
        ("filters", {"allowed_domains": ["a.test"]}),
        ("searchContextSize", "low"),
    ):
        assert _refused(MESSAGES, search(**{control: value})) == [f"$.tools[0].{control}"]
    replaced = search(userLocation=location, extensions={MESSAGES: {"user_location": {}}})
    assert _refused(MESSAGES, replaced) == [
        "$.tools[0].extensions.anthropic.messages.user_location",
        "$.tools[0]",
    ]


@pytest.mark.parametrize(
    ("dialect", "provider", "name"),
    [
        (CHAT, "fixture-host", "fixture-host"),
        (CHAT, "fixture-host", "openai"),
        (MESSAGES, "anthropic", "anthropic"),
        (GOOGLE, "google", "google"),
        (GOOGLE, "vertex", "google"),
        (GOOGLE, "vertex", "vertex"),
    ],
)
def test_a_raw_option_is_sent_under_each_name_a_host_reads(
    dialect: str, provider: str, name: str
) -> None:
    options = {"other": {name: {"fixture_field": "raw value"}}}
    body = _encode(dialect, _with((), providerOptions=options), provider)
    assert body["fixture_field"] == "raw value"


@pytest.mark.parametrize("dialect", NAMESPACES)
def test_a_raw_field_for_another_api_is_not_for_this_one(dialect: str) -> None:
    # Raw Responses fields have a rule of their own.
    others = {
        name: {"fixture_field": 1}
        for api, name in NAMESPACES.items()
        if api not in {dialect, RESPONSES}
    }
    assert _encode(dialect, _with((), extensions=others)) == _encode(dialect, _with(()))
