"""What only the Responses API takes: its raw fields, an item's status and items as instructions.

Each rule is one for every provider protocol, so each case runs on all that share it, through the
request analysis or the host codec's own, and through the encoder that sends the request. The
TypeScript references are ``codecs/src/shared`` and ``responses/provider/instruction-items.ts``.
"""

from __future__ import annotations

import copy
import functools
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import bedrock_converse, cohere
from tokedex.codecs.bedrock_converse import CONVERSE
from tokedex.codecs.canonical import CHAT, GOOGLE, MESSAGES, RESPONSES, encode_request
from tokedex.codecs.cohere import COHERE
from tokedex.codecs.public import responses_public_item
from tokedex.codecs.request_issues import UNKNOWN_FIELDS
from tokedex.core._internal.json import array_value
from tokedex.core.ir import CanonicalResponseRequest, FidelityError, FidelityPolicy
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]

PROVIDERS = {
    CHAT: "fixture-host",
    MESSAGES: "anthropic",
    GOOGLE: "google",
    CONVERSE: "amazon-bedrock",
    COHERE: "cohere",
}
OTHER_APIS = tuple(PROVIDERS)
#: The part of each loss's code that names the target.
FAMILIES = {
    CHAT: "openai",
    RESPONSES: "openai",
    MESSAGES: "anthropic",
    GOOGLE: "google",
    CONVERSE: "bedrock",
    COHERE: "cohere",
}
POLICIES: tuple[FidelityPolicy, ...] = ("strict", "best_effort")
USER: Json = {"type": "message", "role": "user", "content": "Hi"}
TOOL: Json = {"type": "function", "name": "lookup", "parameters": {"type": "object"}}
CALL: Json = {
    "type": "function_call",
    "assistantMessageId": "a1",
    "callId": "call_1",
    "callIdSource": "provider",
    "name": "lookup",
    "arguments": "{}",
}
#: Gemini takes a call back only with the signature it came with.
SIGNATURE: Json = {
    "type": "google.thought_signature",
    "signature": "c2lnbmF0dXJl",
    "encoding": "base64",
}
RESULT: Json = {
    "type": "function_call_output",
    "callId": "call_1",
    "output": [{"type": "input_text", "text": "found"}],
}
ANSWER: Json = {
    "type": "message",
    "role": "assistant",
    "assistantMessageId": "a1",
    "content": [{"type": "output_text", "text": "Yes", "annotations": []}],
}


def _raw(**fields: Any) -> Json:
    return {"extensions": {RESPONSES: fields}}


NOTE = _raw(note="kept")
_NOTED: Json = {RESPONSES: {"note": "kept"}}
GEMINI = "google.gemini"


def _request(**fields: Any) -> Json:
    return {"model": "target", "maxOutputTokens": 64, "input": [USER], **copy.deepcopy(fields)}


def _history(dialect: str, items: list[Json]) -> list[Json]:
    signed: Json = {"providerState": [SIGNATURE]} if dialect == GOOGLE else {}
    return [{**item, **signed} if item["type"] == "function_call" else item for item in items]


@functools.cache
def _analysis(provider: str, dialect: str) -> RequestAnalysis:
    return RequestAnalysis(name=provider, dialect=dialect)


def _analyze(
    dialect: str, policy: FidelityPolicy, request: Json, provider: str | None = None
) -> Json:
    if dialect == CONVERSE:
        return bedrock_converse.analysis(request, policy)
    if dialect == COHERE:
        return cohere.analysis(request, policy)
    return _analysis(provider or PROVIDERS[dialect], dialect).analyze_request(
        CanonicalResponseRequest.model_validate(request), policy
    )


def _encode(dialect: str, request: Json, provider: str | None = None) -> Json:
    deployment: Json = {
        "providerId": provider or PROVIDERS[dialect],
        "upstreamModelId": "target",
        "operation": {"providerDialectId": dialect},
    }
    if dialect == CONVERSE:
        return bedrock_converse.encode(request)
    return encode_request(request, deployment, load_provider_facts(), fidelity="best_effort")


def _unsupported(report: Json) -> list[tuple[str, str]]:
    assert report["decision"] is None
    return [
        (issue["path"], issue["feature"])
        for issue in report["issues"]
        if issue["fidelity"] == "unsupported"
    ]


def _refused(dialect: str, request: Json, provider: str | None = None) -> list[tuple[str, str]]:
    """What is refused, after checking that both policies and the encoder agree."""
    found = [_unsupported(_analyze(dialect, policy, request, provider)) for policy in POLICIES]
    with pytest.raises(FidelityError) as raised:
        _encode(dialect, request, provider)
    found.append([(issue.path, issue.feature) for issue in raised.value.issues])
    assert found[0] == found[1] == found[2]
    return found[0]


def _status_notes(
    dialect: str, policy: FidelityPolicy, request: Json, provider: str | None = None
) -> list[tuple[str, str]]:
    report = _analyze(dialect, policy, request, provider)
    assert report["decision"] is not None, report["issues"]
    assert report["decision"]["degradations"] == []
    return [
        (issue["code"], issue["path"])
        for issue in report["issues"]
        if issue["fidelity"] == "native" and issue["feature"] == "item status"
    ]


SETTINGS: dict[str, Json] = {
    "$": NOTE,
    "$.text": {"text": NOTE},
    "$.reasoning": {"reasoning": NOTE},
    "$.tools[1]": {"tools": [TOOL, {**TOOL, "name": "second", **NOTE}]},
}


@pytest.mark.parametrize("dialect", OTHER_APIS)
@pytest.mark.parametrize("place", SETTINGS)
def test_an_unknown_field_on_a_setting_is_refused_by_every_other_api(
    dialect: str, place: str
) -> None:
    refused = _refused(dialect, _request(**SETTINGS[place]))
    # Converse has no reasoning control at all, so it refuses that too.
    assert [entry for entry in refused if entry[0] != "$.reasoning"] == [
        (f"{place}.extensions.openai.responses.note", "raw Responses field note")
    ]


CONVERSATION: dict[str, Json] = {
    "$.instructions[*]": {
        "instructions": [{"type": "message", "role": "system", "content": "Be brief.", **NOTE}]
    },
    "$.input[*]": {"input": [{**USER, **NOTE}, {**USER, **NOTE}]},
    "$.input[*].content[*]": {
        "input": [{**USER, "content": [{"type": "input_text", "text": "Hi", **NOTE}]}]
    },
    "$.input[*].output[*]": {
        "input": [
            USER,
            CALL,
            {**RESULT, "output": [{"type": "input_text", "text": "found", **NOTE}]},
        ],
        "tools": [TOOL],
    },
}


@pytest.mark.parametrize("dialect", OTHER_APIS)
@pytest.mark.parametrize("place", CONVERSATION)
def test_an_unknown_field_of_the_conversation_is_reported_by_every_other_api(
    dialect: str, place: str
) -> None:
    fields = CONVERSATION[place]
    request = _request(**{**fields, "input": _history(dialect, fields.get("input", [USER]))})
    named = [f"{place}.note"]
    decision = _analyze(dialect, "best_effort", request)["decision"]
    assert [
        (loss["code"], loss["path"], loss["relatedPaths"], loss["action"])
        for loss in decision["degradations"]
    ] == [
        (
            f"provider.degradation.{FAMILIES[dialect]}.unknown_field_omitted",
            "$.input",
            named,
            "omit",
        )
    ]
    strict = _analyze(dialect, "strict", request)
    assert _unsupported(strict) == [("$.input", "unknown field")]
    assert [
        issue["relatedPaths"] for issue in strict["issues"] if issue["fidelity"] == "unsupported"
    ] == [named]
    assert "note" not in str(_encode(dialect, request))


@pytest.mark.parametrize("dialect", OTHER_APIS)
def test_a_long_list_of_unknown_fields_or_an_odd_name_stays_short(dialect: str) -> None:
    def named(*items: Json) -> list[str]:
        report = _analyze(dialect, "best_effort", _request(input=list(items)))
        (loss,) = report["decision"]["degradations"]
        return loss["relatedPaths"]

    many = {f"field_{index}": 1 for index in range(200)}
    assert named({**USER, **_raw(**many)}) == [f"$.input[*].field_{index}" for index in range(16)]
    assert named({**USER, **_raw(**{"naïve\nname": 1, "x" * 65: 1})}) == ["$.input[*].?"]


@pytest.mark.parametrize("dialect", OTHER_APIS)
@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    "fields",
    [
        _raw(note=None),
        _raw(client_metadata={"run": "1"}),
        {"input": [{**USER, **_raw(note=None)}]},
    ],
)
def test_an_unknown_field_that_asks_for_nothing_is_served(
    dialect: str, policy: FidelityPolicy, fields: Json
) -> None:
    report = _analyze(dialect, policy, _request(**fields))
    assert report["decision"] is not None
    assert report["decision"]["degradations"] == []
    assert _encode(dialect, _request(**fields)) == _encode(dialect, _request())


@pytest.mark.parametrize("dialect", OTHER_APIS)
def test_a_label_for_the_request_asks_for_something_below_the_root(dialect: str) -> None:
    assert _refused(dialect, _request(text=_raw(client_metadata={"run": "1"}))) == [
        (
            "$.text.extensions.openai.responses.client_metadata",
            "raw Responses field client_metadata",
        )
    ]


@pytest.mark.parametrize("dialect", [*OTHER_APIS, RESPONSES])
def test_what_chat_ingress_lists_is_reported_by_every_target_and_sent_to_none(
    dialect: str,
) -> None:
    named = ["$.messages[*].note"]
    request = _request(extensions={UNKNOWN_FIELDS: {"paths": named}})
    provider = "openai" if dialect == RESPONSES else None
    decision = _analyze(dialect, "best_effort", request, provider)["decision"]
    assert [(loss["path"], loss["relatedPaths"]) for loss in decision["degradations"]] == [
        ("$.input", named)
    ]
    assert _unsupported(_analyze(dialect, "strict", request, provider)) == [
        ("$.input", "unknown field")
    ]
    assert _encode(dialect, request, provider) == _encode(dialect, _request(), provider)


def test_messages_refuses_a_raw_reasoning_field_once_beside_thinking_turned_off() -> None:
    assert _refused(MESSAGES, _request(reasoning={"effort": "none", **NOTE})) == [
        ("$.reasoning.extensions.openai.responses.note", "raw Responses field note")
    ]


def test_a_responses_host_is_sent_a_raw_field_at_every_level() -> None:
    def marked(value: Json, field: str = "content") -> Json:
        parts = [{**part, **_raw(note="part")} for part in value[field]]
        return {**value, field: parts, **_raw(note="item")}

    reasoning: Json = {
        "type": "reasoning",
        "assistantMessageId": "a1",
        "id": "rs_1",
        "content": [{"type": "reasoning_text", "text": "why"}],
        "summary": [{"type": "summary_text", "text": "so", **_raw(note="summary")}],
    }
    user = {**USER, "content": [{"type": "input_text", "text": "Hi"}]}
    custom_call = {
        "type": "custom_tool_call",
        "assistantMessageId": "a1",
        "callId": "call_2",
        "callIdSource": "provider",
        "name": "patch",
        "input": "x",
    }
    custom_result = {**RESULT, "type": "custom_tool_call_output", "callId": "call_2"}
    request = _request(
        text=_raw(note="text"),
        reasoning={"effort": "low", **_raw(note="reasoning")},
        tools=[{**TOOL, **_raw(note="tool")}, {"type": "custom", "name": "patch"}],
        input=[
            marked(user),
            marked(reasoning),
            marked(ANSWER),
            {**CALL, **_raw(note="item")},
            {**custom_call, **_raw(note="item")},
            marked(RESULT, "output"),
            marked(custom_result, "output"),
            {"type": "item_reference", "id": "msg_1", **_raw(note="item")},
        ],
        **_raw(note="request"),
    )
    for policy in POLICIES:
        report = _analyze(RESPONSES, policy, request, "openai")
        assert report["decision"] is not None, report["issues"]
        assert report["decision"]["degradations"] == []
    body = _encode(RESPONSES, request, "openai")
    settings = [body, body["text"], body["reasoning"], body["tools"][0]]
    assert [setting["note"] for setting in settings] == ["request", "text", "reasoning", "tool"]
    assert [item["note"] for item in body["input"]] == ["item"] * 8
    parts: Json = {
        field: [part.get("note") for item in body["input"] for part in array_value(item.get(field))]
        for field in ("content", "output", "summary")
    }
    assert parts == {"content": ["part"] * 3, "output": ["part"] * 2, "summary": ["summary"]}


@pytest.mark.parametrize("provider", ["openai", "azure", "xai"])
@pytest.mark.parametrize("value", [True, False, None])
def test_a_raw_stream_field_is_refused_on_a_responses_host(provider: str, value: Any) -> None:
    refused = _refused(RESPONSES, _request(**_raw(stream=value)), provider)
    assert ("$.extensions.openai.responses.stream", "raw stream field") in refused


@pytest.mark.parametrize("stream", [True, False])
def test_a_raw_stream_field_is_refused_on_a_messages_host(stream: bool) -> None:
    request = _request(stream=stream, extensions={MESSAGES: {"stream": True}})
    assert [path for path, _ in _refused(MESSAGES, request)] == [
        "$.extensions.anthropic.messages.stream"
    ]


@pytest.mark.parametrize(
    ("dialect", "provider", "path"),
    [
        (RESPONSES, "openai", "$.providerOptions.openai.extensions"),
        (RESPONSES, "xai", "$.providerOptions.openai.extensions"),
        (CHAT, "openai", "$.providerOptions.openai.extensions"),
        (MESSAGES, "anthropic", "$.providerOptions.anthropic.extensions"),
        (GOOGLE, "google", "$.providerOptions.google.extensions"),
        *((dialect, None, "$.providerOptions.extensions") for dialect in (RESPONSES, *OTHER_APIS)),
    ],
)
def test_raw_fields_are_refused_where_nothing_reads_them(
    dialect: str, provider: str | None, path: str
) -> None:
    def holding(extensions: Json) -> Json:
        held: Json = {"extensions": extensions}
        for key in reversed(path.split(".")[1:-1]):
            held = {key: held}
        return _request(**held)

    provider = provider or PROVIDERS.get(dialect, "openai")
    assert path in [each for each, _ in _refused(dialect, holding(_NOTED), provider)]
    if dialect not in {CONVERSE, COHERE}:
        for nothing in ({}, {RESPONSES: {"note": None}}):
            report = _analyze(dialect, "strict", holding(nothing), provider)
            assert report["decision"] is not None, report["issues"]
            assert "extensions" not in _encode(dialect, holding(nothing), provider)


def test_raw_chat_fields_are_refused_where_a_chat_host_is_not_sent_them() -> None:
    request = _request(extensions={"openai.chat": {"seed": 7, "user": None}})
    assert [path for path, _ in _refused(CHAT, request)] == ["$.extensions.openai.chat.seed"]


def test_raw_prompt_cache_options_reach_responses_and_are_never_lost_elsewhere() -> None:
    request = _request(promptCache={"ttl": "30m", **NOTE})
    assert _encode(RESPONSES, request, "openai")["prompt_cache_options"] == {
        "ttl": "30m",
        "note": "kept",
    }
    raw = _request(promptCache=dict(NOTE))
    assert [path for path, _ in _refused(MESSAGES, raw)] == [
        "$.promptCache.extensions.openai.responses.note"
    ]
    for dialect, provider in ((RESPONSES, "xai"), (GOOGLE, None), (CONVERSE, None), (COHERE, None)):
        report = _analyze(dialect, "best_effort", raw, provider)
        assert [loss["path"] for loss in report["decision"]["degradations"]] == ["$.promptCache"]
        assert _analyze(dialect, "strict", raw, provider)["decision"] is None


@pytest.mark.parametrize("kind", ["input_image", "input_file", "input_audio", "input_video"])
def test_gemini_refuses_a_raw_field_it_has_no_reviewed_meaning_for(kind: str) -> None:
    def holding(fields: Json) -> Json:
        media = {"input_image": "image/png", "input_audio": "audio/wav", "input_video": "video/mp4"}
        source = {
            "type": "base64",
            "mediaType": media.get(kind, "application/pdf"),
            "data": "aGk=",
        }
        part = {"type": kind, "source": source, "extensions": {GEMINI: fields}}
        return _request(input=[{**USER, "content": [part]}])

    def refused(fields: Json) -> list[str]:
        with pytest.raises(FidelityError) as raised:
            _encode(GOOGLE, holding(fields))
        return [issue.path for issue in raised.value.issues]

    known: Json = {"mediaResolution": {"level": "MEDIA_RESOLUTION_LOW"}}
    clip: Json = {"videoMetadata": {"fps": 2}}
    at = "$.input[0].content[0].extensions.google.gemini"
    assert refused({**known, "note": 1}) == [f"{at}.note"]
    if kind == "input_video":
        known |= clip
    else:
        assert refused(clip) == [f"{at}.videoMetadata"]
    sent = _encode(GOOGLE, holding(known))["contents"][0]["parts"][0]
    assert {key: sent[key] for key in known} == known


def test_a_messages_host_reads_the_raw_options_of_its_api_alone() -> None:
    def holding(name: str) -> Json:
        return _request(providerOptions={"other": {name: {"system": "Be brief."}}})

    assert _encode(MESSAGES, holding("anthropic"), "bitdeer")["system"] == "Be brief."
    assert [path for path, _ in _refused(MESSAGES, holding("bitdeer"), "bitdeer")] == [
        "$.providerOptions.other"
    ]


def test_raw_messages_fields_are_sent_unless_the_request_sets_them() -> None:
    raw = {"temperature": 0.5, "tools": [{"name": "lookup", "input_schema": {"type": "object"}}]}
    body = _encode(MESSAGES, _request(extensions={MESSAGES: raw}))
    assert {key: body[key] for key in raw} == raw
    with pytest.raises(FidelityError) as raised:
        _encode(MESSAGES, _request(temperature=1, extensions={MESSAGES: raw}))
    assert [issue.path for issue in raised.value.issues] == [
        "$.extensions.anthropic.messages.temperature"
    ]


def test_raw_messages_fields_take_wire_names_but_for_what_the_caller_named() -> None:
    named: Json = {"type": "object", "properties": {"userName": {"type": "string"}}}
    raw: Json = {
        "system": [{"type": "image", "source": {"type": "base64", "mediaType": "image/png"}}],
        "thinking": {"type": "enabled", "budgetTokens": 1024},
        "tools": [{"name": "lookup", "inputSchema": named, "inputExamples": [{"userName": "a"}]}],
    }
    wire: Json = {
        "system": [{"type": "image", "source": {"type": "base64", "media_type": "image/png"}}],
        "thinking": {"type": "enabled", "budget_tokens": 1024},
        "tools": [{"name": "lookup", "input_schema": named, "input_examples": [{"userName": "a"}]}],
    }
    for holding in (
        {"extensions": {MESSAGES: raw}},
        {"providerOptions": {"other": {"anthropic": raw}}},
    ):
        body = _encode(MESSAGES, _request(**holding))
        assert {key: body[key] for key in wire} == wire


@pytest.mark.parametrize(
    ("fields", "path"),
    [
        ({"temperature": 1, **_raw(temperature=0)}, "$.extensions.openai.responses.temperature"),
        (
            {"input": [{**CALL, **_raw(arguments="{}")}, RESULT]},
            "$.input[0].extensions.openai.responses.arguments",
        ),
        (
            {
                "input": [
                    {**USER, "content": [{"type": "input_text", "text": "a", **_raw(text="")}]}
                ]
            },
            "$.input[0].content[0].extensions.openai.responses.text",
        ),
        (
            {
                "providerOptions": {"openai": {"safetyIdentifier": "a"}},
                **_raw(safety_identifier="b"),
            },
            "$.extensions.openai.responses.safety_identifier",
        ),
    ],
    ids=["setting", "call", "part", "provider-option"],
)
def test_a_raw_field_never_replaces_what_the_request_says(fields: Json, path: str) -> None:
    with pytest.raises(FidelityError) as raised:
        _encode(RESPONSES, _request(**fields), "openai")
    assert [(issue.path, issue.feature) for issue in raised.value.issues] == [
        (path, "canonical field override")
    ]


UNFINISHED: dict[str, tuple[list[Json], str]] = {
    "message": ([USER, {**ANSWER, "status": "incomplete"}], "$.input[1]"),
    "call": ([USER, {**CALL, "status": "in_progress"}, RESULT], "$.input[1]"),
    "result": ([USER, CALL, {**RESULT, "status": "incomplete"}], "$.input[2]"),
    "raw": ([USER, {**CALL, **_raw(status="incomplete")}, RESULT], "$.input[1]"),
}


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("dialect", OTHER_APIS)
@pytest.mark.parametrize("kind", UNFINISHED)
def test_an_unfinished_item_is_noted_where_no_field_says_so(
    dialect: str, policy: FidelityPolicy, kind: str
) -> None:
    history, item = UNFINISHED[kind]
    # Cohere reads the request through the Chat codec, which names the note.
    family = "openai" if dialect == COHERE else FAMILIES[dialect]
    request = _request(input=_history(dialect, history), tools=[TOOL])
    assert _status_notes(dialect, policy, request) == [
        (f"provider.{family}.item_status_omitted", f"{item}.status")
    ]
    assert "status" not in str(_encode(dialect, request))


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("dialect", OTHER_APIS)
def test_a_finished_item_needs_no_note(dialect: str, policy: FidelityPolicy) -> None:
    history = [USER, {**CALL, "status": "completed"}, {**RESULT, "status": "completed"}]
    request = _request(input=_history(dialect, history), tools=[TOOL])
    assert _status_notes(dialect, policy, request) == []


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize(
    ("provider", "sent"),
    [("openai", True), ("azure", True), ("upstage", False), ("fixture-host", False)],
)
def test_a_responses_host_is_sent_the_status_its_contract_takes_back(
    provider: str, sent: bool, policy: FidelityPolicy
) -> None:
    history = [
        USER,
        {**ANSWER, "status": "incomplete"},
        {**CALL, "status": "incomplete"},
        {**RESULT, "status": "completed"},
    ]
    request = _request(input=history, tools=[TOOL])
    body = _encode(RESPONSES, request, provider)
    expected = [None, "incomplete", "incomplete" if sent else None, None]
    assert [item.get("status") for item in body["input"]] == expected
    noted = [] if sent else [("provider.openai.item_status_omitted", "$.input[2].status")]
    assert _status_notes(RESPONSES, policy, request, provider) == noted


def test_another_gateway_is_sent_the_status_of_every_unfinished_item() -> None:
    thought: Json = {
        "type": "reasoning",
        "id": "rs_1",
        "assistantMessageId": "a1",
        "content": [],
        "summary": [{"type": "summary_text", "text": "why"}],
    }
    history = [USER, thought, ANSWER, CALL, RESULT]
    unfinished = [USER, *({**item, "status": "incomplete"} for item in history[1:])]
    body = encode_request(
        _request(input=unfinished, tools=[TOOL]),
        {
            "providerId": "openai",
            "upstreamModelId": "target",
            "operation": {"providerDialectId": RESPONSES},
        },
        load_provider_facts(),
        public_responses_replay=responses_public_item,
    )
    assert [item.get("status") for item in body["input"]] == [None, *["incomplete"] * 4]


INSTRUCTIONS: list[Json] = [
    {"type": "message", "role": "developer", "content": "Be brief."},
    {**CALL, "status": "incomplete"},
    RESULT,
]


@pytest.mark.parametrize("provider", ["openai", "xai", "fixture-host"])
@pytest.mark.parametrize("asked", ["Hi", [USER]], ids=["text", "items"])
def test_instruction_items_open_the_input_of_a_responses_host(provider: str, asked: Any) -> None:
    request = _request(instructions=INSTRUCTIONS[:1], input=asked)
    for policy in POLICIES:
        assert _analyze(RESPONSES, policy, request, provider)["decision"] is not None
    body = _encode(RESPONSES, request, provider)
    assert "instructions" not in body
    assert [item["role"] for item in body["input"]] == ["developer", "user"]


@pytest.mark.parametrize("provider", ["openai", "fixture-host"])
def test_instructions_as_text_keep_their_own_field(provider: str) -> None:
    body = _encode(RESPONSES, _request(instructions="Be brief."), provider)
    assert body["instructions"] == "Be brief."
    assert len(body["input"]) == 1


@pytest.mark.parametrize(
    "stored",
    [{"previousResponseId": "resp_1"}, {"conversation": "conv_1"}, {"prompt": {"id": "pmpt_1"}}],
    ids=["previous-response", "conversation", "prompt"],
)
def test_instruction_items_are_refused_beside_what_the_provider_stored(stored: Json) -> None:
    refused = _refused(RESPONSES, _request(instructions=INSTRUCTIONS, **stored), "openai")
    assert [path for path, _ in refused] == ["$.instructions"]


def test_what_becomes_of_an_instruction_item_is_told_at_the_path_the_caller_wrote() -> None:
    request = _request(instructions=INSTRUCTIONS, tools=[TOOL])
    for policy in POLICIES:
        assert _status_notes(RESPONSES, policy, request, "fixture-host") == [
            ("provider.openai.item_status_omitted", "$.instructions[1].status")
        ]
    override = {**USER, **_raw(role="developer")}
    for fields, path in (
        ({"instructions": [override]}, "$.instructions[0]"),
        ({"instructions": INSTRUCTIONS[:1], "input": [USER, override]}, "$.input[1]"),
    ):
        with pytest.raises(FidelityError) as raised:
            _encode(RESPONSES, _request(**fields), "openai")
        assert [issue.path for issue in raised.value.issues] == [
            f"{path}.extensions.openai.responses.role"
        ]


@pytest.mark.parametrize("dialect", [MESSAGES, GOOGLE, CONVERSE])
@pytest.mark.parametrize(
    "fields",
    [
        {"instructions": [USER, INSTRUCTIONS[0]]},
        {"instructions": [USER], "input": [INSTRUCTIONS[0], USER]},
        {"input": [USER, INSTRUCTIONS[0], USER]},
    ],
    ids=["within-instructions", "after-instructions", "within-input"],
)
def test_an_instruction_after_the_conversation_began_never_moves_unsaid(
    dialect: str, fields: Json
) -> None:
    request = _request(**fields)
    assert _analyze(dialect, "strict", request)["decision"] is None
    losses = _analyze(dialect, "best_effort", request)["decision"]["degradations"]
    assert [loss["code"].rpartition(".")[2] for loss in losses] == [
        "non_leading_instruction_hoisted"
    ]


@pytest.mark.parametrize("effort", ["low", "minimal", "none"])
def test_messages_refuses_an_output_setting_that_differs_from_the_request(effort: str) -> None:
    schema: Json = {"type": "object", "properties": {}, "additionalProperties": False}
    asked: Json = {
        "text": {"format": {"type": "json_schema", "name": "answer", "schema": schema}},
        "reasoning": {"effort": effort},
    }

    def configured(**config: Any) -> Json:
        return _request(**asked, providerOptions={"anthropic": {"outputConfig": config}})

    second = configured(format={"type": "json_schema", "schema": {"type": "string"}})
    path = "$.providerOptions.anthropic.outputConfig"
    assert (f"{path}.format", "conflicting output_config.format") in _unsupported(
        _analyze(MESSAGES, "best_effort", second)
    )
    louder = _analyze(MESSAGES, "best_effort", configured(effort="max"))
    named = {issue["path"] for issue in louder["issues"] if issue["fidelity"] == "unsupported"}
    assert (f"{path}.effort" in named) == (effort != "none")
    same = configured(format={"type": "json_schema", "schema": schema}, effort="low")
    paths = [issue["path"] for issue in _analyze(MESSAGES, "best_effort", same)["issues"]]
    assert not [each for each in paths if each.startswith(path)]


@pytest.mark.parametrize("policy", POLICIES)
def test_messages_refuses_an_effort_below_its_lowest(policy: FidelityPolicy) -> None:
    analysis = _analyze(MESSAGES, policy, _request(reasoning={"effort": "minimal"}))
    assert analysis["decision"] is None
    raised = [(issue["code"], issue["path"]) for issue in analysis["issues"]]
    assert raised == [("provider.fidelity.anthropic.reasoning_effort_raised", "$.reasoning.effort")]
