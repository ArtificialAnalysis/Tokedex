"""A Group takes back the provider state a client held, and serves whatever a member serves."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import load_runtime, member_slice
from tokedex.core.ir import FidelityDecision, FidelityError
from tokedex.engine.custom import CustomModel, CustomProtocol
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]

GOOGLE_SIGNATURE = "U0lHLUZJWFRVUkU="
THINKING_SIGNATURE = "SIG-THINKING-FIXTURE"
ENCRYPTED = "OPAQUE-REASONING-FIXTURE"
CALL: Json = {
    "type": "function_call",
    "assistantMessageId": "a",
    "callId": "call-fixture",
    "callIdSource": "provider",
    "name": "lookup",
    "arguments": "{}",
}
SIGNED_CALL: Json = {
    **CALL,
    "providerState": [
        {"type": "google.thought_signature", "signature": GOOGLE_SIGNATURE, "encoding": "base64"}
    ],
}
THINKING: Json = {
    "type": "reasoning",
    "assistantMessageId": "a",
    "content": [{"type": "reasoning_text", "text": "thought"}],
    "summary": [],
    "providerState": [{"type": "anthropic.thinking", "signature": THINKING_SIGNATURE}],
}
ENCRYPTED_REASONING: Json = {
    "type": "reasoning",
    "id": "rs_fixture",
    "assistantMessageId": "a",
    "content": [],
    "summary": [],
    "encryptedContent": ENCRYPTED,
    "providerState": [
        {"type": "openai.reasoning", "itemId": "rs_fixture", "encryptedContent": ENCRYPTED}
    ],
}


def _responses_groups() -> list[tuple[Json, list[tuple[str, Json]]]]:
    """The Responses Groups with tools, and each member's continuation domain and deployment."""
    compiled = load_runtime()["compiled"]
    deployments = {row["deploymentId"]: row for row in compiled["deployments"] if row["enabled"]}
    return [
        (
            group,
            [
                (member_slice(group, deployments[key])["continuationDomainId"], deployments[key])
                for key in group["deploymentIds"]
                if key in deployments
            ],
        )
        for group in compiled["deploymentGroups"]
        if group["enabled"]
        and group.get("addressable", True)
        and group["clientDialectId"] == "openai.responses"
        and "tools.function-roundtrip" in group["capabilities"]
    ]


def _credentials(members: list[tuple[str, Json]]) -> set[str]:
    return {member["credentialResolverRef"]["reference"] for _, member in members}


def _group_in(domain: str, *, several_credentials: bool) -> Json:
    """A Group whose every member is in ``domain``."""
    return next(
        group
        for group, members in _responses_groups()
        if {served for served, _ in members} == {domain}
        and (len(_credentials(members)) > 1) is several_credentials
    )


def _tool_turn(group: Json, state: Json) -> Json:
    call = [] if state["type"] == "function_call" else [CALL]
    return {
        "model": group["publicModelId"],
        "maxOutputTokens": 4096,
        "input": [
            {"type": "message", "role": "user", "content": "Look it up."},
            state,
            *call,
            {"type": "function_call_output", "callId": "call-fixture", "output": "found"},
        ],
        "tools": [
            {
                "type": "function",
                "name": "lookup",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "required": [],
                    "additionalProperties": False,
                },
            }
        ],
    }


async def _respond(
    request: Json,
    *,
    ready: Callable[[str], bool] = lambda _: True,
    hosted: tuple[CustomModel, ...] = (),
    provider: str | None = None,
) -> tuple[list[Json], FidelityDecision]:
    """Send the request with the ready keys and return what was sent and what was lost."""
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []

    def upstream(call: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(call.content))
        url = str(call.url)
        text = [{"type": "text", "text": "ready"}]
        if url.endswith("/messages") or "rawPredict" in url:
            return httpx2.Response(
                200,
                json={
                    "id": "fixture",
                    "type": "message",
                    "role": "assistant",
                    "content": text,
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                },
            )
        if url.endswith("/v2/chat"):
            message = {"role": "assistant", "content": text}
            return httpx2.Response(
                200, json={"id": "fixture", "finish_reason": "COMPLETE", "message": message}
            )
        if ":generateContent" in url:
            content = {"role": "model", "parts": [{"text": "ready"}]}
            return httpx2.Response(
                200, json={"candidates": [{"content": content, "finishReason": "STOP"}]}
            )
        message = {"role": "assistant", "content": "ready"}
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
            },
        )

    def credential(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") or not ready(name) else "fixture-key"

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        ManagedEngine(
            credentials=credential, custom_models=list(hosted), http_client=client
        ) as engine,
    ):
        try:
            await engine.create(
                request,
                CallOptions(
                    fidelity="best_effort",
                    providers=None if provider is None else (provider,),
                    on_fidelity_decision=decisions.append,
                ),
                dialects=("openai.responses",),
            )
        except FidelityError:
            assert not sent
            raise
    return sent, decisions[-1]


@pytest.mark.parametrize(
    ("domain", "several_credentials", "state"),
    [
        ("openai.chat-completions.conversation", True, SIGNED_CALL),
        ("openai.chat-completions.conversation", True, ENCRYPTED_REASONING),
        ("openai.chat-completions.conversation", True, THINKING),
        ("anthropic.messages.conversation", True, SIGNED_CALL),
        ("anthropic.messages.conversation", True, ENCRYPTED_REASONING),
        ("zai.messages.conversation", True, SIGNED_CALL),
        ("zai.messages.conversation", True, ENCRYPTED_REASONING),
        # Cohere reads no replay state.
        ("cohere.chat.conversation", False, SIGNED_CALL),
        ("cohere.chat.conversation", False, ENCRYPTED_REASONING),
        ("cohere.chat.conversation", False, THINKING),
    ],
)
async def test_a_tool_result_is_served_without_state_no_member_can_read(
    domain: str, several_credentials: bool, state: Json
) -> None:
    group = _group_in(domain, several_credentials=several_credentials)
    sent, decision = await _respond(_tool_turn(group, state))
    body = json.dumps(sent[-1])
    assert not any(held in body for held in (GOOGLE_SIGNATURE, THINKING_SIGNATURE, ENCRYPTED))
    assert "lookup" in body
    assert any(
        loss.path == "$.input" and loss.code.endswith(".foreign_reasoning_state_dropped")
        for loss in decision.degradations
    )


@pytest.mark.parametrize("domain", ["zai.messages.conversation", "alibaba.messages.conversation"])
async def test_thinking_a_host_takes_under_any_key_is_sent_to_a_group_on_several_keys(
    domain: str,
) -> None:
    # A mixed Group can also serve Chat, which cannot replay Messages signatures, and a host in the
    # domain may not replay them itself. Leave several credentials ready for those that do.
    replays = {
        row["behaviorContractId"]
        for row in load_runtime()["compiled"]["behaviorContractDefinitions"]
        if row["capabilityId"] == "reasoning.signed-state"
    }
    for group, members in _responses_groups():
        keys = _credentials(
            [
                (served, member)
                for served, member in members
                if served == domain
                and any(
                    binding["behaviorContractId"] in replays
                    for binding in member["operations"][0]["effectiveBehaviorBindings"]
                )
            ]
        )
        if len(keys) > 1:
            break
    else:
        pytest.fail(f"No Responses Group has several credentials in {domain}")
    sent, _ = await _respond(_tool_turn(group, THINKING), ready=lambda key: key in keys)
    assert THINKING_SIGNATURE in json.dumps(sent[-1])


def _hosted(protocol: CustomProtocol, domain: str) -> CustomModel:
    """One shared custom model id, on a provider whose replay state is ``domain``'s."""
    provider = next(
        row["providerId"]
        for row in load_runtime()["compiled"]["deployments"]
        if row["enabled"] and row["operations"][0]["continuationDomainId"] == domain
    )
    return CustomModel(
        "team/shared", provider=provider, upstream_model="fixture-upstream", protocol=protocol
    )


async def test_a_shared_hosted_id_takes_back_state_only_one_of_its_keys_is_sent() -> None:
    gemini = _hosted("google.generate-content", "google.generate-content.conversation")
    chat = _hosted("openai.chat-completions", "openai.chat-completions.conversation")
    vertex = _hosted("google.generate-content", "vertex.generate-content.conversation")
    turn = _tool_turn({"publicModelId": "team/shared"}, SIGNED_CALL)
    # The Chat host comes first. It reads no Google signature, so it is sent the call without one.
    sent, decision = await _respond(turn, hosted=(chat, gemini))
    assert GOOGLE_SIGNATURE not in json.dumps(sent)
    assert [loss.feature for loss in decision.degradations] == ["foreign signed tool call"]
    sent, _ = await _respond(turn, hosted=(chat, gemini), provider=gemini.provider)
    assert GOOGLE_SIGNATURE in json.dumps(sent)
    # Both of these read Google's signature, each under its own key.
    with pytest.raises(FidelityError, match="no owned continuation lease"):
        await _respond(turn, hosted=(gemini, vertex))
    sent, _ = await _respond(turn, hosted=(gemini, vertex), provider=gemini.provider)
    assert GOOGLE_SIGNATURE in json.dumps(sent)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("metadata", {}),
        ("contextManagement", [{"type": "compaction", "compact_threshold": 100_000}]),
    ],
)
async def test_a_member_that_may_not_lose_a_field_is_passed_over_for_one_that_takes_it(
    field: str, value: Any
) -> None:
    # One MiniMax Messages member among Chat members on other keys.
    group, taker = next(
        (group, takers[0])
        for group, members in _responses_groups()
        if len(_credentials(members)) > 1
        and len(takers := [row for at, row in members if at == "minimax.messages.conversation"])
        == 1
    )
    request = {
        "model": group["publicModelId"],
        "maxOutputTokens": 4096,
        "input": "hello",
        field: value,
    }
    sent, _ = await _respond(request)
    assert [body["model"] for body in sent] == [taker["upstreamModelId"]]
    # The other members alone still refuse.
    missing = taker["credentialResolverRef"]["reference"]
    with pytest.raises(FidelityError) as refused:
        await _respond(request, ready=lambda key: key != missing)
    assert refused.value.issues[0].path == f"$.{field}"
