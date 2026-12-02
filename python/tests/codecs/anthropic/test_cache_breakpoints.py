"""codecs.anthropic.cache_breakpoints — the 4-slot insertion strategy.

Ports ``codecs/src/anthropic/cache-breakpoints.test.ts`` and drives the
``cache-control`` conformance vector: typed markers surface as ``cache_control``
on the wire without landing on the volatile turn or an assistant turn.
"""

from __future__ import annotations

import json
from typing import Any

from pydantic import BaseModel
from tests.codecs.native_helpers import encode_messages_request

from tokedex.codecs.anthropic.cache_breakpoints import apply_anthropic_cache_breakpoints
from tokedex.conformance.vectors import CacheControlVectors, load_typed
from tokedex.core.tools import tool
from tokedex.core.types import ChatRequest


class _DummyArgs(BaseModel):
    pass


def _req(**fields: Any) -> ChatRequest:
    return ChatRequest.model_validate(fields)


def _cache_flags(body: dict[str, Any]) -> list[bool]:
    """Per wire message: does any content block carry a cache_control hint?"""
    out: list[bool] = []
    for m in body["messages"]:
        content = m["content"]
        out.append(
            not isinstance(content, str)
            and any(b.get("cache_control") is not None for b in content)
        )
    return out


def _breakpoints(req: ChatRequest) -> Any:
    out = apply_anthropic_cache_breakpoints(req)
    result: list[dict[str, Any]] = []
    for index, message in enumerate(out.messages):
        if getattr(message, "prompt_cache_breakpoint", None) is not None:
            result.append({"kind": "system", "index": index})
        if isinstance(message.content, list) and any(
            getattr(part, "prompt_cache_breakpoint", None) is not None for part in message.content
        ):
            result.append({"kind": "messages", "index": index})
    result.extend(
        {"kind": "tools", "index": index}
        for index, tool in enumerate(out.tools or [])
        if tool.prompt_cache_breakpoint is not None
    )
    return result


def test_attaches_tools_breakpoint_on_last_tool() -> None:
    t = tool("get_weather", "get weather", parameters=_DummyArgs)
    bps = _breakpoints(_req(model="m", messages=[{"role": "user", "content": "hi"}], tools=[t, t]))
    tools_bp = next(b for b in bps if b["kind"] == "tools")
    assert tools_bp["index"] == 1


def test_breakpoints_surface_as_cache_control_on_wire() -> None:
    hinted = apply_anthropic_cache_breakpoints(
        _req(
            model="m",
            messages=[
                {"role": "system", "content": "long system prompt"},
                {"role": "user", "content": "hi"},
            ],
        )
    )
    body = encode_messages_request(hinted)
    assert isinstance(body["system"], list)
    assert body["system"][-1]["cache_control"] == {"type": "ephemeral"}


def test_caps_at_four_breakpoints() -> None:
    t1 = tool("a", "a", parameters=_DummyArgs)
    t2 = tool("b", "b", parameters=_DummyArgs)
    bps = _breakpoints(
        _req(
            model="m",
            messages=[
                {"role": "system", "content": "sys"},
                {"role": "user", "content": "u1"},
                {"role": "assistant", "content": "a1"},
                {"role": "user", "content": "u2"},
                {"role": "assistant", "content": "a2"},
                {"role": "user", "content": "u3"},
                {"role": "assistant", "content": "a3"},
                {"role": "user", "content": "u4"},
            ],
            tools=[t1, t2],
        )
    )
    assert len(bps) <= 4


def test_message_breakpoints_survive_tool_result_coalescing() -> None:
    # Two adjacent tool results coalesce into one wire message; the user2
    # breakpoint must follow that shift, not mis-land on the a2 turn.
    body = encode_messages_request(
        apply_anthropic_cache_breakpoints(
            _req(
                model="m",
                messages=[
                    {"role": "system", "content": "sys"},
                    {"role": "user", "content": "user1"},
                    {
                        "role": "assistant",
                        "content": "",
                        "toolCalls": [
                            {"id": "t1", "name": "f", "arguments": {}},
                            {"id": "t2", "name": "g", "arguments": {}},
                        ],
                    },
                    {"role": "tool", "toolCallId": "t1", "content": "r1"},
                    {"role": "tool", "toolCallId": "t2", "content": "r2"},
                    {"role": "user", "content": "user2"},
                    {"role": "assistant", "content": "a2"},
                    {"role": "user", "content": "user3"},
                ],
            )
        )
    )
    # Consecutive user content shares one native turn, including both results.
    assert _cache_flags(body) == [True, False, True, False, False]
    combined = body["messages"][2]["content"]
    assert [part["tool_use_id"] for part in combined if part["type"] == "tool_result"] == [
        "t1",
        "t2",
    ]
    assert combined[-1] == {
        "type": "text",
        "text": "user2",
        "cache_control": {"type": "ephemeral"},
    }


def test_cache_control_vector_markers_present_only_when_applied() -> None:
    vec = load_typed("anthropic", "cache-control", CacheControlVectors)
    req = ChatRequest.model_validate(vec.request)

    plain = json.dumps(encode_messages_request(req))
    for marker in vec.expected_wire_markers:
        assert marker not in plain

    hinted = json.dumps(encode_messages_request(apply_anthropic_cache_breakpoints(req)))
    for marker in vec.expected_wire_markers:
        assert marker in hinted
