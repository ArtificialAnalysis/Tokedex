"""What a Chat request's history holds beside its answers: state, echoes and unknown fields.

Ports the history cases of ``codecs/src/openai-chat/decode-request.test.ts``.
"""

from __future__ import annotations

import functools
import re
from collections.abc import Callable
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import CHAT, GOOGLE, MESSAGES, RESPONSES, encode_request
from tokedex.codecs.openai_chat.assistant_history import CHAT_INGRESS, REASONING_ORIGIN
from tokedex.codecs.public import chat_completions_request
from tokedex.codecs.request_issues import UNKNOWN_FIELDS
from tokedex.codecs.shared.errors import WireParseError
from tokedex.core.ir import CanonicalResponseRequest, FidelityPolicy
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]

EXTRA: Json = {"fixture_field": "kept"}
CALL: Json = {
    "id": "call_1",
    "type": "function",
    "function": {"name": "lookup", "arguments": "{}"},
}
CUSTOM: Json = {"id": "call_2", "type": "custom", "custom": {"name": "patch", "input": "x"}}
FOUND: Json = {"role": "tool", "tool_call_id": "call_1", "content": "found"}
PICTURE: Json = {"url": "https://example.org/a.png", **EXTRA}
PROVIDERS = {CHAT: "fixture-host", RESPONSES: "openai", MESSAGES: "anthropic", GOOGLE: "google"}


@functools.cache
def _analysis(dialect: str) -> RequestAnalysis:
    return RequestAnalysis(name=PROVIDERS[dialect], dialect=dialect)


def _canonical(*messages: Json, **fields: Any) -> Json:
    return chat_completions_request(
        {"model": "fixture", "max_tokens": 64, "messages": list(messages), **fields}
    )


def _assistant(**fields: Any) -> Json:
    return {"role": "assistant", "content": "Hi", **fields}


def _calls(*calls: Json) -> Json:
    return _assistant(content=None, tool_calls=list(calls))


def _user(**fields: Any) -> Json:
    return {"role": "user", "content": "Hi", **fields}


def _part(role: str, **part: Any) -> Json:
    return {"role": role, "content": [{"type": "text", "text": "Hi", **part}]}


UNKNOWN: list[tuple[str, list[Json]]] = [
    ("$.messages[*]", [{"role": "system", "content": "Be brief.", **EXTRA}]),
    ("$.messages[*]", [_user(**EXTRA), _user(**EXTRA)]),
    ("$.messages[*]", [_assistant(**EXTRA)]),
    ("$.messages[*]", [_calls(CALL), {**FOUND, **EXTRA}]),
    ("$.messages[*].content[*]", [_part("user", **EXTRA)]),
    ("$.messages[*].content[*]", [_part("assistant", **EXTRA)]),
    (
        "$.messages[*].content[*].image_url",
        [{"role": "user", "content": [{"type": "image_url", "image_url": PICTURE}]}],
    ),
    ("$.messages[*].tool_calls[*]", [_calls({**CALL, **EXTRA})]),
    (
        "$.messages[*].tool_calls[*].function",
        [_calls({**CALL, "function": {**CALL["function"], **EXTRA}})],
    ),
    ("$.messages[*].tool_calls[*]", [_calls({**CUSTOM, **EXTRA})]),
    (
        "$.messages[*].tool_calls[*].custom",
        [_calls({**CUSTOM, "custom": {**CUSTOM["custom"], **EXTRA}})],
    ),
]


@pytest.mark.parametrize(("place", "messages"), UNKNOWN)
def test_a_field_of_the_conversation_with_no_name_is_listed_not_refused(
    place: str, messages: list[Json]
) -> None:
    request = _canonical(*messages)
    assert request["extensions"] == {UNKNOWN_FIELDS: {"paths": [f"{place}.fixture_field"]}}
    # Nothing but the list tells the request from one without the field.
    assert "kept" not in str(request)


@pytest.mark.parametrize("dialect", PROVIDERS)
def test_every_target_reports_a_listed_field_under_best_effort_and_strict_refuses_it(
    dialect: str,
) -> None:
    request = CanonicalResponseRequest.model_validate(_canonical(_user(**EXTRA)))
    named = ["$.messages[*].fixture_field"]

    def analyze(policy: FidelityPolicy) -> Json:
        return _analysis(dialect).analyze_request(request, policy)

    (loss,) = analyze("best_effort")["decision"]["degradations"]
    assert (loss["feature"], loss["path"], loss["relatedPaths"]) == (
        "unknown field",
        "$.input",
        named,
    )
    refused = analyze("strict")
    assert refused["decision"] is None
    assert [issue["relatedPaths"] for issue in refused["issues"]] == [named]


@pytest.mark.parametrize(
    "fields",
    [
        {"fixture_field": None},
        {"fixture_field": []},
        {"audio": None, "function_call": None, "refusal": None},
        {"annotations": None, "name": None, "cache_control": None, "reasoning_details": None},
        {"citations": []},
    ],
)
@pytest.mark.parametrize("role", ["user", "assistant"])
def test_an_empty_field_asks_for_nothing(role: str, fields: Json) -> None:
    assert "extensions" not in _canonical({"role": role, "content": "Hi", **fields})


STATE: list[Json] = [
    _assistant(signature="signed"),
    _assistant(reasoning_opaque="opaque"),
    _assistant(audio={"id": "audio_1"}),
    _assistant(thinking_blocks=[{"type": "thinking", "thinking": "why", "signature": "signed"}]),
    _part("assistant", citations=[{"url": "https://example.org"}]),
    _calls({**CALL, "provider_specific_fields": {"signature": "signed"}}),
    _calls({**CALL, "extra_content": {"google": {"thought_signature": "c2ln", "more": 1}}}),
    _calls({**CALL, "index": 1}),
    _calls({**CUSTOM, "index": 0}),
]


@pytest.mark.parametrize("message", STATE)
def test_state_the_request_has_no_place_for_is_marked_for_refusal(message: Json) -> None:
    assert _canonical(message)["extensions"] == {
        CHAT_INGRESS: {"unrepresentableAssistantFields": True}
    }


def test_a_state_field_is_only_a_label_on_what_the_client_wrote_itself() -> None:
    assert _canonical(_user(signature="mine"))["extensions"] == {
        UNKNOWN_FIELDS: {"paths": ["$.messages[*].signature"]}
    }


def test_the_position_a_streamed_call_kept_says_nothing_new() -> None:
    assert "extensions" not in _canonical(_calls({**CALL, "index": 0}))


@pytest.mark.parametrize(
    ("fields", "ingress"),
    [
        ({"reasoning_content": "why"}, {"unsignedReasoningEcho": True, "replayable": True}),
        ({"reasoning_text": "why"}, {"unsignedReasoningEcho": True, "replayable": False}),
        (
            {"reasoning_text": "why", "reasoning_wire_field": "reasoning_content"},
            {"unsignedReasoningEcho": True, "replayable": False},
        ),
    ],
)
def test_reasoning_text_sent_back_is_an_echo(fields: Json, ingress: Json) -> None:
    assert _canonical(_assistant(**fields))["extensions"] == {CHAT_INGRESS: ingress}


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_an_echo_a_chat_host_does_not_take_back_is_noted_and_not_sent(
    policy: FidelityPolicy,
) -> None:
    request = _canonical(_user(), _assistant(reasoning_content="why"), _user())
    del request["extensions"]  # What the engine removes once it has judged the history.
    report = _analysis(CHAT).analyze_request(
        CanonicalResponseRequest.model_validate(request), policy
    )
    assert report["decision"] is not None
    assert [(issue["code"], issue["path"], issue["fidelity"]) for issue in report["issues"]] == [
        ("provider.openai.reasoning_echo_omitted", "$.input", "native")
    ]
    deployment = {
        "providerId": "fixture-host",
        "upstreamModelId": "fixture",
        "operation": {"providerDialectId": CHAT},
    }
    sent = encode_request(request, deployment, load_provider_facts(), fidelity=policy)
    assert sent["messages"] == [_user(), _assistant(), _user()]


def _detail(index: int = 0, **fields: Any) -> Json:
    origin = {"provider": "fixture", "continuation_domain": "fixture.domain", "model": "fixture"}
    return {
        "type": "reasoning.text",
        "format": "anthropic-claude-v1",
        "text": "why",
        "signature": "signed",
        "index": index,
        "tokedex": origin,
        **fields,
    }


@pytest.mark.parametrize("echo", [{}, {"reasoning_content": "why"}, {"reasoning_text": "why"}])
def test_the_routers_own_details_are_read_back_in_place_of_any_echo(echo: Json) -> None:
    request = _canonical(_assistant(reasoning_details=[_detail()], **echo))
    assert "extensions" not in request
    reasoning, answer = request["input"]
    assert reasoning["content"] == [{"type": "reasoning_text", "text": "why"}]
    assert reasoning["providerState"] == [{"type": "anthropic.thinking", "signature": "signed"}]
    assert reasoning["extensions"][REASONING_ORIGIN]["provider"] == "fixture"
    assert reasoning["assistantMessageId"] == answer["assistantMessageId"]


@pytest.mark.parametrize(
    ("details", "path"),
    [
        ([_detail(fixture_field=1)], r"reasoning_details\[0\]\.fixture_field"),
        ([_detail(id="rs_1")], r"reasoning_details\[0\]\.id"),
        (
            [_detail(), _detail(1, tokedex={**_detail()["tokedex"], "model": "other"})],
            r"reasoning_details\[1\]\.tokedex",
        ),
    ],
    ids=["field", "id", "second-origin"],
)
def test_details_the_router_could_not_have_written_are_refused_by_path(
    details: list[Json], path: str
) -> None:
    with pytest.raises(ValueError, match=r"^\$\.messages\[0\]\." + path):
        _canonical(_assistant(reasoning_details=details))


FUNCTION: Json = {"type": "function", "function": {"name": "lookup"}}
PATCH: Json = {"type": "custom", "custom": {"name": "patch"}}
SCHEMA: Json = {"name": "answer", "schema": {"type": "object"}}


def _named(kind: str, extra: Json) -> Json:
    return {"type": kind, kind: {"name": "lookup", **extra}}


SETTINGS: list[tuple[str, Callable[[Json], Json]]] = [
    ("tools[0]", lambda extra: {"tools": [{**FUNCTION, **extra}]}),
    ("tools[1].function", lambda extra: {"tools": [PATCH, _named("function", extra)]}),
    ("tools[0]", lambda extra: {"tools": [{**PATCH, **extra}]}),
    ("tools[0].custom", lambda extra: {"tools": [_named("custom", extra)]}),
    ("tool_choice", lambda extra: {"tools": [FUNCTION], "tool_choice": {**FUNCTION, **extra}}),
    (
        "tool_choice.function",
        lambda extra: {"tools": [FUNCTION], "tool_choice": _named("function", extra)},
    ),
    ("tool_choice", lambda extra: {"tools": [PATCH], "tool_choice": {**PATCH, **extra}}),
    (
        "tool_choice.custom",
        lambda extra: {"tools": [PATCH], "tool_choice": _named("custom", extra)},
    ),
    ("response_format", lambda extra: {"response_format": {"type": "json_object", **extra}}),
    (
        "response_format.json_schema",
        lambda extra: {
            "response_format": {"type": "json_schema", "json_schema": {**SCHEMA, **extra}}
        },
    ),
]


@pytest.mark.parametrize(("path", "fields"), SETTINGS)
def test_a_field_with_no_name_on_a_setting_is_refused_by_name(
    path: str, fields: Callable[[Json], Json]
) -> None:
    with pytest.raises(WireParseError) as raised:
        _canonical(_user(), **fields(EXTRA))
    assert str(raised.value) == (
        f'"{path}.fixture_field" is not a field of the Chat Completions API'
    )
    empty = _canonical(_user(), **fields({"fixture_field": None}))
    assert "fixture_field" not in str(empty)


@pytest.mark.parametrize(
    ("problem", "fields"),
    [
        ("tools[0]", {"tools": [{**FUNCTION, "function": {"name": "lookup", "description": 1}}]}),
        ("tools[0]", {"tools": [{**FUNCTION, "function": {"name": "lookup", "strict": "true"}}]}),
        ("tools[0]", {"tools": [{**PATCH, "custom": {"name": "patch", "description": ["x"]}}]}),
        ("tools[0]", {"tools": [{**PATCH, "custom": {"name": "patch", "format": "text"}}]}),
        (
            "response_format",
            {"response_format": {"type": "json_schema", "json_schema": {**SCHEMA, "strict": 1}}},
        ),
        (
            "response_format.json_schema",
            {"response_format": {"type": "json_object", "json_schema": SCHEMA}},
        ),
    ],
)
def test_a_setting_in_another_form_is_refused_by_name(problem: str, fields: Json) -> None:
    with pytest.raises((ValueError, WireParseError), match=re.escape(problem)):
        _canonical(_user(), **fields)


def test_a_custom_tool_call_takes_no_signature() -> None:
    signed = {**CUSTOM, "extra_content": {"google": {"thought_signature": "c2ln"}}}
    with pytest.raises(ValueError, match="extra_content"):
        _canonical(_calls(signed))
    assert "extensions" not in _canonical(_calls({**CUSTOM, "extra_content": None}))
