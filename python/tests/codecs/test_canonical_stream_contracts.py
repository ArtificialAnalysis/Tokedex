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
from tokedex.codecs.public import responses_event
from tokedex.core._ir_stream import ModelInvocationAccumulator
from tokedex.core.ir import CanonicalStreamEvent, FidelityPolicy, ModelStreamEvent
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
                    "usage": usage if stage == "message_start" else {},
                },
            }
        )
        decoder.feed(
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn"},
                "usage": usage if stage == "message_delta" else {},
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
