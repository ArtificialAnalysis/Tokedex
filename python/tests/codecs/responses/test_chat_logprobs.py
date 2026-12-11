"""Responses output_text token logprobs answered to Chat Completions and Messages callers."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.codecs.canonical import RESPONSES, NativeStream, decode_response
from tokedex.codecs.public import (
    ChatCompletionsProjector,
    chat_completions_response,
    messages_response,
)
from tokedex.core.ir import CanonicalResponse, CanonicalStreamEvent, FidelityError

MODEL = "fixture-public-model"

HEL: dict[str, Any] = {
    "token": "Hel",
    "logprob": -0.25,
    "bytes": [72, 101, 108],
    "top_logprobs": [
        {"token": "Hel", "logprob": -0.25, "bytes": [72, 101, 108]},
        {"token": "Hi", "logprob": -1.5, "bytes": [72, 105]},
    ],
}
LO: dict[str, Any] = {
    "token": "lo",
    "logprob": -0.5,
    "bytes": [108, 111],
    "top_logprobs": [{"token": "lo", "logprob": -0.5, "bytes": [108, 111]}],
}
BANG: dict[str, Any] = {"token": "!", "logprob": -0.75, "bytes": None, "top_logprobs": []}


def chat_logprobs(entries: list[dict[str, Any]]) -> dict[str, Any]:
    return {"content": entries, "refusal": None}


def response_body(content: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "id": "resp_native",
        "object": "response",
        "model": "provider-private-model",
        "created_at": 1,
        "status": "completed",
        "output": [
            {
                "type": "message",
                "id": "msg_1",
                "role": "assistant",
                "status": "completed",
                "content": content,
            }
        ],
        "usage": {"input_tokens": 4, "output_tokens": 3, "total_tokens": 7},
    }


def buffered(content: list[dict[str, Any]]) -> dict[str, Any]:
    response = decode_response(
        response_body(content), RESPONSES, "openai", "provider-private-model"
    )
    return chat_completions_response(response, MODEL)


def test_buffered_text_parts_tokens_become_the_choice_logprobs_in_order() -> None:
    wire = buffered(
        [
            {"type": "output_text", "text": "Hello", "annotations": [], "logprobs": [HEL, LO]},
            {"type": "output_text", "text": "!", "annotations": [], "logprobs": [BANG]},
        ]
    )
    assert wire["choices"][0]["message"]["content"] == "Hello!"
    assert wire["choices"][0]["logprobs"] == chat_logprobs([HEL, LO, BANG])


def test_buffered_empty_list_openai_sends_unasked_stays_null() -> None:
    wire = buffered([{"type": "output_text", "text": "Hello", "annotations": [], "logprobs": []}])
    assert wire["choices"][0]["logprobs"] is None


def test_messages_answers_text_without_the_tokens_it_cannot_ask_for() -> None:
    response = decode_response(
        response_body(
            [{"type": "output_text", "text": "Hello", "annotations": [], "logprobs": [HEL, LO]}]
        ),
        RESPONSES,
        "openai",
        "provider-private-model",
    )
    assert messages_response(response, MODEL)["content"] == [{"type": "text", "text": "Hello"}]


def test_buffered_token_whose_alternatives_have_alternatives_has_no_chat_carrier() -> None:
    response = CanonicalResponse.model_validate(
        {
            "id": "resp_public",
            "object": "response",
            "provider": "openai",
            "model": "provider-private-model",
            "createdAt": 1,
            "status": "completed",
            "output": [
                {
                    "type": "message",
                    "id": "msg_1",
                    "role": "assistant",
                    "status": "completed",
                    "assistantMessageId": "assistant",
                    "content": [
                        {
                            "type": "output_text",
                            "text": "Hel",
                            "annotations": [],
                            "logprobs": [
                                {
                                    "token": "Hel",
                                    "logprob": -0.25,
                                    "topLogprobs": [
                                        {
                                            "token": "Hel",
                                            "logprob": -0.25,
                                            "topLogprobs": [{"token": "H", "logprob": -3}],
                                        }
                                    ],
                                }
                            ],
                        }
                    ],
                }
            ],
            "termination": {"reason": "stop"},
        }
    )
    with pytest.raises(FidelityError) as error:
        chat_completions_response(response, MODEL)
    assert any(issue.path.endswith(".logprobs") for issue in error.value.issues)


def stream_events(
    deltas: list[tuple[str, list[dict[str, Any]]]], done_logprobs: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    common = {"output_index": 0, "item_id": "msg_1", "content_index": 0}
    text = "".join(delta for delta, _ in deltas)
    part = {"type": "output_text", "text": text, "annotations": [], "logprobs": done_logprobs}
    item = {
        "type": "message",
        "id": "msg_1",
        "role": "assistant",
        "status": "completed",
        "content": [part],
    }
    created: dict[str, Any] = {
        "id": "resp_native",
        "object": "response",
        "model": "provider-private-model",
        "created_at": 1,
        "status": "in_progress",
        "output": [],
    }
    return [
        {"type": "response.created", "sequence_number": 0, "response": created},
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
            "part": {"type": "output_text", "text": "", "annotations": []},
        },
        *(
            {
                "type": "response.output_text.delta",
                "sequence_number": 3 + index,
                **common,
                "delta": delta,
                "logprobs": logprobs,
            }
            for index, (delta, logprobs) in enumerate(deltas)
        ),
        {
            "type": "response.output_text.done",
            "sequence_number": 3 + len(deltas),
            **common,
            "text": text,
            "logprobs": done_logprobs,
        },
        {
            "type": "response.content_part.done",
            "sequence_number": 4 + len(deltas),
            **common,
            "part": part,
        },
        {
            "type": "response.output_item.done",
            "sequence_number": 5 + len(deltas),
            "output_index": 0,
            "item": item,
        },
        {
            "type": "response.completed",
            "sequence_number": 6 + len(deltas),
            "response": response_body([part]),
        },
    ]


def project(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    decoder = NativeStream(RESPONSES, "openai", "provider-private-model")
    projector = ChatCompletionsProjector(MODEL)
    return [
        chunk
        for raw in events
        for event in decoder.feed(raw)
        for chunk in projector(CanonicalStreamEvent.model_validate(event))
    ]


def test_streamed_delta_tokens_ride_their_chunks_and_done_does_not_repeat_them() -> None:
    chunks = project(stream_events([("Hel", [HEL]), ("lo!", [LO, BANG])], [HEL, LO, BANG]))
    choices = [chunk["choices"][0] for chunk in chunks if chunk["choices"]]
    assert "".join(choice["delta"].get("content", "") for choice in choices) == "Hello!"
    assert [choice["logprobs"] for choice in choices if "logprobs" in choice] == [
        chat_logprobs([HEL]),
        chat_logprobs([LO, BANG]),
    ]


def test_streamed_done_sends_tokens_no_delta_carried() -> None:
    chunks = project(stream_events([("Hel", []), ("lo!", [])], [HEL, LO, BANG]))
    choices = [chunk["choices"][0] for chunk in chunks if chunk["choices"]]
    assert [choice["logprobs"] for choice in choices if "logprobs" in choice] == [
        chat_logprobs([HEL, LO, BANG])
    ]


def test_streamed_no_chunk_carries_logprobs_when_none_were_asked_for() -> None:
    chunks = project(stream_events([("Hello", [])], []))
    assert all("logprobs" not in choice for chunk in chunks for choice in chunk["choices"])


def test_streamed_token_whose_alternatives_have_alternatives_has_no_chat_carrier() -> None:
    nested = {
        **HEL,
        "top_logprobs": [
            {
                "token": "Hel",
                "logprob": -0.25,
                "bytes": [72, 101, 108],
                "top_logprobs": [{"token": "H", "logprob": -3}],
            }
        ],
    }
    with pytest.raises(FidelityError):
        project(stream_events([("Hel", [nested])], [nested]))
