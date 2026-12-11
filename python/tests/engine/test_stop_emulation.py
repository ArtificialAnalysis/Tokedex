"""Stop sequences on a Responses member: the engine cuts the answer and never sends them."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

import httpx2
from tests.engine.support import ManagedEngine

from tokedex import RouterCustomModel
from tokedex.codecs.canonical import RESPONSES
from tokedex.codecs.public import (
    ChatCompletionsProjector,
    chat_completions_response,
    messages_response,
)
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    ModelInvocationResult,
    ModelStreamEvent,
)
from tokedex.engine.runtime import CallOptions
from tokedex.engine.stop_emulation import stopped_model_stream, stopped_result

Json = dict[str, Any]
RESPONSE_ID = "response-fixture"


def response(output: list[Json], status: str = "completed") -> Json:
    return {
        "id": RESPONSE_ID,
        "object": "response",
        "provider": "fixture",
        "model": "fixture-model",
        "createdAt": 1,
        "status": status,
        "output": output,
        "usage": {"inputTokens": 3, "outputTokens": 9, "totalTokens": 12},
        "termination": {"reason": "stop"},
    }


def message(text: str) -> Json:
    return {
        "type": "message",
        "role": "assistant",
        "id": "message-item",
        "assistantMessageId": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": text, "annotations": []}],
    }


CALL: Json = {
    "type": "function_call",
    "id": "call-item",
    "assistantMessageId": "assistant",
    "callId": "call-1",
    "callIdSource": "provider",
    "name": "lookup",
    "arguments": '{"q":"END"}',
    "status": "completed",
}


def text_stream(deltas: list[str], trailing: list[Json] | None = None) -> list[ModelStreamEvent]:
    """A Responses-shaped stream of one text item whose text arrives in ``deltas``."""
    return parts_stream([deltas], trailing)


def parts_stream(
    part_deltas: list[list[str]], trailing: list[Json] | None = None
) -> list[ModelStreamEvent]:
    """A Responses-shaped stream of one text item with a text part per entry."""
    trailing = trailing or []
    texts = ["".join(deltas) for deltas in part_deltas]
    item: Json = {
        **message(""),
        "content": [{"type": "output_text", "text": text, "annotations": []} for text in texts],
    }
    added: Json = {**message(""), "status": "in_progress", "content": []}
    created = {
        key: value
        for key, value in response([], "in_progress").items()
        if key not in {"usage", "termination"}
    }
    events: list[Json] = [
        {"type": "response.created", "responseId": RESPONSE_ID, "response": created},
        {
            "type": "response.output_item.added",
            "responseId": RESPONSE_ID,
            "outputIndex": 0,
            "item": added,
        },
    ]
    for content_index, deltas in enumerate(part_deltas):
        base = {
            "responseId": RESPONSE_ID,
            "itemId": "message-item",
            "outputIndex": 0,
            "contentIndex": content_index,
        }
        part: Json = {"type": "output_text", "text": texts[content_index], "annotations": []}
        events.append({**base, "type": "response.content_part.added", "part": {**part, "text": ""}})
        events.extend(
            {**base, "type": "response.output_text.delta", "delta": delta} for delta in deltas
        )
        events.append({**base, "type": "response.output_text.done", "text": part["text"]})
        events.append({**base, "type": "response.content_part.done", "part": part})
    events.append(
        {
            "type": "response.output_item.done",
            "responseId": RESPONSE_ID,
            "outputIndex": 0,
            "item": item,
        }
    )
    for index, entry in enumerate(trailing):
        for kind in ("response.output_item.added", "response.output_item.done"):
            events.append(
                {"type": kind, "responseId": RESPONSE_ID, "outputIndex": 1 + index, "item": entry}
            )
    events.append(
        {
            "type": "response.completed",
            "responseId": RESPONSE_ID,
            "response": response([item, *trailing]),
        }
    )
    return [
        ModelStreamEvent.model_validate(
            {
                "responseIndex": 0,
                "inputIndex": 0,
                "candidateIndex": 0,
                "event": {**event, "sequenceNumber": number},
            }
        )
        for number, event in enumerate(events)
    ]


class Upstream:
    """The source as an iterator that records whether the consumer closed it early."""

    def __init__(self, events: list[ModelStreamEvent]) -> None:
        self.events = events
        self.pulled = 0
        self.closed = False

    async def source(self) -> AsyncIterator[ModelStreamEvent]:
        try:
            for event in self.events:
                self.pulled += 1
                yield event
        finally:
            self.closed = self.pulled < len(self.events)


async def collect(stream: AsyncIterator[ModelStreamEvent]) -> list[Json]:
    return [
        event.event.model_dump(by_alias=True, exclude_unset=True)
        async for event in stream
        if isinstance(event.event, CanonicalStreamEvent)
    ]


def deltas(events: list[Json]) -> list[str]:
    return [event["delta"] for event in events if event["type"] == "response.output_text.delta"]


def message_text(value: Json) -> str:
    return "".join(part["text"] for part in value["output"][0]["content"])


def test_cuts_a_buffered_answer_at_the_earliest_match_and_drops_what_follows_it() -> None:
    result = stopped_result(
        ModelInvocationResult.model_validate(
            {
                "responses": [response([message("one two END three STOP"), CALL])],
                "coordinates": [{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
            }
        ),
        ["STOP", "END"],
    )
    cut = result.responses[0].model_dump(by_alias=True, exclude_unset=True)
    assert message_text(cut) == "one two "
    assert cut["termination"] == {"reason": "stop", "stopSequence": "END"}
    assert cut["status"] == "completed"
    assert [item["type"] for item in cut["output"]] == ["message"]
    assert cut["usage"] == {"inputTokens": 3, "outputTokens": 9, "totalTokens": 12}


def test_leaves_a_buffered_answer_without_a_match_untouched() -> None:
    result = ModelInvocationResult.model_validate(
        {
            "responses": [response([message("nothing to stop"), CALL])],
            "coordinates": [{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
        }
    )
    assert stopped_result(result, ["END"]) is result


async def test_streams_up_to_the_match_and_reports_the_usage_the_provider_bills() -> None:
    upstream = Upstream(text_stream(["Hello wor", "ld. END more", " text"], [CALL]))
    events = await collect(stopped_model_stream(upstream.source(), ["END"]))
    assert "".join(deltas(events)) == "Hello world. "
    final = events[-1]
    assert final["type"] == "response.completed"
    assert message_text(final["response"]) == "Hello world. "
    assert final["response"]["termination"] == {"reason": "stop", "stopSequence": "END"}
    assert [item["type"] for item in final["response"]["output"]] == ["message"]
    assert not any(
        event["type"] == "response.output_item.added" and event["outputIndex"] > 0
        for event in events
    )
    assert final["response"]["usage"] == {"inputTokens": 3, "outputTokens": 9, "totalTokens": 12}
    numbers = [event["sequenceNumber"] for event in events]
    assert numbers == sorted(set(numbers))
    assert upstream.closed is False


async def test_finds_a_sequence_split_across_deltas_without_sending_its_first_half() -> None:
    upstream = Upstream(text_stream(["abc ST", "O", "P def"]))
    events = await collect(stopped_model_stream(upstream.source(), ["STOP"]))
    assert deltas(events) == ["abc "]
    assert message_text(events[-1]["response"]) == "abc "
    assert events[-1]["response"]["termination"]["stopSequence"] == "STOP"


def test_cuts_a_buffered_answer_at_a_match_that_spans_two_text_parts() -> None:
    item: Json = {
        **message(""),
        "content": [
            {"type": "output_text", "text": "Hello ST", "annotations": []},
            {"type": "output_text", "text": "OP suffix", "annotations": []},
        ],
    }
    result = stopped_result(
        ModelInvocationResult.model_validate(
            {
                "responses": [response([item, CALL])],
                "coordinates": [{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
            }
        ),
        ["STOP"],
    )
    cut = result.responses[0].model_dump(by_alias=True, exclude_unset=True)
    assert message_text(cut) == "Hello "
    assert cut["termination"] == {"reason": "stop", "stopSequence": "STOP"}
    assert [entry["type"] for entry in cut["output"]] == ["message"]


async def test_streams_up_to_a_match_that_spans_two_text_parts() -> None:
    upstream = Upstream(parts_stream([["Hello ST"], ["OP suffix"]], [CALL]))
    events = await collect(stopped_model_stream(upstream.source(), ["STOP"]))
    assert "".join(deltas(events)) == "Hello "
    final = events[-1]["response"]
    assert message_text(final) == "Hello "
    assert final["termination"] == {"reason": "stop", "stopSequence": "STOP"}
    assert [item["type"] for item in final["output"]] == ["message"]
    assert not any(
        event["type"] == "response.content_part.added" and event["contentIndex"] > 0
        for event in events
    )


async def test_sends_the_next_parts_events_once_a_held_part_end_begins_no_match() -> None:
    upstream = Upstream(parts_stream([["Hello ST"], ["ART here"]], [CALL]))
    events = await collect(stopped_model_stream(upstream.source(), ["STOP"]))
    assert "".join(deltas(events)) == "Hello START here"
    order = [f"delta:{event['delta']}" if "delta" in event else event["type"] for event in events]
    assert order[order.index("delta:ST") : order.index("delta:ART here") + 1] == [
        "delta:ST",
        "response.output_text.done",
        "response.content_part.done",
        "response.content_part.added",
        "delta:ART here",
    ]
    final = events[-1]["response"]
    assert message_text(final) == "Hello START here"
    assert [item["type"] for item in final["output"]] == ["message", "function_call"]


async def test_releases_held_text_when_the_part_ends_without_a_match() -> None:
    upstream = Upstream(text_stream(["no st", "op here", " ST"], [CALL]))
    events = await collect(stopped_model_stream(upstream.source(), ["STOP"]))
    assert "".join(deltas(events)) == "no stop here ST"
    final = events[-1]["response"]
    assert message_text(final) == "no stop here ST"
    assert final["termination"] == {"reason": "stop"}
    assert [item["type"] for item in final["output"]] == ["message", "function_call"]
    assert upstream.closed is False


MODEL = "fixture-responses-stop"
ANSWER = "one two END three"


def responses_upstream(bodies: list[Json]) -> httpx2.MockTransport:
    common = {"output_index": 0, "item_id": "msg_1", "content_index": 0}
    part: Json = {"type": "output_text", "text": ANSWER, "annotations": []}
    item: Json = {
        "type": "message",
        "id": "msg_1",
        "role": "assistant",
        "status": "completed",
        "content": [part],
    }
    body: Json = {
        "id": "resp_native",
        "object": "response",
        "model": "fixture-upstream",
        "created_at": 1,
        "status": "completed",
        "output": [item],
        "usage": {"input_tokens": 2, "output_tokens": 4, "total_tokens": 6},
    }
    created: Json = {key: body[key] for key in ("id", "object", "model", "created_at")}
    events: list[Json] = [
        {
            "type": "response.created",
            "sequence_number": 0,
            "response": {**created, "status": "in_progress", "output": []},
        },
        {
            "type": "response.output_item.added",
            "sequence_number": 1,
            "output_index": 0,
            "item": {**item, "status": "in_progress", "content": []},
        },
        {
            "type": "response.content_part.added",
            "sequence_number": 2,
            **common,
            "part": {**part, "text": ""},
        },
        *(
            {
                "type": "response.output_text.delta",
                "sequence_number": 3 + index,
                **common,
                "delta": delta,
                "logprobs": [],
            }
            for index, delta in enumerate(["one two E", "ND three"])
        ),
        {
            "type": "response.output_text.done",
            "sequence_number": 5,
            **common,
            "text": ANSWER,
            "logprobs": [],
        },
        {"type": "response.content_part.done", "sequence_number": 6, **common, "part": part},
        {
            "type": "response.output_item.done",
            "sequence_number": 7,
            "output_index": 0,
            "item": item,
        },
        {"type": "response.completed", "sequence_number": 8, "response": body},
    ]

    def respond(request: httpx2.Request) -> httpx2.Response:
        sent: Json = json.loads(request.content)
        bodies.append(sent)
        if sent.get("stream"):
            text = "".join(
                f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events
            )
            return httpx2.Response(200, text=text, headers={"content-type": "text/event-stream"})
        return httpx2.Response(200, json=body)

    return httpx2.MockTransport(respond)


async def test_a_responses_member_answers_up_to_the_stop_it_never_receives() -> None:
    bodies: list[Json] = []
    request: Json = {"model": MODEL, "input": "hello", "stop": ["END"]}
    model = RouterCustomModel(
        MODEL, "http://127.0.0.1:9", upstream_model="fixture-upstream", protocol=RESPONSES
    )
    async with httpx2.AsyncClient(transport=responses_upstream(bodies)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[model], http_client=client
        ) as engine:
            buffered = await engine.create(request, CallOptions())
            streamed = [event async for event in engine.stream(request, CallOptions())]
            invoked = [output async for output in engine.invoke(request, CallOptions(), RESPONSES)]
            invoked_stream = [
                output
                async for output in engine.invoke(
                    request, CallOptions(), RESPONSES, projection=lambda: lambda _event: []
                )
            ]
    chat = chat_completions_response(buffered, MODEL)
    assert chat["choices"][0]["message"]["content"] == "one two "
    assert chat["choices"][0]["finish_reason"] == "stop"
    messages = messages_response(buffered, MODEL)
    assert messages["content"] == [{"type": "text", "text": "one two "}]
    assert (messages["stop_reason"], messages["stop_sequence"]) == ("stop_sequence", "END")

    projector = ChatCompletionsProjector(MODEL)
    chunks = [chunk for event in streamed for chunk in projector(event)]
    choices = [choice for chunk in chunks for choice in chunk["choices"]]
    assert "".join(choice["delta"].get("content", "") for choice in choices) == "one two "
    assert [choice["finish_reason"] for choice in choices if choice["finish_reason"]] == ["stop"]
    terminal = CanonicalResponse.model_validate(streamed[-1].response)
    assert terminal.termination == {"reason": "stop", "stopSequence": "END"}
    assert terminal.usage is not None and terminal.usage["outputTokens"] == 4

    (result,) = invoked
    assert isinstance(result, ModelInvocationResult)
    assert result.responses[0].termination == {"reason": "stop", "stopSequence": "END"}
    text = "".join(
        output.event.delta or ""
        for output in invoked_stream
        if isinstance(output, ModelStreamEvent)
        and isinstance(output.event, CanonicalStreamEvent)
        and output.event.type == "response.output_text.delta"
    )
    assert text == "one two "
    assert len(bodies) == 4
    assert all("stop" not in sent for sent in bodies)
