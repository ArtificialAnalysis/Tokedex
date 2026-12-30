"""Responses item ids across a model switch: port of the TypeScript
``public-canonical.test.ts`` case of the same name."""

from __future__ import annotations

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import RESPONSES, encode_request
from tokedex.codecs.public import responses_request

ROUTER_CALL = "call_d06a420b280b4993883a0b13ec783f16"
ROUTER_MESSAGE = "msg_35aaf2e30a1b4601a9cee810e2bc85c0"
OPENAI_CALL = "fc_0412c0d6e3b41f3a00693a1f2c66c88190a0a7b1d1a9f0b2c1"


def test_sends_openai_the_ids_it_issued_and_none_the_router_minted_for_another_provider() -> None:
    request = responses_request(
        {
            "model": "fixture-model",
            "input": [
                {"type": "message", "role": "user", "content": "Weather in Canberra?"},
                {
                    "type": "function_call",
                    "id": ROUTER_CALL,
                    "call_id": "toolu_fixture",
                    "name": "get_weather",
                    "arguments": "{}",
                },
                {"type": "function_call_output", "call_id": "toolu_fixture", "output": "22C"},
                {
                    "type": "message",
                    "id": ROUTER_MESSAGE,
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "Sunny.", "annotations": []}],
                },
                {
                    "type": "function_call",
                    "id": OPENAI_CALL,
                    "call_id": "call_fixture",
                    "name": "get_weather",
                    "arguments": "{}",
                },
                {"type": "function_call_output", "call_id": "call_fixture", "output": "23C"},
            ],
        }
    )
    body = encode_request(
        request,
        {
            "providerId": "openai",
            "upstreamModelId": "fixture-model",
            "operation": {"providerDialectId": RESPONSES},
            "limits": {"maxOutputTokens": 4096},
        },
        load_provider_facts(),
    )
    assert [item.get("id") for item in body["input"]] == [None, None, None, None, OPENAI_CALL, None]


def test_a_reasoning_id_is_the_routers_unless_encrypted_content_came_with_it() -> None:
    minted = "rs_tokedex_35aaf2e30a1b4601a9cee810e2bc85c0"
    reasoning = {"type": "reasoning", "summary": [{"type": "summary_text", "text": "Thought."}]}
    request = responses_request(
        {
            "model": "fixture-model",
            "input": [
                {"type": "message", "role": "user", "content": "Go on."},
                {**reasoning, "id": minted},
                {**reasoning, "id": minted, "encrypted_content": "sealed"},
                {**reasoning, "id": OPENAI_CALL},
            ],
        }
    )
    assert [item.get("idSource") for item in request["input"][1:]] == ["router", None, None]


def test_keeps_a_namespaced_tool_round_trip_admissible_when_its_ids_are_the_routers() -> None:
    from tokedex.engine.tool_admission import admit_namespaced_responses_tools

    request = responses_request(
        {
            "model": "fixture-model",
            "input": [
                {"type": "message", "role": "user", "content": "Wait a moment."},
                {
                    "type": "function_call",
                    "id": ROUTER_CALL,
                    "call_id": "call_namespaced",
                    "name": "wait",
                    "namespace": "functions",
                    "arguments": "{}",
                },
                {
                    "type": "function_call_output",
                    "id": "item_35aaf2e30a1b4601a9cee810e2bc85c0",
                    "call_id": "call_namespaced",
                    "output": "done",
                },
            ],
        }
    )
    admit_namespaced_responses_tools(request, same_native=True)
