"""Cohere v2 Chat codec: the TypeScript codec's rules, on invented bodies."""

from __future__ import annotations

from typing import Any, cast

import pytest

from tokedex.codecs import cohere
from tokedex.core.ir import CanonicalResponseRequest, FidelityError
from tokedex.providers.request_analysis import RequestAnalysis

MODEL = "fixture-reasoner-1"
WEATHER_TOOL: dict[str, Any] = {
    "type": "function",
    "name": "get_weather",
    "description": "Weather for a city",
    "parameters": {
        "type": "object",
        "properties": {"city": {"type": "string"}},
        "required": ["city"],
    },
}
TOOL_TURN: list[dict[str, Any]] = [
    {"type": "message", "role": "user", "content": "Weather in Paris?"},
    {
        "type": "reasoning",
        "assistantMessageId": "a1",
        "content": [{"type": "reasoning_text", "text": "The user wants weather."}],
        "summary": [],
    },
    {
        "type": "reasoning",
        "assistantMessageId": "a1",
        "content": [],
        "summary": [{"type": "summary_text", "text": "I will call get_weather for Paris."}],
    },
    {
        "type": "function_call",
        "assistantMessageId": "a1",
        "callId": "call_fixture_1",
        "callIdSource": "provider",
        "name": "get_weather",
        "arguments": '{"city":"Paris"}',
    },
    {"type": "function_call_output", "callId": "call_fixture_1", "output": "Sunny, 21 C"},
]


def refused(request: dict[str, Any]) -> list[str]:
    return [
        issue["path"]
        for issue in cohere.analyze({"model": MODEL, **request})
        if issue["fidelity"] == "unsupported"
    ]


def encode(request: dict[str, Any]) -> dict[str, Any]:
    assert refused(request) == []
    return cohere.encode({"model": MODEL, **request}, stream=False)


def test_reasoning_budget_is_thinking_and_a_named_effort_is_refused() -> None:
    assert encode({"input": "Hi", "reasoning": {"budgetTokens": 2048}})["thinking"] == {
        "type": "enabled",
        "token_budget": 2048,
    }
    assert encode({"input": "Hi", "reasoning": {"effort": "none"}})["thinking"] == {
        "type": "disabled"
    }
    issues = cohere.analyze({"model": MODEL, "input": "Hi", "reasoning": {"effort": "high"}})
    assert [(issue["path"], issue.get("code")) for issue in issues] == [
        ("$.reasoning.effort", cohere.EFFORT_CODE)
    ]
    assert "refused under every fidelity policy" in issues[0]["reason"]
    assert refused({"input": "Hi", "reasoning": {"budgetTokens": 0}}) == [
        "$.reasoning.budgetTokens"
    ]
    assert refused({"input": "Hi", "reasoning": {"mode": "adaptive"}}) == ["$.reasoning.mode"]


def test_a_thinking_budget_above_the_output_limit_is_refused_and_one_at_it_is_sent() -> None:
    over = {"input": "Hi", "maxOutputTokens": 64, "reasoning": {"budgetTokens": 65}}
    issues = [i for i in cohere.analyze({"model": MODEL, **over}) if i["fidelity"] == "unsupported"]
    assert [(i["path"], i.get("relatedPaths")) for i in issues] == [
        ("$.reasoning.budgetTokens", ["$.maxOutputTokens"])
    ]
    assert "above max_tokens" in issues[0]["reason"]
    at = {"input": "Hi", "maxOutputTokens": 64, "reasoning": {"budgetTokens": 64}}
    assert encode(at)["thinking"] == {"type": "enabled", "token_budget": 64}
    # Without an output limit there is nothing to compare the budget to.
    assert refused({"input": "Hi", "reasoning": {"budgetTokens": 4096}}) == []
    # A limit that is not a positive integer is not one to compare against.
    zero = {"model": MODEL, "input": "Hi", "maxOutputTokens": 0, "reasoning": {"budgetTokens": 1}}
    assert all(
        i["feature"] != "thinking budget above the output limit" for i in cohere.analyze(zero)
    )


def test_refuses_controls_and_option_bags_cohere_has_no_carrier_for() -> None:
    assert refused({"input": "Hi", "logprobs": {"enabled": True}}) == ["$.logprobs"]
    assert refused({"input": "Hi", "logprobs": {"enabled": False}}) == []
    assert refused({"input": "Hi", "user": "end-user-1"}) == ["$.user"]
    assert refused({"input": "Hi", "stop": ["a", "b", "c", "d", "e", "f"]}) == ["$.stop"]
    assert refused({"input": "Hi", "topK": 501}) == ["$.topK"]
    raw = {
        "tools": [{"type": "function", "function": {"name": "injected"}}],
        "tool_choice": "REQUIRED",
    }
    assert refused({"input": "Hi", "providerOptions": {"other": {"openai": raw}}}) == [
        "$.providerOptions.other.openai"
    ]
    assert refused({"input": "Hi", "providerOptions": {"other": {"cohere": raw}}}) == [
        "$.providerOptions.other.cohere.tools",
        "$.providerOptions.other.cohere.tool_choice",
    ]
    assert refused({"input": "Hi", "providerOptions": {"openai": {"prediction": {}}}}) == [
        "$.providerOptions.openai"
    ]
    assert refused(
        {"input": "Hi", "providerOptions": {"other": {"cohere": {"priority": 1000}}}}
    ) == ["$.providerOptions.other.cohere.priority"]
    assert refused(
        {
            "input": "Hi",
            "tools": [WEATHER_TOOL],
            "providerOptions": {"other": {"cohere": {"safety_mode": "OFF"}}},
        }
    ) == ["$.providerOptions.other.cohere.safety_mode"]
    for key in ("toString", "__proto__", "__class__"):
        assert refused({"input": "Hi", "providerOptions": {"other": {"cohere": {key: 1}}}}) == [
            f"$.providerOptions.other.cohere.{key}"
        ]
    body = encode(
        {
            "input": "Hi",
            "providerOptions": {"other": {"cohere": {"safety_mode": "STRICT", "priority": 999}}},
        }
    )
    assert body["safety_mode"] == "STRICT" and body["priority"] == 999


def test_refuses_text_and_stream_options_cohere_cannot_carry() -> None:
    assert refused({"input": "Hi", "text": {"verbosity": "low"}}) == ["$.text.verbosity"]
    assert refused(
        {"input": "Hi", "stream": True, "streamOptions": {"includeObfuscation": True}}
    ) == ["$.streamOptions.includeObfuscation"]


def assistant_text(**part: Any) -> dict[str, Any]:
    return {
        "input": [
            {"type": "message", "role": "user", "content": "Hi"},
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "Hello.", **part}],
            },
            {"type": "message", "role": "user", "content": "Again"},
        ]
    }


def test_refuses_replayed_url_citations_and_logprobs() -> None:
    url = {
        "type": "url_citation",
        "url": "https://example.test",
        "title": "t",
        "startIndex": 0,
        "endIndex": 5,
    }
    assert refused(assistant_text(annotations=[url])) == ["$.input[1].content[0]"]
    assert refused(assistant_text(annotations=[], logprobs=[])) == ["$.input[1].content[0]"]


@pytest.mark.parametrize(
    ("item", "feature"),
    [(3, "function call metadata/replay state"), (4, "tool result metadata")],
)
def test_refuses_the_caller_of_a_replayed_call_or_result(item: int, feature: str) -> None:
    turn = [dict(entry) for entry in TOOL_TURN]
    turn[item]["caller"] = {"type": "program", "callerId": "caller_1"}
    issues = cohere.analyze({"model": MODEL, "input": turn, "tools": [WEATHER_TOOL]})
    assert [(issue["path"], issue["feature"]) for issue in issues] == [
        (f"$.input[{item}]", feature)
    ]
    # The model's own call asks nothing of Cohere.
    turn[item]["caller"] = {"type": "direct"}
    request = {"model": MODEL, "input": turn, "tools": [WEATHER_TOOL]}
    assert cohere.analyze(request) == []
    assert encode(request) == encode({**request, "input": TOOL_TURN})


def test_refuses_original_image_detail() -> None:
    image = {
        "type": "input_image",
        "source": {"type": "base64", "data": "YWJj", "mediaType": "image/png"},
        "detail": "original",
    }
    request = {"input": [{"type": "message", "role": "user", "content": [image]}]}
    assert "$.input[0].content[0].detail" in refused(request)


def test_drops_replayed_anthropic_citations_with_a_report() -> None:
    citation = {
        "type": "provider_citation",
        "dialect": "anthropic.messages",
        "data": {"type": "char_location"},
    }
    request = assistant_text(annotations=[citation])
    issues = cohere.analyze({"model": MODEL, **request})
    assert [(issue["path"], issue["fidelity"], issue["code"]) for issue in issues] == [
        ("$.input[1].content[0].annotations", "lossless_transform", cohere.REPLAYED_CITATIONS_CODE)
    ]
    assert encode(request)["messages"][1] == {
        "role": "assistant",
        "content": [{"type": "text", "text": "Hello."}],
    }


def test_replays_thinking_and_tool_plan_apart_on_one_turn() -> None:
    body = encode({"input": TOOL_TURN, "tools": [WEATHER_TOOL]})
    assert body["messages"] == [
        {"role": "user", "content": "Weather in Paris?"},
        {
            "role": "assistant",
            "content": [{"type": "thinking", "thinking": "The user wants weather."}],
            "tool_plan": "I will call get_weather for Paris.",
            "tool_calls": [
                {
                    "id": "call_fixture_1",
                    "type": "function",
                    "function": {"name": "get_weather", "arguments": '{"city":"Paris"}'},
                }
            ],
        },
        {
            "role": "tool",
            "tool_call_id": "call_fixture_1",
            "content": [{"type": "text", "text": "Sunny, 21 C"}],
        },
    ]


def test_replays_a_callers_own_summary_as_tool_plan() -> None:
    body = encode(
        {
            "input": [
                {"type": "message", "role": "user", "content": "Hi"},
                {
                    "type": "reasoning",
                    "assistantMessageId": "a1",
                    "content": [{"type": "reasoning_text", "text": "thought"}],
                    "summary": [
                        {"type": "summary_text", "text": "first"},
                        {"type": "summary_text", "text": "second"},
                    ],
                },
                {
                    "type": "message",
                    "role": "assistant",
                    "assistantMessageId": "a1",
                    "content": [{"type": "output_text", "text": "Hello."}],
                },
                {"type": "message", "role": "user", "content": "Again"},
            ]
        }
    )
    assert body["messages"][1] == {
        "role": "assistant",
        "content": [
            {"type": "thinking", "thinking": "thought"},
            {"type": "text", "text": "Hello."},
        ],
        "tool_plan": "first\n\nsecond",
    }


def test_refuses_reasoning_carrying_another_providers_encrypted_state() -> None:
    with pytest.raises(FidelityError):
        cohere.encode(
            {
                "model": MODEL,
                "input": [
                    {
                        "type": "reasoning",
                        "content": [],
                        "summary": [],
                        "encryptedContent": "opaque",
                    }
                ],
            },
            stream=False,
        )


def shape(output: list[Any]) -> list[tuple[Any, ...]]:
    result: list[tuple[Any, ...]] = []
    for item in output:
        value: dict[str, Any] = (
            cast(dict[str, Any], item)
            if isinstance(item, dict)
            else item.model_dump(by_alias=True, exclude_unset=True)
        )

        def parts(key: str, value: dict[str, Any] = value) -> str:
            return "".join(str(part["text"]) for part in value[key])

        if value["type"] == "reasoning":
            result.append(
                (
                    "reasoning",
                    parts("content"),
                    parts("summary"),
                )
            )
        elif value["type"] == "function_call":
            result.append(("call", value["callId"], value["name"], value["arguments"]))
        else:
            result.append(("message", parts("content")))
    return result


def test_refuses_a_malformed_response() -> None:
    malformed: list[dict[str, Any]] = [
        {"id": "r", "finish_reason": "COMPLETE", "message": {"content": [{"type": "image"}]}},
        {"id": "r", "message": {"content": []}},
        {
            "id": "r",
            "finish_reason": "TOOL_CALL",
            "message": {
                "tool_calls": [
                    {"id": "c", "function": {"name": "f"}},
                    {"id": "c", "function": {"name": "f"}},
                ]
            },
        },
    ]
    for raw in malformed:
        with pytest.raises(ValueError):
            cohere.decode_response(raw, "cohere", MODEL)


def start() -> dict[str, Any]:
    return {
        "type": "message-start",
        "id": "fixture-response-1",
        "delta": {"message": {"role": "assistant"}},
    }


def streamed(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    decoder = cohere.CohereStream("cohere", MODEL)
    out = [event for packet in events for event in decoder.feed(packet)] + decoder.finish()
    return [event.event.model_dump(by_alias=True, exclude_unset=True) for event in out]


def test_store_false_is_sent_as_nothing_and_a_request_to_store_is_refused() -> None:
    assert cohere.analyze({"model": "fixture", "input": "Hi", "store": False}) == []
    assert [
        issue["path"]
        for issue in cohere.analyze({"model": "fixture", "input": "Hi", "store": True})
    ] == ["$.store"]


@pytest.mark.parametrize(
    ("name", "path", "asked"),
    [
        (
            "public_beta_omitted",
            "$.providerOptions.anthropic.betas",
            {"providerOptions": {"anthropic": {"betas": ["fixture-beta"]}}},
        ),
        (
            "cache_control_omitted",
            "$.promptCacheBreakpoint",
            {
                "input": [
                    {
                        "type": "message",
                        "role": "user",
                        "content": [
                            {
                                "type": "input_text",
                                "text": "Hi",
                                "promptCacheBreakpoint": {"type": "prompt_cache_breakpoint"},
                            }
                        ],
                    }
                ]
            },
        ),
        ("request_metadata_omitted", "$.metadata", {"metadata": {"user_id": "fixture-user"}}),
        (
            "context_management_noop",
            "$.contextManagement",
            {"contextManagement": [{"type": "clear_thinking_20251015"}]},
        ),
    ],
)
def test_what_a_messages_caller_sends_for_anthropic_alone_is_dropped_at_best_effort(
    name: str, path: str, asked: dict[str, Any]
) -> None:
    # TypeScript: "drops what a Messages caller sends for Anthropic alone at best effort with
    # Cohere's report codes, and refuses it under strict" in
    # packages/codecs/src/cohere/canonical.test.ts.
    plain = [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Hi"}]}]
    request = {"input": plain, **asked}
    assert refused(request) == []
    assert encode(request) == encode({"input": plain})
    code = f"provider.degradation.cohere.{name}"
    strict_report = cohere.analyze_report({"model": MODEL, **request}, "strict")
    assert [(issue.code, issue.path) for issue in strict_report["issues"]] == [(code, path)]
    best_report = cohere.analyze_report({"model": MODEL, **request}, "best_effort")
    assert best_report["issues"] == []
    assert [(loss.code, loss.path) for loss in best_report["degradations"]] == [(code, path)]


def test_another_anthropic_option_is_still_refused() -> None:
    options = {"anthropic": {"betas": ["fixture-beta"], "speed": "fast"}}
    assert refused({"input": "Hi", "providerOptions": options}) == ["$.providerOptions.anthropic"]


def test_a_prompt_cache_hint_is_dropped_at_best_effort_and_refused_under_strict() -> None:
    # TypeScript: "drops a prompt-cache hint at best effort with Cohere's report code, and
    # refuses it under strict" in packages/codecs/src/cohere/canonical.test.ts.
    code = "provider.degradation.cohere.prompt_cache_hint_omitted"
    hinted = {"input": "Hi", "promptCache": {"key": "fixture-session"}}
    # The codec never sends the hint; its report and request analysis each report the
    # drop through the profile.
    assert refused(hinted) == []
    assert encode(hinted) == encode({"input": "Hi"})
    strict_report = cohere.analyze_report({"model": MODEL, **hinted}, "strict")
    assert [(issue.code, issue.path) for issue in strict_report["issues"]] == [
        (code, "$.promptCache")
    ]
    best_report = cohere.analyze_report({"model": MODEL, **hinted}, "best_effort")
    assert best_report["issues"] == []
    assert [(loss.code, loss.path) for loss in best_report["degradations"]] == [
        (code, "$.promptCache")
    ]
    analysis = RequestAnalysis(name="cohere", dialect=cohere.COHERE)
    request = CanonicalResponseRequest.model_validate({"model": MODEL, **hinted})
    strict = analysis.analyze_request(request, "strict")
    assert strict["decision"] is None
    assert [(issue["code"], issue["path"]) for issue in strict["issues"]] == [
        (code, "$.promptCache")
    ]
    best = analysis.analyze_request(request, "best_effort")
    assert best["issues"] == []
    decision = best["decision"]
    assert decision["fidelity"] == "lossy_transform"
    assert [(loss["code"], loss["path"], loss["action"]) for loss in decision["degradations"]] == [
        (code, "$.promptCache", "omit")
    ]
    # A hint whose every member is null asks for nothing.
    empty = CanonicalResponseRequest.model_validate(
        {"model": MODEL, "input": "Hi", "promptCache": {"key": None}}
    )
    assert analysis.analyze_request(empty, "strict")["issues"] == []
    assert (
        cohere.analyze_report(
            {"model": MODEL, "input": "Hi", "promptCache": {"key": None}}, "strict"
        )["issues"]
        == []
    )
