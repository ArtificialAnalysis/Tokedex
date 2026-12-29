"""System messages on a Chat Completions host whose chat template takes them only at the start.

The TypeScript reference is ``codecs/src/openai-chat/provider-canonical.hosts.test.ts``
("Chat system message placement"). The leading instructions go as one ``system`` message; a later
one goes as text in the adjacent user turn, after any tool results, and is reported.
"""

from __future__ import annotations

from typing import Any

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import CHAT, encode_request
from tokedex.core.ir import CanonicalResponseRequest
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]

DEPLOYMENT: Json = {
    "providerId": "fixture-host",
    "upstreamModelId": "host-model",
    "operation": {"providerDialectId": CHAT},
}
LEADING: Json = {"providerId": "fixture-host", "systemMessages": "leading-only"}
CALL: Json = {
    "type": "function_call",
    "assistantMessageId": "a1",
    "callId": "call_1",
    "callIdSource": "provider",
    "name": "lookup",
    "arguments": "{}",
}
TOOL_CALL: Json = {
    "id": "call_1",
    "type": "function",
    "function": {"name": "lookup", "arguments": "{}"},
}
IMAGE: Json = {"type": "input_image", "source": {"type": "url", "url": "https://host.test/a.png"}}
CODE = "provider.degradation.openai.non_leading_instruction_hoisted"


def _user(content: str | list[Json]) -> Json:
    return {"type": "message", "role": "user", "content": content}


def _system(content: str) -> Json:
    return {"type": "message", "role": "system", "content": content}


def _developer(content: str) -> Json:
    return {"type": "message", "role": "developer", "content": content}


def _assistant(text: str, group: str = "a1") -> Json:
    return {
        "type": "message",
        "role": "assistant",
        "assistantMessageId": group,
        "content": [{"type": "output_text", "text": text, "annotations": []}],
    }


def _output(output: str | list[Json]) -> Json:
    return {"type": "function_call_output", "callId": "call_1", "output": output}


def _messages(request: Json, host: Json | None = LEADING) -> list[Json]:
    return encode_request(
        {"model": "host-model", **request}, DEPLOYMENT, load_provider_facts(), chat_host=host
    )["messages"]


def test_joins_the_leading_instructions_into_one_system_message() -> None:
    request: Json = {
        "instructions": "Be brief.",
        "input": [_developer("Use the tools."), _developer("Sandbox: read-only."), _user("Hi")],
    }
    assert _messages(request) == [
        {"role": "system", "content": "Be brief.\n\nUse the tools.\n\nSandbox: read-only."},
        {"role": "user", "content": "Hi"},
    ]
    assert [message["role"] for message in _messages(request, None)] == [
        "developer",
        "developer",
        "developer",
        "user",
    ]


def test_joins_two_or_more_leading_instructions_on_a_merge_leading_host() -> None:
    merge: Json = {"providerId": "fixture-host", "systemMessages": "merge-leading"}
    request: Json = {
        "instructions": "Be brief.",
        "input": [
            _developer("Use the tools."),
            _user("Hi"),
            _assistant("Hello"),
            _system("Today is Tuesday."),
            _user("What day is it?"),
        ],
    }
    assert _messages(request, merge) == [
        {"role": "system", "content": "Be brief.\n\nUse the tools."},
        {"role": "user", "content": "Hi"},
        {"role": "assistant", "content": "Hello"},
        {"role": "system", "content": "Today is Tuesday."},
        {"role": "user", "content": "What day is it?"},
    ]
    assert _messages({"instructions": "Be brief.", "input": [_user("Hi")]}, merge) == [
        {"role": "developer", "content": "Be brief."},
        {"role": "user", "content": "Hi"},
    ]


def test_sends_joined_text_only_instructions_as_one_string() -> None:
    parts: Json = {
        "type": "message",
        "role": "system",
        "content": [
            {"type": "input_text", "text": "Be brief."},
            {"type": "input_text", "text": "Use the tools."},
        ],
    }
    assert _messages({"input": [parts, _developer("Sandbox: read-only."), _user("Hi")]}) == [
        {"role": "system", "content": "Be brief.\n\nUse the tools.\n\nSandbox: read-only."},
        {"role": "user", "content": "Hi"},
    ]


def test_restates_the_tool_call_format_at_the_end_of_the_leading_instruction() -> None:
    host: Json = {
        "providerId": "fixture-host",
        "systemMessages": "leading-only",
        "toolCallFormatInstruction": True,
    }
    sentence = (
        "To call a function, respond with only the function call(s) in the format "
        "[func_name1(...), …] and no other text. After you get the results, call more "
        "functions or answer the user."
    )
    tools: list[Json] = [{"type": "function", "name": "Write", "parameters": {"type": "object"}}]
    request: Json = {"instructions": "Be brief.", "input": [_user("Hi")]}
    hi: Json = {"role": "user", "content": "Hi"}
    unchanged: list[Json] = [{"role": "system", "content": "Be brief."}, hi]
    assert _messages({**request, "tools": tools}, host) == [
        {"role": "system", "content": f"Be brief.\n\n{sentence}"},
        hi,
    ]
    assert _messages({"input": [_user("Hi")], "tools": tools}, host) == [
        {"role": "system", "content": sentence},
        hi,
    ]
    assert _messages(request, host) == unchanged
    assert _messages({**request, "tools": tools, "toolChoice": "none"}, host) == unchanged
    assert _messages({**request, "tools": tools}) == unchanged


def test_sends_a_later_instruction_at_the_start_of_the_next_user_turn() -> None:
    request: Json = {
        "instructions": "You are a coding agent.",
        "input": [
            _user("Hi"),
            _assistant("Hello"),
            _system("Today is Tuesday."),
            _user("What day is it?"),
        ],
    }
    assert _messages(request) == [
        {"role": "system", "content": "You are a coding agent."},
        {"role": "user", "content": "Hi"},
        {"role": "assistant", "content": "Hello"},
        {"role": "user", "content": "Today is Tuesday.\n\nWhat day is it?"},
    ]


def test_joins_parts_when_any_content_has_parts() -> None:
    question = _user([{"type": "input_text", "text": "What is this?"}, IMAGE])
    messages = _messages(
        {"input": [_user("Hi"), _assistant("Hello"), _system("Look closely."), question]}
    )
    assert messages[-1] == {
        "role": "user",
        "content": [
            {"type": "text", "text": "Look closely."},
            {"type": "text", "text": "What is this?"},
            {"type": "image_url", "image_url": {"url": "https://host.test/a.png"}},
        ],
    }


def test_keeps_tool_results_first() -> None:
    assert _messages(
        {
            "input": [
                _user("Hi"),
                CALL,
                _system("Mind the sandbox."),
                _output("found"),
                _user("Next"),
            ]
        }
    ) == [
        {"role": "user", "content": "Hi"},
        {"role": "assistant", "content": None, "tool_calls": [TOOL_CALL]},
        {"role": "tool", "tool_call_id": "call_1", "content": "found"},
        {"role": "user", "content": "Mind the sandbox.\n\nNext"},
    ]
    attached = _messages(
        {
            "input": [
                _user("Hi"),
                CALL,
                _output([IMAGE]),
                _system("Mind the sandbox."),
                _user("Next"),
            ]
        }
    )
    assert attached[-1]["content"][-1] == {"type": "text", "text": "Mind the sandbox.\n\nNext"}


def test_ends_the_turn_before_an_assistant_turn_with_the_instruction() -> None:
    assert _messages(
        {"input": [_user("Hi"), _system("Answer in French."), _assistant("Bonjour")]}
    ) == [
        {"role": "user", "content": "Hi\n\nAnswer in French."},
        {"role": "assistant", "content": "Bonjour"},
    ]
    after_tools = _messages(
        {
            "input": [
                _user("Hi"),
                CALL,
                _output("found"),
                _system("Summarise."),
                _assistant("Done.", "a2"),
            ]
        }
    )
    assert after_tools[2:] == [
        {"role": "tool", "tool_call_id": "call_1", "content": "found"},
        {"role": "user", "content": "Summarise."},
        {"role": "assistant", "content": "Done."},
    ]


def test_sends_an_instruction_after_the_last_assistant_turn_in_the_leading_system_message() -> None:
    late = [_user("Hi"), _assistant("Hel"), _system("Finish the word.")]
    assert _messages({"instructions": "Be brief.", "input": late}) == [
        {"role": "system", "content": "Be brief.\n\nFinish the word."},
        {"role": "user", "content": "Hi"},
        {"role": "assistant", "content": "Hel"},
    ]
    assert _messages({"input": late})[0] == {"role": "system", "content": "Finish the word."}


def test_marked_instruction_text_reaches_a_chat_host_as_one_string() -> None:
    parts = [
        {"type": "input_text", "text": "Be "},
        {
            "type": "input_text",
            "text": "brief.",
            "promptCacheBreakpoint": {"type": "prompt_cache_breakpoint"},
        },
    ]
    marked = {"type": "message", "role": "system", "content": parts}
    assert _messages({"input": [marked, _user("Hi")]})[0] == {
        "role": "system",
        "content": "Be brief.",
    }


def test_drops_a_blank_later_instruction() -> None:
    blank = _messages({"input": [_user("Hi"), _assistant("Hello"), _system("  "), _user("Bye")]})
    assert blank[-1] == {"role": "user", "content": "Bye"}


def test_reports_a_later_instruction_as_a_degradation_that_best_effort_admits() -> None:
    request = CanonicalResponseRequest.model_validate(
        {
            "model": "host-model",
            "instructions": "Be brief.",
            "input": [_user("Hi"), _assistant("Hello"), _system("Today is Tuesday."), _user("Bye")],
        }
    )
    analysis = RequestAnalysis(name="fixture-host", dialect=CHAT, chat_host=LEADING)
    strict = analysis.analyze_request(request, "strict")
    assert strict["decision"] is None
    assert [(issue["code"], issue["path"]) for issue in strict["issues"]] == [(CODE, "$.input")]
    best = analysis.analyze_request(request, "best_effort")
    assert [
        (loss["code"], loss["path"], loss["action"]) for loss in best["decision"]["degradations"]
    ] == [(CODE, "$.input", "approximate")]
    assert (
        RequestAnalysis(name="fixture-host", dialect=CHAT).analyze_request(request, "strict")[
            "decision"
        ]["degradations"]
        == []
    )
