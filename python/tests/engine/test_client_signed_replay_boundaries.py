"""Public compiled replay preserves native custody and refuses before admission."""

from __future__ import annotations

import copy
import json
from typing import Any, Literal

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core.ir import CanonicalResponseRequest, FidelityError
from tokedex.engine import GatewayError
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]


def _deployment(deployment_id: str) -> Json:
    return next(
        deployment
        for deployment in load_runtime()["compiled"]["deployments"]
        if deployment["deploymentId"] == deployment_id
    )


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    "case",
    [
        "foreign",
        "foreign-part",
        "foreign-openai",
        "openai-foreign",
        "two-parts",
        "redacted-content",
        "groups-distinct",
        "groups-same",
        "include",
        "google-encrypted-instructions",
        "google-xai-encrypted-instructions",
        "google-minimax-instructions",
        "google-anthropic-instructions",
        "google-redacted-instructions",
        "google-summary-instructions",
        "google-signed-plus-call-instructions",
        "google-precedence-thinking",
        "google-precedence-redacted",
        "google-summary-precedence-thinking",
        "google-summary-precedence-redacted",
        "result-first",
        "result-named",
        "signed-call-chat",
        "signed-call-chat-instructions",
        "chat-encrypted-instructions",
        "signed-call-responses",
        "signed-call-responses-drop",
        "signed-call-messages",
        "xai-top",
        "xai-compaction",
        "xai-own",
        "xai-bare-chat",
        "xai-reference-google",
    ],
)
async def test_public_signed_replay_boundary(
    case: str, policy: Literal["strict", "best_effort"]
) -> None:
    groups = load_runtime()["compiled"]["deploymentGroups"]
    dialect = "anthropic.messages"
    if case.startswith("google-") or case in {
        "include",
        "result-first",
        "result-named",
        "xai-reference-google",
    }:
        dialect = "google.generate-content"
    elif case in {
        "signed-call-chat",
        "signed-call-chat-instructions",
        "chat-encrypted-instructions",
        "xai-bare-chat",
    }:
        dialect = "openai.chat-completions"
    elif case.startswith("signed-call-responses") or case in {
        "xai-top",
        "xai-compaction",
        "xai-own",
    }:
        dialect = "openai.responses"
    group = next(
        group
        for group in groups
        if group["enabled"]
        and group.get("addressable", True)
        and group["clientDialectId"] == "openai.responses"
        and single_wire_operation(group)["providerDialectId"] == dialect
        # These Messages examples use Anthropic-owned signed and redacted state.
        and (
            dialect != "anthropic.messages"
            or (
                single_wire_operation(group)["continuationDomainId"]
                == "anthropic.messages.conversation"
                and "reasoning.redacted-state" in group["capabilities"]
            )
        )
        and len(group["deploymentIds"]) == 1
        # The fixture credential fills no endpoint slot (a region, a resource),
        # so the sole member must be one that needs none.
        and not _deployment(group["deploymentIds"][0]).get("slotResolverRefs")
        and "conversation.history" in group["capabilities"]
        # A signed call continues a tool turn, so only the signature may refuse.
        and (
            not case.startswith("signed-call")
            or "tools.function-roundtrip" in group["capabilities"]
        )
        # Responses Groups differ in whether they may omit a foreign signature.
        and (
            case != "signed-call-responses"
            or single_wire_operation(group)["fidelityAdmission"]["requestModes"] == ["strict"]
        )
        and (
            case != "signed-call-responses-drop"
            or "best_effort" in single_wire_operation(group)["fidelityAdmission"]["requestModes"]
        )
        and (
            not case.startswith("xai-")
            or dialect != "openai.responses"
            # Every xAI Responses case here replays provider state or encrypted
            # content on that wire, so the Group has to admit provider-state
            # continuation. That is a per-model reviewed binding on xAI's
            # Responses API rather than a host-wide one, so naming the
            # continuation domain alone no longer narrows to a member that
            # binds it: a model whose probe proved less serves the same domain
            # and admits nothing.
            or (
                single_wire_operation(group)["continuationDomainId"] == "xai.responses.conversation"
                and "continuation.provider-state" in group["capabilities"]
            )
        )
        and (
            (dialect != "openai.chat-completions" and case != "signed-call-responses-drop")
            or any(
                rule["degradationId"] == "drop-foreign-reasoning-replay"
                for rule in single_wire_operation(group)["fidelityAdmission"][
                    "degradationDecisions"
                ]
            )
        )
    )
    own: Json = {
        "type": "reasoning",
        "id": "rs_own",
        "assistantMessageId": "assistant-own",
        "content": [{"type": "reasoning_text", "text": "thought"}],
        "summary": [],
        "providerState": [{"type": "anthropic.thinking", "signature": "signature-fixture"}],
    }
    foreign = copy.deepcopy(own)
    foreign["providerState"][0]["type"] = "minimax.thinking"
    other: Json = {
        "type": "reasoning",
        "assistantMessageId": "assistant-other",
        "content": [],
        "summary": [],
        "providerState": [{"type": "openai.reasoning", "itemId": "rs_other"}],
    }
    call: Json = {
        "type": "function_call",
        "callId": "call-fixture",
        "callIdSource": "provider",
        "name": "lookup",
        "arguments": "{}",
        "assistantMessageId": "assistant-call",
        "providerState": [
            {"type": "google.thought_signature", "signature": "c2ln", "encoding": "base64"}
        ],
    }
    result: Json = {"type": "function_call_output", "callId": "call-fixture", "output": "ok"}
    items: list[Json] = []
    expected: list[Json] | None = None
    if case.startswith("foreign") or case == "openai-foreign":
        items = [foreign]
        if case == "foreign-part":
            foreign["content"][0]["providerState"] = call["providerState"]
        if case == "foreign-openai":
            items.append(other)
        if case == "openai-foreign":
            items.insert(0, other)
        if policy == "best_effort":
            # An explicit best effort takes the Group's permission-only drop.
            expected = None
        elif case == "openai-foreign":
            expected = [
                {
                    "code": "provider.fidelity.anthropic.encrypted_reasoning_replay",
                    "path": "$.input[1].providerState",
                    "relatedPaths": ["$.input[1].id"],
                    "feature": "OpenAI encrypted reasoning or compaction replay state",
                    "fidelity": "unsupported",
                    "reason": (
                        "Anthropic cannot interpret or replay OpenAI encrypted reasoning "
                        "or compaction state."
                    ),
                }
            ]
        else:
            expected = [
                {
                    "path": "$.input[1].providerState",
                    "feature": "foreign signed reasoning state",
                    "fidelity": "unsupported",
                }
            ]
    elif case == "two-parts":
        own["content"].append({"type": "reasoning_text", "text": "second"})
        items = [own]
        expected = [
            {
                "path": "$.input[1].content",
                "feature": "signed Anthropic thinking block shape",
                "fidelity": "unsupported",
            }
        ]
    elif case == "redacted-content":
        own["providerState"] = [{"type": "anthropic.redacted_thinking", "data": "redacted-fixture"}]
        items = [own]
        expected = [
            {
                "path": "$.input[1].content",
                "feature": "redacted Anthropic thinking with ordinary content",
                "fidelity": "unsupported",
            }
        ]
    elif case in {"google-encrypted-instructions", "chat-encrypted-instructions"}:
        items = [
            {
                "type": "reasoning",
                "id": "rs_top_i",
                "assistantMessageId": "a1",
                "content": [],
                "summary": [],
                "encryptedContent": "TOP-OPAQUE",
            }
        ]
        if case == "chat-encrypted-instructions":
            expected = [
                {
                    "path": "$.instructions[1].encryptedContent",
                    "feature": "encrypted reasoning history",
                    "fidelity": "unsupported",
                    "reason": "This route cannot replay encrypted reasoning history.",
                }
            ]
    elif case == "google-xai-encrypted-instructions":
        items = [
            {
                "type": "reasoning",
                "id": "rs_xai_i",
                "assistantMessageId": "a1",
                "content": [],
                "summary": [],
                "providerState": [{"type": "xai.reasoning", "encryptedContent": "XAI-CIPHER"}],
            }
        ]
    elif case == "google-summary-instructions":
        items = [
            {
                "type": "reasoning",
                "id": "rs_summary",
                "assistantMessageId": "control",
                "content": [],
                "summary": [{"type": "summary_text", "text": "summary"}],
            }
        ]
        expected = [
            {
                "code": "provider.fidelity.google.reasoning_summary_replay",
                "path": "$.input[1].summary",
                "relatedPaths": ["$.input[1].id"],
                "feature": "OpenAI reasoning-summary replay",
                "fidelity": "unsupported",
                "reason": (
                    "Gemini cannot replay an OpenAI Responses reasoning-summary item "
                    "as native history."
                ),
            }
        ]
    elif "-precedence-" in case:
        items = [
            {
                "type": "reasoning",
                "id": "rs_composed",
                "assistantMessageId": "foreign",
                "content": [],
                "summary": [{"type": "summary_text", "text": "summary"}]
                if "summary-precedence" in case
                else [],
                "encryptedContent": "OPAQUE-FIXTURE",
                "providerState": [
                    {"type": "anthropic.thinking", "signature": "SIG-ANTHROPIC"}
                    if case.endswith("thinking")
                    else {"type": "anthropic.redacted_thinking", "data": "REDACTED-ANTHROPIC"}
                ],
            }
        ]
    elif case == "google-signed-plus-call-instructions":
        unsigned_call = copy.deepcopy(call)
        del unsigned_call["providerState"]
        own["assistantMessageId"] = unsigned_call["assistantMessageId"]
        items = [own, unsigned_call, result]
    elif case in {
        "google-minimax-instructions",
        "google-anthropic-instructions",
        "google-redacted-instructions",
    }:
        state = (
            {"type": "minimax.thinking", "signature": "SIG-MINIMAX"}
            if case == "google-minimax-instructions"
            else {"type": "anthropic.thinking", "signature": "SIG-ANTHROPIC"}
            if case == "google-anthropic-instructions"
            else {"type": "anthropic.redacted_thinking", "data": "REDACTED-ANTHROPIC"}
        )
        items = [
            {
                "type": "reasoning",
                "id": "rs_foreign",
                "assistantMessageId": "foreign",
                "content": [],
                "summary": [],
                "providerState": [state],
            }
        ]
    elif case.startswith("groups-"):
        items = [
            own,
            {
                "type": "reasoning",
                "assistantMessageId": own["assistantMessageId"]
                if case.endswith("same")
                else "assistant-redacted",
                "content": [],
                "summary": [],
                "providerState": [
                    {"type": "anthropic.redacted_thinking", "data": "redacted-fixture"}
                ],
            },
        ]
    elif case.startswith("signed-call"):
        items = [call, result]
    elif case.startswith("result-"):
        items = [result, call]
        if case == "result-named":
            result["name"] = "explicit-name"
        else:
            expected = [
                {
                    "path": "$.input[1]",
                    "feature": "unresolved function result name",
                    "fidelity": "unsupported",
                }
            ]
    elif case in {"xai-top", "xai-compaction", "xai-own"}:
        items = (
            [
                {
                    "type": "compaction",
                    "assistantMessageId": "assistant-compaction",
                    "encryptedContent": "opaque-fixture",
                }
            ]
            if case == "xai-compaction"
            else [
                {
                    "type": "reasoning",
                    "assistantMessageId": "assistant-xai",
                    "content": [],
                    "summary": [],
                    **(
                        {
                            "providerState": [
                                {"type": "xai.reasoning", "encryptedContent": "native-cipher"}
                            ]
                        }
                        if case == "xai-own"
                        else {"encryptedContent": "opaque-fixture"}
                    ),
                }
            ]
        )
        if case != "xai-own" and policy == "strict":
            expected = [
                {
                    "code": "provider.degradation.openai.foreign_reasoning_state_dropped",
                    "path": "$.input",
                    "feature": "another provider's encrypted reasoning or compaction state",
                    "fidelity": "unsupported",
                    "reason": (
                        "xAI can read only its own encrypted reasoning, so best-effort routing "
                        "omits another provider's state."
                    ),
                }
            ]
    elif case in {"xai-bare-chat", "xai-reference-google"}:
        items = (
            [{"type": "item_reference", "id": "rs_xai_fixture"}]
            if case == "xai-bare-chat"
            else [
                {
                    "type": "reasoning",
                    "assistantMessageId": "assistant-xai",
                    "content": [{"type": "reasoning_text", "text": "foreign thought"}],
                    "summary": [],
                    "providerState": [{"type": "openai.reasoning", "itemId": "rs_xai_fixture"}],
                }
            ]
        )
        # Strict keeps the item, so the codec names what the target cannot read.
        if policy == "strict" and case == "xai-bare-chat":
            expected = [
                {
                    "path": "$.input[1]",
                    "feature": "item_reference",
                    "fidelity": "unsupported",
                    "reason": "Chat has no exact item representation",
                }
            ]
        elif policy == "strict":
            expected = [
                {
                    "code": "provider.fidelity.google.encrypted_reasoning_replay",
                    "path": "$.input[1].providerState",
                    "relatedPaths": ["$.input[1].id"],
                    "feature": "OpenAI encrypted reasoning or compaction replay state",
                    "fidelity": "unsupported",
                    "reason": (
                        "Gemini cannot interpret or replay OpenAI encrypted reasoning "
                        "or compaction state."
                    ),
                }
            ]
    request: Json = {
        "model": group["publicModelId"],
        "input": [{"type": "message", "role": "user", "content": "Continue."}, *items],
    }
    if case.startswith("google-") or case == "chat-encrypted-instructions":
        request["instructions"] = request["input"]
        request["input"] = [{"type": "message", "role": "user", "content": "Again."}]
    if case == "include":
        request["include"] = ["reasoning.encrypted_content"]
    if case == "signed-call-chat-instructions":
        request["instructions"] = request["input"]
        request["input"] = "Continue."
    if (
        case.startswith(("signed-call", "result-"))
        or case == "google-signed-plus-call-instructions"
    ):
        request["tools"] = [
            {
                "type": "function",
                "name": "lookup",
                "parameters": {"type": "object", "properties": {}},
            }
        ]
    CanonicalResponseRequest.model_validate(request)
    sent: list[Json] = []
    decisions: list[Any] = []

    def credential(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"

    def upstream(wire: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(wire.content))
        body: Json
        if dialect == "anthropic.messages":
            body = {
                "id": "fixture",
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            }
        elif dialect == "google.generate-content":
            body = {
                "candidates": [
                    {
                        "content": {"role": "model", "parts": [{"text": "ready"}]},
                        "finishReason": "STOP",
                    }
                ]
            }
        elif dialect == "openai.responses":
            body = {"id": "fixture", "status": "completed", "output": []}
        else:
            body = {
                "id": "fixture",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "ready"},
                        "finish_reason": "stop",
                    }
                ],
            }
        return httpx2.Response(200, json=body)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            capability = {
                "google-anthropic-instructions": "reasoning.signed-state",
                "google-minimax-instructions": "reasoning.signed-state",
                "google-redacted-instructions": "reasoning.redacted-state",
                "google-signed-plus-call-instructions": "reasoning.signed-state",
                "google-encrypted-instructions": "continuation.provider-state",
                "google-xai-encrypted-instructions": "continuation.provider-state",
            }.get(case)
            if expected is not None:
                with pytest.raises(FidelityError) as caught:
                    await router.create(
                        request, CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
                    )
                assert [
                    issue.model_dump(by_alias=True, exclude_unset=True)
                    for issue in caught.value.issues
                ] == expected
                assert (
                    str(caught.value)
                    == "Canonical mapping is unsupported ("
                    + ", ".join(f"{issue['path']}: {issue['feature']}" for issue in expected)
                    + ")"
                )
                assert caught.value.phase == "request"
                assert sent == decisions == []
            # A target outside Google's domains drops the signature only when the
            # caller permits it and the Group approves that loss.
            elif (
                case.startswith("signed-call")
                and (policy == "strict" or case == "signed-call-responses")
                or capability
                or "-precedence-" in case
            ):
                with pytest.raises(GatewayError) as caught:
                    await router.create(
                        request, CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
                    )
                if "-precedence-" in case:
                    print(
                        json.dumps(
                            {
                                "case": case,
                                "policy": policy,
                                "error": str(caught.value),
                                "kind": caught.value.kind,
                                "sent": sent,
                                "decisions": decisions,
                            }
                        )
                    )
                assert str(caught.value) == (
                    "compiled public group: Group request has "
                    "incoherent provider continuation metadata"
                    if "-precedence-" in case
                    else f"compiled public group: Group {group['groupId']} does not admit "
                    f"requested behavior {capability or 'continuation.signed-tool-state'}"
                )
                assert caught.value.kind == "UnsupportedRequest"
                assert not hasattr(caught.value, "code")
                assert not hasattr(caught.value, "path")
                assert sent == decisions == []
            else:
                await router.create(
                    request, CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
                )
                assert len(sent) == len(decisions) == 1
                if case.startswith("groups-"):
                    blocks = [
                        {
                            "type": "thinking",
                            "thinking": "thought",
                            "signature": "signature-fixture",
                        },
                        {"type": "redacted_thinking", "data": "redacted-fixture"},
                    ]
                    assert sent[0]["messages"][1:] == (
                        [{"role": "assistant", "content": blocks}]
                        if case.endswith("same")
                        else [{"role": "assistant", "content": [block]} for block in blocks]
                    )
                elif case == "include":
                    assert decisions[0].fidelity == "native"
                    assert [
                        issue.model_dump(by_alias=True, exclude_unset=True)
                        for issue in decisions[0].issues
                    ] == [
                        {
                            "code": "provider.google.reasoning_state_in_thought_signatures",
                            "path": "$.include",
                            "feature": "encrypted reasoning request",
                            "fidelity": "native",
                            "reason": (
                                "Gemini returns no encrypted reasoning item; its reasoning state "
                                "travels as thought signatures, which the response and the "
                                "continuation ledger keep. A thought with no state of its "
                                "own carries the empty no-replay-state marker, so a stateless "
                                "client can pass it back."
                            ),
                        }
                    ]
                elif case == "result-named":
                    assert (
                        sent[0]["contents"][0]["parts"][1]["functionResponse"]["name"]
                        == "explicit-name"
                    )
                elif case.startswith("foreign") or case == "openai-foreign":
                    assert [loss.code for loss in decisions[0].degradations] == [
                        "provider.degradation.anthropic.foreign_reasoning_state_dropped"
                    ]
                    assert "signature-fixture" not in json.dumps(sent)
                elif case.startswith("signed-call"):
                    assert [(loss.feature, loss.action) for loss in decisions[0].degradations] == [
                        ("foreign signed tool call", "omit")
                    ]
                    assert "c2ln" not in json.dumps(sent)
                    assert "call-fixture" in json.dumps(sent)
                    if case == "signed-call-responses-drop":
                        assert [
                            (item["type"], item["call_id"]) for item in sent[0]["input"][1:]
                        ] == [
                            ("function_call", "call-fixture"),
                            ("function_call_output", "call-fixture"),
                        ]
                elif case == "xai-own":
                    assert sent[0]["input"][1]["encrypted_content"] == "native-cipher"
                    assert decisions[0].fidelity == "native"
                elif case.startswith("xai-"):
                    assert decisions[0].fidelity == "lossy_transform"
                    assert len(decisions[0].degradations) == 1
                    assert decisions[0].degradations[0].path == "$.input"
                    assert (
                        decisions[0]
                        .degradations[0]
                        .code.endswith("foreign_reasoning_state_dropped")
                    )
                    for token in ["opaque-fixture", "rs_xai_fixture", "foreign thought"]:
                        assert token not in json.dumps(sent)


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    "case", ["reopen", "adjacent", "distinct", "closed-user", "prefix-pair", "closed-prefix"]
)
async def test_public_messages_groups_span_instructions_and_input(
    case: str, policy: Literal["strict", "best_effort"]
) -> None:
    group = next(
        group
        for group in load_runtime()["compiled"]["deploymentGroups"]
        if group["enabled"]
        and group.get("addressable", True)
        and group["clientDialectId"] == "openai.responses"
        and single_wire_operation(group)["continuationDomainId"]
        == "anthropic.messages.conversation"
        and "reasoning.redacted-state" in group["capabilities"]
        and len(group["deploymentIds"]) == 1
        and "conversation.history" in group["capabilities"]
    )
    a: Json = {
        "type": "reasoning",
        "id": "rs_instruction_a",
        "assistantMessageId": "assistant-a",
        "content": [{"type": "reasoning_text", "text": "own A"}],
        "summary": [],
        "providerState": [{"type": "anthropic.thinking", "signature": "SIG-A"}],
    }
    b: Json = {
        "type": "reasoning",
        "id": "rs_redacted_b",
        "assistantMessageId": "assistant-b",
        "content": [],
        "summary": [],
        "providerState": [{"type": "anthropic.redacted_thinking", "data": "REDACTED-B"}],
    }
    tail: Json = {
        **a,
        "id": "rs_input_a",
        "content": [{"type": "reasoning_text", "text": "own A tail"}],
        "providerState": [{"type": "anthropic.thinking", "signature": "SIG-A-TAIL"}],
    }
    user: Json = {"type": "message", "role": "user", "content": "Continue."}
    histories = {
        "reopen": ([a], [user, b, tail]),
        "adjacent": ([a], [tail]),
        "distinct": ([a], [user, b]),
        "closed-user": ([a], [user, tail]),
        "prefix-pair": ([a, tail], [user, b]),
        "closed-prefix": ([a, b], [user, tail]),
    }
    instructions, history = histories[case]
    request: Json = {
        "model": group["publicModelId"],
        "instructions": instructions,
        "input": history,
    }
    CanonicalResponseRequest.model_validate(request)
    sent: list[Json] = []
    decisions: list[Any] = []

    def credential(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"

    def upstream(wire: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(wire.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            if case in {"reopen", "closed-user", "closed-prefix"}:
                with pytest.raises(FidelityError) as caught:
                    await router.create(
                        request, CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
                    )
                assert caught.value.phase == "request"
                assert str(caught.value) == (
                    "Canonical mapping is unsupported ($.input: split assistantMessageId group)"
                )
                assert [
                    issue.model_dump(by_alias=True, exclude_unset=True)
                    for issue in caught.value.issues
                ] == [
                    {
                        "path": "$.input",
                        "feature": "split assistantMessageId group",
                        "fidelity": "unsupported",
                    }
                ]
                assert sent == decisions == []
            else:
                await router.create(
                    request, CallOptions(fidelity=policy, on_fidelity_decision=decisions.append)
                )
                assert len(sent) == len(decisions) == 1
                assert decisions[0].fidelity == "native"
                first = {"type": "thinking", "thinking": "own A", "signature": "SIG-A"}
                last = {"type": "thinking", "thinking": "own A tail", "signature": "SIG-A-TAIL"}
                expected: list[Json] = [{"role": "assistant", "content": [first]}]
                if case in {"adjacent", "prefix-pair"}:
                    expected[0]["content"].append(last)
                if case != "adjacent":
                    expected.extend(
                        [
                            {"role": "user", "content": [{"type": "text", "text": "Continue."}]},
                            {
                                "role": "assistant",
                                "content": [{"type": "redacted_thinking", "data": "REDACTED-B"}],
                            },
                        ]
                    )
                assert sent[0]["messages"] == expected
