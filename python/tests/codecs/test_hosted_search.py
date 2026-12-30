"""Provider evidence must survive conversion without starting another search."""

from typing import Any

import pytest

from tokedex.codecs import search_results as search
from tokedex.codecs.conversation_details import visible_history
from tokedex.codecs.public import messages_request
from tokedex.codecs.responses_cache import carried_breakpoints, drop_breakpoints
from tokedex.core.ir import request_dict

URL = "https://example.org/article"


def test_deepseek_completed_evidence_and_late_citations() -> None:
    part: dict[str, Any] = {"type": "output_text", "text": "🍉 news"}
    output: list[dict[str, Any]] = [{"type": "message", "content": [part]}]
    call = {
        "type": "deepseek_web_search",
        "id": "search",
        "status": "completed",
        "action": {"type": "search", "queries": ["news"]},
        "sources": [{"url": URL}, {"url": URL}, {"url": "file:///private"}],
    }
    message = {
        "server_tool_calls": [
            {"calls": [call, {**call, "id": "pending", "status": "in_progress"}]}
        ],
        "content": part["text"],
        "annotations": [
            {
                "type": "url_citation",
                "url_citation": {"url": URL, "title": "source", "start_index": 3, "end_index": 7},
            }
        ],
    }
    search.chat_evidence(message, "deepseek_web_search", output, streaming=True)
    assert [i["type"] for i in output] == ["message", "web_search_call"]
    assert output[1]["action"]["sources"] == [{"type": "url", "url": URL}]
    annotations, appendix = search.chat_output(output)
    assert annotations == message["annotations"]
    assert not appendix


@pytest.mark.parametrize("status", ["completed", "failed"])
def test_messages_search_replay_keeps_visible_history_only(status: str) -> None:
    blocks = search.message_blocks(
        {
            "status": status,
            "id": "server",
            "action": {
                "type": "search",
                "query": "news",
                "sources": [{"url": URL}],
            },
        }
    )
    request = messages_request(
        {
            "model": "fixture",
            "max_tokens": 10,
            "messages": [
                {"role": "assistant", "content": blocks},
                {"role": "user", "content": "more"},
            ],
            "tools": [{"type": "web_search_20250305", "name": "web_search"}],
        }
    )
    item = request.model_dump(by_alias=True, exclude_unset=True)["input"][0]
    assert item["status"] == status
    visible = visible_history(item)
    assert visible["role"] == "assistant"
    assert (URL in visible["content"]) == (status == "completed")
    assert "server" not in visible["content"]


def test_incomplete_search_never_becomes_a_success() -> None:
    call = {"type": "server_tool_use", "id": "s", "name": "web_search", "input": {"query": "q"}}
    assert not search.message_evidence([call], partial=True)
    with pytest.raises(ValueError, match="no result"):
        search.message_evidence([call], partial=False)
    with pytest.raises(ValueError, match="Unmatched"):
        search.message_evidence([{"type": "web_search_tool_result", "tool_use_id": "s"}], False)


@pytest.mark.parametrize("arguments", [None, "{", '{"query":"news"}'])
def test_failed_annotation_does_not_create_an_action(arguments: str | None) -> None:
    meta = {"name": "web_search", "call_id": "search", "status": "failed"}
    if arguments is not None:
        meta["arguments"] = arguments
    message = {"annotations": [{"type": "tool_use", "tool_use": meta}]}
    output: list[dict[str, Any]] = [{"type": "message", "content": []}]
    search.chat_evidence(message, "orchestrated", output, streaming=False)
    assert [item["type"] for item in output] == ["message"]


@pytest.mark.parametrize("status", ["in_progress", "failed"])
def test_chat_rejects_pending_or_ungrounded_search(status: str) -> None:
    items: list[dict[str, Any]] = [
        {"type": "web_search_call", "status": status, "action": {"type": "search"}}
    ]
    if status == "failed":
        items.append(
            {
                "type": "message",
                "content": [
                    {
                        "type": "output_text",
                        "text": "news",
                        "annotations": [
                            {
                                "type": "url_citation",
                                "url": URL,
                                "title": "source",
                                "startIndex": 0,
                                "endIndex": 4,
                            }
                        ],
                    }
                ],
            }
        )
    with pytest.raises(ValueError):
        search.chat_output(items)


@pytest.mark.parametrize(
    "action",
    [
        {"type": "search"},
        {"type": "search", "queries": ["a", "b"]},
        {"type": "search", "query": "a", "queries": ["a", "b"]},
        {"type": "open_page", "url": URL},
        {"type": "find_in_page", "url": URL, "pattern": "news"},
    ],
)
def test_messages_replays_projected_actions(action: dict[str, Any]) -> None:
    expected = {**action, "sources": [{"type": "url", "url": URL}]}
    blocks = search.message_blocks({"id": "s", "status": "completed", "action": expected})
    if "queries" in action:
        assert search.message_evidence(blocks, False)[0]["action"] == expected
    else:
        with pytest.raises(ValueError):
            search.message_evidence(blocks, False)
    request = messages_request(
        {
            "model": "fixture",
            "max_tokens": 10,
            "tools": [{"type": "web_search_20250305", "name": "web_search"}],
            "messages": [
                {"role": "assistant", "content": blocks},
                {"role": "user", "content": "More"},
            ],
        }
    )
    assert request.model_dump(by_alias=True, exclude_unset=True)["input"][0]["action"] == expected


def _marked_conversation(mark: dict[str, Any]) -> dict[str, Any]:
    """A Messages request with a breakpoint on its tools and on every kind of block."""
    found = {
        "type": "web_search_result",
        "title": "Reference",
        "url": URL,
        "encrypted_content": "x",
    }
    return {
        "model": "fixture",
        "max_tokens": 10,
        "tools": [
            {"type": "web_search_20250305", "name": "web_search", **mark},
            {"name": "lookup", "input_schema": {"type": "object"}, **mark},
        ],
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "Look ", **mark}]},
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "server_tool_use",
                        "id": "srvtoolu_1",
                        "name": "web_search",
                        "input": {"query": "news"},
                    },
                    {
                        "type": "web_search_tool_result",
                        "tool_use_id": "srvtoolu_1",
                        "content": [found],
                        **mark,
                    },
                    {"type": "text", "text": "One moment.", **mark},
                    {"type": "tool_use", "id": "toolu_1", "name": "lookup", "input": {}, **mark},
                ],
            },
            {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "toolu_1",
                        "content": [{"type": "text", "text": "found", **mark}],
                        **mark,
                    }
                ],
            },
        ],
    }


def _without_router_ids(request: dict[str, Any]) -> dict[str, Any]:
    """The request without the random IDs the router gives each answer it reads back."""
    items = [
        {key: value for key, value in item.items() if key not in {"assistantMessageId", "id"}}
        for item in request["input"]
    ]
    return {**request, "input": items}


def test_a_target_without_cache_marks_gets_the_request_as_if_none_had_been_placed() -> None:
    marked = request_dict(
        messages_request(_marked_conversation({"cache_control": {"type": "ephemeral"}}))
    )
    assert carried_breakpoints(marked) > 0
    drop_breakpoints(marked)
    assert carried_breakpoints(marked) == 0
    assert "cache_control" not in str(marked)
    plain = request_dict(messages_request(_marked_conversation({})))
    assert _without_router_ids(marked) == _without_router_ids(plain)


def test_a_null_cache_mark_marks_nothing() -> None:
    null = request_dict(messages_request(_marked_conversation({"cache_control": None})))
    assert carried_breakpoints(null) == 0
