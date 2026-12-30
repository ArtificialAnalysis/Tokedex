"""Signed Messages replay retains the selected provider origin through SDK views."""

from __future__ import annotations

import copy
import json
from typing import Any, Literal

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import content_digest, load_runtime, single_wire_operation
from tokedex.codecs.anthropic.thinking_origin import foreign_thinking, native_thinking_origin
from tokedex.core.ir import CanonicalResponse, FidelityError
from tokedex.core.types import ChatRequest
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.errors import GatewayError
from tokedex.engine.runtime import CallDeadline, CallOptions
from tokedex.sdk import AsyncRouter, RouterCustomModel

Json = dict[str, Any]


def _inventory(*, signed: bool = False) -> list[tuple[Json, Json]]:
    compiled = load_runtime()["compiled"]
    deployments = {entry["deploymentId"]: entry for entry in compiled["deployments"]}
    signed_contracts = {
        row["behaviorContractId"]
        for row in compiled["behaviorContractDefinitions"]
        if row["capabilityId"] == "reasoning.signed-state"
    }
    origins: dict[str, tuple[Json, Json]] = {}
    for group in compiled["deploymentGroups"]:
        if group["enabled"] and group["clientDialectId"] == "anthropic.messages":
            if [wire["providerDialectId"] for wire in group["operations"]] != [
                "anthropic.messages"
            ]:
                continue
            wire = single_wire_operation(group)
            deployment = deployments[group["deploymentIds"][0]]
            # A Group can advertise signed replay through a different member.
            if signed and not any(
                binding["behaviorContractId"] in signed_contracts
                for operation in deployment["operations"]
                if operation["operationId"] == wire["operationId"]
                for binding in operation["effectiveBehaviorBindings"]
            ):
                continue
            origins.setdefault(deployment["trustedImplementationId"], (group, deployment))
    return list(origins.values())


INVENTORY = _inventory()
SIGNED_INVENTORY = _inventory(signed=True)


def _credential(name: str) -> str | None:
    return None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"


@pytest.mark.parametrize(
    "group,deployment",
    SIGNED_INVENTORY,
    ids=[d["trustedImplementationId"] for _, d in SIGNED_INVENTORY],
)
@pytest.mark.parametrize("streamed", [False, True])
async def test_public_messages_signed_state_and_flat_signature_cannot_cross_provider_owners(
    group: Json, deployment: Json, streamed: bool
) -> None:
    origin = native_thinking_origin(deployment["trustedImplementationId"])
    signature = "tokedex.minimax-thinking.v2:opaque-native-λ"
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        native = {
            "id": "msg_fixture",
            "type": "message",
            "role": "assistant",
            "model": deployment["upstreamModelId"],
            "content": [
                {"type": "thinking", "thinking": "ordinary thought", "signature": signature},
                {"type": "text", "text": "ready"},
            ],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 1, "output_tokens": 1},
        }
        if not sent[-1].get("stream"):
            return httpx2.Response(200, json=native)
        events: list[Json] = [
            {
                "type": "message_start",
                "message": {
                    **native,
                    "content": [],
                    "stop_reason": None,
                    "usage": {"input_tokens": 1, "output_tokens": 0},
                },
            },
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "thinking", "thinking": ""},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "thinking_delta", "thinking": "ordinary thought"},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "signature_delta", "signature": signature},
            },
            {"type": "content_block_stop", "index": 0},
            {
                "type": "content_block_start",
                "index": 1,
                "content_block": {"type": "text", "text": ""},
            },
            {
                "type": "content_block_delta",
                "index": 1,
                "delta": {"type": "text_delta", "text": "ready"},
            },
            {"type": "content_block_stop", "index": 1},
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn"},
                "usage": {"output_tokens": 1},
            },
            {"type": "message_stop"},
        ]
        return httpx2.Response(
            200,
            text="".join(f"data: {json.dumps(event)}\n\n" for event in events),
            headers={"content-type": "text/event-stream"},
        )

    authority = load_runtime()["compiled"]
    selected = next(g for g in authority["deploymentGroups"] if g["groupId"] == group["groupId"])
    selected["publicModelId"] = "fixture-origin"
    authority["contentDigest"] = content_digest(
        authority["schemaVersion"] + "/content",
        {key: value for key, value in authority.items() if key != "contentDigest"},
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            authority=authority, credentials=_credential, http_client=client
        ) as router:
            if streamed:
                events = [
                    event
                    async for event in router.stream(
                        {"model": "fixture-origin", "input": "hello"}, CallOptions()
                    )
                ]
                response = CanonicalResponse.model_validate(events[-1].response)
            else:
                response = await router.create(
                    {"model": "fixture-origin", "input": "hello"}, CallOptions()
                )
            reasoning = response.output[0]
            assert reasoning["type"] == "reasoning"
            states = reasoning.get("providerState")
            assert states is not None
            state = states[0]
            assert state == {"type": origin + ".thinking", "signature": signature}
            assert response.termination == {"reason": "stop", "nativeReason": "end_turn"}
            replay = response.model_dump(by_alias=True, exclude_unset=True)["output"]
            await router.create({"model": "fixture-origin", "input": replay}, CallOptions())
            assert sent[-1]["messages"][0]["content"][0]["signature"] == signature
            summary_replay = copy.deepcopy(replay)
            summary_replay[0]["content"] = []
            summary_replay[0]["summary"] = [{"type": "summary_text", "text": "ordinary thought"}]
            await router.create({"model": "fixture-origin", "input": summary_replay}, CallOptions())
            assert sent[-1]["messages"][0]["content"][0]["thinking"] == "ordinary thought"
            foreign = copy.deepcopy(replay)
            foreign[0]["providerState"][0]["type"] = (
                "anthropic.thinking" if origin == "minimax" else "minimax.thinking"
            )
            count = len(sent)
            with pytest.raises(FidelityError):
                await router.create(
                    {"model": "fixture-origin", "input": foreign}, CallOptions(fidelity="strict")
                )
            assert len(sent) == count
            duplicate = copy.deepcopy(replay)
            duplicate[0]["providerState"].append(copy.deepcopy(state))
            with pytest.raises(TypeError, match="canonical"):
                await router.create(
                    {"model": "fixture-origin", "input": duplicate}, CallOptions(fidelity="strict")
                )
            assert len(sent) == count
            flat = await helper_lane(
                router,
                ChatRequest.model_validate(
                    {"model": "fixture-origin", "messages": [{"role": "user", "content": "hello"}]}
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate(
                    {"model": "fixture-origin", "messages": [{"role": "user", "content": "hello"}]}
                ),
                None,
            )
            expected = signature
            assert flat.reasoning_signature == expected
            assert flat.assistant is not None and flat.assistant.replay is not None
            assert flat.assistant.replay["items"][0]["providerState"][0] == state
            deltas = [
                delta
                async for delta in helper_lane(
                    router,
                    ChatRequest.model_validate(
                        {
                            "model": "fixture-origin",
                            "messages": [{"role": "user", "content": "hello"}],
                        }
                    ).model,
                    CallOptions(),
                    deadline=CallDeadline(None, None),
                ).stream(
                    ChatRequest.model_validate(
                        {
                            "model": "fixture-origin",
                            "messages": [{"role": "user", "content": "hello"}],
                        }
                    ),
                    None,
                    None,
                )
            ]
            assert [delta.reasoning_signature for delta in deltas if delta.reasoning_signature] == [
                expected
            ]
            assert deltas[0].reasoning == "ordinary thought"
            assert deltas[0].usage is not None
            assert deltas[0].usage.input_tokens == 1
            assert deltas[0].usage.output_tokens == 0
            assert deltas[0].usage.total_tokens == 1
            assert deltas[-1].usage is not None
            assert deltas[-1].usage.total_tokens == 2
            await helper_lane(
                router,
                ChatRequest.model_validate(
                    {
                        "model": "fixture-origin",
                        "messages": [flat.assistant],
                    }
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate(
                    {
                        "model": "fixture-origin",
                        "messages": [flat.assistant],
                    }
                ),
                None,
            )
            assert sent[-1]["messages"][0]["content"][0]["signature"] == signature
            foreign_flat = flat.assistant.model_dump(by_alias=True, exclude_none=True)
            foreign_flat["replay"]["items"][0]["providerState"][0]["type"] = (
                "anthropic.thinking" if origin == "minimax" else "minimax.thinking"
            )
            policies: tuple[Literal["strict", "best_effort"] | None, ...] = (
                None,
                "strict",
                "best_effort",
            )
            foreign_rule = next(
                (
                    rule
                    for rule in single_wire_operation(group)["fidelityAdmission"][
                        "degradationDecisions"
                    ]
                    if rule["degradationId"] == "drop-foreign-reasoning-replay"
                ),
                None,
            )
            expected_loss = {
                "code": "provider.degradation.anthropic.foreign_reasoning_state_dropped",
                "path": "$.input",
                "feature": "foreign signed reasoning item",
                "action": "omit",
                "source": "reasoning.signed-state",
                "target": "provider_history_without_reasoning",
                "reason": (
                    "The item carries another provider's signed reasoning state, "
                    "which this target cannot read or replay."
                ),
            }

            async def send_foreign(policy: Literal["strict", "best_effort"] | None) -> object:
                request = ChatRequest.model_validate(
                    {"model": "fixture-origin", "messages": [foreign_flat]}
                )
                return await helper_lane(
                    router,
                    request.model,
                    CallOptions(fidelity=policy),
                    deadline=CallDeadline(None, None),
                ).chat(request, None)

            for policy in policies:
                count = len(sent)
                if foreign_rule is None or policy == "strict":
                    with pytest.raises((GatewayError, FidelityError)) as caught:
                        await send_foreign(policy)
                    if isinstance(caught.value, GatewayError):
                        assert foreign_rule is not None
                        assert "does not admit requested behavior reasoning.signed-state" in str(
                            caught.value
                        )
                    else:
                        assert [
                            issue.model_dump(by_alias=True, exclude_unset=True)
                            for issue in caught.value.issues
                        ] == [
                            {
                                "path": "$.input[0].providerState",
                                "feature": "foreign signed reasoning state",
                                "fidelity": "unsupported",
                            }
                        ]
                        assert caught.value.phase == "request"
                    assert len(sent) == count
                else:
                    foreign_response = await helper_lane(
                        router,
                        ChatRequest.model_validate(
                            {"model": "fixture-origin", "messages": [foreign_flat]}
                        ).model,
                        CallOptions(fidelity=policy),
                        deadline=CallDeadline(None, None),
                    ).chat(
                        ChatRequest.model_validate(
                            {"model": "fixture-origin", "messages": [foreign_flat]}
                        ),
                        None,
                    )
                    assert foreign_response.fidelity is not None
                    assert foreign_response.fidelity.fidelity == "lossy_transform"
                    assert [
                        loss.model_dump(by_alias=True, exclude_none=True)
                        for loss in foreign_response.fidelity.degradations
                    ] == [expected_loss]
                    assert sent[count]["messages"] == [
                        {"role": "assistant", "content": [{"type": "text", "text": "ready"}]}
                    ]
                for body in sent[count:]:
                    assert signature not in json.dumps(body, ensure_ascii=False)
                    assert "ordinary thought" not in json.dumps(body)
                    assert all(
                        part["type"] != "thinking"
                        for message in body["messages"]
                        for part in message["content"]
                    )
            authored = {
                "role": "assistant",
                "content": "ready",
                "reasoning": "ordinary thought",
                "reasoningSignature": signature,
            }
            if origin == "anthropic":
                await helper_lane(
                    router,
                    ChatRequest.model_validate(
                        {"model": "fixture-origin", "messages": [authored]}
                    ).model,
                    CallOptions(),
                    deadline=CallDeadline(None, None),
                ).chat(
                    ChatRequest.model_validate({"model": "fixture-origin", "messages": [authored]}),
                    None,
                )
                assert sent[-1]["messages"][0]["content"][0]["signature"] == signature
            else:
                for policy in policies:
                    count = len(sent)
                    if policy == "strict":
                        # The item is kept, so the refusal is the one a Group without
                        # the omission gives: the capability, or the state the codec refuses.
                        with pytest.raises((GatewayError, FidelityError)) as caught:
                            await helper_lane(
                                router,
                                ChatRequest.model_validate(
                                    {"model": "fixture-origin", "messages": [authored]}
                                ).model,
                                CallOptions(fidelity=policy),
                                deadline=CallDeadline(None, None),
                            ).chat(
                                ChatRequest.model_validate(
                                    {"model": "fixture-origin", "messages": [authored]}
                                ),
                                None,
                            )
                        if isinstance(caught.value, GatewayError):
                            assert "does not admit requested behavior reasoning.signed-state" in (
                                str(caught.value)
                            )
                        else:
                            assert [
                                (issue.path, issue.feature, issue.code)
                                for issue in caught.value.issues
                            ] == [
                                ("$.input[0].providerState", "foreign signed reasoning state", None)
                            ]
                        assert len(sent) == count
                    else:
                        authored_response = await helper_lane(
                            router,
                            ChatRequest.model_validate(
                                {"model": "fixture-origin", "messages": [authored]}
                            ).model,
                            CallOptions(fidelity=policy),
                            deadline=CallDeadline(None, None),
                        ).chat(
                            ChatRequest.model_validate(
                                {"model": "fixture-origin", "messages": [authored]}
                            ),
                            None,
                        )
                        assert authored_response.fidelity is not None
                        assert [
                            loss.model_dump(by_alias=True, exclude_none=True)
                            for loss in authored_response.fidelity.degradations
                        ] == [expected_loss]
                        assert sent[count]["messages"] == [
                            {"role": "assistant", "content": [{"type": "text", "text": "ready"}]}
                        ]
                    for body in sent[count:]:
                        assert signature not in json.dumps(body, ensure_ascii=False)
                        assert "ordinary thought" not in json.dumps(body)
                        assert all(
                            part["type"] != "thinking"
                            for message in body["messages"]
                            for part in message["content"]
                        )


@pytest.mark.parametrize(
    "group,deployment", INVENTORY, ids=[d["trustedImplementationId"] for _, d in INVENTORY]
)
async def test_public_assistant_replay_checks_supplied_convenience_fields(
    group: Json, deployment: Json
) -> None:
    signature = "tokedex.minimax-thinking.v2:raw-native-signature"
    assistant: Json = {
        "role": "assistant",
        "content": "ready",
        "reasoning": "original thought",
        "reasoningSignature": signature,
        "toolCalls": [{"id": "call_fixture", "name": "lookup", "arguments": {"a": 1, "b": 2}}],
        "replay": {
            "schemaVersion": 1,
            "assistantMessageId": "assistant_fixture",
            "items": [
                {
                    "type": "reasoning",
                    "id": "reasoning_fixture",
                    "assistantMessageId": "assistant_fixture",
                    "content": [{"type": "reasoning_text", "text": "original thought"}],
                    "summary": [],
                    "providerState": [
                        {
                            "type": native_thinking_origin(deployment["trustedImplementationId"])
                            + ".thinking",
                            "signature": signature,
                        }
                    ],
                },
                {
                    "type": "message",
                    "id": "message_fixture",
                    "assistantMessageId": "assistant_fixture",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "ready", "annotations": []}],
                },
                {
                    "type": "function_call",
                    "id": "function_fixture",
                    "assistantMessageId": "assistant_fixture",
                    "callId": "call_fixture",
                    "callIdSource": "provider",
                    "name": "lookup",
                    "arguments": '{"b":2,"a":1}',
                },
            ],
        },
    }
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "msg_fixture",
                "type": "message",
                "role": "assistant",
                "model": deployment["upstreamModelId"],
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    authority = load_runtime()["compiled"]
    selected = next(g for g in authority["deploymentGroups"] if g["groupId"] == group["groupId"])
    selected["publicModelId"] = "fixture-replay"
    authority["contentDigest"] = content_digest(
        authority["schemaVersion"] + "/content",
        {key: value for key, value in authority.items() if key != "contentDigest"},
    )
    before = copy.deepcopy(assistant)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            authority=authority, credentials=_credential, http_client=client
        ) as router:
            await helper_lane(
                router,
                ChatRequest.model_validate(
                    {"model": "fixture-replay", "messages": [assistant]}
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate({"model": "fixture-replay", "messages": [assistant]}),
                None,
            )
            assert len(sent) == 1
            *thinking, text, tool = sent[0]["messages"][0]["content"]
            # A member that doesn't replay signed thinking is sent the turn without it.
            replays = any(
                deployment["deploymentId"] == member["deploymentId"]
                for _, member in SIGNED_INVENTORY
            )
            assert [part["signature"] for part in thinking] == ([signature] if replays else [])
            assert text == {"type": "text", "text": "ready"}
            assert tool["input"] == {"a": 1, "b": 2}
            for field, value in [
                ("reasoning", "different thought"),
                ("reasoning", ""),
                ("reasoningSignature", "different-signature"),
                ("reasoningSignature", ""),
                ("toolCalls", []),
                ("toolCalls", [{"id": "call_fixture", "name": "lookup", "arguments": {"a": 9}}]),
                (
                    "toolCalls",
                    [{"id": "call_fixture", "name": "lookup", "arguments": {"a": True, "b": 2}}],
                ),
                ("content", ""),
            ]:
                contradictory = {**copy.deepcopy(assistant), field: value}
                with pytest.raises(FidelityError) as failure:
                    await helper_lane(
                        router,
                        ChatRequest.model_validate(
                            {"model": "fixture-replay", "messages": [contradictory]}
                        ).model,
                        CallOptions(),
                        deadline=CallDeadline(None, None),
                    ).chat(
                        ChatRequest.model_validate(
                            {"model": "fixture-replay", "messages": [contradictory]}
                        ),
                        None,
                    )
                assert failure.value.phase == "request"
                assert failure.value.issues[0].path == "$.messages[]." + field
                assert len(sent) == 1
            omitted = {
                key: value
                for key, value in assistant.items()
                if key not in {"reasoning", "reasoningSignature", "toolCalls"}
            }
            await helper_lane(
                router,
                ChatRequest.model_validate(
                    {"model": "fixture-replay", "messages": [omitted]}
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate({"model": "fixture-replay", "messages": [omitted]}), None
            )
            assert len(sent) == 2 and sent[0]["messages"] == sent[1]["messages"]
            await helper_lane(
                router,
                ChatRequest.model_validate(
                    {
                        "model": "fixture-replay",
                        "messages": [{**assistant, "content": [{"type": "text", "text": "ready"}]}],
                    }
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate(
                    {
                        "model": "fixture-replay",
                        "messages": [{**assistant, "content": [{"type": "text", "text": "ready"}]}],
                    }
                ),
                None,
            )
            assert len(sent) == 3 and sent[0]["messages"] == sent[2]["messages"]
            for defect, feature in [
                ("version", "assistant replay"),
                ("group", "assistant replay grouping"),
                ("status", "incomplete assistant replay"),
                ("identity", "duplicate replay identity"),
            ]:
                invalid = copy.deepcopy(assistant)
                replay = invalid["replay"]
                if defect == "version":
                    replay["schemaVersion"] = 2
                elif defect == "group":
                    replay["assistantMessageId"] = "different_group"
                elif defect == "status":
                    replay["items"][0]["status"] = "in_progress"
                else:
                    replay["items"][0]["id"] = replay["items"][1]["id"]
                with pytest.raises(FidelityError) as failure:
                    await helper_lane(
                        router,
                        ChatRequest.model_validate(
                            {"model": "fixture-replay", "messages": [invalid]}
                        ).model,
                        CallOptions(),
                        deadline=CallDeadline(None, None),
                    ).chat(
                        ChatRequest.model_validate(
                            {"model": "fixture-replay", "messages": [invalid]}
                        ),
                        None,
                    )
                assert failure.value.phase == "request"
                assert failure.value.issues[0].feature == feature
                assert len(sent) == 3
            empty_views: Json = {
                **copy.deepcopy(assistant),
                "reasoning": "",
                "toolCalls": [],
            }
            empty_views.pop("reasoningSignature")
            empty_views["replay"]["items"] = [empty_views["replay"]["items"][1]]
            await helper_lane(
                router,
                ChatRequest.model_validate(
                    {"model": "fixture-replay", "messages": [empty_views]}
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate({"model": "fixture-replay", "messages": [empty_views]}),
                None,
            )
            assert len(sent) == 4
            assert sent[-1]["messages"][0]["content"] == [{"type": "text", "text": "ready"}]
            large = copy.deepcopy(assistant)
            arguments = {"integer": 2**53, "ordered": [1, 2]}
            large["replay"]["items"][2]["arguments"] = json.dumps(arguments)
            large["toolCalls"][0]["arguments"] = {"ordered": [1.0, 2.0], "integer": 2**53}
            await helper_lane(
                router,
                ChatRequest.model_validate({"model": "fixture-replay", "messages": [large]}).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate({"model": "fixture-replay", "messages": [large]}), None
            )
            assert sent[-1]["messages"][0]["content"][-1]["input"] == arguments
            count = len(sent)
            for changed in [
                {**arguments, "integer": 2**53 + 1},
                {**arguments, "ordered": [2, 1]},
            ]:
                contradictory = copy.deepcopy(large)
                contradictory["toolCalls"][0]["arguments"] = changed
                with pytest.raises(FidelityError) as failure:
                    await helper_lane(
                        router,
                        ChatRequest.model_validate(
                            {"model": "fixture-replay", "messages": [contradictory]}
                        ).model,
                        CallOptions(),
                        deadline=CallDeadline(None, None),
                    ).chat(
                        ChatRequest.model_validate(
                            {"model": "fixture-replay", "messages": [contradictory]}
                        ),
                        None,
                    )
                assert failure.value.phase == "request"
                assert failure.value.issues[0].path == "$.messages[].toolCalls"
                assert len(sent) == count
    assert assistant == before


async def test_public_google_replay_retains_reasoning_and_tool_signatures() -> None:
    authority = load_runtime()["compiled"]
    group = next(
        group
        for group in authority["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "google.generate-content"
        and [wire["providerDialectId"] for wire in group["operations"]]
        == ["google.generate-content"]
    )
    group["publicModelId"] = "fixture-google-replay"
    authority["contentDigest"] = content_digest(
        authority["schemaVersion"] + "/content",
        {key: value for key, value in authority.items() if key != "contentDigest"},
    )
    signature = "c2lnbmF0dXJl"
    state = {"type": "google.thought_signature", "signature": signature, "encoding": "base64"}
    assistant: Json = {
        "role": "assistant",
        "content": "ready",
        "reasoning": "original thought",
        "reasoningSignature": signature,
        "toolCalls": [
            {"id": "call_fixture", "name": "lookup", "arguments": {}, "signature": signature}
        ],
        "replay": {
            "schemaVersion": 1,
            "assistantMessageId": "assistant_fixture",
            "items": [
                {
                    "type": "reasoning",
                    "id": "reasoning_fixture",
                    "assistantMessageId": "assistant_fixture",
                    "content": [
                        {
                            "type": "reasoning_text",
                            "text": "original thought",
                            "providerState": [state],
                        }
                    ],
                    "summary": [],
                },
                {
                    "type": "message",
                    "id": "message_fixture",
                    "assistantMessageId": "assistant_fixture",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "ready", "annotations": []}],
                },
                {
                    "type": "function_call",
                    "id": "function_fixture",
                    "assistantMessageId": "assistant_fixture",
                    "callId": "call_fixture",
                    "callIdSource": "provider",
                    "name": "lookup",
                    "arguments": "{}",
                    "providerState": [state],
                },
            ],
        },
    }
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "responseId": "google_fixture",
                "candidates": [
                    {
                        "content": {"role": "model", "parts": [{"text": "ready"}]},
                        "finishReason": "STOP",
                    }
                ],
                "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            authority=authority, credentials=_credential, http_client=client
        ) as router:
            await helper_lane(
                router,
                ChatRequest.model_validate(
                    {"model": "fixture-google-replay", "messages": [assistant]}
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate(
                    {"model": "fixture-google-replay", "messages": [assistant]}
                ),
                None,
            )
            parts = sent[0]["contents"][0]["parts"]
            assert parts[0]["thoughtSignature"] == signature
            assert parts[2]["thoughtSignature"] == signature
            contradictions: list[tuple[str, Any]] = [
                ("reasoningSignature", "different-signature"),
                ("toolCalls", [{"id": "call_fixture", "name": "lookup", "arguments": {}}]),
            ]
            for field, value in contradictions:
                with pytest.raises(FidelityError) as failure:
                    await helper_lane(
                        router,
                        ChatRequest.model_validate(
                            {
                                "model": "fixture-google-replay",
                                "messages": [{**copy.deepcopy(assistant), field: value}],
                            }
                        ).model,
                        CallOptions(),
                        deadline=CallDeadline(None, None),
                    ).chat(
                        ChatRequest.model_validate(
                            {
                                "model": "fixture-google-replay",
                                "messages": [{**copy.deepcopy(assistant), field: value}],
                            }
                        ),
                        None,
                    )
                assert failure.value.phase == "request"
                assert failure.value.issues[0].path == "$.messages[]." + field
                assert len(sent) == 1


async def test_public_assistant_refusal_replay_keeps_content_and_refusal_separate() -> None:
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "choices": [
                    {
                        "message": {"role": "assistant", "content": None, "refusal": "refused"},
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            custom_models=[
                RouterCustomModel(
                    model="fixture-replay",
                    upstream_model="fixture",
                    base_url="https://fixture.invalid",
                )
            ],
            http_client=client,
        ) as router:
            flat = await helper_lane(
                router,
                ChatRequest.model_validate(
                    {"model": "fixture-replay", "messages": [{"role": "user", "content": "hello"}]}
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate(
                    {"model": "fixture-replay", "messages": [{"role": "user", "content": "hello"}]}
                ),
                None,
            )
            assert flat.assistant is not None
            assert flat.assistant.content == "" and flat.assistant.refusal == "refused"
            await helper_lane(
                router,
                ChatRequest.model_validate(
                    {"model": "fixture-replay", "messages": [flat.assistant]}
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate(
                    {"model": "fixture-replay", "messages": [flat.assistant]}
                ),
                None,
            )
    assert len(sent) == 2
    assert sent[1]["messages"] == [{"role": "assistant", "content": None, "refusal": "refused"}]


def test_messages_label_needs_a_possible_issuer() -> None:
    group = {"clientDialectId": "anthropic.messages", "canonicalModelId": "fixture-model"}
    for domain in (
        "anthropic.messages.conversation",
        "minimax.messages.conversation",
        "fixture.messages",
    ):
        deployment: Json = {
            "providerId": "primary",
            "operation": {
                "providerDialectId": "anthropic.messages",
                "continuationDomainId": domain,
            },
        }
        for provider in ("primary", "backup", "unrelated"):
            origin = {"provider": provider, "continuationDomain": domain, "model": "fixture-model"}
            item: Json = {
                "type": "reasoning",
                "extensions": {"tokedex.reasoning-origin": origin},
                "providerState": [{"type": "anthropic.redacted_thinking", "data": "opaque"}],
            }
            assert foreign_thinking(item, deployment, group, frozenset({"primary", "backup"})) == (
                domain != "fixture.messages" or provider == "unrelated"
            )


@pytest.mark.parametrize("streamed", [False, True])
async def test_strict_refuses_foreign_thinking_before_a_stream_the_member_cannot_serve(
    streamed: bool,
) -> None:
    authority = load_runtime()["compiled"]
    streaming = {
        row["behaviorContractId"]
        for row in authority["behaviorContractDefinitions"]
        if row["capabilityId"] == "streaming.lifecycle"
    }
    group = next(
        group
        for group in authority["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "anthropic.messages"
        and len(group["deploymentIds"]) == 1
        and (wire := single_wire_operation(group))["providerDialectId"] == "anthropic.messages"
        and wire["continuationDomainId"] != "anthropic.messages.conversation"
        and any(
            rule["degradationId"] == "drop-foreign-reasoning-replay"
            for rule in wire["fidelityAdmission"]["degradationDecisions"]
        )
    )
    group["publicModelId"] = "fixture-buffered"
    group["capabilities"] = [
        name for name in group["capabilities"] if name != "streaming.lifecycle"
    ]
    operation = single_wire_operation(group)
    operation["effectiveBehaviorBindings"] = [
        binding
        for binding in operation["effectiveBehaviorBindings"]
        if binding["behaviorContractId"] not in streaming
    ]
    authority["contentDigest"] = content_digest(
        authority["schemaVersion"] + "/content",
        {key: value for key, value in authority.items() if key != "contentDigest"},
    )

    def upstream(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("a refused request must not reach the provider")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(authority=authority, credentials=_credential, http_client=client) as router,
    ):
        with pytest.raises(FidelityError) as caught:
            response: Any = await router.messages.create(
                model="fixture-buffered",
                max_tokens=64,
                stream=streamed,
                fidelity="strict",
                messages=[
                    {"role": "user", "content": "hello"},
                    {
                        "role": "assistant",
                        "content": [
                            {"type": "thinking", "thinking": "private", "signature": "foreign"},
                            {"type": "text", "text": "ready"},
                        ],
                    },
                    {"role": "user", "content": "continue"},
                ],
            )
            async for _ in response:
                pass
    assert [(issue.path, issue.feature) for issue in caught.value.issues] == [
        ("$.input", "foreign signed reasoning item")
    ]
