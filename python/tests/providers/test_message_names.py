"""A Chat caller's message names on targets with no field for them.

The TypeScript reference is ``codecs/src/shared/message-name.test.ts``: best effort sends each
message without its name and reports that, and strict refuses the target.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import bedrock_converse, cohere
from tokedex.codecs.canonical import CHAT, GOOGLE, MESSAGES, RESPONSES, encode_request
from tokedex.core.ir import CanonicalResponseRequest, FidelityPolicy
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]

LOOKUP: Json = {
    "type": "function",
    "name": "lookup",
    "parameters": {"type": "object", "properties": {"key": {"type": "string"}}},
}
REQUEST: Json = {
    "model": "target",
    "maxOutputTokens": 64,
    "input": [
        {"type": "message", "role": "system", "name": "fixture-lead", "content": "Be brief."},
        {"type": "message", "role": "user", "name": "fixture-ana", "content": "Hi"},
        {
            "type": "message",
            "role": "assistant",
            "assistantMessageId": "a1",
            "name": "fixture-helper",
            "content": [{"type": "output_text", "text": "Hello", "annotations": []}],
        },
        {"type": "message", "role": "user", "name": "fixture-bo", "content": "Bye"},
    ],
}
EVERY_NAME = [f"$.input[{index}].name" for index in range(4)]


@dataclass(frozen=True)
class Target:
    family: str
    paths: list[str]
    analyze: Callable[[Json, FidelityPolicy], Json]
    encode: Callable[[Json], Json]


def _shared(
    family: str,
    dialect: str,
    provider: str,
    paths: list[str] = EVERY_NAME,
    host: Json | None = None,
) -> Target:
    facts = load_provider_facts()

    def analyze(request: Json, policy: FidelityPolicy) -> Json:
        return RequestAnalysis(
            name=provider, dialect=dialect, chat_host=host, input_modalities=["image"]
        ).analyze_request(CanonicalResponseRequest.model_validate(request), policy)

    def encode(request: Json) -> Json:
        deployment = {
            "providerId": provider,
            "upstreamModelId": "target",
            "operation": {"providerDialectId": dialect},
        }
        return encode_request(request, deployment, facts, fidelity="best_effort", chat_host=host)

    return Target(family, paths, analyze, encode)


CLOSED_HOST: Json = {
    "providerId": "fixture-host",
    "displayName": "Closed Host",
    "requestFields": ["model", "messages", "max_completion_tokens", "tools", "stream"],
}
LEADING_HOST: Json = {"providerId": "fixture-host", "systemMessages": "leading-only"}
NAMELESS = {
    "messages": _shared("anthropic", MESSAGES, "anthropic"),
    "gemini": _shared("google", GOOGLE, "google"),
    "responses": _shared("openai", RESPONSES, "openai"),
    "converse": Target("bedrock", EVERY_NAME, bedrock_converse.analysis, bedrock_converse.encode),
    "cohere": Target("cohere", EVERY_NAME, cohere.analysis, partial(cohere.encode, stream=False)),
    "closed-chat": _shared("openai", CHAT, "fixture-host", host=CLOSED_HOST),
}
TARGETS = {
    **NAMELESS,
    "leading-only-chat": _shared("openai", CHAT, "fixture-host", EVERY_NAME[:1], LEADING_HOST),
}


def _degradations(report: Json) -> list[tuple[str, str]]:
    assert report["decision"] is not None, report["issues"]
    losses: list[Json] = report["decision"].get("degradations") or []
    return [(loss["code"], loss["path"]) for loss in losses]


@pytest.mark.parametrize("target", TARGETS.values(), ids=TARGETS)
def test_best_effort_sends_each_message_without_its_name_and_says_so(target: Target) -> None:
    assert _degradations(target.analyze(REQUEST, "best_effort")) == [
        (f"provider.degradation.{target.family}.message_name_omitted", "$.input")
    ]
    sent = json.dumps(target.encode(REQUEST))
    for index, item in enumerate(REQUEST["input"]):
        assert (item["name"] in sent) == (f"$.input[{index}].name" not in target.paths), sent


@pytest.mark.parametrize("target", TARGETS.values(), ids=TARGETS)
def test_strict_refuses_a_named_message_and_serves_an_unnamed_one(target: Target) -> None:
    refused = target.analyze(REQUEST, "strict")
    assert refused["decision"] is None
    (issue,) = [issue for issue in refused["issues"] if issue["feature"] == "message name"]
    assert issue["relatedPaths"] == target.paths
    unnamed = [
        {key: value for key, value in item.items() if key != "name"} for item in REQUEST["input"]
    ]
    assert target.analyze({**REQUEST, "input": unnamed}, "strict")["decision"] is not None


REFUSAL: Json = {
    "type": "message",
    "role": "assistant",
    "assistantMessageId": "a2",
    "content": [{"type": "refusal", "refusal": "No."}],
}
ORIGINAL: Json = {
    "type": "message",
    "role": "user",
    "content": [
        {
            "type": "input_image",
            "source": {"type": "url", "url": "https://example.test/a.png"},
            "detail": "original",
        }
    ],
}
STRICT_TOOL: Json = {"tools": [{**LOOKUP, "strict": True}]}
BETAS: Json = {"providerOptions": {"anthropic": {"betas": ["fixture-2025-01-01"]}}}
EDITS: Json = {"contextManagement": [{"type": "compaction", "compactThreshold": 1000}]}


@pytest.mark.parametrize(
    ("name", "fields", "items", "features"),
    [
        ("messages", {}, [REFUSAL], ["refusal", "message name"]),
        ("messages", {}, [ORIGINAL], ["original image detail", "message name"]),
        ("gemini", STRICT_TOOL, [REFUSAL], ["refusal", "message name", "strict tool schema"]),
        (
            "gemini",
            STRICT_TOOL,
            [ORIGINAL],
            ["message name", "strict tool schema", "original image detail"],
        ),
        (
            "converse",
            {**BETAS, **EDITS},
            [],
            ["Anthropic beta header", "message name", "contextManagement"],
        ),
        (
            "cohere",
            {**BETAS, **EDITS},
            [],
            ["Anthropic beta header", "message name", "contextManagement"],
        ),
        ("responses", BETAS, [], ["Anthropic beta header", "message name"]),
        ("closed-chat", BETAS, [], ["Anthropic beta header", "message name"]),
    ],
)
def test_a_strict_refusal_lists_the_message_name_in_its_place(
    name: str, fields: Json, items: list[Json], features: list[str]
) -> None:
    request = {**REQUEST, **fields, "input": [*REQUEST["input"], *items]}
    issues = TARGETS[name].analyze(request, "strict")["issues"]
    assert [i["feature"] for i in issues if i["fidelity"] == "unsupported"] == features


@pytest.mark.parametrize("target", NAMELESS.values(), ids=NAMELESS)
def test_an_empty_message_that_only_names_a_turn_of_tool_calls_is_not_sent(target: Target) -> None:
    def turn(*named: Json) -> Json:
        return {
            "model": "target",
            "maxOutputTokens": 64,
            "input": [
                {"type": "message", "role": "user", "content": "Look it up."},
                *named,
                {
                    "type": "function_call",
                    "assistantMessageId": "a1",
                    "callId": "call_1",
                    "callIdSource": "provider",
                    "name": "lookup",
                    "arguments": '{"key":"a"}',
                },
                {"type": "function_call_output", "callId": "call_1", "output": "found"},
            ],
            "tools": [LOOKUP],
        }

    named = turn(
        {
            "type": "message",
            "role": "assistant",
            "assistantMessageId": "a1",
            "name": "fixture-helper",
            "content": [],
        }
    )
    assert sorted(_degradations(target.analyze(named, "best_effort"))) == sorted(
        [
            *_degradations(target.analyze(turn(), "best_effort")),
            (f"provider.degradation.{target.family}.message_name_omitted", "$.input"),
        ]
    )
    assert target.encode(named) == target.encode(turn())


def _answered(**name: str) -> Json:
    """A tool call and its result, which a Chat client may name."""
    return {
        "model": "target",
        "maxOutputTokens": 64,
        "input": [
            {"type": "message", "role": "user", "content": "Look it up."},
            {
                "type": "function_call",
                "assistantMessageId": "a1",
                "callId": "call_1",
                "callIdSource": "provider",
                "name": "lookup",
                "arguments": '{"key":"a"}',
            },
            {"type": "function_call_output", "callId": "call_1", "output": "found", **name},
        ],
        "tools": [LOOKUP],
    }


@pytest.mark.parametrize("target", TARGETS.values(), ids=TARGETS)
@pytest.mark.parametrize("policy", ["best_effort", "strict"])
def test_a_tool_result_named_after_its_call_is_noted_and_loses_nothing(
    target: Target, policy: FidelityPolicy
) -> None:
    def notes(request: Json) -> list[tuple[str, str, list[str]]]:
        return [
            (issue["code"], issue["fidelity"], issue["relatedPaths"])
            for issue in target.analyze(request, policy)["issues"]
            if issue["feature"] in ("tool result name", "message name")
        ]

    assert notes(_answered(name="lookup")) == [
        (f"provider.{target.family}.tool_result_name_implied", "native", ["$.input[2].name"])
    ]
    assert notes(_answered()) == []
    assert target.encode(_answered(name="lookup")) == target.encode(_answered())


@pytest.mark.parametrize("target", TARGETS.values(), ids=TARGETS)
def test_any_other_name_on_a_tool_result_is_reported_or_refused(target: Target) -> None:
    request = _answered(name="catalogue")
    lost = (f"provider.degradation.{target.family}.message_name_omitted", "$.input")
    assert lost in _degradations(target.analyze(request, "best_effort"))
    assert target.encode(request) == target.encode(_answered())
    refused = target.analyze(request, "strict")
    assert refused["decision"] is None
    (issue,) = [issue for issue in refused["issues"] if issue["feature"] == "message name"]
    assert issue["relatedPaths"] == ["$.input[2].name"]


def test_a_chat_host_with_an_open_schema_is_sent_every_name_and_nothing_is_reported() -> None:
    target = _shared("openai", CHAT, "fixture-host", [])
    assert target.analyze(REQUEST, "strict")["issues"] == []
    assert [message["name"] for message in target.encode(REQUEST)["messages"]] == [
        item["name"] for item in REQUEST["input"]
    ]


def test_names_in_instructions_are_reported_where_the_caller_wrote_them() -> None:
    request = {"model": "target", "instructions": REQUEST["input"][:1], "input": "Hi"}
    report = TARGETS["gemini"].analyze(request, "strict")
    assert [issue["relatedPaths"] for issue in report["issues"]] == [["$.instructions[0].name"]]
