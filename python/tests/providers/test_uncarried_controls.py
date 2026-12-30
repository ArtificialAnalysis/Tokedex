"""A control or content a provider protocol has no place for is refused by name or reported.

The rule is one for every wire, so each case runs on the protocols that share it, both through
the request analysis and through the encoder a direct client sends with.
"""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    chat_request,
    encode_request,
)
from tokedex.codecs.public import responses_public_item
from tokedex.core.ir import CanonicalResponseRequest, FidelityError, FidelityPolicy
from tokedex.core.types import ChatRequest
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]

PROVIDERS = {CHAT: "fixture-host", RESPONSES: "openai", MESSAGES: "anthropic", GOOGLE: "google"}
CONVERTED = (CHAT, MESSAGES, GOOGLE)
POLICIES: tuple[FidelityPolicy, ...] = ("strict", "best_effort")
PDF: Json = {
    "type": "input_file",
    "source": {"type": "base64", "data": "JVBERi0xLjQK", "mediaType": "application/pdf"},
}
IMAGE: Json = {
    "type": "input_image",
    "source": {"type": "base64", "data": "YWJj", "mediaType": "image/png"},
}
CALL: Json = {
    "type": "function_call",
    "assistantMessageId": "a1",
    "callId": "call_1",
    "callIdSource": "provider",
    "name": "lookup",
    "arguments": "{}",
}


def _user(*parts: Json) -> Json:
    return {"type": "message", "role": "user", "content": list(parts)}


def _text(text: str) -> Json:
    return {"type": "input_text", "text": text}


def _output(*parts: Json, **fields: Any) -> Json:
    return {"type": "function_call_output", "callId": "call_1", "output": list(parts), **fields}


def _analyze(
    dialect: str, policy: FidelityPolicy, provider: str | None = None, **fields: Any
) -> Json:
    analysis = RequestAnalysis(
        name=provider or PROVIDERS[dialect],
        dialect=dialect,
        input_modalities=["image", "file"],
    )
    request = {"model": "target", "maxOutputTokens": 64, "input": "Hi", **fields}
    return analysis.analyze_request(CanonicalResponseRequest.model_validate(request), policy)


def _encode(dialect: str, provider: str | None = None, **fields: Any) -> Json:
    deployment = {
        "providerId": provider or PROVIDERS[dialect],
        "upstreamModelId": "target",
        "operation": {"providerDialectId": dialect},
    }
    request = {"model": "target", "maxOutputTokens": 64, "input": "Hi", **fields}
    return encode_request(request, deployment, load_provider_facts(), fidelity="best_effort")


def _strict_paths(dialect: str, provider: str | None = None, **fields: Any) -> set[str]:
    """What strict refuses."""
    report = _analyze(dialect, "strict", provider, **fields)
    assert report["decision"] is None
    return {i["path"] for i in report["issues"] if i["fidelity"] == "unsupported"}


def _left_out(dialect: str, provider: str | None = None, **fields: Any) -> list[str]:
    """Where best effort says it left something of the conversation out, once it is sent."""
    _encode(dialect, provider, **fields)
    report = _analyze(dialect, "best_effort", provider, **fields)
    return next(
        loss["relatedPaths"]
        for loss in report["decision"]["degradations"]
        if loss["feature"] == "conversation detail"
    )


def _refused_paths(dialect: str, provider: str | None = None, **fields: Any) -> set[str]:
    """What the analysis refuses, after checking that every policy and the encoder agree."""
    found: list[set[str]] = []
    for policy in POLICIES:
        report = _analyze(dialect, policy, provider, **fields)
        assert report["decision"] is None
        found.append({i["path"] for i in report["issues"] if i["fidelity"] == "unsupported"})
    with pytest.raises(FidelityError) as raised:
        _encode(dialect, provider, **fields)
    found.append({issue.path for issue in raised.value.issues})
    assert found[0] == found[1] == found[2]
    return found[0]


def _notes(dialect: str, policy: FidelityPolicy, **fields: Any) -> list[tuple[str, str]]:
    report = _analyze(dialect, policy, **fields)
    assert report["decision"] is not None, report["issues"]
    return [
        (issue["code"], issue["path"])
        for issue in report["issues"]
        if issue["fidelity"] == "lossless_transform" and "code" in issue
    ]


NO_WIRE: list[tuple[str, Any]] = [
    ("conversation", "conv_fixture"),
    ("previousResponseId", "resp_fixture"),
    ("store", True),
    ("truncation", "auto"),
    ("maxToolCalls", 2),
    ("modalities", ["text", "audio"]),
    ("bestOf", 2),
    ("echo", True),
    ("suffix", "end"),
]


@pytest.mark.parametrize("dialect", CONVERTED)
@pytest.mark.parametrize(("field", "value"), NO_WIRE, ids=[field for field, _ in NO_WIRE])
def test_a_control_no_converted_wire_has_is_refused(dialect: str, field: str, value: Any) -> None:
    assert _refused_paths(dialect, **{field: value}) == {f"$.{field}"}


@pytest.mark.parametrize(
    ("dialect", "fields", "path"),
    [
        (CHAT, {"serviceTier": "flex"}, "$.serviceTier"),
        (GOOGLE, {"serviceTier": "priority"}, "$.serviceTier"),
        (CHAT, {"text": {"verbosity": "low"}}, "$.text.verbosity"),
        (GOOGLE, {"text": {"verbosity": "low"}}, "$.text"),
        (CHAT, {"topK": 5}, "$.topK"),
        (GOOGLE, {"logitBias": {"42": 5}}, "$.logitBias"),
        (MESSAGES, {"seed": 7}, "$.seed"),
    ],
)
def test_a_control_one_wire_lacks_is_refused_there(dialect: str, fields: Json, path: str) -> None:
    assert _refused_paths(dialect, **fields) == {path}


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("dialect", CONVERTED)
def test_a_client_of_its_own_refuses_a_reasoning_mode_it_cannot_send(
    dialect: str, policy: FidelityPolicy
) -> None:
    report = _analyze(dialect, policy, reasoning={"mode": "standard"})
    assert "$.reasoning.mode" in {
        issue["path"] for issue in report["issues"] if issue["fidelity"] == "unsupported"
    }


@pytest.mark.parametrize("dialect", CONVERTED)
@pytest.mark.parametrize("fields", [{"store": False}, {"truncation": "disabled"}])
def test_a_control_that_asks_for_what_happens_anyway_is_served(dialect: str, fields: Json) -> None:
    assert _analyze(dialect, "strict", **fields)["decision"] is not None
    assert _encode(dialect, **fields) == _encode(dialect)


@pytest.mark.parametrize("provider", ["openai", "xai"])
@pytest.mark.parametrize(
    ("options", "path"),
    [
        (
            {"openai": {"prediction": {"type": "content", "content": "Hi"}}},
            "$.providerOptions.openai.prediction",
        ),
        ({"anthropic": {"container": "fixture"}}, "$.providerOptions.anthropic"),
        ({"google": {"cachedContent": "fixture"}}, "$.providerOptions.google"),
        ({"other": {"elsewhere": {"flag": True}}}, "$.providerOptions.other"),
        ({"other": {"xai": {"flag": True}}}, "$.providerOptions.other"),
    ],
)
def test_responses_reads_no_other_protocols_options(
    provider: str, options: Json, path: str
) -> None:
    assert _refused_paths(RESPONSES, provider, providerOptions=options) == {path}


@pytest.mark.parametrize(
    ("dialect", "options", "path"),
    [
        (CHAT, {"anthropic": {"container": "fixture"}}, "$.providerOptions.anthropic"),
        (CHAT, {"google": {"safetySettings": []}}, "$.providerOptions.google"),
        (CHAT, {"other": {"elsewhere": {"flag": True}}}, "$.providerOptions.other"),
        (MESSAGES, {"openai": {"moderation": {}}}, "$.providerOptions.openai"),
        (MESSAGES, {"google": {"safetySettings": []}}, "$.providerOptions.google"),
        (MESSAGES, {"other": {"elsewhere": {"flag": True}}}, "$.providerOptions.other"),
        (GOOGLE, {"anthropic": {"container": "fixture"}}, "$.providerOptions"),
        (GOOGLE, {"other": {"elsewhere": {"flag": True}}}, "$.providerOptions"),
    ],
)
def test_options_for_another_provider_are_refused(dialect: str, options: Json, path: str) -> None:
    assert _refused_paths(dialect, providerOptions=options) == {path}


@pytest.mark.parametrize(
    ("dialect", "provider"),
    [(CHAT, None), (MESSAGES, None), (GOOGLE, None), (RESPONSES, "xai")],
    ids=["chat", "messages", "gemini", "xai"],
)
@pytest.mark.parametrize("detail", ["low", "high"])
def test_a_pdf_page_resolution_is_refused_or_left_out_where_nothing_carries_it(
    dialect: str, provider: str | None, detail: str
) -> None:
    part = {**PDF, "filename": "page.pdf", "detail": detail}
    fields: Json = {"input": [_user(_text("Read it."), part)]}
    report = _analyze(dialect, "strict", provider, **fields)
    assert report["decision"] is None
    assert [i["path"] for i in report["issues"] if i["feature"] == "PDF detail"] == [
        "$.input[0].content[1].detail"
    ]
    assert _left_out(dialect, provider, **fields) == ["$.input[*].content[*].detail"]


def _shown(*images: Json) -> Json:
    return {"input": [_user(_text("Look."), *images)]}


ORIGINAL: Json = {**IMAGE, "detail": "original"}
CLOSED_HOST: Json = {
    "providerId": "fixture-host",
    "displayName": "Closed Host",
    "requestFields": ["model", "messages", "max_completion_tokens", "tools", "stream"],
}


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    ("dialect", "provider", "target"),
    [
        (CHAT, None, "This Chat Completions host"),
        (RESPONSES, "xai", "xAI Responses"),
        (MESSAGES, None, "Anthropic Messages"),
        (GOOGLE, None, "Gemini"),
    ],
    ids=["chat", "xai", "messages", "gemini"],
)
def test_original_image_detail_is_refused_where_it_is_not_reviewed(
    dialect: str, provider: str | None, target: str, policy: FidelityPolicy
) -> None:
    turn = [_user(_text("Look."), ORIGINAL), CALL, _output(ORIGINAL)]
    report = _analyze(dialect, policy, provider, input=turn)
    assert report["decision"] is None
    assert [
        (issue["path"], issue["reason"])
        for issue in report["issues"]
        if issue["feature"] == "original image detail"
    ] == [
        (path, f'{target} is not reviewed for image detail "original"')
        for path in ("$.input[0].content[1].detail", "$.input[2].output[0].detail")
    ]


@pytest.mark.parametrize("dialect", [CHAT, RESPONSES])
def test_openai_is_sent_original_image_detail(dialect: str) -> None:
    assert _analyze(dialect, "strict", "openai", **_shown(ORIGINAL))["issues"] == []
    assert "original" in str(_encode(dialect, "openai", **_shown(ORIGINAL)))


def test_a_chat_model_reviewed_for_original_image_detail_is_sent_it() -> None:
    analysis = RequestAnalysis(
        name="fixture-host",
        dialect=CHAT,
        chat_host={"providerId": "fixture-host", "imageDetailOriginal": True},
        input_modalities=["image"],
    )
    request = CanonicalResponseRequest.model_validate({"model": "target", **_shown(ORIGINAL)})
    assert analysis.analyze_request(request, "strict")["issues"] == []


PROGRAM: Json = {"type": "program", "caller_id": "caller_1"}
CALL_FEATURE = "function call metadata/replay state"


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    ("dialect", "host", "features"),
    [
        (CHAT, None, (CALL_FEATURE, "tool result metadata")),
        (CHAT, CLOSED_HOST, (CALL_FEATURE, "tool result metadata")),
        (MESSAGES, None, (CALL_FEATURE, "function result metadata")),
        (GOOGLE, None, ("function call namespace/caller", "function result metadata")),
    ],
    ids=["chat", "closed-chat", "messages", "gemini"],
)
def test_a_replayed_calls_caller_is_refused_or_left_out_where_only_responses_has_it(
    dialect: str, host: Json | None, features: tuple[str, str], policy: FidelityPolicy
) -> None:
    analysis = RequestAnalysis(
        name=PROVIDERS[dialect], dialect=dialect, chat_host=host, input_modalities=["image"]
    )
    signature = {"type": "google.thought_signature", "signature": "c2ln", "encoding": "base64"}
    signed = {**CALL, "providerState": [signature]} if dialect == GOOGLE else CALL
    for index, (call, output) in enumerate(
        [
            ({**CALL, "caller": PROGRAM}, _output(_text("found"))),
            (signed, _output(_text("found"), caller=PROGRAM)),
        ]
    ):
        request = CanonicalResponseRequest.model_validate(
            {
                "model": "target",
                "maxOutputTokens": 64,
                "input": [_user(_text("Hi")), call, output],
            }
        )
        report = analysis.analyze_request(request, policy)
        if policy == "best_effort":
            assert [
                loss["relatedPaths"]
                for loss in report["decision"]["degradations"]
                if loss["feature"] == "conversation detail"
            ] == [["$.input[*].caller"]]
            continue
        assert report["decision"] is None
        refused = [
            (issue["path"], issue["feature"])
            for issue in report["issues"]
            if issue["fidelity"] == "unsupported"
        ]
        assert refused == [(f"$.input[{index + 1}]", features[index])]


def _replayed_by(caller: Json) -> list[Json]:
    """A conversation that replays both kinds of call, each made by ``caller``."""
    custom: Json = {**CALL, "type": "custom_tool_call", "callId": "call_2", "input": "one"}
    custom["assistantMessageId"] = "a2"
    del custom["arguments"]
    return [
        _user(_text("Hi")),
        {**CALL, "caller": caller},
        _output(_text("found"), caller=caller),
        {**custom, "caller": caller},
        {
            "type": "custom_tool_call_output",
            "callId": "call_2",
            "output": "done",
            "caller": caller,
        },
    ]


CALLER_PATHS = {f"$.input[{index}].caller" for index in range(1, 5)}


@pytest.mark.parametrize("provider", ["openai", "azure"])
@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("caller", [{"type": "direct"}, PROGRAM], ids=["direct", "program"])
def test_a_responses_host_that_takes_a_replayed_calls_caller_is_sent_it(
    caller: Json, policy: FidelityPolicy, provider: str
) -> None:
    fields: Json = {"input": _replayed_by(caller)}
    report = _analyze(RESPONSES, policy, provider, **fields)
    assert report["decision"] is not None and report["issues"] == []
    sent = _encode(RESPONSES, provider, **fields)["input"][1:]
    assert [item["caller"] for item in sent] == [caller] * 4


def test_a_replayed_calls_caller_reaches_a_tokedex_gateway() -> None:
    # The gateway judges it against the provider it selects.
    deployment = {
        "providerId": "openai",
        "upstreamModelId": "target",
        "operation": {"providerDialectId": RESPONSES},
    }
    sent = encode_request(
        {"model": "target", "input": _replayed_by(PROGRAM)},
        deployment,
        load_provider_facts(),
        public_responses_replay=responses_public_item,
    )
    assert [item["caller"] for item in sent["input"][1:]] == [PROGRAM] * 4


@pytest.mark.parametrize("provider", ["amazon-bedrock", "upstage", "wafer", "fixture-host"])
def test_a_replayed_calls_caller_is_refused_or_left_off_a_responses_host_that_does_not_document_it(
    provider: str,
) -> None:
    for caller in (PROGRAM, {}, {"type": "direct", "caller_id": "caller_1"}):
        fields: Json = {"input": _replayed_by(caller)}
        assert _strict_paths(RESPONSES, provider, **fields) == CALLER_PATHS
        assert _left_out(RESPONSES, provider, **fields) == ["$.input[*].caller"]


def test_strict_xai_refuses_a_replayed_calls_caller_as_its_own() -> None:
    fields: Json = {"input": _replayed_by(PROGRAM)}
    assert _strict_paths(RESPONSES, "xai", **fields) == CALLER_PATHS
    assert _left_out(RESPONSES, "xai", **fields) == ["$.input[*].caller"]
    refused = [
        issue["code"]
        for issue in _analyze(RESPONSES, "strict", "xai", **fields)["issues"]
        if issue["fidelity"] == "unsupported"
    ]
    assert refused == ["provider.fidelity.xai.unsupported"] * 4


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    ("dialect", "provider"),
    [
        *((RESPONSES, name) for name in ("amazon-bedrock", "upstage", "fixture-host", "xai")),
        *((dialect, PROVIDERS[dialect]) for dialect in (CHAT, MESSAGES, GOOGLE)),
    ],
)
def test_a_provider_with_no_field_for_it_serves_a_call_the_model_made_itself(
    dialect: str, provider: str, policy: FidelityPolicy
) -> None:
    def conversation(**by: Any) -> Json:
        signature = {"type": "google.thought_signature", "signature": "c2ln", "encoding": "base64"}
        state: Json = {"providerState": [signature]} if dialect == GOOGLE else {}
        turn = [_user(_text("Hi")), {**CALL, **state, **by}, _output(_text("found"), **by)]
        return {"input": turn, "maxOutputTokens": 64}

    asked = conversation(caller={"type": "direct"})
    report = _analyze(dialect, policy, provider, **asked)
    assert report["decision"] is not None
    assert report["issues"] == _analyze(dialect, policy, provider, **conversation())["issues"]
    assert _encode(dialect, provider, **asked) == _encode(dialect, provider, **conversation())


@pytest.mark.parametrize(
    ("dialect", "host", "family"),
    [
        (GOOGLE, None, "google"),
        (MESSAGES, None, "anthropic"),
        (CHAT, {"providerId": "fixture-host", "systemMessages": "leading-only"}, "openai"),
    ],
    ids=["gemini", "messages", "leading-only-chat"],
)
def test_a_system_message_moved_from_its_place_is_reported(
    dialect: str, host: Json | None, family: str
) -> None:
    analysis = RequestAnalysis(name=PROVIDERS[dialect], dialect=dialect, chat_host=host)
    lead, late = (
        {"type": "message", "role": role, "content": text}
        for role, text in (("system", "Be brief."), ("developer", "Answer in French."))
    )

    def analyze(policy: FidelityPolicy, *items: Json, **fields: Any) -> Json:
        request = {"model": "target", "maxOutputTokens": 64, "input": list(items), **fields}
        return analysis.analyze_request(CanonicalResponseRequest.model_validate(request), policy)

    code = f"provider.degradation.{family}.non_leading_instruction_hoisted"
    turn = _user(_text("Hi"))
    assert analyze("strict", lead, turn)["issues"] == []
    strict = analyze("strict", lead, turn, late)
    assert strict["decision"] is None
    assert [(issue["code"], issue["path"]) for issue in strict["issues"]] == [(code, "$.input")]
    losses = analyze("best_effort", lead, turn, late)["decision"]["degradations"]
    assert [loss["code"] for loss in losses] == [code]
    # A refusal of something else doesn't hide it.
    refused = analyze("strict", lead, turn, late, maxToolCalls=2)["issues"]
    assert [issue["path"] for issue in refused] == ["$.maxToolCalls", "$.input"]


@pytest.mark.parametrize("policy", POLICIES)
def test_xai_lists_its_own_losses_before_those_it_shares(policy: FidelityPolicy) -> None:
    named = {"type": "message", "role": "user", "name": "fixture-ana", "content": "Hi"}
    report = _analyze(RESPONSES, policy, "xai", input=[named], metadata={"ticket": "a"})
    if policy == "strict":
        listed = [issue for issue in report["issues"] if issue["fidelity"] == "unsupported"]
    else:
        listed = report["decision"]["degradations"]
    assert [entry["code"] for entry in listed] == [
        "provider.degradation.xai.metadata_omitted",
        "provider.degradation.openai.message_name_omitted",
    ]


XAI_REASONS = {
    "tool": "xAI Responses here serves functions, translated custom tools and automatic web search "
    "at best effort.",
    "name": "xAI tells a custom tool's calls from a function's by name alone.",
    "choice": "xAI Responses accepts auto, none, required or one named function.",
    "format": "A function taking one string cannot enforce a custom tool grammar.",
}


def _function(name: str) -> Json:
    return {"type": "function", "name": name, "parameters": {"type": "object"}}


def _custom(name: str, **fields: Any) -> Json:
    return {"type": "custom", "name": name, **fields}


def _xai_tools(policy: FidelityPolicy, **fields: Any) -> list[tuple[str, str, str]]:
    """What the analysis refuses, each with the code and reason TypeScript gives it."""
    refused = [
        issue
        for issue in _analyze(RESPONSES, policy, "xai", **fields)["issues"]
        if issue["fidelity"] == "unsupported"
    ]
    assert {issue["code"] for issue in refused} <= {"provider.fidelity.xai.unsupported"}
    return [(issue["path"], issue["feature"], issue["reason"]) for issue in refused]


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    "choice",
    [
        {"type": "allowed_tools", "mode": "auto", "tools": [{"type": "function", "name": "a"}]},
        {"type": "allowed_tools", "mode": "required", "tools": [{"type": "custom", "name": "b"}]},
    ],
    ids=["a function", "a custom tool"],
)
def test_xai_refuses_a_choice_among_allowed_tools(policy: FidelityPolicy, choice: Json) -> None:
    fields = {"tools": [_function("a"), _custom("b")], "toolChoice": choice}
    refusal = ("$.toolChoice", "allowed_tools tool choice", XAI_REASONS["choice"])
    assert _xai_tools(policy, **fields) == [refusal]
    assert _refused_paths(RESPONSES, "xai", **fields) == {"$.toolChoice"}


@pytest.mark.parametrize("policy", POLICIES)
def test_xai_refuses_a_choice_of_a_hosted_tool_beside_the_tool(policy: FidelityPolicy) -> None:
    hosted = {"type": "web_search"}
    assert _xai_tools(policy, tools=[hosted], toolChoice=hosted) == [
        ("$.tools[0]", "web_search tool", XAI_REASONS["tool"]),
        ("$.toolChoice", "web_search tool choice", XAI_REASONS["choice"]),
    ]


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    "tool",
    [
        {"type": "local_shell"},
        {"type": "code_interpreter", "container": {"type": "auto"}},
        {"type": "file_search", "vectorStoreIds": ["vs_1"]},
        {"type": "image_generation"},
        {"type": "mcp", "serverLabel": "s", "serverUrl": "https://mcp.example.com"},
        {"type": "web_search", "searchContextSize": "low"},
        {"type": "web_search_preview"},
    ],
    ids=lambda tool: tool["type"] + (" with a setting" if "searchContextSize" in tool else ""),
)
def test_xai_refuses_a_hosted_tool_it_does_not_serve(policy: FidelityPolicy, tool: Json) -> None:
    fields = {"tools": [_function("a"), tool]}
    refusal = ("$.tools[1]", f"{tool['type']} tool", XAI_REASONS["tool"])
    assert _xai_tools(policy, **fields) == [refusal]
    assert _refused_paths(RESPONSES, "xai", **fields) == {"$.tools[1]"}


@pytest.mark.parametrize("choice", [None, "auto", "none", "required"])
def test_xai_serves_a_plain_web_search_the_model_may_use_under_best_effort(
    choice: str | None,
) -> None:
    fields: Json = {"tools": [{"type": "web_search"}]}
    if choice is not None:
        fields["toolChoice"] = choice
    refusal = ("$.tools[0]", "web_search tool", XAI_REASONS["tool"])
    assert _xai_tools("strict", **fields) == [refusal]
    if choice in {None, "auto"}:
        # The policy is the call's own: the request need not name it.
        assert _xai_tools("best_effort", **fields) == []
        assert _encode(RESPONSES, "xai", **fields)["tools"] == [{"type": "web_search"}]
    else:
        assert _xai_tools("best_effort", **fields) == [refusal]


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    ("tools", "again"),
    [
        ([_function("a"), _function("a")], [1]),
        ([_function("a"), _custom("a")], [1]),
        ([_custom("a"), _function("a")], [1]),
        ([_custom("a"), _custom("a")], [1]),
        ([_function("a"), _function("b"), _custom("a"), _function("b")], [2, 3]),
    ],
    ids=["functions", "function then custom", "custom then function", "customs", "two names"],
)
def test_xai_refuses_each_tool_whose_name_is_taken(
    policy: FidelityPolicy, tools: list[Json], again: list[int]
) -> None:
    assert _xai_tools(policy, tools=tools) == [
        (f"$.tools[{index}].name", "tool name declared twice", XAI_REASONS["name"])
        for index in again
    ]
    assert _refused_paths(RESPONSES, "xai", tools=tools) == {
        f"$.tools[{index}].name" for index in again
    }


@pytest.mark.parametrize("policy", POLICIES)
def test_xai_lists_every_tool_it_refuses_in_typescripts_order(policy: FidelityPolicy) -> None:
    grammar = {"type": "grammar", "syntax": "regex", "definition": "[a-z]+"}
    refused = _xai_tools(
        policy,
        include=["file_search_call.results"],
        tools=[
            _custom("g", format=grammar),
            _function("a"),
            {"type": "local_shell"},
            _custom("a"),
        ],
        toolChoice={"type": "allowed_tools", "mode": "auto", "tools": [_custom("g")]},
        input=[{"type": "item_reference", "id": "item_1"}, _user(_text("Hi"))],
    )
    paths = ["$.include[0]", "$.tools[2]", "$.tools[3].name", "$.toolChoice", "$.input[0]"]
    # Best effort describes the grammar to the model.
    if policy == "strict":
        paths.append("$.tools[0].format")
        assert refused[-1][1:] == ("custom tool grammar", XAI_REASONS["format"])
    assert [path for path, _, _ in refused] == paths


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("named", [_custom("a"), {"type": "function", "name": "b"}])
def test_xai_is_sent_a_choice_of_one_named_tool(policy: FidelityPolicy, named: Json) -> None:
    fields = {"tools": [_custom("a"), _function("b")], "toolChoice": named}
    assert _xai_tools(policy, **fields) == []
    body = _encode(RESPONSES, "xai", **fields)
    assert [tool["type"] for tool in body["tools"]] == ["function", "function"]
    assert body["tool_choice"] == {"type": "function", "name": named["name"]}


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    ("names", "again"),
    [(["a", "a"], [1]), (["a", "b", "a", "b"], [2, 3]), (["a", "a", "a"], [1, 2])],
    ids=["two", "two names", "three"],
)
def test_messages_refuses_each_function_whose_name_is_taken(
    policy: FidelityPolicy, names: list[str], again: list[int]
) -> None:
    tools = [_function(name) for name in names]
    paths = [f"$.tools[{index}].name" for index in again]
    issues = _analyze(MESSAGES, policy, tools=tools)["issues"]
    assert [(issue["path"], issue["feature"]) for issue in issues] == [
        (path, "tool name declared twice") for path in paths
    ]
    assert _refused_paths(MESSAGES, tools=tools) == set(paths)


@pytest.mark.parametrize("policy", POLICIES)
def test_messages_lists_a_taken_name_between_the_tools_and_the_choice_it_refuses(
    policy: FidelityPolicy,
) -> None:
    fields: Json = {
        "tools": [_function("a"), _function("a")],
        "toolChoice": {
            "type": "allowed_tools",
            "mode": "auto",
            "tools": [{"type": "function", "name": "a"}],
        },
        "input": [_user({**IMAGE, "detail": "original"})],
        "seed": 3,
    }

    def refused(**changed: Any) -> list[str]:
        issues = _analyze(MESSAGES, policy, **{**fields, **changed})["issues"]
        return [issue["path"] for issue in issues]

    image = "$.input[0].content[0].detail"
    assert refused() == ["$.seed", "$.tools[1].name", "$.toolChoice", image]
    hosted = {"type": "mcp", "serverLabel": "s", "serverUrl": "https://mcp.example.com"}
    tools = [*fields["tools"], hosted]
    assert refused(tools=tools) == ["$.seed", "$.tools[2]", "$.tools[1].name", image]


@pytest.mark.parametrize("policy", POLICIES)
def test_gemini_lists_a_name_a_custom_tool_shares_between_the_tools_and_the_choice_it_refuses(
    policy: FidelityPolicy,
) -> None:
    # The engine declares a custom tool as a function and hands on its name.
    tools = [_function(name) for name in ("a", "b", "b", "a")]
    chosen = {"type": "allowed_tools", "mode": "auto", "tools": [{"type": "function", "name": "a"}]}
    image = _user({**IMAGE, "detail": "original"})
    request: Json = {"tools": tools, "toolChoice": chosen, "input": [image], "logitBias": {"1": 1}}
    analysis = RequestAnalysis(name="google", dialect=GOOGLE, input_modalities=["image"])
    canonical = CanonicalResponseRequest.model_validate({"model": "target", **request})
    issues = analysis.analyze_request(canonical, policy, custom_names={"a"})["issues"]
    detail = "$.input[0].content[0].detail"
    assert [i["path"] for i in issues] == ["$.logitBias", "$.tools[3].name", "$.toolChoice", detail]
    with pytest.raises(FidelityError) as raised:
        _encode(GOOGLE, tools=tools, _customToolNames={"a"})
    assert [(issue.path, issue.feature) for issue in raised.value.issues] == [
        ("$.tools[3].name", "tool name declared twice")
    ]


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("dialect", list(PROVIDERS))
def test_functions_are_sent_when_their_names_differ_or_the_wire_tells_them_apart(
    dialect: str, policy: FidelityPolicy
) -> None:
    pairs = [("a", "b")] if dialect == MESSAGES else [("a", "b"), ("a", "a")]
    for pair in pairs:
        tools = [_function(name) for name in pair]
        assert _analyze(dialect, policy, tools=tools)["decision"] is not None
        sent = _encode(dialect, tools=tools)["tools"]
        declared = sent[0]["functionDeclarations"] if dialect == GOOGLE else sent
        assert [(tool.get("function") or tool)["name"] for tool in declared] == list(pair)


@pytest.mark.parametrize(
    ("raw", "codes", "sent"),
    [
        ({"metadata": {"ticket": "a"}}, ["degradation.xai.metadata_omitted"], {}),
        (
            {"prompt_cache_retention": "24h", "prompt_cache_options": {"mode": "explicit"}},
            ["degradation.xai.prompt_cache_options_omitted"],
            {},
        ),
        ({"store": True}, ["xai.store_sent_false"], {}),
        (
            {"max_tool_calls": 2, "truncation": "auto", "fixture_field": 1},
            ["xai.max_tool_calls_ignored", "xai.truncation_ignored"],
            {"max_tool_calls": 2, "truncation": "auto", "fixture_field": 1},
        ),
    ],
)
def test_xai_is_not_sent_in_the_raw_extension_what_it_is_not_sent_typed(
    raw: Json, codes: list[str], sent: Json
) -> None:
    asked: Json = {"extensions": {"openai.responses": raw}, "maxOutputTokens": None}
    report = _analyze(RESPONSES, "best_effort", "xai", **asked)
    entries = [*report["decision"]["degradations"], *report["issues"]]
    told = [entry["code"] for entry in entries if entry.get("code")]
    withheld = "provider.xai.reasoning_state_withheld"
    assert [code for code in told if code != withheld] == [f"provider.{code}" for code in codes]
    body = _encode(RESPONSES, "xai", **asked)
    assert body["store"] is False
    assert {key: body[key] for key in raw if key in body and key != "store"} == sent


@pytest.mark.parametrize("parallel", [True, False])
@pytest.mark.parametrize("declared", [{}, {"tools": []}], ids=["no list", "an empty list"])
def test_xai_is_sent_no_auto_choice_or_parallel_switch_without_tools(
    declared: Json, parallel: bool
) -> None:
    # Codex's compaction request: earlier calls in the history and nothing left to call.
    asked: Json = {**declared, "input": [_user(_text("Hi")), CALL, _output(_text("Done"))]}
    unused: Json = {"toolChoice": "auto", "parallelToolCalls": parallel}
    body = _encode(RESPONSES, "xai", **asked, **unused)
    assert body == _encode(RESPONSES, "xai", **asked)
    assert body.get("tools") == declared.get("tools")
    assert not {"tool_choice", "parallel_tool_calls"} & body.keys()
    kinds = [item["type"] for item in body["input"]]
    assert kinds == ["message", "function_call", "function_call_output"]
    for policy in POLICIES:
        report = _analyze(RESPONSES, policy, "xai", **asked, **unused)
        assert report == _analyze(RESPONSES, policy, "xai", **asked)


@pytest.mark.parametrize("choice", ["none", "required"])
def test_xai_judges_any_other_choice_made_without_tools(choice: str) -> None:
    body = _encode(RESPONSES, "xai", tools=[], toolChoice=choice, parallelToolCalls=False)
    assert body["tools"] == []
    assert body["tool_choice"] == choice
    assert "parallel_tool_calls" not in body


def test_xai_is_sent_the_choice_and_parallel_switch_beside_a_tool() -> None:
    fields: Json = {"tools": [_function("a")], "toolChoice": "auto", "parallelToolCalls": False}
    body = _encode(RESPONSES, "xai", **fields)
    assert [tool["name"] for tool in body["tools"]] == ["a"]
    assert body["tool_choice"] == "auto"
    assert body["parallel_tool_calls"] is False


def test_chat_options_with_canonical_fields_leave_no_bag_to_refuse() -> None:
    def chat(options: Json) -> Json:
        messages = [{"role": "user", "content": "Hi"}]
        request = {"model": "target", "messages": messages, "providerOptions": options}
        return chat_request(ChatRequest.model_validate(request))

    keyed = chat({"openai": {"prompt_cache_key": "fixture"}})
    assert keyed["promptCache"] == {"key": "fixture"}
    empty = chat({"openai": {}})
    for asked in (keyed, empty):
        assert "providerOptions" not in asked
        for dialect in PROVIDERS:
            found = _analyze(dialect, "strict", **asked)["issues"]
            assert not [i for i in found if i["path"].startswith("$.providerOptions")]
    # A host's own bag is kept even when it is empty, and what is left of one still counts.
    assert chat({"fixture-host": {}})["providerOptions"] == {"other": {"fixture-host": {}}}
    more = chat({"openai": {"prompt_cache_key": "fixture", "flag": True}})
    refused = _analyze(MESSAGES, "strict", **more)["issues"]
    assert [issue["path"] for issue in refused] == ["$.providerOptions.other"]


@pytest.mark.parametrize("dialect", [CHAT, RESPONSES])
def test_the_note_on_a_tool_results_name_follows_the_names_that_are_lost(dialect: str) -> None:
    calls = [
        {
            "type": "function_call",
            "callId": f"call_{index}",
            "callIdSource": "provider",
            "assistantMessageId": "a1",
            "name": "lookup",
            "arguments": "{}",
            "status": "completed",
        }
        for index in (1, 2)
    ]
    results = [
        {"type": "function_call_output", "callId": call_id, "name": name, "output": "done"}
        for call_id, name in (("call_1", "lookup"), ("call_2", "other"))
    ]
    report = _analyze(
        dialect,
        "strict",
        input=[*calls, *results],
        providerOptions={"google": {"cachedContent": "fixture"}},
    )
    assert [issue.get("code") or issue["path"] for issue in report["issues"]] == [
        "provider.degradation.openai.message_name_omitted",
        "provider.openai.tool_result_name_implied",
        "$.providerOptions.google",
    ]


CONTEXT: Json = {**PDF, "extensions": {MESSAGES: {"context": "A page."}}}
CITED: Json = {
    "type": "message",
    "role": "assistant",
    "assistantMessageId": "a1",
    "content": [
        {
            "type": "output_text",
            "text": "Ready.",
            "annotations": [
                {
                    "type": "provider_citation",
                    "dialect": MESSAGES,
                    "citation": {
                        "type": "char_location",
                        "cited_text": "Ready",
                        "document_index": 0,
                        "document_title": None,
                        "start_char_index": 0,
                        "end_char_index": 5,
                    },
                }
            ],
        }
    ],
}


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    ("dialect", "family"), [(CHAT, "openai"), (RESPONSES, "openai"), (GOOGLE, "google")]
)
def test_a_messages_documents_context_is_sent_as_text_and_noted(
    dialect: str, family: str, policy: FidelityPolicy
) -> None:
    part = {**CONTEXT, "filename": "page.pdf"}
    fields: Json = {"input": [_user(_text("Read it."), part)]}
    assert (
        f"provider.{family}.document_context_inlined",
        "$.input[0].content[1].extensions.anthropic.messages.context",
    ) in _notes(dialect, policy, **fields)
    assert "A page." in str(_encode(dialect, **fields))


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    ("dialect", "family"), [(CHAT, "openai"), (RESPONSES, "openai"), (GOOGLE, "google")]
)
def test_anthropic_citations_in_history_are_left_out_and_noted(
    dialect: str, family: str, policy: FidelityPolicy
) -> None:
    fields: Json = {"input": [_user(_text("Hi")), CITED, _user(_text("Thanks"))]}
    assert _notes(dialect, policy, **fields) == [
        (f"provider.{family}.replayed_citations_omitted", "$.input[1].content[0].annotations")
    ]
    assert "char_location" not in str(_encode(dialect, **fields))


@pytest.mark.parametrize("policy", POLICIES)
def test_a_failed_tool_result_says_so_in_a_chat_tool_message(policy: FidelityPolicy) -> None:
    fields: Json = {"input": [_user(_text("Hi")), CALL, _output(_text("not found"), isError=True)]}
    assert _notes(CHAT, policy, **fields) == [
        ("provider.openai.tool_error_flag_inlined", "$.input[2].isError")
    ]
    assert _encode(CHAT, **fields)["messages"][-1]["content"] == "Error: not found"


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(("dialect", "family"), [(CHAT, "openai"), (GOOGLE, "google")])
def test_text_after_a_tool_results_attachment_keeps_its_order_and_is_noted(
    dialect: str, family: str, policy: FidelityPolicy
) -> None:
    signature = {"type": "google.thought_signature", "signature": "c2ln", "encoding": "base64"}
    call = {**CALL, "providerState": [signature]} if dialect == GOOGLE else CALL
    turn = [_user(_text("Hi")), call]
    after: Json = {"input": [*turn, _output(IMAGE, _text("The chart above."))]}
    code = f"provider.{family}.tool_result_relocated"
    assert (code, "$.input[2].output") in _notes(dialect, policy, **after)
    before: Json = {"input": [*turn, _output(_text("The chart below."), IMAGE)]}
    assert code not in {found for found, _ in _notes(dialect, policy, **before)}


def test_an_instruction_turns_attachments_are_sent_before_the_input() -> None:
    turn = [_user(_text("Look.")), CALL, _output(IMAGE)]
    messages = _encode(CHAT, instructions=turn, input=[_user(_text("Hi"))])["messages"]
    assert [message["role"] for message in messages] == [
        "user",
        "assistant",
        "tool",
        "user",
        "user",
    ]
    assert messages[3]["content"][-1]["type"] == "image_url"
    assert messages[4]["content"] == [{"type": "text", "text": "Hi"}]


NOTHING_TO_CALL = ("$.toolChoice", "tool choice without a function declaration")
NOT_A_FORCED_LIST = ("$.toolChoice", "allowed tools other than required functions")


def _allowed(mode: str, *names: str) -> Json:
    tools = [{"type": "function", "name": name} for name in names]
    return {"type": "allowed_tools", "mode": mode, "tools": tools}


@pytest.mark.parametrize(
    "declared",
    [{}, {"tools": []}, {"tools": [{"type": "web_search"}]}],
    ids=["no list", "an empty list", "only a search"],
)
@pytest.mark.parametrize(
    ("choice", "expected"),
    [
        ("required", [NOTHING_TO_CALL]),
        (_allowed("required"), [NOT_A_FORCED_LIST, NOTHING_TO_CALL]),
        (_allowed("auto"), [NOT_A_FORCED_LIST, NOTHING_TO_CALL]),
    ],
    ids=["required", "forced list", "auto list"],
)
def test_gemini_takes_no_choice_without_a_function_to_call(
    choice: Any, expected: list[tuple[str, str]], declared: Json
) -> None:
    fields: Json = {**declared, "toolChoice": choice}
    with pytest.raises(FidelityError) as raised:
        _encode(GOOGLE, **fields)
    encoded = [(issue.path, issue.feature) for issue in raised.value.issues]
    assert [issue for issue in encoded if issue[0] == "$.toolChoice"] == expected
    for policy in POLICIES:
        report = _analyze(GOOGLE, policy, **fields)
        assert report["decision"] is None
        listed = [(issue["path"], issue["feature"]) for issue in report["issues"]]
        assert [issue for issue in listed if issue[0] == "$.toolChoice"] == expected


@pytest.mark.parametrize("policy", POLICIES)
def test_gemini_takes_a_forced_call_to_a_declared_function(policy: FidelityPolicy) -> None:
    for choice in ("required", {"type": "function", "name": "a"}, _allowed("required", "a")):
        fields: Json = {"tools": [_function("a")], "toolChoice": choice}
        assert _notes(GOOGLE, policy, **fields) == []
        config = _encode(GOOGLE, **fields)["toolConfig"]["functionCallingConfig"]
        assert config["mode"] == "ANY"
        assert config.get("allowedFunctionNames") == (None if choice == "required" else ["a"])


@pytest.mark.parametrize("policy", POLICIES)
def test_gemini_refuses_a_list_of_functions_it_is_not_forced_to_call(
    policy: FidelityPolicy,
) -> None:
    fields: Json = {"tools": [_function("a"), _function("b")], "toolChoice": _allowed("auto", "a")}
    report = _analyze(GOOGLE, policy, **fields)
    assert [(i["path"], i["feature"]) for i in report["issues"]] == [NOT_A_FORCED_LIST]
    assert report["issues"][0]["reason"] == (
        "Gemini limits only a forced (ANY) call to a list of functions"
    )
