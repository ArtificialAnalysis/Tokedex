"""A Responses namespace tool reaches a target with no namespace as function tools named
``<namespace>__<tool>`` where the Group reviews it.

TypeScript's ``tool-families.test.ts`` ('preserves literal tool-family admission outcomes',
'replays historical tool namespaces without making their tools callable in the current turn')
and ``app.test.ts`` ('aa/xai sends custom and namespace tools as functions at best effort, maps
the call back, and refuses them under strict') are the reference; Rust's
``tool_namespace_flattening.rs`` holds the same cases.
"""

from __future__ import annotations

import copy
import json
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.codecs.public import responses_request
from tokedex.core.ir import FidelityDecision, FidelityError, FidelityPolicy
from tokedex.engine.errors import GatewayError
from tokedex.engine.runtime import CallOptions
from tokedex.engine.tool_namespace import (
    flatten_item,
    flatten_tool_namespaces,
    replayed_declarations,
)

Json = dict[str, Any]

RESPONSES = "openai.responses"
CHAT = "openai.chat-completions"
FEATURE = "operational.tool-namespace"
CROSSED = "fixture-crossed"
SAME_PROTOCOL = "fixture-same-protocol"
NATIVE = "fixture-native"
UNREVIEWED = "fixture-unreviewed"


def test_search_rules_preserve_native_namespaces_and_search() -> None:
    decision = {
        "when": {"canonicalPath": "$.tools", "semanticFeatureId": "operational.hosted-tool-access"},
    }
    wire: dict[str, Any] = {
        "providerDialectId": RESPONSES,
        "fidelityAdmission": {"degradationDecisions": [decision]},
    }
    group: dict[str, Any] = {"clientDialectId": RESPONSES, "operations": [wire]}
    namespace = {"type": "namespace", "config": {"name": "helpers", "tools": [_function("read")]}}
    cached = {"type": "web_search", "extensions": {RESPONSES: {"external_web_access": False}}}
    request = {"tools": copy.deepcopy([namespace, cached])}
    assert not flatten_tool_namespaces(
        request, group, group["operations"][0], "best_effort"
    ).degradations
    assert request["tools"] == [namespace, cached]


def _decision(group: Json) -> Json | None:
    return next(
        (
            rule
            for rule in single_wire_operation(group)["fidelityAdmission"]["degradationDecisions"]
            if rule["when"].get("semanticFeatureId") == FEATURE
            and rule["when"].get("canonicalPath") == "$.tools"
        ),
        None,
    )


def _without_review(authority: Json, group: Json) -> None:
    """Withdraw the namespace review from a Group and from each of its members."""
    operation_id = single_wire_operation(group)["operationId"]
    members = [
        row for row in authority["deployments"] if row["deploymentId"] in group["deploymentIds"]
    ]
    for admission in [
        single_wire_operation(group)["fidelityAdmission"],
        *(
            operation["fidelityAdmission"]
            for member in members
            for operation in member["operations"]
            if operation["operationId"] == operation_id
        ),
    ]:
        admission["degradationDecisions"] = [
            rule
            for rule in admission["degradationDecisions"]
            if rule["when"].get("semanticFeatureId") != FEATURE
        ]


def _authority() -> tuple[Json, str]:
    """Bundled Responses Groups chosen by property and renamed: two crossing to Chat
    Completions, one speaking Responses that reviews flattening, and one that declares
    namespaces natively. The second crossing Group has its review withdrawn."""
    authority: Json = load_runtime()["compiled"]
    # Hosts the fixture's one key signs in to; Bedrock signs its requests.
    keyed = {
        row["deploymentId"]
        for row in authority["deployments"]
        if row["providerId"] != "amazon-bedrock"
    }

    def candidates(dialect: str, reviewed: bool) -> list[Json]:
        # A flattened namespace reaches the target as function tools.
        capability = "tools.function-roundtrip" if reviewed else "tools.namespace"
        return [
            group
            for group in authority["deploymentGroups"]
            if group["enabled"]
            and group["clientDialectId"] == RESPONSES
            and [wire["providerDialectId"] for wire in group["operations"]] == [dialect]
            and len(group["deploymentIds"]) == 1
            and group["deploymentIds"][0] in keyed
            and "strict" in single_wire_operation(group)["fidelityAdmission"]["requestModes"]
            and (_decision(group) is not None) == reviewed
            and capability in group["capabilities"]
        ]

    crossed, unreviewed = candidates(CHAT, True)[:2]
    for group, model in [
        (crossed, CROSSED),
        (unreviewed, UNREVIEWED),
        (candidates(RESPONSES, True)[0], SAME_PROTOCOL),
        (candidates(RESPONSES, False)[0], NATIVE),
    ]:
        group["publicModelId"] = model
    _without_review(authority, unreviewed)
    decision = _decision(crossed)
    assert decision is not None
    return authority, decision["resultContract"]["reportCode"]


def _chat(body: Json) -> httpx2.Response:
    call = {
        "id": "call_1",
        "type": "function",
        "function": {"name": "workspace__lookup", "arguments": "{}"},
    }
    if body.get("stream"):
        chunks: list[Json] = [
            {"index": 0, "delta": {"role": "assistant", "tool_calls": [{"index": 0, **call}]}},
            {"index": 0, "delta": {}, "finish_reason": "tool_calls"},
        ]
        wire = "".join(
            "data: "
            + json.dumps(
                {
                    "id": "chatcmpl_fixture",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": "fixture",
                    "choices": [choice],
                }
            )
            + "\n\n"
            for choice in chunks
        )
        usage = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}
        wire += "data: " + json.dumps({"id": "chatcmpl_fixture", "choices": [], "usage": usage})
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=wire + "\n\ndata: [DONE]\n\n",
        )
    return httpx2.Response(
        200,
        json={
            "id": "chatcmpl_fixture",
            "object": "chat.completion",
            "created": 1,
            "model": "fixture",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "tool_calls",
                    "message": {"role": "assistant", "content": None, "tool_calls": [call]},
                }
            ],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        },
    )


def _responses(_body: Json) -> httpx2.Response:
    return httpx2.Response(
        200,
        json={
            "id": "resp_fixture",
            "object": "response",
            "model": "fixture",
            "status": "completed",
            "output": [
                {
                    "id": "fc_1",
                    "type": "function_call",
                    "status": "completed",
                    "call_id": "call_1",
                    "name": "workspace__lookup",
                    "arguments": "{}",
                }
            ],
            "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
        },
    )


@asynccontextmanager
async def _engine(
    authority: Json, sent: list[Json], monkeypatch: pytest.MonkeyPatch
) -> AsyncGenerator[ManagedEngine]:
    """Every provider answers with a call to the flattened tool."""

    def respond(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        sent.append(body)
        return _chat(body) if "messages" in body else _responses(body)

    # The engine loader seam installs the renamed bundled Groups as the reviewed authority.
    runtime = load_runtime()
    runtime["compiled"] = authority
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        async with ManagedEngine(
            credentials=lambda name: (
                None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"
            ),
            http_client=client,
        ) as engine:
            yield engine


async def _send(
    engine: ManagedEngine,
    model: str,
    policy: FidelityPolicy,
    tools: list[Json] | None,
    input: list[Json],
) -> tuple[Json, FidelityDecision]:
    body: Json = {"model": model, "store": False, "input": input}
    if tools is not None:
        body["tools"] = tools
    decisions: list[FidelityDecision] = []
    response = await engine.create(
        responses_request(body),
        CallOptions(fidelity=policy, on_fidelity_decision=decisions.append),
        dialects=(RESPONSES,),
    )
    return response.model_dump(mode="json", by_alias=True, exclude_none=True), decisions[-1]


def _namespace(name: str, tools: list[Json]) -> Json:
    return {"type": "namespace", "name": name, "description": "Fixture tools.", "tools": tools}


def _function(name: str) -> Json:
    return {"type": "function", "name": name, "parameters": {"type": "object"}}


def _user(text: str) -> Json:
    return {"type": "message", "role": "user", "content": text}


def _flattened(code: str) -> Json:
    return {
        "code": code,
        "path": "$.tools",
        "feature": "tool namespace",
        "action": "approximate",
        "source": "tool namespace",
        "target": "name_prefixed_function_tools",
        "reason": "The target declares no tool namespace, so each nested tool keeps its "
        "identity in a prefixed name.",
    }


def _losses(decision: FidelityDecision) -> list[Json]:
    return [
        loss.model_dump(mode="json", by_alias=True, exclude_none=True)
        for loss in decision.degradations
    ]


def _sent_call_names(body: Json) -> list[str]:
    messages: list[Json] = body["messages"]
    calls: list[Json] = [
        call for message in messages for call in message.get("tool_calls") or list[Json]()
    ]
    return [call["function"]["name"] for call in calls]


async def test_best_effort_sends_namespace_tools_as_prefixed_functions_in_place(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, code = _authority()
    sent: list[Json] = []
    lookup = {**_function("lookup"), "description": "Look up a record."}
    tools = [
        _function("before"),
        _namespace("workspace", [lookup, _function("search")]),
        _function("after"),
    ]
    # The client may echo a call by namespace and name, or by the name it was given.
    history: list[Json] = [
        _user("Find it."),
        {
            "type": "function_call",
            "call_id": "call_a",
            "namespace": "workspace",
            "name": "lookup",
            "arguments": "{}",
        },
        {
            "type": "function_call_output",
            "call_id": "call_a",
            "namespace": "workspace",
            "name": "lookup",
            "output": "found",
        },
        {
            "type": "function_call",
            "call_id": "call_b",
            "namespace": "workspace",
            "name": "workspace__search",
            "arguments": "{}",
        },
        {"type": "function_call_output", "call_id": "call_b", "output": "none"},
        _user("Again."),
    ]
    async with _engine(authority, sent, monkeypatch) as engine:
        response, decision = await _send(engine, CROSSED, "best_effort", tools, history)

    declared = [tool["function"]["name"] for tool in sent[0]["tools"]]
    assert declared == ["before", "workspace__lookup", "workspace__search", "after"]
    assert sent[0]["tools"][1]["function"]["description"] == "Look up a record."
    assert _sent_call_names(sent[0]) == ["workspace__lookup", "workspace__search"]
    assert "namespace" not in json.dumps(sent[0])
    assert _losses(decision) == [_flattened(code)]
    # The provider's call reaches the client in the name the provider was given.
    call = response["output"][0]
    assert call["type"] == "function_call"
    assert call["name"] == "workspace__lookup"
    assert "namespace" not in call


async def test_a_streamed_call_reaches_the_client_in_the_flattened_name(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, code = _authority()
    sent: list[Json] = []
    body: Json = {
        "model": CROSSED,
        "store": False,
        "stream": True,
        "input": [_user("Find it.")],
        "tools": [_namespace("workspace", [_function("lookup")])],
    }
    decisions: list[FidelityDecision] = []
    async with _engine(authority, sent, monkeypatch) as engine:
        events = [
            event.model_dump(mode="json", by_alias=True, exclude_none=True)
            async for event in engine.stream(
                responses_request(body),
                CallOptions(fidelity="best_effort", on_fidelity_decision=decisions.append),
                dialects=(RESPONSES,),
            )
        ]

    assert sent[0]["tools"][0]["function"]["name"] == "workspace__lookup"
    streamed = json.dumps(events)
    assert '"workspace__lookup"' in streamed
    assert "namespace" not in streamed
    assert _losses(decisions[-1]) == [_flattened(code)]


async def test_strict_refuses_a_namespace_tool_before_dispatch_naming_the_caller_tool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, _ = _authority()
    sent: list[Json] = []
    async with _engine(authority, sent, monkeypatch) as engine:
        for model in (CROSSED, SAME_PROTOCOL):
            tools = [_function("before"), _namespace("workspace", [_function("lookup")])]
            with pytest.raises(GatewayError) as refused:
                await _send(engine, model, "strict", tools, [_user("Find it.")])
            assert refused.value.kind == "UnsupportedRequest", model
            assert getattr(refused.value, "code", None) == "tool-requires-best-effort", model
            assert getattr(refused.value, "path", None) == "$.tools[1]", model
            assert str(refused.value).endswith("reshapes tool 1 only at best effort"), model
    assert sent == []


async def test_a_same_protocol_target_flattens_only_where_its_group_reviews_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, _ = _authority()
    sent: list[Json] = []
    tools = [_namespace("workspace", [_function("lookup")])]
    history: list[Json] = [
        _user("Find it."),
        {
            "type": "function_call",
            "call_id": "call_a",
            "namespace": "workspace",
            "name": "lookup",
            "arguments": "{}",
        },
        {"type": "function_call_output", "call_id": "call_a", "output": "found"},
    ]
    async with _engine(authority, sent, monkeypatch) as engine:
        _, reviewed = await _send(engine, SAME_PROTOCOL, "best_effort", tools, history)
        _, native = await _send(engine, NATIVE, "best_effort", tools, history)

    assert sent[0]["tools"] == [
        {"type": "function", "name": "workspace__lookup", "parameters": {"type": "object"}}
    ]
    assert sent[0]["input"][1] == {
        "type": "function_call",
        "call_id": "call_a",
        "name": "workspace__lookup",
        "arguments": "{}",
    }
    assert [loss.target for loss in reviewed.degradations] == ["name_prefixed_function_tools"]
    assert sent[1]["tools"][0]["type"] == "namespace"
    assert sent[1]["tools"][0]["tools"][0]["name"] == "lookup"
    assert sent[1]["input"][1]["namespace"] == "workspace"
    assert all(loss.path != "$.tools" for loss in native.degradations), native


async def test_replayed_namespace_declarations_are_dropped_and_their_calls_keep_prefixed_names(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, code = _authority()
    sent: list[Json] = []
    history: list[Json] = [
        _user("First."),
        {
            "type": "additional_tools",
            "role": "developer",
            "tools": [_namespace("previous", [_function("wait")])],
        },
        {
            "type": "function_call",
            "call_id": "call_old",
            "namespace": "previous",
            "name": "wait",
            "arguments": "{}",
        },
        {"type": "function_call_output", "call_id": "call_old", "output": "done"},
        _user("Continue."),
    ]
    async with _engine(authority, sent, monkeypatch) as engine:
        _, decision = await _send(engine, CROSSED, "best_effort", None, history)
        # Strict keeps the declaration, which the target cannot carry.
        with pytest.raises(FidelityError) as refused:
            await _send(engine, CROSSED, "strict", None, history)

    assert "tools" not in sent[0]
    assert _sent_call_names(sent[0]) == ["previous__wait"]
    assert _losses(decision) == [
        {
            "code": code,
            "path": "$.input[1].tools",
            "relatedPaths": ["$.tools"],
            "feature": "replayed tool namespaces",
            "action": "approximate",
            "source": "replayed tool namespaces",
            "target": "name_prefixed_tool_history",
            "reason": "The target has no declaration carrier in replayed turns, so historical "
            "calls keep prefixed names and only current tools can be called.",
        }
    ]
    assert [issue.path for issue in refused.value.issues] == ["$.input[1].tools[0]"]
    assert len(sent) == 1, "strict refuses before dispatch"


async def test_a_namespace_the_target_cannot_flatten_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, _ = _authority()
    sent: list[Json] = []
    custom: Json = {"type": "custom", "name": "exec"}
    found: list[Json] = [
        _user("Find it."),
        {
            "type": "function_call",
            "call_id": "call_a",
            "namespace": "workspace",
            "name": "lookup",
            "arguments": "{}",
        },
        {"type": "function_call_output", "call_id": "call_a", "output": "found"},
    ]
    cases: list[tuple[list[Json], str, str | None]] = [
        # A flattened name may not repeat another tool's name.
        (
            [_namespace("workspace", [_function("lookup")]), _function("workspace__lookup")],
            "declares tool workspace__lookup twice once its namespace is flattened",
            None,
        ),
        (
            [_function("before"), _namespace("workspace", [custom])],
            "tool 1 nests an unadmitted custom tool",
            "$.tools[1]",
        ),
        (
            [_namespace("", [_function("lookup")])],
            "tool 0 declares an incomplete tool namespace",
            None,
        ),
    ]
    async with _engine(authority, sent, monkeypatch) as engine:
        for tools, message, path in cases:
            with pytest.raises(GatewayError) as refused:
                await _send(engine, CROSSED, "best_effort", tools, [_user("Find it.")])
            assert str(refused.value).endswith(message)
            assert getattr(refused.value, "path", None) == path
        # History alone names a namespace the request no longer declares.
        with pytest.raises(FidelityError) as undeclared:
            await _send(engine, CROSSED, "strict", [_function("after")], found)
        assert [issue.path for issue in undeclared.value.issues] == ["$.input[1]"]
        assert sent == []
        _, decision = await _send(engine, CROSSED, "best_effort", [_function("after")], found)
    assert [loss.feature for loss in decision.degradations] == ["conversation detail"]
    assert "found" in json.dumps(sent[0]["messages"])
    assert "tool_use" not in json.dumps(sent[0]["messages"])


async def test_a_group_that_has_not_reviewed_flattening_refuses_the_namespace_tool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, _ = _authority()
    sent: list[Json] = []
    tools = [_function("before"), _namespace("workspace", [_function("lookup")])]
    async with _engine(authority, sent, monkeypatch) as engine:
        with pytest.raises(GatewayError) as refused:
            await _send(engine, UNREVIEWED, "best_effort", tools, [_user("Find it.")])
    assert getattr(refused.value, "code", None) == "unadmitted-tool"
    assert getattr(refused.value, "path", None) == "$.tools[1]"
    assert sent == []


async def test_a_member_admits_flattening_only_under_its_own_review(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, code = _authority()
    crossed = next(
        group for group in authority["deploymentGroups"] if group["publicModelId"] == CROSSED
    )
    reviewed = list(single_wire_operation(crossed)["fidelityAdmission"]["degradationDecisions"])
    _without_review(authority, crossed)
    # The Group keeps its review; only its member withdraws its own.
    single_wire_operation(crossed)["fidelityAdmission"]["degradationDecisions"] = reviewed
    sent: list[Json] = []
    tools = [_namespace("workspace", [_function("lookup")])]
    async with _engine(authority, sent, monkeypatch) as engine:
        with pytest.raises(FidelityError) as refused:
            await _send(engine, CROSSED, "best_effort", tools, [_user("Find it.")])
    assert [(issue.code, issue.path) for issue in refused.value.issues] == [(code, "$.tools")]
    assert sent == []


async def test_a_refusal_after_a_flattened_namespace_names_the_callers_tool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority, _ = _authority()
    sent: list[Json] = []
    # Flattening turns the caller's second tool into the target's third.
    tools = [
        _namespace("workspace", [_function("lookup"), _function("search")]),
        {"type": "file_search", "vector_store_ids": ["vs_fixture"]},
    ]
    async with _engine(authority, sent, monkeypatch) as engine:
        with pytest.raises(FidelityError) as refused:
            await _send(engine, CROSSED, "best_effort", tools, [_user("Find it.")])
    assert [issue.path for issue in refused.value.issues] == ["$.tools[1]"]
    assert sent == []


def test_replayed_declarations_stop_before_the_previous_turn() -> None:
    declared: Json = {
        "type": "additional_tools",
        "role": "developer",
        "tools": [{"type": "namespace"}],
    }
    user: Json = {"type": "message", "role": "user", "content": "Continue."}
    call: Json = {"type": "function_call", "name": "wait"}
    items = [user, declared, call, user, declared, user]
    assert replayed_declarations(items) == [1]
    assert replayed_declarations(items[:2]) == []


def test_history_keeps_a_name_already_flattened() -> None:
    for name in ("lookup", "fixture__lookup"):
        item: Json = {"type": "function_call", "namespace": "fixture", "name": name}
        assert flatten_item(item) == {"type": "function_call", "name": "fixture__lookup"}
    output: Json = {"type": "function_call_output", "namespace": "fixture", "output": "done"}
    assert flatten_item(output) == {"type": "function_call_output", "output": "done"}


def test_invalid_declarations_precede_an_explicit_choice_requirement() -> None:
    from tokedex.catalogue import load_provider_facts
    from tokedex.engine.request_admission import required_tool_capabilities

    for tool, path in (("code_interpreter", "$.tools[0]"), ("function", "$.toolChoice")):
        with pytest.raises(FidelityError) as failure:
            required_tool_capabilities(
                {"tools": [{"type": tool, "name": "act"}]},
                load_provider_facts()["toolFamilies"],
                native_responses=False,
                capabilities={"tools.function-roundtrip"},
                requires_explicit_choice=True,
            )
        assert failure.value.issues[0].path == path
