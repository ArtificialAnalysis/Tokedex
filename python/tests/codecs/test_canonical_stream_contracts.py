from __future__ import annotations

import copy
import json
from typing import Any

import httpx2
import pytest

import tokedex.core
import tokedex.providers.openai
from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    ChatStreamProjector,
    NativeModelStream,
    NativeStream,
    decode_response,
)
from tokedex.codecs.custom_tools import CustomToolStreamProjection
from tokedex.codecs.public import (
    ChatCompletionsProjector,
    MessagesProjector,
    chat_completions_response,
    messages_response,
    responses_event,
)
from tokedex.core._ir_stream import ModelInvocationAccumulator
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    FidelityError,
    FidelityPolicy,
    ModelStreamEvent,
)
from tokedex.core.responses import ResponseCallOptions

Json = dict[str, Any]


@pytest.mark.parametrize("stage", ["message_start", "message_delta"])
def test_messages_stream_reasoning_requires_reviewed_host(stage: str) -> None:
    def count(provider: str, details: Json) -> int | None:
        decoder = NativeStream(MESSAGES, provider, "fixture-model")
        usage = {"input_tokens": 2, "output_tokens": 3, "output_tokens_details": details}
        decoder.feed(
            {
                "type": "message_start",
                "message": {
                    "id": "msg_fixture",
                    "content": [],
                    "usage": usage if stage == "message_start" else None,
                },
            }
        )
        decoder.feed(
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn"},
                "usage": usage if stage == "message_delta" else {"output_tokens": 3},
            }
        )
        decoder.feed({"type": "message_stop"})
        decoder.finish()
        assert decoder.response is not None
        result = decoder.response.model_dump(by_alias=True, exclude_none=True)
        return result["usage"].get("outputTokensDetails", {}).get("reasoningTokens")

    assert count("anthropic", {"thinking_tokens": 1}) == 1
    assert count("alibaba", {"reasoning_tokens": 2}) == 2
    assert count("alibaba", {}) is None
    with pytest.raises(ValueError, match="reasoning"):
        count("anthropic", {})
    with pytest.raises(ValueError, match="reasoning"):
        count("anthropic", {"reasoning_tokens": 2})
    for invalid in (-1, 1.5, "2", 4, None):
        with pytest.raises(ValueError, match="reasoning"):
            count("alibaba", {"reasoning_tokens": invalid})
    with pytest.raises(ValueError, match="reasoning"):
        count("alibaba", {"thinking_tokens": 1, "reasoning_tokens": 2})


def test_chat_usage_uses_only_chat_counters() -> None:
    response = decode_response(
        {
            "id": "fixture",
            "choices": [
                {"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}
            ],
            "usage": {
                "prompt_tokens": 4,
                "completion_tokens": 3,
                "total_tokens": 7,
                "completion_tokens_details": {"reasoning_tokens": 0},
                "cache_read_input_tokens": 2,
                "output_tokens_details": {"reasoning_tokens": 15},
            },
        },
        CHAT,
        "openai",
        "fixture-model",
    )
    usage = response.model_dump(by_alias=True, exclude_none=True)["usage"]
    assert usage.get("outputTokensDetails", {}).get("reasoningTokens") == 0
    assert "cachedTokens" not in usage.get("inputTokensDetails", {})


def _open_call_packets(*, last: bool = True) -> list[Json]:
    """A completed call, then one whose block never stops, both cut from one Messages stream."""

    def call(index: int, arguments: str) -> list[Json]:
        block: Json = {"type": "tool_use", "id": f"toolu_{index}", "name": "lookup", "input": {}}
        delta = {"type": "input_json_delta", "partial_json": arguments}
        return [
            {"type": "content_block_start", "index": index, "content_block": block},
            {"type": "content_block_delta", "index": index, "delta": delta},
        ]

    usage = {"input_tokens": 2, "output_tokens": 0}
    message: Json = {"id": "msg_fixture", "content": [], "usage": usage}
    start: Json = {"type": "message_start", "message": message}
    done, cut = call(0, '{"key":"a"}'), call(1, '{"ke')
    if last:
        return [start, *done, {"type": "content_block_stop", "index": 0}, *cut]
    return [start, *call(0, '{"ke'), *call(1, "{}"), {"type": "content_block_stop", "index": 1}]


def _message_ending(stop: str) -> Json:
    return {
        "type": "message_delta",
        "delta": {"stop_reason": stop, "stop_sequence": None},
        "usage": {"output_tokens": 3},
    }


@pytest.mark.parametrize("translate_search", [False, True])
@pytest.mark.parametrize("stop", ["schema_enforcement_failed", "max_tokens"])
def test_messages_stream_leaves_an_interrupted_call_out_of_the_turn(
    stop: str, translate_search: bool
) -> None:
    decoder = NativeStream(
        MESSAGES, "anthropic", "fixture-model", translate_search=translate_search
    )
    events: list[Json] = []
    for packet in [*_open_call_packets(), _message_ending(stop), {"type": "message_stop"}]:
        events.extend(decoder.feed(packet))
    events.extend(decoder.finish())
    interrupted = [event for event in events if event.get("outputIndex") == 1]
    assert [event["type"] for event in interrupted] == [
        "response.output_item.added",
        "response.function_call_arguments.delta",
    ]
    assert interrupted[1]["delta"] == '{"ke'
    completed = [event for event in events if event["type"] == "response.output_item.done"]
    assert [event["item"]["callId"] for event in completed] == ["toolu_0"]
    assert events[-1]["type"] == "response.incomplete"
    response = events[-1]["response"]
    assert response["output"] == [completed[0]["item"]]
    assert response["termination"] == {"reason": "length", "nativeReason": stop}


@pytest.mark.parametrize(
    ("stop", "last"),
    [
        ("tool_use", True),
        ("end_turn", True),
        ("schema_enforcement_failed", False),
        ("max_tokens", False),
    ],
)
def test_messages_stream_refuses_any_other_open_call(stop: str, last: bool) -> None:
    decoder = NativeStream(MESSAGES, "anthropic", "fixture-model")
    for packet in _open_call_packets(last=last):
        decoder.feed(packet)
    with pytest.raises(ValueError, match="before its tool_use block stopped"):
        decoder.feed(_message_ending(stop))


def test_messages_stream_keeps_a_stop_reason_nobody_has_named() -> None:
    decoder = NativeStream(MESSAGES, "anthropic", "fixture-model")
    message = {"id": "msg_1", "type": "message", "role": "assistant", "model": "fixture-model"}
    usage = {"input_tokens": 1, "output_tokens": 0}
    decoder.feed({"type": "message_start", "message": {**message, "content": [], "usage": usage}})
    decoder.feed(_message_ending("new_reason"))
    decoder.feed({"type": "message_stop"})
    decoder.finish()
    assert decoder.response is not None
    assert decoder.response.termination == {"reason": "unknown", "nativeReason": "new_reason"}


def test_messages_buffered_usage_uses_standard_reasoning_field() -> None:
    response = decode_response(
        {
            "id": "msg_fixture",
            "content": [],
            "stop_reason": "end_turn",
            "usage": {
                "input_tokens": 2,
                "output_tokens": 3,
                "output_tokens_details": {"reasoning_tokens": 2},
            },
        },
        MESSAGES,
        "alibaba",
        "fixture-model",
    )
    usage = response.model_dump(by_alias=True, exclude_none=True)["usage"]
    assert "reasoningTokens" not in usage.get("outputTokensDetails", {})


def test_google_stream_keeps_signatures_only_on_native_function_calls() -> None:
    decoder = NativeStream(GOOGLE, "vertex", "invented-upstream")
    projection = CustomToolStreamProjection({"_customToolNames": {"patch"}})
    parts = [
        {"functionCall": {"name": name, "args": {"input": "text"}}, "thoughtSignature": "c2ln"}
        for name in ("patch", "lookup")
    ]
    packet = {"content": {"role": "model", "parts": parts}, "finishReason": "STOP"}
    events = decoder.feed({"candidates": [packet]}) + decoder.finish()
    for stage, text in (("added", ""), ("done", "text")):
        custom, native = [
            projection.project(event)
            for event in events
            if event["type"] == f"response.output_item.{stage}"
        ]
        assert custom is not None and native is not None
        CanonicalStreamEvent.model_validate(custom)
        assert custom["item"]["type"] == "custom_tool_call"
        assert custom["item"]["input"] == text
        assert "providerState" not in custom["item"]
        assert native["item"]["type"] == "function_call"
        assert native["item"]["providerState"][0]["signature"] == "c2ln"


def _response(status: str = "in_progress", output: list[Json] | None = None) -> Json:
    return {
        "id": "response_native",
        "model": "invented-upstream",
        "created_at": 1,
        "status": status,
        "output": output or [],
    }


@pytest.mark.parametrize(
    ("annotation", "expected"),
    [
        (
            {
                "type": "url_citation",
                "url": "https://example.invalid/source",
                "title": "Source",
                "start_index": 0,
                "end_index": 6,
            },
            {
                "type": "url_citation",
                "url": "https://example.invalid/source",
                "title": "Source",
                "startIndex": 0,
                "endIndex": 6,
            },
        ),
        (
            {"type": "file_citation", "file_id": "file_fixture", "filename": "note", "index": 2},
            {"type": "file_citation", "fileId": "file_fixture", "filename": "note", "index": 2},
        ),
        (
            {"type": "future_citation", "native_field": {"kept_verbatim": True}},
            {
                "type": "provider_citation",
                "dialect": RESPONSES,
                "citation": {"type": "future_citation", "native_field": {"kept_verbatim": True}},
            },
        ),
    ],
)
def test_responses_annotation_events_validate_and_accumulate(
    annotation: Json, expected: Json
) -> None:
    item: Json = {
        "type": "message",
        "id": "message_native",
        "role": "assistant",
        "status": "in_progress",
        "content": [],
    }
    final_item = {
        **item,
        "status": "completed",
        "content": [{"type": "output_text", "text": "source", "annotations": [annotation]}],
    }
    packets: list[Json] = [
        {"type": "response.created", "response": _response()},
        {"type": "response.output_item.added", "output_index": 0, "item": item},
        {
            "type": "response.content_part.added",
            "output_index": 0,
            "item_id": item["id"],
            "content_index": 0,
            "part": {"type": "output_text", "text": "", "annotations": []},
        },
        {
            "type": "response.output_text.annotation.added",
            "output_index": 0,
            "item_id": item["id"],
            "content_index": 0,
            "annotation_index": 0,
            "annotation": annotation,
        },
        {"type": "response.completed", "response": _response("completed", [final_item])},
    ]
    original = copy.deepcopy(packets)
    decoder = NativeModelStream(RESPONSES, "openai", "invented-upstream")
    accumulator = ModelInvocationAccumulator()
    events: list[ModelStreamEvent] = []
    for packet in packets:
        for wrapped in decoder.feed(packet):
            accumulator.apply(wrapped)
            events.append(wrapped)
    assert decoder.finish() == []
    projected = next(
        event.event for event in events if event.event.type.endswith("annotation.added")
    )
    assert isinstance(projected, CanonicalStreamEvent)
    assert projected.annotation == expected
    assert responses_event(projected, "invented-upstream")[0]["annotation"] == annotation
    message = accumulator.value().responses[0].output[0]
    assert message["type"] == "message"
    assert isinstance(message["content"], list)
    part = message["content"][0]
    assert part["type"] == "output_text"
    assert part["annotations"] == [expected]
    assert packets == original


@pytest.mark.parametrize(
    "packet",
    [
        {
            "type": "response.web_search_call.in_progress",
            "item_id": "search_native",
            "output_index": 0,
            "extra_payload": {"preserve_this": [1, 2]},
        },
        {
            "type": "response.mcp_call.completed",
            "item_id": "mcp_native",
            "output_index": 1,
            "result": {"native_key": "kept"},
        },
        {"type": "response.future_protocol_event", "native_payload": {"snake_case": True}},
    ],
)
def test_responses_progress_and_unknown_events_keep_native_payload(packet: Json) -> None:
    decoder = NativeModelStream(RESPONSES, "openai", "invented-upstream")
    accumulator = ModelInvocationAccumulator()
    for wrapped in decoder.feed({"type": "response.created", "response": _response()}):
        accumulator.apply(wrapped)
    original = copy.deepcopy(packet)
    wrapped = decoder.feed(packet)[0]
    accumulator.apply(wrapped)
    event = wrapped.event
    if packet["type"] == "response.future_protocol_event":
        assert event.type == "opaque"
        assert event.dialect == RESPONSES
        assert event.native_type == packet["type"]
        assert event.data == packet
    else:
        assert event.type == "response.hosted_tool.progress"
        assert event.family == packet["type"].split(".")[1]
        assert event.native_event_type == packet["type"]
        assert event.status == packet["type"].split(".")[2]
        assert event.item_id == packet["item_id"]
        assert event.output_index == packet["output_index"]
        assert event.payload == packet
    for terminal in decoder.feed(
        {"type": "response.completed", "response": _response("completed")}
    ):
        accumulator.apply(terminal)
    assert accumulator.value().responses[0].output == []
    assert decoder.finish() == []
    assert packet == original


@pytest.mark.parametrize("fidelity", ["strict", "best_effort"])
async def test_public_responses_stream_preserves_hosted_and_opaque_events(
    fidelity: FidelityPolicy,
) -> None:
    native_events: list[Json] = [
        {"type": "response.created", "response": _response()},
        {
            "type": "response.web_search_call.searching",
            "item_id": "search_native",
            "output_index": 0,
            "native_payload": {"search_stage": 1},
        },
        {"type": "response.future_protocol_event", "new_field": ["kept"]},
        {"type": "response.completed", "response": _response("completed")},
    ]
    calls = 0

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        assert json.loads(request.content)["stream"] is True
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="".join("data: " + json.dumps(packet) + "\n\n" for packet in native_events),
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = tokedex.core.create_router(
            routes=[
                tokedex.core.Route(
                    provider=tokedex.providers.openai.openai(
                        api_key="obvious-fixture-key", http_client=client
                    ),
                    model="invented-upstream",
                )
            ]
        )
        events = [
            wrapped
            async for wrapped in tokedex.core.stream_response(
                router,
                {"model": "public", "input": "hello"},
                ResponseCallOptions(fidelity=fidelity),
            )
        ]
    assert calls == 1
    assert [wrapped.event.type for wrapped in events] == [
        "response.created",
        "response.hosted_tool.progress",
        "opaque",
        "response.completed",
    ]
    hosted, opaque = events[1].event, events[2].event
    assert isinstance(hosted, CanonicalStreamEvent)
    assert isinstance(opaque, CanonicalStreamEvent)
    assert hosted.payload == native_events[1]
    assert opaque.data == native_events[2]


@pytest.mark.parametrize(
    "fragments",
    [
        [{"content": "answer"}, {"reasoning_content": "reasoning"}],
        [
            {"content": "answer"},
            {"reasoning_content": "reason"},
            {"content": " again"},
            {"reasoning_content": " more"},
        ],
        [{"refusal": "declined"}, {"reasoning_content": "reasoning"}],
        [
            {
                "tool_calls": [
                    {"index": 0, "id": "call_native", "function": {"name": "f", "arguments": "{"}}
                ]
            },
            {"reasoning_content": "reasoning"},
            {"tool_calls": [{"index": 0, "function": {"arguments": "}"}}]},
            {"content": "answer"},
        ],
    ],
)
def test_chat_stream_allocates_stable_items_in_arrival_order(fragments: list[Json]) -> None:
    decoder = NativeModelStream(CHAT, "fixture", "invented-upstream")
    accumulator = ModelInvocationAccumulator()
    projector = ChatStreamProjector()
    events: list[ModelStreamEvent] = []
    projected_text: list[str] = []
    projected_reasoning: list[str] = []
    expected_parts: list[tuple[str, str]] = []
    for fragment in fragments:
        for key, part_type in (
            ("reasoning_content", "reasoning_text"),
            ("content", "output_text"),
            ("refusal", "refusal"),
        ):
            if key in fragment:
                text = fragment[key]
                assert isinstance(text, str)
                if expected_parts and expected_parts[-1][0] == part_type:
                    expected_parts[-1] = (part_type, expected_parts[-1][1] + text)
                else:
                    expected_parts.append((part_type, text))
        for wrapped in decoder.feed(
            {
                "id": "response_native",
                "model": "invented-upstream",
                "choices": [{"index": 0, "delta": fragment}],
            }
        ):
            accumulator.apply(wrapped)
            events.append(wrapped)
            for delta in projector.project(
                wrapped.event.model_dump(by_alias=True, exclude_unset=True)
            ):
                projected_text.append(delta.text or "")
                projected_reasoning.append(delta.reasoning or "")
    final_packets = (
        decoder.feed(
            {
                "id": "response_native",
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
            }
        )
        + decoder.finish()
    )
    for wrapped in final_packets:
        accumulator.apply(wrapped)
    events += final_packets
    final = accumulator.value().responses[0]
    parts = [
        (part["type"], part.get("text", part.get("refusal", "")))
        for item in final.output
        if item["type"] == "message" or item["type"] == "reasoning"
        if isinstance(item["content"], list)
        for part in item["content"]
    ]
    assert parts == expected_parts
    assert "".join(projected_text) == "".join(part.get("content", "") for part in fragments)
    assert "".join(projected_reasoning) == "".join(
        part.get("reasoning_content", "") for part in fragments
    )
    added = [
        wrapped.event for wrapped in events if wrapped.event.type == "response.output_item.added"
    ]
    assert [event.output_index for event in added] == list(range(len(final.output)))
    assert len({event.item["id"] for event in added if event.item is not None}) == len(final.output)
    assert [event.item["id"] for event in added if event.item is not None] == [
        item["id"] for item in final.output
    ]
    if "tool_calls" in fragments[0]:
        assert final.output[0]["type"] == "function_call"
        assert final.output[0]["callId"] == "call_native"
        assert final.output[0]["arguments"] == "{}"


def _streamed_calls(deltas: list[list[Json]]) -> list[tuple[str, str, str, str]]:
    decoder = NativeModelStream(CHAT, "fixture", "invented-upstream")
    accumulator = ModelInvocationAccumulator()
    for calls in deltas:
        for wrapped in decoder.feed(
            {
                "id": "response_native",
                "model": "invented-upstream",
                "choices": [{"index": 0, "delta": {"content": None, "tool_calls": calls}}],
            }
        ):
            accumulator.apply(wrapped)
    finish: Json = {
        "id": "response_native",
        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
    }
    for wrapped in decoder.feed(finish) + decoder.finish():
        accumulator.apply(wrapped)
    result: list[tuple[str, str, str, str]] = []
    for item in accumulator.value().responses[0].output:
        assert item["type"] == "function_call"
        result.append((item["callId"], item["callIdSource"], item["name"], item["arguments"]))
    return result


def _tool_delta(index: int, call_id: str | None, name: str | None, arguments: str | None) -> Json:
    return {
        "index": index,
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": arguments},
    }


def test_chat_stream_keeps_call_fields_that_later_deltas_empty_null_or_repeat() -> None:
    assert _streamed_calls(
        [
            [_tool_delta(0, "call_a", "f", None)],
            [_tool_delta(1, "call_b", "g", None)],
            [_tool_delta(0, "", None, '{"a":')],
            [_tool_delta(1, "call_b", None, '{"b":')],
            [_tool_delta(0, None, None, "1}")],
            [_tool_delta(1, "", None, "2}")],
            [_tool_delta(0, None, None, None)],
            [_tool_delta(1, "", "", None)],
        ]
    ) == [
        ("call_a", "provider", "f", '{"a":1}'),
        ("call_b", "provider", "g", '{"b":2}'),
    ]


@pytest.mark.parametrize(
    ("opening", "deltas", "arguments_done", "arguments"),
    [
        ('{"x":', ["1}"], True, '{"x":1}'),
        ('{"x":', ['{"x":', "1}"], True, '{"x":1}'),
        ('{"x":', ["{", '"y":1}}'], True, '{"x":{"y":1}}'),
        ('{"x":1}', ['{"x":', "1}"], True, '{"x":1}'),
        ('{"x":1}', ["{", '"x"', ":", "1", "}"], True, '{"x":1}'),
        ('{"x":1}', ["", '{"x":', "", "1}"], True, '{"x":1}'),
        ('{"x":1}', [], True, '{"x":1}'),
        ("", [""], True, '{"x":1}'),
        ("", [], True, '{"x":1}'),
        ("", [], False, '{"x":1}'),
    ],
)
def test_responses_arguments_reach_chat_once(
    opening: str, deltas: list[str], arguments_done: bool, arguments: str
) -> None:
    decoder = NativeStream(RESPONSES, "openai", "fixture-model")
    projector = ChatCompletionsProjector("fixture-model")
    item = {
        "type": "function_call",
        "id": "fc_fixture",
        "call_id": "call_fixture",
        "name": "lookup",
        "arguments": arguments,
    }
    address = {"output_index": 0, "item_id": item["id"]}
    packets: list[Json] = [
        {
            "type": "response.output_item.added",
            "output_index": 0,
            "item": {**item, "arguments": opening},
        },
        *(
            {"type": "response.function_call_arguments.delta", **address, "delta": part}
            for part in deltas
        ),
    ]
    if arguments_done:
        packets.append(
            {"type": "response.function_call_arguments.done", **address, "arguments": arguments}
        )
    packets.append({"type": "response.output_item.done", "output_index": 0, "item": item})
    fragments = [
        chunk["choices"][0]["delta"]["tool_calls"][0]["function"]
        for packet in packets
        for event in decoder.feed(packet)
        for chunk in projector(CanonicalStreamEvent.model_validate(event))
    ]
    assert fragments[0] == {"name": "lookup", "arguments": opening}
    assert fragments[1:].count({"arguments": ""}) == deltas.count("")
    assert "".join(fragment["arguments"] for fragment in fragments) == arguments


def test_chat_stream_starts_a_new_call_when_a_named_delta_reuses_an_index() -> None:
    assert _streamed_calls(
        [
            [_tool_delta(0, "call_a", "write", '{"a":1}')],
            [_tool_delta(0, "call_b", "bash", '{"b":2}')],
        ]
    ) == [
        ("call_a", "provider", "write", '{"a":1}'),
        ("call_b", "provider", "bash", '{"b":2}'),
    ]


def test_chat_stream_continues_the_latest_call_at_an_unused_index() -> None:
    assert _streamed_calls(
        [
            [_tool_delta(0, "call_a", "run", '{"command":')],
            [_tool_delta(1, None, None, '"ls"}')],
        ]
    ) == [("call_a", "provider", "run", '{"command":"ls"}')]


def test_chat_stream_keeps_text_whole_beside_empty_call_lists() -> None:
    decoder = NativeModelStream(CHAT, "fixture", "invented-upstream")
    accumulator = ModelInvocationAccumulator()
    chunks: list[tuple[Json, str | None]] = [
        ({"content": "One ", "tool_calls": []}, None),
        ({"content": "answer.", "tool_calls": []}, None),
        ({}, "stop"),
    ]
    for delta, finish in chunks:
        for wrapped in decoder.feed(
            {
                "id": "response_native",
                "model": "invented-upstream",
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }
        ):
            accumulator.apply(wrapped)
    for wrapped in decoder.finish():
        accumulator.apply(wrapped)
    (item,) = accumulator.value().model_dump(by_alias=True)["responses"][0]["output"]
    assert item["content"][0]["text"] == "One answer."


def test_chat_stream_lets_the_last_non_empty_call_id_win() -> None:
    assert _streamed_calls(
        [
            [_tool_delta(0, "call_first", "f", "{")],
            [{"index": 0, "id": "call_second", "type": "function", "function": {"arguments": "}"}}],
        ]
    ) == [("call_second", "provider", "f", "{}")]


def test_responses_provider_fields_do_not_enter_tool_history() -> None:
    private: Json = {"turn_id": "provider-only"}
    parts: list[Json] = [
        {
            "type": "message",
            "id": "message",
            "role": "assistant",
            "phase": "commentary",
            "content": [{"type": "output_text", "text": "reading", "annotations": []}],
        },
        {
            "type": "function_call",
            "name": "read",
            "id": "item",
            "call_id": "call",
            "arguments": "{}",
        },
    ]
    raw = _response(
        "completed",
        [
            {**part, "metadata": private, "internal_chat_message_metadata_passthrough": private}
            for part in parts
        ],
    )
    result = decode_response(raw, RESPONSES, "openai", "invented-upstream")
    message, call = result.output
    assert message["type"] == "message" and message.get("phase") == "commentary"
    assert call["type"] == "function_call" and call["callId"] == "call"
    assert "provider-only" not in str(result.output)


def test_responses_provider_fields_on_custom_input_keep_the_item_identity() -> None:
    decoder = NativeStream(RESPONSES, "openai", "invented-upstream")
    decoder.feed({"type": "response.created", "response": _response()})
    for kind, field in (("delta", "delta"), ("done", "input")):
        events = decoder.feed(
            {
                "type": "response.custom_tool_call_input." + kind,
                "item_id": "item",
                "call_id": "call",
                "output_index": 0,
                field: "a\nb",
            }
        )
        event = events[-1]
        assert event["itemId"] == "item"
        assert event["delta" if kind == "delta" else "value"] == "a\nb"
        assert "callId" not in event and "call_id" not in event


def test_responses_provider_fields_null_optional_identity_and_explicit_completion() -> None:
    raw = {
        **_response("completed"),
        "previous_response_id": None,
        "user": None,
        "incomplete_details": None,
    }
    response = decode_response(raw, RESPONSES, "openai", "invented-upstream")
    record = response.model_dump(by_alias=True, exclude_unset=True)
    assert "user" not in record and "previousResponseId" not in record
    assert record["incompleteDetails"] is None
    decoder = NativeStream(RESPONSES, "openai", "invented-upstream")
    start = decoder.feed({"type": "response.created", "response": {**raw, "status": "in_progress"}})
    assert start[0]["response"]["incompleteDetails"] is None
    assert "user" not in start[0]["response"]
    attached = decode_response(
        {**raw, "previous_response_id": "prior", "user": "user-fixture"},
        RESPONSES,
        "openai",
        "invented-upstream",
    )
    assert attached.previous_response_id == "prior" and attached.user == "user-fixture"


def test_chat_stream_emits_whole_reasoning_parts_exactly_once() -> None:
    projector = ChatStreamProjector()
    item = {
        "id": "thought",
        "type": "reasoning",
        "content": [{"type": "reasoning_text", "text": "visible"}],
    }
    for activity, expected in [("added", ["visible"]), ("done", [])]:
        event = {"type": "response.output_item." + activity, "outputIndex": 0, "item": item}
        assert [p.reasoning for p in projector.project(event)] == expected
    other = {"itemId": "other", "outputIndex": 1, "contentIndex": 0}
    for fragment in ["v", "isible"]:
        assert (
            projector.project(
                {**other, "type": "response.reasoning_text.delta", "delta": fragment}
            )[0].reasoning
            == fragment
        )
    assert not projector.project(
        {**other, "type": "response.output_item.done", "item": {**item, "id": "other"}}
    )


def test_chat_terminal_cannot_silently_omit_unapproved_redacted_state() -> None:
    from tokedex.codecs.public import ChatCompletionsProjector
    from tokedex.core.ir import FidelityError

    output = decode_response(
        {
            "id": "fixture",
            "model": "fixture",
            "content": [{"type": "redacted_thinking", "data": "opaque"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 1, "output_tokens": 2},
        },
        MESSAGES,
        "anthropic",
        "fixture",
    )
    event = CanonicalStreamEvent.model_validate(
        {
            "type": "response.completed",
            "sequenceNumber": 0,
            "responseId": output.id,
            "response": output.model_dump(by_alias=True, exclude_unset=True),
        }
    )
    with pytest.raises(FidelityError) as failure:
        ChatCompletionsProjector("public")(event)
    assert failure.value.phase == "response"


@pytest.mark.parametrize("client", [CHAT, MESSAGES])
@pytest.mark.parametrize(
    ("kind", "termination", "ends"),
    [
        ("completed", {"reason": "unknown", "nativeReason": "new_reason"}, True),
        ("completed", None, True),
        ("completed", {"reason": "error"}, False),
        ("incomplete", {"reason": "length"}, True),
        ("incomplete", {"reason": "unknown", "nativeReason": "new_reason"}, True),
        ("incomplete", None, False),
        ("failed", None, False),
    ],
)
def test_a_stream_ends_as_its_buffered_answer_does_or_is_refused(
    client: str, kind: str, termination: Json | None, ends: bool
) -> None:
    response: Json = {
        "id": "resp_1",
        "object": "response",
        "provider": "fixture",
        "model": "invented-upstream",
        "createdAt": 0,
        "status": kind,
        "output": [],
        "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
        **({"termination": termination} if termination else {}),
    }
    opening = {**response, "status": "in_progress"}
    created, terminal = (
        CanonicalStreamEvent.model_validate(
            {"type": name, "sequenceNumber": index, "responseId": "resp_1", "response": body}
        )
        for index, (name, body) in enumerate(
            [("response.created", opening), (f"response.{kind}", response)]
        )
    )
    projector = (
        ChatCompletionsProjector("public") if client == CHAT else MessagesProjector("public")
    )
    projector(created)
    if not ends:
        with pytest.raises(FidelityError):
            projector(terminal)
        return
    frames = projector(terminal)
    buffered = CanonicalResponse.model_validate(response)
    if client == CHAT:
        answer = chat_completions_response(buffered, "public")["choices"][0]["finish_reason"]
        assert [c["finish_reason"] for f in frames for c in f["choices"]] == [answer]
    else:
        answer = messages_response(buffered, "public")["stop_reason"]
        assert [f["delta"]["stop_reason"] for f in frames if f["type"] == "message_delta"] == [
            answer
        ]


def test_xai_owns_its_document_calls_and_leaves_caller_tools_addressable() -> None:
    call: Json = {
        "type": "custom_tool_call",
        "id": "ctc_pdf",
        "call_id": "page",
        "name": "pdf_browse",
        "input": "1",
        "status": "completed",
    }
    data: Json = {
        "type": "reasoning",
        "id": "tco_pdf",
        "summary": [],
        "content": [{"type": "reasoning_text", "text": "page text"}],
    }
    ordinary: Json = {"type": "reasoning", "id": "tco_other", "summary": []}
    caller: Json = {
        "type": "function_call",
        "name": "read",
        "id": "item",
        "call_id": "call",
        "arguments": "{}",
    }
    output = [call, data, ordinary, caller]
    raw = _response("completed", output)
    response = decode_response(raw, RESPONSES, "xai", "fixture")
    assert [item["id"] for item in response.output] == ["rs_xai_tco_other", "item"]
    assert response.extensions == {
        "xai.responses": {
            "serverSideToolCalls": [
                {
                    "id": "ctc_pdf",
                    "callId": "page",
                    "name": "pdf_browse",
                    "input": "1",
                    "status": "completed",
                    "output": "page text",
                }
            ]
        }
    }
    stream = NativeStream(RESPONSES, "xai", "fixture")
    for index, item in enumerate(output):
        for event in ("added", "done"):
            packet: Json = {
                "type": f"response.output_item.{event}",
                "output_index": index,
                "item": item,
            }
            actual = stream.feed(packet)
            assert packet["output_index"] == index
            assert [result["outputIndex"] for result in actual] == (
                [] if index < 2 else [index - 2]
            )
    assert (
        stream.feed(
            {
                "type": "response.custom_tool_call_input.done",
                "item_id": "ctc_pdf",
                "output_index": 0,
                "input": "1",
            }
        )
        == []
    )
    final = stream.feed({"type": "response.completed", "response": raw})[0]["response"]
    assert [item["id"] for item in final["output"]] == ["rs_xai_tco_other", "item"]
    assert final["extensions"] == response.extensions
    assert len(raw["output"]) == 4


def test_messages_preserves_redacted_state_present_at_block_start() -> None:
    from tokedex.codecs.public import MessagesProjector

    stream = NativeStream(MESSAGES, "anthropic", "fixture")
    projector = MessagesProjector("fixture")
    block = {"type": "redacted_thinking", "data": "opaque"}
    stream.feed({"type": "message_start", "message": {"id": "m", "content": []}})
    events = stream.feed({"type": "content_block_start", "index": 0, "content_block": block})
    events += stream.feed({"type": "content_block_stop", "index": 0})
    frames = [
        frame for event in events for frame in projector(CanonicalStreamEvent.model_validate(event))
    ]
    assert frames == [
        {"type": "content_block_start", "index": 0, "content_block": block},
        {"type": "content_block_stop", "index": 0},
    ]


def test_search_enabled_messages_closes_thinking_and_keeps_its_signature() -> None:
    stream = NativeStream(MESSAGES, "anthropic", "fixture", translate_search=True)
    stream.feed({"type": "message_start", "message": {"id": "m", "content": []}})
    stream.feed(
        {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "thinking", "thinking": "", "signature": ""},
        }
    )
    stream.feed(
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "signature_delta", "signature": "sig"},
        }
    )
    events = stream.feed({"type": "content_block_stop", "index": 0})
    assert [event["type"] for event in events] == [
        "response.provider_replay_state.added",
        "response.content_part.done",
        "response.output_item.done",
    ]
    assert events[0]["state"]["signature"] == "sig"


def test_search_enabled_chat_closes_reasoning_when_the_answer_starts() -> None:
    stream = NativeStream(CHAT, "deepseek", "fixture", translate_search=True)
    stream.feed({"id": "m", "choices": [{"index": 0, "delta": {"reasoning_content": "reason"}}]})
    events = stream.feed({"id": "m", "choices": [{"index": 0, "delta": {"content": "answer"}}]})
    assert [event["type"] for event in events][:4] == [
        "response.reasoning_text.done",
        "response.content_part.done",
        "response.output_item.done",
        "response.output_item.added",
    ]
    assert [event["outputIndex"] for event in events[:4]] == [0, 0, 0, 1]


def test_approved_history_omission_preserves_unrelated_native_messages() -> None:
    from tokedex.codecs.public import messages_request, native_messages_body
    from tokedex.core.ir import FidelityError, request_dict

    welcome = {"role": "user", "content": "start"}
    text = {"type": "text", "text": "keep"}
    native: Json = {
        "model": "fixture",
        "messages": [
            welcome,
            {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "remove", "signature": "foreign"},
                    text,
                ],
            },
            {"role": "user", "content": "again"},
        ],
    }
    request = messages_request(native)
    admitted = request_dict(request)
    admitted["input"] = [item for item in admitted["input"] if item["type"] != "reasoning"]
    deployment: Json = {"upstreamModelId": "upstream", "operation": {"providerDialectId": MESSAGES}}
    with pytest.raises(FidelityError, match="changed during admission"):
        native_messages_body(request, admitted, deployment, {}, stream=False)

    def restore() -> Json | None:
        return native_messages_body(
            request, admitted, deployment, {}, stream=False, replay_types=("minimax.thinking",)
        )

    body = restore()
    assert body is not None
    assert body["messages"] == [
        welcome,
        {"role": "assistant", "content": [text]},
        native["messages"][2],
    ]
    assert len(native["messages"][1]["content"]) == 2
    admitted["input"].pop()
    with pytest.raises(FidelityError, match="changed during admission"):
        restore()


def test_chat_refuses_redacted_state_before_a_terminal_event() -> None:
    from tokedex.codecs.public import ChatCompletionsProjector
    from tokedex.core.ir import FidelityError

    event = CanonicalStreamEvent.model_validate(
        {
            "type": "response.output_item.added",
            "responseId": "response",
            "sequenceNumber": 1,
            "outputIndex": 0,
            "item": {
                "type": "reasoning",
                "id": "opaque",
                "assistantMessageId": "turn",
                "content": [],
                "summary": [],
                "providerState": [{"type": "anthropic.redacted_thinking", "data": "secret-state"}],
            },
        }
    )
    with pytest.raises(FidelityError) as error:
        ChatCompletionsProjector("fixture")(event)
    assert error.value.phase == "response"
