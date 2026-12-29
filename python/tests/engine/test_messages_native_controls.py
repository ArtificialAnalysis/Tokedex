"""What only a native Messages body carries, once the request is sent in another form.

A canonical request has no place for these fields. A Messages provider still gets them from the
caller's own body; any other target, and a Messages target sent a rebuilt request, must say what
it would lose.
"""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.codecs.canonical import CHAT, GOOGLE, MESSAGES, RESPONSES
from tokedex.codecs.public import (
    admit_messages_rewrite,
    admit_native_messages,
    messages_request,
    native_messages_controls,
)
from tokedex.core.ir import FidelityError, FidelityPolicy, request_dict
from tokedex.engine.fidelity import project_request

Json = dict[str, Any]

EPHEMERAL = {"type": "ephemeral"}
CACHE_RULE: Json = {
    "degradationId": "drop-cross-dialect-cache-control",
    "clientDialectId": MESSAGES,
    "action": "omit",
    "when": {"canonicalPath": "$.promptCacheBreakpoint"},
    "resultContract": {"reportCode": "provider.degradation.invented.cache_control_omitted"},
}
NATIVE_ONLY: list[Json] = [
    {"inference_geo": "us"},
    {"service_tier": "standard_only"},
    {"top_k": 5},
    {"container": "container_fixture"},
]


def _body(**fields: Any) -> Json:
    return {
        "model": "fixture",
        "max_tokens": 32,
        "messages": [{"role": "user", "content": "Hi"}],
        **fields,
    }


def _refused(error: pytest.ExceptionInfo[FidelityError]) -> list[str]:
    return [issue.path for issue in error.value.issues]


@pytest.mark.parametrize("fields", NATIVE_ONLY, ids=lambda fields: next(iter(fields)))
@pytest.mark.parametrize("dialect", [CHAT, RESPONSES, GOOGLE])
def test_a_field_only_the_native_body_holds_is_refused_on_another_protocol(
    fields: Json, dialect: str
) -> None:
    request = messages_request(_body(**fields))
    with pytest.raises(FidelityError) as raised:
        admit_native_messages(request, {"operation": {"providerDialectId": dialect}})
    assert _refused(raised) == [f"$.{next(iter(fields))}"]
    assert admit_native_messages(request, {"operation": {"providerDialectId": MESSAGES}})


@pytest.mark.parametrize("fields", NATIVE_ONLY, ids=lambda fields: next(iter(fields)))
def test_a_rebuilt_messages_request_refuses_what_only_the_native_body_holds(fields: Json) -> None:
    with pytest.raises(FidelityError) as raised:
        admit_messages_rewrite(messages_request(_body(**fields)))
    assert _refused(raised) == [f"$.{next(iter(fields))}"]


def _tool(**fields: Any) -> Json:
    return {"name": "lookup", "input_schema": {"type": "object"}, **fields}


ASSISTANT_TEXT: Json = {
    "messages": [
        {"role": "user", "content": "Hi"},
        {
            "role": "assistant",
            "content": [{"type": "text", "text": "Hello", "cache_control": EPHEMERAL}],
        },
        {"role": "user", "content": "Bye"},
    ]
}


TOOL_TURN: Json = {
    "messages": [
        {"role": "user", "content": "Look it up."},
        {
            "role": "assistant",
            "content": [
                {
                    "type": "tool_use",
                    "id": "toolu_1",
                    "name": "lookup",
                    "input": {"cache_control": "the caller's own argument"},
                    "cache_control": EPHEMERAL,
                }
            ],
        },
        {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": "toolu_1",
                    "content": [{"type": "text", "text": "found", "cache_control": EPHEMERAL}],
                    "cache_control": EPHEMERAL,
                }
            ],
        },
    ]
}
# Without the state that lets it go back as it came, a search and its results are one text.
SEARCH_MARKED_TWICE: Json = {
    "messages": [
        {"role": "user", "content": "Hi"},
        {
            "role": "assistant",
            "content": [
                {
                    "type": "server_tool_use",
                    "id": "srvtoolu_1",
                    "name": "web_search",
                    "input": {"query": "news"},
                    "cache_control": EPHEMERAL,
                },
                {
                    "type": "web_search_tool_result",
                    "tool_use_id": "srvtoolu_1",
                    "content": [],
                    "cache_control": EPHEMERAL,
                },
            ],
        },
        {"role": "user", "content": "Bye"},
    ]
}


@pytest.mark.parametrize(
    ("fields", "paths"),
    [
        (
            {"tools": [_tool(), _tool(name="late", defer_loading=True)]},
            ["$.tools[1].defer_loading"],
        ),
        (
            SEARCH_MARKED_TWICE,
            [f"$.messages[1].content[{at}].cache_control" for at in (0, 1)],
        ),
    ],
    ids=["deferred-tool", "search-marked-twice"],
)
def test_a_rebuilt_messages_request_refuses_what_its_canonical_form_drops(
    fields: Json, paths: list[str]
) -> None:
    with pytest.raises(FidelityError) as raised:
        admit_messages_rewrite(messages_request(_body(**fields)))
    assert _refused(raised) == paths


@pytest.mark.parametrize("fields", [ASSISTANT_TEXT, TOOL_TURN], ids=["assistant-text", "tools"])
def test_a_rebuilt_messages_request_keeps_the_marks_of_an_answer(fields: Json) -> None:
    admit_messages_rewrite(messages_request(_body(**fields)))


def test_a_rebuilt_messages_request_keeps_the_marks_its_canonical_form_holds() -> None:
    marked = {"type": "text", "text": "Stable.", "cache_control": EPHEMERAL}
    admit_messages_rewrite(
        messages_request(
            _body(
                system=[marked],
                tools=[_tool(cache_control=EPHEMERAL)],
                messages=[{"role": "user", "content": [marked]}],
            )
        )
    )


def _project(
    body: Json, policy: FidelityPolicy, rules: list[Json], client: str = MESSAGES
) -> tuple[Json, list[Any]]:
    request = messages_request(body)
    operation: Json = {
        "operationId": "fixture",
        "providerDialectId": CHAT,
        "continuationDomainId": "openai.chat-completions.conversation",
        "fidelityAdmission": {"degradationDecisions": rules},
    }
    return project_request(
        request_dict(request),
        {"operation": operation},
        {"clientDialectId": client, "groupId": "fixture", "operations": [operation]},
        operation,
        {"tools.function-roundtrip"},
        policy,
        native_messages=True,
        native_controls=native_messages_controls(request),
    )


@pytest.mark.parametrize(
    ("fields", "paths"),
    [
        (ASSISTANT_TEXT, ["$.messages[1].content[0].cache_control"]),
        (
            TOOL_TURN,
            [
                "$.messages[1].content[0].cache_control",
                "$.messages[2].content[0].content[0].cache_control",
                "$.messages[2].content[0].cache_control",
            ],
        ),
    ],
    ids=["assistant-text", "tool-call-and-result"],
)
def test_a_mark_the_canonical_form_drops_is_still_reported_or_refused(
    fields: Json, paths: list[str]
) -> None:
    body = _body(**fields)
    projected, losses = _project(body, "best_effort", [CACHE_RULE])
    assert [(loss.code, loss.action) for loss in losses] == [
        (CACHE_RULE["resultContract"]["reportCode"], "omit")
    ]
    assert "promptCacheBreakpoint" not in str(projected)
    unapproved: list[tuple[FidelityPolicy, list[Json]]] = [
        ("strict", [CACHE_RULE]),
        ("best_effort", []),
    ]
    for policy, rules in unapproved:
        with pytest.raises(FidelityError) as raised:
            _project(body, policy, rules)
        assert _refused(raised) == paths


def test_a_schema_or_argument_named_cache_control_is_not_a_mark() -> None:
    schema = {"type": "object", "properties": {"cache_control": {"type": "string"}}}
    body = _body(
        tools=[_tool(input_schema=schema)],
        messages=[
            {"role": "user", "content": "Look it up."},
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "tool_use",
                        "id": "toolu_1",
                        "name": "lookup",
                        "input": {"cache_control": "kept"},
                    }
                ],
            },
            {
                "role": "user",
                "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "ok"}],
            },
        ],
    )
    assert native_messages_controls(messages_request(body)).cache_controls == ()


SIGNATURE_RULE: Json = {
    "degradationId": "drop-foreign-reasoning-replay",
    "clientDialectId": MESSAGES,
    "action": "omit",
    "when": {"canonicalPath": "$.input"},
    "resultContract": {"reportCode": "provider.degradation.invented.reasoning_replay_omitted"},
}
SEARCH_RULE: Json = {
    "degradationId": "translate-hosted-web-search",
    "operationId": "fixture",
    "clientDialectId": MESSAGES,
    "action": "approximate",
    "when": {"canonicalPath": "$.tools", "semanticFeatureId": "operational.hosted-tool-access"},
    "resultContract": {"reportCode": "provider.degradation.hosted_web_search_translated"},
}
SEARCH_TOOL: Json = {"type": "web_search_20250305", "name": "web_search"}


def _signed_turn(**result: Any) -> Json:
    call: Json = {
        "type": "tool_use",
        "id": "toolu_1",
        "name": "lookup",
        "input": {},
        "signature": "c2lnbmF0dXJl",
    }
    answer = {"type": "tool_result", "tool_use_id": "toolu_1", "content": "found", **result}
    return _body(
        messages=[
            {"role": "user", "content": "Look it up."},
            {"role": "assistant", "content": [call]},
            {"role": "user", "content": [answer]},
        ]
    )


def _signatures(request: Json) -> int:
    return sum("providerState" in item for item in request["input"])


@pytest.mark.parametrize("result", [{}, {"is_error": True}], ids=["found", "failed"])
@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_a_messages_callers_signed_call_is_left_for_the_target_to_refuse(
    policy: FidelityPolicy, result: Json
) -> None:
    body = _signed_turn(**result)
    projected, losses = _project(body, policy, [SIGNATURE_RULE])
    assert (_signatures(projected), losses) == (1, [])


@pytest.mark.parametrize("result", [{}, {"is_error": True}], ids=["found", "failed"])
@pytest.mark.parametrize("client", [RESPONSES, MESSAGES], ids=["responses", "search"])
def test_another_caller_or_a_translated_search_drops_the_signature_and_says_so(
    client: str, result: Json
) -> None:
    body = _signed_turn(**result)
    rules = [SIGNATURE_RULE]
    if client == MESSAGES:
        body["tools"] = [SEARCH_TOOL]
        rules.append(SEARCH_RULE)
    projected, losses = _project(body, "best_effort", rules, client)
    assert _signatures(projected) == 0
    assert SIGNATURE_RULE["resultContract"]["reportCode"] in [loss.code for loss in losses]
