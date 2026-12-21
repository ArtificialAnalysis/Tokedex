"""Native public tool handles retain signed provider history under shared ownership."""

from __future__ import annotations

import base64
import copy
import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import omit_installed_router_rows

from tokedex import Router, RouterContinuationOptions
from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core.ir import FidelityError, create_in_memory_continuation_lease_store
from tokedex.engine.errors import GatewayError
from tokedex.engine.state import create_in_memory_response_continuation_store
from tokedex.engine.tool_custody import supports
from tokedex.sdk.wire import ChatMessageParam, MessageParam

Json = dict[str, Any]


@pytest.mark.parametrize("dialect", ["openai.chat-completions", "anthropic.messages"])
@pytest.mark.parametrize("streaming", [False, True])
def test_owned_tool_handles_restore_native_state_across_clients(
    monkeypatch: pytest.MonkeyPatch, dialect: str, streaming: bool
) -> None:
    runtime = load_runtime()
    compiled = runtime["compiled"]
    group = next(
        group
        for group in compiled["deploymentGroups"]
        if group["enabled"] and group["clientDialectId"] == dialect and supports(group)
    )
    deployment = next(
        row for row in compiled["deployments"] if row["deploymentId"] == group["deploymentIds"][0]
    )
    group.update(publicModelId="fixture-tools", deploymentIds=[deployment["deploymentId"]])
    compiled.update(deploymentGroups=[group], deployments=[deployment], modelGroups=[])
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    sent: list[Json] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        body = {
            "responseId": "fixture-response",
            "modelVersion": deployment["upstreamModelId"],
            "candidates": [
                {
                    "index": 0,
                    "finishReason": "STOP",
                    "content": {
                        "role": "model",
                        "parts": [
                            {
                                "functionCall": {"name": "lookup", "args": {"key": "value"}},
                                "thoughtSignature": "U0lHTkVE",
                            },
                            {"text": "", "thoughtSignature": "Q0xPU0U="},
                        ]
                        if len(sent) == 1
                        else [{"text": "done"}],
                    },
                }
            ],
            "usageMetadata": {
                "promptTokenCount": 3,
                "candidatesTokenCount": 2,
                "totalTokenCount": 5,
            },
        }
        return (
            httpx2.Response(
                200,
                text="data: " + json.dumps(body) + "\n\n",
                headers={"content-type": "text/event-stream"},
            )
            if streaming
            else httpx2.Response(200, json=body)
        )

    store = create_in_memory_response_continuation_store()
    leases = create_in_memory_continuation_lease_store()
    schema: Json = {
        "type": "object",
        "properties": {
            "key": {"type": "string"},
            "optional": {"type": "string", "default": "declared"},
        },
        "required": ["key"],
    }
    with httpx2.Client(transport=httpx2.MockTransport(respond)) as client:

        def router(owner: str) -> Router:
            return Router(
                credentials=lambda name: (
                    None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"
                ),
                http_client=client,
                continuation=RouterContinuationOptions(
                    store=store, lease_store=leases, owner_key=owner
                ),
            )

        with router("fixture-owner") as first:
            call_id = ""
            arguments = ""
            if dialect == "openai.chat-completions":
                chat_messages: list[ChatMessageParam] = [{"role": "user", "content": "hello"}]
                if streaming:
                    with first.chat.completions.stream(
                        model="fixture-tools",
                        messages=chat_messages,
                        tools=[
                            {
                                "type": "function",
                                "function": {"name": "lookup", "parameters": schema},
                            }
                        ],
                    ) as events:
                        for event in events:
                            choices = event.typed()["choices"]
                            for fragment in (
                                choices[0]["delta"].get("tool_calls", []) if choices else []
                            ):
                                identity = fragment.get("id")
                                if isinstance(identity, str):
                                    call_id = identity
                                function = fragment.get("function")
                                if function is not None:
                                    text = function.get("arguments")
                                    if isinstance(text, str):
                                        arguments += text
                else:
                    response = first.chat.completions.create(
                        model="fixture-tools",
                        messages=chat_messages,
                        tools=[
                            {
                                "type": "function",
                                "function": {"name": "lookup", "parameters": schema},
                            }
                        ],
                    )
                    calls = response.choices[0].message.tool_calls
                    assert calls and calls[0].type == "function"
                    call = calls[0]
                    call_id, arguments = call.id, call.function.arguments
            else:
                message_messages: list[MessageParam] = [{"role": "user", "content": "hello"}]
                if streaming:
                    with first.messages.stream(
                        model="fixture-tools",
                        messages=message_messages,
                        max_tokens=64,
                        tools=[{"name": "lookup", "input_schema": schema}],
                    ) as events:
                        for event in events:
                            if (
                                event.type == "content_block_start"
                                and event.content_block is not None
                                and event.content_block.type == "tool_use"
                            ):
                                call_id = event.content_block.id
                            if (
                                event.type == "content_block_delta"
                                and event.delta is not None
                                and event.delta.type == "input_json_delta"
                            ):
                                arguments += event.delta.partial_json or ""
                else:
                    response = first.messages.create(
                        model="fixture-tools",
                        messages=message_messages,
                        max_tokens=64,
                        tools=[{"name": "lookup", "input_schema": schema}],
                    )
                    tool = response.content[0]
                    assert tool.type == "tool_use"
                    call_id, arguments = tool.id, json.dumps(tool.input)
        assert call_id.startswith("tokedex_public_tool_")
        assert json.loads(arguments) == {"key": "value"}
        record_id = call_id.removeprefix("tokedex_public_tool_").rsplit("_", 1)[0]
        with router("fixture-owner") as probe, pytest.raises(GatewayError, match="not found"):
            probe.responses.create(
                model="fixture-tools", input="continue", previous_response_id=record_id
            )
        echoed = json.dumps({"optional": "declared", "key": "value"})

        def follow(owner: str, *, edited: bool = False, best_effort: bool = False) -> None:
            with router(owner) as resumed:
                fidelity = "best_effort" if best_effort else "strict"
                if dialect == "openai.chat-completions":
                    history: list[ChatMessageParam] = [
                        {"role": "user", "content": "edited" if edited else "hello"},
                        {
                            "role": "assistant",
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": call_id,
                                    "type": "function",
                                    "function": {"name": "lookup", "arguments": echoed},
                                }
                            ],
                        },
                        {"role": "tool", "tool_call_id": call_id, "content": "done"},
                    ]
                    if streaming:
                        with resumed.chat.completions.stream(
                            model="fixture-tools", messages=history, fidelity=fidelity
                        ) as events:
                            list(events)
                    else:
                        resumed.chat.completions.create(
                            model="fixture-tools", messages=history, fidelity=fidelity
                        )
                else:
                    history_messages: list[MessageParam] = [
                        {"role": "user", "content": "edited" if edited else "hello"},
                        {
                            "role": "assistant",
                            "content": [
                                {
                                    "type": "tool_use",
                                    "id": call_id,
                                    "name": "lookup",
                                    "input": json.loads(echoed),
                                }
                            ],
                        },
                        {
                            "role": "user",
                            "content": [
                                {"type": "tool_result", "tool_use_id": call_id, "content": "done"}
                            ],
                        },
                    ]
                    if streaming:
                        with resumed.messages.stream(
                            model="fixture-tools",
                            messages=history_messages,
                            max_tokens=64,
                            fidelity=fidelity,
                        ) as events:
                            list(events)
                    else:
                        resumed.messages.create(
                            model="fixture-tools",
                            messages=history_messages,
                            max_tokens=64,
                            fidelity=fidelity,
                        )

        with pytest.raises(FidelityError, match="custody"):
            follow("foreign-owner")
        with pytest.raises(FidelityError, match="custody"):
            follow("fixture-owner", edited=True)
        assert len(sent) == 1
        follow("fixture-owner", edited=True, best_effort=True)
        assert "U0lHTkVE" not in json.dumps(sent[-1])
        placeholder = next(
            part["thoughtSignature"]
            for message in sent[-1]["contents"]
            for part in message["parts"]
            if "functionCall" in part
        )
        assert base64.b64decode(placeholder) == b"skip_thought_signature_validator"
        follow("fixture-owner")
    assert len(sent) == 3
    parts = [part for message in sent[-1]["contents"] for part in message["parts"]]
    signed = next(part for part in parts if "functionCall" in part)
    assert signed["thoughtSignature"] == "U0lHTkVE"
    assert signed["functionCall"] == {"name": "lookup", "args": {"key": "value"}}
    assert {"text": "", "thoughtSignature": "Q0xPU0U="} in sent[-1]["contents"][1]["parts"]
    assert call_id not in json.dumps(sent[-1])


async def test_shared_store_reserves_tool_capacity_and_keeps_owned_records_immutable() -> None:
    from dataclasses import replace

    from tokedex.engine.state import StoredContinuation

    clock = [1.0]
    store = create_in_memory_response_continuation_store(max_entries=1, now=lambda: clock[0])
    await store.reserve("owner", "fixture-record", "fixture-reservation", 10)
    with pytest.raises(GatewayError, match="capacity"):
        await store.reserve("owner", "next-record", "next-reservation", 10)
    record = StoredContinuation(
        response_id="fixture-record",
        owner_key="owner",
        revision="fixture",
        model="fixture",
        history=[],
        deployment_id="fixture",
        provider_response_id=None,
        account_digest="fixture",
        operation_id="fixture",
        expires_at=5,
        tool_custody={"visibleHistory": []},
    )
    await store.commit(record)
    await store.release("owner", "fixture-record", "fixture-reservation")
    with pytest.raises(GatewayError, match="immutable"):
        await store.commit(replace(record, history=[{"type": "fixture"}]))
    with pytest.raises(GatewayError, match="capacity"):
        await store.reserve("foreign-owner", "next-record", "next-reservation", 10)
    assert await store.get("owner", "fixture-record") == record
    await store.reserve("owner", "next-record", "next-reservation", 10)
    assert await store.get("owner", "fixture-record") is None
    await store.release("owner", "next-record", "next-reservation")
    await store.commit(record)
    clock[0] = 6
    renewed = replace(record, expires_at=15)
    await store.commit(renewed)
    assert await store.get("owner", "fixture-record") == renewed


async def test_late_parallel_result_restores_ancestor_calls_and_declared_defaults() -> None:
    from tokedex.core.ir import CanonicalResponse
    from tokedex.engine.tool_custody import ToolCustody, restore

    store = create_in_memory_response_continuation_store(now=lambda: 1)
    dialect = "anthropic.messages"
    deployment: Json = {"deploymentId": "fixture", "operation": {"operationId": "fixture"}}
    user: Json = {"type": "message", "role": "user", "content": "hello"}
    schema: Json = {"type": "object", "properties": {"optional": {"default": "declared"}}}
    request: Json = {
        "model": "fixture",
        "input": [user],
        "tools": [{"type": "function", "name": "lookup", "parameters": schema}],
    }

    def response(*calls: str) -> CanonicalResponse:
        from tokedex.codecs.canonical import GOOGLE, decode_response

        return decode_response(
            {
                "responseId": "fixture-response",
                "candidates": [
                    {
                        "finishReason": "STOP",
                        "content": {
                            "role": "model",
                            "parts": [
                                {
                                    "functionCall": {"id": call, "name": "lookup", "args": {}},
                                    "thoughtSignature": "U0lHTkVE",
                                }
                                for call in calls
                            ],
                        },
                    }
                ],
                "usageMetadata": {
                    "promptTokenCount": 1,
                    "candidatesTokenCount": 1,
                    "totalTokenCount": 2,
                },
            },
            GOOGLE,
            "google",
            "fixture",
        )

    first = ToolCustody([user], request, dialect, "owner", "digest", store, 100)
    await first.finalize(response("native-a", "native-b"), deployment, "account", "revision")
    stored = await store.get("owner", first.record_id)
    assert stored is not None and stored.tool_custody is not None
    visible: list[Json] = stored.tool_custody["visibleHistory"]
    a, b = first.calls
    first_result: Json = {
        "type": "function_call_output",
        "callId": a["publicCallId"],
        "output": "a",
    }
    public_second = {**request, "input": [*visible, first_result]}
    native_second, restored = await restore(
        public_second, dialect, "owner", "digest", store, lambda: 1
    )
    assert restored is not None
    second = ToolCustody(
        public_second["input"],
        native_second,
        dialect,
        "owner",
        "digest",
        store,
        100,
        ancestry=[first.record_id],
    )
    await second.finalize(response("native-c"), deployment, "account", "revision")
    descendant = await store.get("owner", second.record_id)
    assert descendant is not None and descendant.tool_custody is not None
    third: list[Json] = copy.deepcopy(descendant.tool_custody["visibleHistory"])
    for item in third:
        if item["type"] == "function_call":
            item["arguments"] = '{"optional":"declared"}'
    third.extend(
        [
            {"type": "function_call_output", "callId": b["publicCallId"], "output": "late b"},
            {
                "type": "function_call_output",
                "callId": second.calls[0]["publicCallId"],
                "output": "c",
            },
        ]
    )
    native, latest = await restore(
        {**request, "input": third}, dialect, "owner", "digest", store, lambda: 1
    )
    assert latest is not None and latest.response_id == second.record_id
    rows: list[Json] = native["input"]
    assert [item["callId"] for item in rows if item["type"] == "function_call_output"] == [
        "native-a",
        "native-b",
        "native-c",
    ]
    assert all(item["arguments"] == "{}" for item in rows if item["type"] == "function_call")
    assert all(
        item["providerState"][0]["signature"] == "U0lHTkVE"
        for item in rows
        if item["type"] == "function_call"
    )
    with pytest.raises(FidelityError, match="duplicate"):
        await restore(
            {**request, "input": [*third, first_result]},
            dialect,
            "owner",
            "digest",
            store,
            lambda: 1,
        )
    with pytest.raises(FidelityError, match="precede current input"):
        await restore(
            {**request, "input": [*descendant.tool_custody["visibleHistory"], user, third[-2]]},
            dialect,
            "owner",
            "digest",
            store,
            lambda: 1,
        )


def test_public_tool_history_reserves_the_shared_record_bound_before_dispatch() -> None:
    from tokedex.engine.tool_custody import ToolCustody

    history: list[Json] = [{"type": "message", "role": "user", "content": "x" * 800_000}]
    custody = ToolCustody(
        history,
        {"model": "fixture", "input": history},
        "anthropic.messages",
        "owner",
        "digest",
        create_in_memory_response_continuation_store(),
        100,
    )
    with pytest.raises(FidelityError, match="bounded record"):
        custody.check()


def test_a_group_without_custody_reads_another_groups_tool_handle_as_a_plain_call_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = load_runtime()
    compiled = runtime["compiled"]
    group = next(
        group
        for group in compiled["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "anthropic.messages"
        and single_wire_operation(group)["providerDialectId"] == "anthropic.messages"
        and not supports(group)
    )
    deployment = next(
        row for row in compiled["deployments"] if row["deploymentId"] == group["deploymentIds"][0]
    )
    group.update(publicModelId="fixture-claude", deploymentIds=[deployment["deploymentId"]])
    compiled.update(deploymentGroups=[group], deployments=[deployment], modelGroups=[])
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    sent: list[Json] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "msg_fixture",
                "type": "message",
                "role": "assistant",
                "model": deployment["upstreamModelId"],
                "content": [{"type": "text", "text": "done"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 3, "output_tokens": 2},
            },
        )

    # A Gemini Group issued this handle; the client then switched to Claude.
    handle = "tokedex_public_tool_00000000-0000-4000-8000-000000000000_0"
    history: list[MessageParam] = [
        {"role": "user", "content": "hello"},
        {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": handle, "name": "lookup", "input": {}}],
        },
        {
            "role": "user",
            "content": [{"type": "tool_result", "tool_use_id": handle, "content": "done"}],
        },
    ]
    with (
        httpx2.Client(transport=httpx2.MockTransport(respond)) as client,
        Router(
            credentials=lambda name: (
                None if name.endswith("_WORKLOAD_IDENTITY") else "obvious-fixture-key"
            ),
            http_client=client,
            continuation=RouterContinuationOptions(
                store=create_in_memory_response_continuation_store(),
                lease_store=create_in_memory_continuation_lease_store(),
                owner_key="fixture-owner",
            ),
        ) as router,
    ):
        router.messages.create(model="fixture-claude", messages=history, max_tokens=64)
    assert [block["id"] for block in sent[0]["messages"][1]["content"]] == [handle]
