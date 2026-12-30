"""What a provider can say that nobody has described: how it is served, and what the caller is told.

The answer corpus of ``conformance/parity`` holds the whole path to the gateway. These tests hold
the shared rules on every provider API, whole and streamed.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from tokedex.codecs import bedrock_converse, cohere
from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    NativeStream,
    decode_response,
)
from tokedex.codecs.public import (
    ChatCompletionsProjector,
    MessagesProjector,
    chat_completions_response,
    messages_response,
    responses_event,
    responses_public_item,
)
from tokedex.codecs.shared.answer_report import AnswerReport, answer_report, reports_answer
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    FidelityDecision,
    FidelityError,
    ModelStreamEvent,
)

Json = dict[str, Any]
COHERE, CONVERSE = cohere.COHERE, bedrock_converse.CONVERSE
MODEL = "fixture-model"
EXTRA: Json = {"x_new": {"added": True}}


def _whole(dialect: str, wire: Json) -> CanonicalResponse:
    if dialect == COHERE:
        return cohere.decode_response(wire, "fixture", MODEL)
    if dialect == CONVERSE:
        return bedrock_converse.decode_response(wire, "fixture", MODEL)
    return decode_response(wire, dialect, "fixture", MODEL)


def _events(dialect: str, frames: list[Json]) -> list[CanonicalStreamEvent]:
    """Every event of a stream. A Converse frame names its event in ``event``."""
    stream: Any = (
        cohere.CohereStream("fixture", MODEL)
        if dialect == COHERE
        else bedrock_converse.ConverseStream("fixture", MODEL)
        if dialect == CONVERSE
        else NativeStream(dialect, "fixture", MODEL)
    )
    found: list[Any] = []
    for frame in frames:
        payload = dict(frame)
        found += stream.feed(payload, payload.pop("event", None))
    found += stream.finish()
    events: list[CanonicalStreamEvent] = []
    for row in found:
        event = row.event if isinstance(row, ModelStreamEvent) else row
        if not isinstance(event, CanonicalStreamEvent):
            event = CanonicalStreamEvent.model_validate(event)
        events.append(event)
    return events


def _streamed(dialect: str, frames: list[Json]) -> CanonicalResponse:
    ends = {"response.completed", "response.incomplete"}
    response = next(row.response for row in _events(dialect, frames) if row.type in ends)
    assert response is not None
    return response


def _report(
    client: str, provider: str, response: CanonicalResponse, events: list[str] | None = None
) -> AnswerReport:
    return answer_report(
        client,
        provider,
        [response],
        usage_reported=response.usage is not None,
        unknown_events=events or [],
    )


def _codes(*args: Any) -> list[str]:
    report = _report(*args)
    return [str(entry.code).rsplit(".", 1)[-1] for entry in (*report.losses, *report.notes)]


def _message(**change: Any) -> Json:
    return {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": MODEL,
        "content": [{"type": "text", "text": "Hi."}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {"input_tokens": 3, "output_tokens": 2},
        **change,
    }


def _message_frames(
    start: Json | None = None, end: Json | None = None, unknown: Json | None = None
) -> list[Json]:
    between = [unknown] if unknown else []
    return [
        *between,
        {
            "type": "message_start",
            "message": _message(content=[], stop_reason=None, **(start or {})),
        },
        {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "text", "text": ""},
        },
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": "Hi."},
        },
        *between,
        {"type": "content_block_stop", "index": 0},
        {
            "type": "message_delta",
            "delta": {"stop_reason": "end_turn", "stop_sequence": None},
            "usage": {"output_tokens": 2},
            **(end or {}),
        },
        {"type": "message_stop"},
    ]


def test_an_unknown_stop_reason_reaches_a_messages_client_unchanged_and_is_named_to_others() -> (
    None
):
    details = {"category": "fixture", "nested_detail": {"wire_key": "value"}}
    stop = {"stop_reason": "fixture_reason", "stop_details": details}
    whole = _whole(MESSAGES, _message(**stop))
    streamed = _streamed(MESSAGES, _message_frames(end={"delta": {**stop, "stop_sequence": None}}))
    for response in (whole, streamed):
        assert response.status == "completed"
        assert _codes(MESSAGES, MESSAGES, response) == []
        wire = messages_response(response, "public")
        assert (wire["stop_reason"], wire["stop_details"]) == ("fixture_reason", details)
        (loss,) = _report(CHAT, MESSAGES, response).losses
        assert (loss.code, loss.source, loss.target) == (
            "provider.degradation.answer.stop_reason_replaced",
            "fixture_reason",
            "stop",
        )


@pytest.mark.parametrize(
    ("dialect", "wire"),
    [
        *(
            (
                CHAT,
                {
                    "id": "native",
                    "object": "chat.completion",
                    "created": 1,
                    "model": MODEL,
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": "Hi."},
                            "finish_reason": finish,
                        }
                    ],
                    "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
                },
            )
            for finish in ("tool_calls", "function_call")
        ),
        (
            CONVERSE,
            {
                "output": {"message": {"role": "assistant", "content": [{"text": "Hi."}]}},
                "stopReason": "tool_use",
                "usage": {"inputTokens": 3, "outputTokens": 2, "totalTokens": 5},
            },
        ),
        (
            COHERE,
            {
                "id": "native",
                "message": {"role": "assistant", "content": [{"type": "text", "text": "Hi."}]},
                "finish_reason": "TOOL_CALL",
                "usage": {"tokens": {"input_tokens": 3, "output_tokens": 2}},
            },
        ),
    ],
)
def test_no_client_is_told_to_run_a_tool_it_is_not_given(dialect: str, wire: Json) -> None:
    response = _whole(dialect, wire)
    # The engine leaves the provider's own word out for a client of another API.
    shown = response.model_copy(update={"termination": {"reason": "tool_calls"}})
    assert messages_response(shown, MODEL)["stop_reason"] == "end_turn"
    assert chat_completions_response(shown, MODEL)["choices"][0]["finish_reason"] == "stop"
    for client in (MESSAGES, CHAT):
        assert _codes(client, dialect, response) == ["stop_reason_replaced"]


@pytest.mark.parametrize(("absent", "usage"), [(True, None), (False, None), (False, {})])
def test_usage_that_is_missing_null_or_empty_is_unknown_and_reads_zero_only_in_messages(
    absent: bool, usage: Json | None
) -> None:
    wire = _message(usage=usage)
    frames = _message_frames({"usage": usage}, {"usage": usage})
    if absent:
        del wire["usage"], frames[0]["message"]["usage"], frames[-2]["usage"]
    for response in (_whole(MESSAGES, wire), _streamed(MESSAGES, frames)):
        assert response.usage is None
        for client in (MESSAGES, CHAT, RESPONSES):
            assert _codes(client, MESSAGES, response) == ["usage_unknown"]
        assert messages_response(response, "public")["usage"] == {
            "input_tokens": 0,
            "output_tokens": 0,
        }
        assert "usage" not in chat_completions_response(response, "public")


def test_the_counts_a_messages_stream_starts_with_are_not_its_final_usage() -> None:
    assert _streamed(MESSAGES, _message_frames(end={"usage": None})).usage is None


@pytest.mark.parametrize("usage", [{"input_tokens": 3}, "3", {"input_tokens": -1}])
def test_half_a_messages_usage_report_is_refused(usage: Any) -> None:
    with pytest.raises(ValueError):
        _whole(MESSAGES, _message(usage=usage))
    with pytest.raises(ValueError):
        _streamed(MESSAGES, _message_frames({"usage": None}, {"usage": usage}))


@pytest.mark.parametrize(
    ("start", "end"),
    [
        (None, {"output_tokens": 2}),
        ({"output_tokens": 1}, {"output_tokens": 2}),
        ({"input_tokens": 3}, {"input_tokens": 3}),
        # What the turn had used when it began is not what it used.
        ({"input_tokens": 3, "output_tokens": 1}, {"input_tokens": 3}),
        ({"input_tokens": -1}, {"input_tokens": 3, "output_tokens": 2}),
        ({"input_tokens": 1.5}, {"input_tokens": 3, "output_tokens": 2}),
        ({"output_tokens": "3"}, {"input_tokens": 3, "output_tokens": 2}),
    ],
)
def test_a_messages_stream_that_never_counts_half_is_refused(start: Any, end: Any) -> None:
    with pytest.raises(ValueError):
        _streamed(MESSAGES, _message_frames({"usage": start}, {"usage": end}))


@pytest.mark.parametrize(
    ("start", "end"),
    [
        ({"input_tokens": 3}, {"output_tokens": 2}),
        (
            {"input_tokens": 3, "output_tokens": None},
            {"input_tokens": None, "output_tokens": 2},
        ),
        ({"output_tokens": 1}, {"input_tokens": 3, "output_tokens": 2}),
        ({}, {"input_tokens": 3, "output_tokens": 2}),
    ],
)
def test_the_counts_of_a_messages_stream_are_judged_once_the_last_is_in(
    start: Json, end: Json
) -> None:
    usage = _streamed(MESSAGES, _message_frames({"usage": start}, {"usage": end})).usage
    assert usage is not None
    assert (usage["inputTokens"], usage["outputTokens"]) == (3, 2)
    assert _streamed(MESSAGES, _message_frames({"usage": start}, {"usage": None})).usage is None


def test_an_unknown_event_is_left_out_for_every_client_and_named() -> None:
    events = _events(MESSAGES, _message_frames(unknown={"type": "fixture.event", "note": "x"}))
    unknown = [str(row.native_type) for row in events if row.type == "opaque"]
    assert unknown == ["fixture.event", "fixture.event"]
    messages, chat = MessagesProjector("public"), ChatCompletionsProjector("public")
    sent = [
        *(frame for row in events for frame in messages(row)),
        *(frame for row in events for frame in chat(row)),
        *(frame for row in events for frame in responses_event(row, "public")),
    ]
    assert "fixture.event" not in json.dumps(sent)
    end = events[-1].response
    assert end is not None
    for client in (MESSAGES, CHAT, RESPONSES):
        assert _codes(client, MESSAGES, end, unknown) == ["unknown_events"]
    # A Responses client reads an unknown Responses event as the provider sent it.
    assert _codes(RESPONSES, RESPONSES, end, unknown) == []


@pytest.mark.parametrize(
    ("dialect", "frame"),
    [
        (MESSAGES, {"type": "content_block_fixture", "index": 0}),
        (CHAT, {"type": "fixture.text.delta", "delta": "Hi."}),
        (COHERE, {"type": "content-fixture", "index": 0}),
        (CONVERSE, {"event": "contentBlockFixture", "contentBlockIndex": 0}),
    ],
)
def test_an_unknown_event_that_carries_content_is_refused(dialect: str, frame: Json) -> None:
    with pytest.raises(ValueError):
        _events(dialect, [frame])


@pytest.mark.parametrize("project", [MessagesProjector, ChatCompletionsProjector])
def test_an_unknown_responses_event_is_left_out_unless_it_carries_content(project: Any) -> None:
    def event(kind: str) -> CanonicalStreamEvent:
        return CanonicalStreamEvent.model_validate(
            {
                "type": "opaque",
                "sequenceNumber": 1,
                "responseId": "resp_1",
                "dialect": RESPONSES,
                "nativeType": kind,
                "data": {"type": kind},
            }
        )

    projector = project("public")
    projector(_events(MESSAGES, _message_frames())[0].model_copy(update={"response_id": "resp_1"}))
    assert projector(event("response.fixture")) == []
    with pytest.raises(ValueError, match="response.fixture.delta"):
        projector(event("response.fixture.delta"))


_CHAT_USAGE: Json = {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5, **EXTRA}
_CALL: Json = {
    "id": "call_1",
    "type": "function",
    **EXTRA,
    "function": {"name": "lookup", "arguments": "{}", **EXTRA},
}


def _chunk(delta: Json, finish: str | None = None) -> Json:
    return {
        "id": "native",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": MODEL,
        **EXTRA,
        "choices": [{"index": 0, "finish_reason": finish, **EXTRA, "delta": delta}],
    }


_ITEM: Json = {
    "type": "message",
    "id": "msg_1",
    "role": "assistant",
    "status": "completed",
    **EXTRA,
    "content": [{"type": "output_text", "text": "Hi.", "annotations": [], **EXTRA}],
}
_RESPONSE: Json = {
    "id": "native",
    "object": "response",
    "created_at": 1,
    "model": MODEL,
    "status": "completed",
    **EXTRA,
    "usage": {"input_tokens": 3, "output_tokens": 2, "total_tokens": 5, **EXTRA},
    "output": [_ITEM],
}
_AT: Json = {"item_id": "msg_1", "output_index": 0, "content_index": 0, **EXTRA}
_GEMINI: Json = {
    **EXTRA,
    "modelVersion": MODEL,
    "responseId": "native",
    "modelStatus": {"modelStage": "STABLE", **EXTRA},
    "usageMetadata": {
        "promptTokenCount": 3,
        "candidatesTokenCount": 2,
        "totalTokenCount": 5,
        **EXTRA,
    },
    "candidates": [
        {
            "index": 0,
            "finishReason": "STOP",
            **EXTRA,
            "content": {
                "role": "model",
                **EXTRA,
                "parts": [
                    {"text": "Hi.", **EXTRA},
                    {
                        "functionCall": {
                            "name": "lookup",
                            "args": {"x_new": "an argument"},
                            **EXTRA,
                        }
                    },
                ],
            },
        }
    ],
}


def test_a_code_run_is_kept_as_gemini_sent_it() -> None:
    parts = [
        {"executableCode": {"language": "PYTHON", "code": "print(1)"}},
        {"codeExecutionResult": {"outcome": "OUTCOME_OK", "output": "1"}},
    ]
    for part in parts:
        content = {"role": "model", "parts": [part, {"text": "Hi."}]}
        wire = {**_GEMINI, "candidates": [{"index": 0, "finishReason": "STOP", "content": content}]}
        for answer in (_whole(GOOGLE, wire), _streamed(GOOGLE, [wire])):
            kept = [item for item in answer.model_dump(by_alias=True)["output"] if "data" in item]
            assert [(item["type"], item["data"]) for item in kept] == [("opaque", part)]


# Blocks of tools that Claude's side runs, with the input their call streams.
CLAUDE_TOOLS: list[list[tuple[Json, Json]]] = [
    [
        (
            {"type": "server_tool_use", "id": "srvtoolu_1", "name": "bash_code_execution"},
            {"command": "ls"},
        ),
        (
            {
                "type": "bash_code_execution_tool_result",
                "tool_use_id": "srvtoolu_1",
                "content": {"type": "bash_code_execution_result", "stdout": "a", "content": []},
            },
            {},
        ),
    ],
    [
        (
            {"type": "mcp_tool_use", "id": "mcptoolu_1", "name": "find", "server_name": "files"},
            {"query": "a", "deep": {"b": [1]}},
        ),
        (
            {"type": "mcp_tool_result", "tool_use_id": "mcptoolu_1", "is_error": False},
            {},
        ),
    ],
]


@pytest.mark.parametrize("blocks", CLAUDE_TOOLS)
def test_a_block_claude_must_get_back_is_the_same_whole_and_streamed(
    blocks: list[tuple[Json, Json]],
) -> None:
    whole = [{**block, "input": value} if value else block for block, value in blocks]
    frames = _message_frames()
    said: list[Json] = []
    for index, (block, value) in enumerate(blocks, start=1):
        text = json.dumps(value)
        opened: Json = {**block, "input": Json()} if value else block
        said.append({"type": "content_block_start", "index": index, "content_block": opened})
        for part in (text[:5], text[5:]) if value else ():
            delta = {"type": "input_json_delta", "partial_json": part}
            said.append({"type": "content_block_delta", "index": index, "delta": delta})
        said.append({"type": "content_block_stop", "index": index})
    wire = _message(content=[{"type": "text", "text": "Hi."}, *whole])
    for answer in (
        _whole(MESSAGES, wire),
        _streamed(MESSAGES, [*frames[:-2], *said, *frames[-2:]]),
    ):
        kept = [item for item in answer.model_dump(by_alias=True)["output"] if "data" in item]
        assert [(item["type"], item["data"]) for item in kept] == [
            ("opaque", block) for block in whole
        ]


@pytest.mark.parametrize("modality", ["image", "file"])
def test_media_in_an_answer_is_refused_by_name_for_a_responses_caller(modality: str) -> None:
    media = {
        "type": "output_media",
        "modality": modality,
        "source": {"type": "base64", "mediaType": "image/png", "data": "iVBORw=="},
    }
    item = {"type": "message", "id": "m", "role": "assistant", "content": [media]}
    added = {"type": "response.content_part.added", "sequenceNumber": 1, "responseId": "r"}
    event = {**added, "itemId": "m", "outputIndex": 0, "contentIndex": 0, "part": media}
    with pytest.raises(FidelityError, match="output_media"):
        responses_public_item(item)
    with pytest.raises(FidelityError, match="output_media"):
        responses_event(CanonicalStreamEvent.model_validate(event), MODEL)


_TOKENS: Json = {"input_tokens": 3, "output_tokens": 2, **EXTRA}
_CONVERSE_USAGE: Json = {"inputTokens": 3, "outputTokens": 2, "totalTokens": 5, **EXTRA}
_TOOL_USE: Json = {"toolUseId": "call_1", "name": "lookup", **EXTRA}

# Each API's answer, whole and streamed, with a member nobody has named on every object, and where
# those inside what the model said are.
ANSWERS: dict[str, tuple[Json, list[Json], list[str]]] = {
    CHAT: (
        {
            "id": "native",
            "object": "chat.completion",
            "created": 1,
            "model": MODEL,
            **EXTRA,
            "usage": _CHAT_USAGE,
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "tool_calls",
                    **EXTRA,
                    "message": {
                        "role": "assistant",
                        "content": "Hi.",
                        **EXTRA,
                        "tool_calls": [_CALL],
                    },
                }
            ],
        },
        [
            _chunk({"role": "assistant", "content": "Hi.", **EXTRA}),
            _chunk({"tool_calls": [{"index": 0, **_CALL}]}),
            {**_chunk({}, "tool_calls"), "usage": _CHAT_USAGE},
        ],
        [
            "$.choices[*].message",
            "$.choices[*].message.tool_calls[*]",
            "$.choices[*].message.tool_calls[*].function",
        ],
    ),
    MESSAGES: (
        _message(content=[{"type": "text", "text": "Hi.", **EXTRA}], usage=_TOKENS, **EXTRA),
        [
            {
                "type": "message_start",
                **EXTRA,
                "message": _message(content=[], stop_reason=None, usage=_TOKENS, **EXTRA),
            },
            {
                "type": "content_block_start",
                "index": 0,
                **EXTRA,
                "content_block": {"type": "text", "text": "", **EXTRA},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "Hi.", **EXTRA},
            },
            {"type": "content_block_stop", "index": 0, **EXTRA},
            {
                "type": "message_delta",
                **EXTRA,
                "delta": {"stop_reason": "end_turn", "stop_sequence": None, **EXTRA},
                "usage": {"output_tokens": 2, **EXTRA},
            },
            {"type": "message_stop", **EXTRA},
        ],
        ["$.content[*]"],
    ),
    RESPONSES: (
        _RESPONSE,
        [
            {**frame, "sequence_number": index}
            for index, frame in enumerate(
                [
                    {
                        "type": "response.created",
                        "response": {**_RESPONSE, "status": "in_progress", "output": list[Any]()},
                    },
                    {
                        "type": "response.output_item.added",
                        "output_index": 0,
                        "item": {**_ITEM, "status": "in_progress", "content": list[Any]()},
                    },
                    {
                        "type": "response.content_part.added",
                        **_AT,
                        "part": {"type": "output_text", "text": "", "annotations": list[Any]()},
                    },
                    {
                        "type": "response.output_text.delta",
                        **_AT,
                        "delta": "Hi.",
                        "logprobs": list[Any](),
                    },
                    {
                        "type": "response.output_text.done",
                        **_AT,
                        "text": "Hi.",
                        "logprobs": list[Any](),
                    },
                    {"type": "response.content_part.done", **_AT, "part": _ITEM["content"][0]},
                    {"type": "response.output_item.done", "output_index": 0, "item": _ITEM},
                    {"type": "response.completed", "response": _RESPONSE},
                ]
            )
        ],
        ["$.output[*]", "$.output[*].content[*]"],
    ),
    COHERE: (
        {
            "id": "native",
            **EXTRA,
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": "Hi.", **EXTRA}],
                **EXTRA,
            },
            "finish_reason": "COMPLETE",
            "usage": {"tokens": _TOKENS, **EXTRA},
        },
        [
            {
                "type": "message-start",
                "id": "native",
                **EXTRA,
                "delta": {**EXTRA, "message": {"role": "assistant", **EXTRA}},
            },
            {
                "type": "content-start",
                "index": 0,
                "delta": {"message": {"content": {"type": "text", "text": "", **EXTRA}}},
            },
            {
                "type": "content-delta",
                "index": 0,
                "delta": {"message": {"content": {"text": "Hi.", **EXTRA}}},
            },
            {"type": "content-end", "index": 0, **EXTRA},
            {
                "type": "message-end",
                "delta": {"finish_reason": "COMPLETE", "usage": {"tokens": _TOKENS}, **EXTRA},
            },
        ],
        ["$.message", "$.message.content[*]"],
    ),
    CONVERSE: (
        {
            **EXTRA,
            "output": {
                "message": {
                    "role": "assistant",
                    "content": [{"toolUse": {**_TOOL_USE, "input": {}}}],
                }
            },
            "stopReason": "tool_use",
            "usage": _CONVERSE_USAGE,
        },
        [
            {"event": "messageStart", "role": "assistant", **EXTRA},
            {
                "event": "contentBlockStart",
                "contentBlockIndex": 0,
                **EXTRA,
                "start": {"toolUse": _TOOL_USE},
            },
            {
                "event": "contentBlockDelta",
                "contentBlockIndex": 0,
                "delta": {"toolUse": {"input": "{}", **EXTRA}},
            },
            {"event": "contentBlockStop", "contentBlockIndex": 0},
            {"event": "messageStop", "stopReason": "tool_use", **EXTRA},
            {"event": "metadata", "metrics": {"latencyMs": 1, **EXTRA}, "usage": _CONVERSE_USAGE},
        ],
        ["$.output.message.content[*].toolUse"],
    ),
    GOOGLE: (
        _GEMINI,
        [_GEMINI],
        [
            "$.candidates[*].content",
            "$.candidates[*].content.parts[*]",
            "$.candidates[*].content.parts[*].functionCall",
        ],
    ),
}


@pytest.mark.parametrize("dialect", ANSWERS)
def test_members_nobody_has_named_are_left_out_and_noted_inside_what_the_model_said(
    dialect: str,
) -> None:
    whole, frames, paths = ANSWERS[dialect]
    for response in (_whole(dialect, whole), _streamed(dialect, frames)):
        report = _report(dialect, dialect, response)
        assert report.losses == ()
        (note,) = report.notes
        assert (note.code, note.fidelity) == ("provider.answer.unknown_members", "native")
        assert sorted(note.related_paths or []) == sorted(f"{path}.x_new" for path in paths)
        assert '"added"' not in response.model_dump_json(by_alias=True)


@pytest.mark.parametrize("empty", [None, "", [], {}])
def test_an_empty_member_says_nothing(empty: Any) -> None:
    content = [{"type": "text", "text": "Hi.", "x_new": empty}]
    assert not _report(MESSAGES, MESSAGES, _whole(MESSAGES, _message(content=content)))


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("annotations", [{"type": "url_citation", "url_citation": {"url": "https://a.test"}}]),
        ("audio", {"id": "audio_1", "data": "c291bmQ=", "transcript": "Hi."}),
        ("function_call", {"name": "lookup", "arguments": "{}"}),
    ],
)
def test_content_no_client_can_be_sent_is_a_loss(name: str, value: Any) -> None:
    said = {"role": "assistant", "content": "Hi.", name: value}
    wire = {
        "id": "native",
        "object": "chat.completion",
        "created": 1,
        "model": MODEL,
        "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
    }
    choice = {"index": 0, "finish_reason": "stop"}
    for response in (
        _whole(CHAT, {**wire, "choices": [{**choice, "message": said}]}),
        _streamed(CHAT, [{**wire, "choices": [{**choice, "delta": said}]}]),
    ):
        for client in (CHAT, MESSAGES):
            report = _report(client, CHAT, response)
            assert report.notes == ()
            (loss,) = report.losses
            assert (loss.code, loss.action, loss.related_paths) == (
                "provider.degradation.answer.content_omitted",
                "omit",
                [f"$.choices[*].message.{name}"],
            )
        assert "undelivered" not in json.dumps(chat_completions_response(response, "public"))


def test_a_note_leaves_the_fidelity_as_it_was_and_a_loss_does_not() -> None:
    admitted = FidelityDecision(
        policy="strict", provider_profile_id="fixture", fidelity="native", degradations=[]
    )
    response = _whole(MESSAGES, _message())
    noted = _report(CHAT, MESSAGES, response, ["fixture.event"]).on(admitted)
    assert (noted.fidelity, reports_answer(noted)) == ("native", True)
    lost = _report(CHAT, MESSAGES, _whole(MESSAGES, _message(usage=None))).on(noted)
    assert (lost.fidelity, reports_answer(lost)) == ("lossy_transform", True)
    assert not reports_answer(admitted)


def test_a_provider_cannot_grow_the_report_without_limit() -> None:
    names = [f"fixture.{index}\n{'x' * 200}" for index in range(12)]
    (note,) = _report(CHAT, MESSAGES, _whole(MESSAGES, _message()), names).notes
    assert note.reason is not None and "\n" not in note.reason
    assert note.reason.endswith(" 4 more are not listed.") and len(note.reason) < 1000
