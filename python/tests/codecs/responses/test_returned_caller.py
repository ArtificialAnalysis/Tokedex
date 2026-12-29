"""What made a tool call, from OpenAI's answer to the client and back."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import RESPONSES, NativeStream, decode_response, encode_request
from tokedex.codecs.public import (
    ChatCompletionsProjector,
    MessagesProjector,
    chat_completions_response,
    messages_response,
    responses_event,
    responses_request,
    responses_response,
)
from tokedex.core.ir import CanonicalResponse, CanonicalStreamEvent, FidelityError

Json = dict[str, Any]
MODEL = "fixture-model"
DIRECT: Json = {"type": "direct"}
PROGRAM: Json = {"type": "program", "caller_id": "prog_1"}
CALLERS = pytest.mark.parametrize("caller", [DIRECT, PROGRAM], ids=["direct", "program"])


def _function_call(**by: Any) -> Json:
    call: Json = {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "lookup"}
    return {**call, "arguments": '{"key":"a"}', "status": "completed", **by}


def _calls(**by: Any) -> list[Json]:
    """Both kinds of call a client answers."""
    custom: Json = {"type": "custom_tool_call", "id": "ctc_1", "call_id": "call_2"}
    return [
        _function_call(**by),
        {**custom, "name": "patch", "input": "one", "status": "completed", **by},
    ]


RESULTS: list[Json] = [
    {"type": "function_call_output", "call_id": "call_1", "output": "found"},
    {"type": "custom_tool_call_output", "call_id": "call_2", "output": "done"},
]


def _answer(output: list[Json], status: str = "completed") -> Json:
    usage = {"input_tokens": 4, "output_tokens": 9, "total_tokens": 13}
    return {
        "id": "resp_native",
        "object": "response",
        "model": MODEL,
        "created_at": 1,
        "status": status,
        "output": output,
        **({"usage": usage} if status == "completed" else {}),
    }


def _buffered(output: list[Json]) -> CanonicalResponse:
    return decode_response(_answer(output), RESPONSES, "openai", MODEL)


def _streamed(output: list[Json]) -> list[CanonicalStreamEvent]:
    decoder = NativeStream(RESPONSES, "openai", MODEL)
    frames: list[Json] = [{"type": "response.created", "response": _answer([], "in_progress")}]
    for index, item in enumerate(output):
        opened = {**item, "status": "in_progress"}
        frames += [
            {"type": "response.output_item.added", "output_index": index, "item": opened},
            {"type": "response.output_item.done", "output_index": index, "item": item},
        ]
    frames.append({"type": "response.completed", "response": _answer(output)})
    events = [
        event
        for sequence, frame in enumerate(frames)
        for event in decoder.feed({**frame, "sequence_number": sequence})
    ]
    return [CanonicalStreamEvent.model_validate(event) for event in [*events, *decoder.finish()]]


def _received(output: list[Json]) -> dict[str, list[Json]]:
    """The items a Responses client gets: buffered, and at each stream event that holds them."""
    events = [wire for event in _streamed(output) for wire in responses_event(event, MODEL)]

    def items(kind: str) -> list[Json]:
        return [event["item"] for event in events if event["type"] == kind]

    completed = next(event for event in events if event["type"] == "response.completed")
    return {
        "buffered": responses_response(_buffered(output), MODEL)["output"],
        "added": [{**item, "status": "completed"} for item in items("response.output_item.added")],
        "done": items("response.output_item.done"),
        "completed": completed["response"]["output"],
    }


def _replayed(items: list[Json]) -> list[Json]:
    """What OpenAI is sent when a client replays these items."""
    body: Json = {"model": MODEL, "input": [{"role": "user", "content": "Hi"}, *items]}
    deployment: Json = {
        "providerId": "openai",
        "upstreamModelId": MODEL,
        "operation": {"providerDialectId": RESPONSES},
    }
    return encode_request(responses_request(body), deployment, load_provider_facts())["input"][1:]


@CALLERS
def test_a_calls_caller_reaches_a_responses_client_as_openai_spells_it(caller: Json) -> None:
    output = _calls(caller=caller)
    assert _received(output) == dict.fromkeys(("buffered", "added", "done", "completed"), output)


@CALLERS
def test_a_calls_caller_goes_back_to_openai_unchanged_with_each_result(caller: Json) -> None:
    for items in _received(_calls(caller=caller)).values():
        sent = _replayed([*items, *({**result, "caller": caller} for result in RESULTS)])
        assert [item["caller"] for item in sent] == [caller] * 4


def test_no_caller_is_left_out_and_a_client_may_send_null_back() -> None:
    assert _received(_calls(caller=None)) == _received(_calls())
    sent = _replayed([{**item, "caller": None} for item in [*_calls(), *RESULTS]])
    assert not any("caller" in item for item in sent)


@pytest.mark.parametrize("maker", ["user_1", None])
def test_who_made_a_result_is_taken_back_and_not_sent(maker: str | None) -> None:
    made = [{**result, "created_by": maker} for result in RESULTS]
    assert _replayed([*_calls(), *made]) == _replayed([*_calls(), *RESULTS])


def _without_identity(wire: list[Json]) -> list[Json]:
    return [
        {
            key: {**value, "id": ""} if key == "message" and "id" in value else value
            for key, value in frame.items()
            if key not in {"id", "created"}
        }
        for frame in wire
    ]


def _projected(projector: Callable[[CanonicalStreamEvent], list[Json]], call: Json) -> list[Json]:
    return [wire for event in _streamed([call]) for wire in projector(event)]


WRITERS: dict[str, Callable[[Json], list[Json]]] = {
    "chat": lambda call: [chat_completions_response(_buffered([call]), MODEL)],
    "chat-stream": lambda call: _projected(ChatCompletionsProjector(MODEL), call),
    "messages": lambda call: [messages_response(_buffered([call]), MODEL)],
    "messages-stream": lambda call: _projected(MessagesProjector(MODEL), call),
}


@pytest.mark.parametrize("client", WRITERS)
def test_a_client_api_without_the_field_serves_the_models_own_call_and_refuses_a_programs(
    client: str,
) -> None:
    write = WRITERS[client]
    plain = _without_identity(write(_function_call()))
    assert _without_identity(write(_function_call(caller=DIRECT))) == plain
    with pytest.raises(FidelityError):
        write(_function_call(caller=PROGRAM))
