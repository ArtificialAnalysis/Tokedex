"""The standalone xAI provider carries custom calls through its native function wire."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

from tokedex.core import ResponseCallOptions, Route, create_router, respond, stream_response
from tokedex.core.errors import ProviderError
from tokedex.core.ir import FidelityError, FidelityPolicy, accumulate_model_invocation_stream
from tokedex.providers.openai_compatible import xai

Json = dict[str, Any]


def native_result(arguments: str) -> Json:
    return {
        "id": "native",
        "model": "fixture-upstream",
        "status": "completed",
        "output": [
            {
                "id": "fn_native",
                "type": "function_call",
                "call_id": "call_fixture",
                "name": "execute",
                "arguments": arguments,
                "status": "completed",
            }
        ],
    }


async def test_public_xai_custom_call_buffer_stream_and_replay_use_one_string_function() -> None:
    sent: list[Json] = []
    text = 'print("hello")\n☃'
    arguments = json.dumps({"input": text}, ensure_ascii=False)
    complete = native_result(arguments)

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        sent.append(body)
        if not body.get("stream"):
            return httpx2.Response(200, json=complete)
        opening: Json = {**complete, "status": "in_progress", "output": []}
        call = complete["output"][0]
        packets: list[Json] = [
            {"type": "response.created", "response": opening},
            {
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {**call, "arguments": "", "status": "in_progress"},
            },
            {
                "type": "response.function_call_arguments.delta",
                "output_index": 0,
                "item_id": "fn_native",
                "delta": arguments[:8],
            },
            {
                "type": "response.function_call_arguments.delta",
                "output_index": 0,
                "item_id": "fn_native",
                "delta": arguments[8:],
            },
            {
                "type": "response.function_call_arguments.done",
                "output_index": 0,
                "item_id": "fn_native",
                "name": "execute",
                "arguments": arguments,
            },
            {"type": "response.output_item.done", "output_index": 0, "item": call},
            {"type": "response.completed", "response": complete},
        ]
        frames = "".join(
            "data: " + json.dumps(packet, ensure_ascii=False) + "\n\n" for packet in packets
        )
        return httpx2.Response(
            200, headers={"content-type": "text/event-stream"}, content=frames.encode()
        )

    request: Json = {
        "model": "public",
        "input": "execute",
        "tools": [{"type": "custom", "name": "execute"}],
        "toolChoice": {"type": "custom", "name": "execute"},
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    provider=xai(api="responses", api_key="fixture", http_client=client),
                    model="fixture-upstream",
                )
            ]
        )
        result = await respond(router, request)
        call = result.responses[0].output[0]
        assert call["type"] == "custom_tool_call" and call["input"] == text
        assert "arguments" not in call and call["callId"] == "call_fixture"
        await respond(
            router,
            {
                **request,
                "input": [
                    call,
                    {"type": "custom_tool_call_output", "callId": "call_fixture", "output": "done"},
                ],
            },
        )
        events = [event async for event in stream_response(router, request)]
    first = sent[0]
    assert first["tools"] == [
        {
            "type": "function",
            "name": "execute",
            "parameters": {
                "type": "object",
                "properties": {"input": {"type": "string"}},
                "required": ["input"],
                "additionalProperties": False,
            },
        }
    ]
    assert first["tool_choice"] == {"type": "function", "name": "execute"}
    assert sent[1]["input"][0]["type"] == "function_call"
    assert json.loads(sent[1]["input"][0]["arguments"]) == {"input": text}
    assert sent[1]["input"][1]["type"] == "function_call_output"
    input_deltas = [
        event.event
        for event in events
        if event.event.type == "response.custom_tool_call_input.delta"
    ]
    assert len(input_deltas) == 1 and input_deltas[0].delta == text
    assert not any(event.event.type == "response.function_call_arguments.delta" for event in events)
    assert [event.event.sequence_number for event in events] == list(range(len(events)))
    terminal = accumulate_model_invocation_stream(events)
    call = terminal.responses[0].output[0]
    assert call["type"] == "custom_tool_call"
    assert call["input"] == text


async def test_public_xai_controls_refuse_or_use_generated_loss_decisions_before_egress() -> None:
    sent: list[Json] = []
    named: Json = {"type": "function", "name": "lookup"}
    function: Json = {**named, "parameters": {"type": "object"}}
    allowed: Json = {"type": "allowed_tools", "mode": "auto"}

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json={"id": "native", "status": "completed", "output": []})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    provider=xai(api="responses", api_key="fixture", http_client=client),
                    model="fixture-upstream",
                )
            ]
        )
        for options in (
            {"metadata": {"fixture": "value"}},
            {"background": True},
            {"reasoning": {"context": "all_turns"}},
            {"tools": [{"type": "local_shell"}]},
            {"tools": [function, {"type": "custom", "name": "lookup"}]},
            {"tools": [function], "toolChoice": {**allowed, "tools": [named]}},
        ):
            for policy in ("strict", "best_effort"):
                if policy == "best_effort" and "metadata" in options:
                    continue
                with pytest.raises(FidelityError):
                    await respond(
                        router,
                        {"model": "public", "input": "hello", **options},
                        ResponseCallOptions(fidelity=policy),
                    )
        assert not sent
        result = await respond(
            router,
            {
                "model": "public",
                "input": "hello",
                "metadata": {"fixture": "value"},
                "reasoning": {"summary": "concise"},
                "maxOutputTokens": 50,
            },
            ResponseCallOptions(fidelity="best_effort"),
        )
    assert "metadata" not in sent[0] and "summary" not in sent[0]["reasoning"]
    assert result.fidelity is not None
    assert {loss.code for loss in result.fidelity.degradations} == {
        "provider.degradation.xai.metadata_omitted",
        "provider.degradation.xai.reasoning_summary_detailed",
    }
    assert any(
        issue.code == "provider.xai.max_output_tokens_not_enforced"
        for issue in result.fidelity.issues or []
    )


@pytest.mark.parametrize("fidelity", ["strict", "best_effort"])
async def test_public_xai_sends_no_auto_choice_or_parallel_switch_without_tools(
    fidelity: FidelityPolicy,
) -> None:
    sent: list[Json] = []
    lists: list[Json] = [{}, {"tools": []}]

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        response: Json = {"id": "resp_1", "model": "fixture", "status": "completed", "output": []}
        if not sent[-1].get("stream"):
            return httpx2.Response(200, json=response)
        created = {"type": "response.created", "response": {**response, "status": "in_progress"}}
        packets = (created, {"type": "response.completed", "response": response})
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="".join(f"data: {json.dumps(packet)}\n\n" for packet in packets),
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = xai(api="responses", api_key="fixture", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        for declared in lists:
            request: Json = {
                "model": "public",
                "input": "Summarise.",
                "toolChoice": "auto",
                "parallelToolCalls": False,
                **declared,
            }
            sent.clear()
            options = ResponseCallOptions(fidelity=fidelity)
            await respond(router, request, options)
            async for _ in stream_response(router, request, options):
                pass
            assert [body.get("stream", False) for body in sent] == [False, True]
            for body in sent:
                assert body.get("tools") == declared.get("tools")
                assert not {"tool_choice", "parallel_tool_calls"} & body.keys()


@pytest.mark.parametrize("arguments", ['{"input":4}', '{"input":"text","extra":true}', "{invalid"])
async def test_public_xai_rejects_a_malformed_custom_function_carrier(arguments: str) -> None:
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(200, json=native_result(arguments))
        )
    ) as client:
        router = create_router(
            routes=[
                Route(
                    provider=xai(api="responses", api_key="fixture", http_client=client),
                    model="fixture-upstream",
                )
            ]
        )
        with pytest.raises(ProviderError):
            await respond(
                router,
                {
                    "model": "public",
                    "input": "hello",
                    "tools": [{"type": "custom", "name": "execute"}],
                },
            )
