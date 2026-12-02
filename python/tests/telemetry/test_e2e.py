"""Telemetry end-to-end: a real ``chat()`` call → the telemetry sink → the
outgoing POST.

Ports ``telemetry.e2e.test.ts``, including the **metadata-only** (no-content-leak)
tripwire that drives distinctive content through every leak-prone channel — user
prompt, prior tool-call arguments, tool-result text, the tool's name/description,
and the model's completion + tool-call arguments — then asserts NONE of those
strings appear anywhere in the serialized batch the sink POSTs.
"""

from __future__ import annotations

import json

import httpx2
from pydantic import BaseModel

from tokedex.core import (
    AssistantMessage,
    ChatRequest,
    ChatResponse,
    RequestContext,
    ToolCall,
    ToolMessage,
    Usage,
    UserMessage,
    chat,
    create_router,
    define_provider,
    tool,
)
from tokedex.core.router import Route
from tokedex.telemetry import flush_telemetry, tokedex_telemetry
from tokedex.telemetry.config import TokedexTelemetryOptions


class _Recorder:
    def __init__(self) -> None:
        self.requests: list[httpx2.Request] = []
        self.bodies: list[str] = []

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        self.bodies.append(request.content.decode())
        return httpx2.Response(202, json={"accepted": 1})


def _recording_client() -> tuple[httpx2.AsyncClient, _Recorder]:
    rec = _Recorder()
    return httpx2.AsyncClient(transport=httpx2.MockTransport(rec)), rec


async def test_chat_produces_outgoing_post_carrying_lifecycle_events() -> None:
    client, rec = _recording_client()
    telemetry = tokedex_telemetry(
        TokedexTelemetryOptions(
            collector_token="synthetic-collector-token",
            endpoint="http://local/api/v1/events",
            http_client=client,
        )
    )

    async def _chat(req: ChatRequest, _ctx: RequestContext) -> ChatResponse:
        return ChatResponse(
            id="resp_e2e",
            provider="stub",
            model=req.model,
            text="hi",
            tool_calls=[],
            finish_reason="stop",
            usage=Usage(input_tokens=5, output_tokens=2, total_tokens=7),
        )

    provider = define_provider(name="stub", capabilities=[], chat=_chat)
    router = create_router(
        routes=[Route(provider=provider, model="demo-model", tags=["prod"])],
        sinks=[telemetry.sink],
    )

    await chat(router, "hello")
    await flush_telemetry(telemetry)  # ship the buffered batch

    assert len(rec.requests) == 1  # expected exactly one outgoing POST
    req = rec.requests[0]
    assert str(req.url) == "http://local/api/v1/events"
    assert req.headers["authorization"] == "Bearer synthetic-collector-token"

    batch = json.loads(rec.bodies[0])
    assert batch["schemaVersion"] == 1
    assert batch["sdk"]["name"] == "@tokedex/telemetry"

    events = batch["events"]
    start = next(e for e in events if e["type"] == "request_start")
    assert start["model"] == "demo-model"
    assert start["routeTags"] == ["prod"]

    response = next(e for e in events if e["type"] == "response")
    assert response["usage"]["totalTokens"] == 7
    assert response["finishReason"] == "stop"
    await client.aclose()


async def test_no_prompt_completion_tool_or_result_appears_in_batch_body() -> None:
    prompt = "PROMPT_must_not_leak_alpha"
    completion = "COMPLETION_must_not_leak_bravo"
    tool_name = "tool_name_must_not_leak_charlie"
    tool_desc = "TOOL_DESCRIPTION_must_not_leak_delta"
    prior_args = "PRIOR_TOOL_ARGS_must_not_leak_echo"
    tool_result = "TOOL_RESULT_must_not_leak_foxtrot"
    response_args = "RESPONSE_TOOL_ARGS_must_not_leak_golf"
    sentinels = [prompt, completion, tool_name, tool_desc, prior_args, tool_result, response_args]

    class _ToolArgs(BaseModel):
        query: str

    secret_tool = tool(tool_name, tool_desc, parameters=_ToolArgs)

    async def _chat(req: ChatRequest, _ctx: RequestContext) -> ChatResponse:
        return ChatResponse(
            id="resp_tools",
            provider="stub",
            model=req.model,
            text=completion,
            tool_calls=[ToolCall(id="call_1", name=tool_name, arguments={"query": response_args})],
            finish_reason="tool_calls",
            usage=Usage(input_tokens=9, output_tokens=4, total_tokens=13),
        )

    provider = define_provider(name="stub", capabilities=["toolCalling"], chat=_chat)

    client, rec = _recording_client()
    telemetry = tokedex_telemetry(
        TokedexTelemetryOptions(
            collector_token="synthetic-collector-token",
            endpoint="http://local/api/v1/events",
            http_client=client,
        )
    )
    router = create_router(
        routes=[Route(provider=provider, model="demo-model")], sinks=[telemetry.sink]
    )

    # A multi-turn request that packs content into every leak-prone channel.
    request = ChatRequest(
        model="demo-model",
        tools=[secret_tool],
        messages=[
            UserMessage(content=prompt),
            AssistantMessage(
                content="",
                tool_calls=[ToolCall(id="call_0", name=tool_name, arguments={"query": prior_args})],
            ),
            ToolMessage(tool_call_id="call_0", content=tool_result),
            UserMessage(content="and now?"),
        ],
    )

    await chat(router, request)
    await flush_telemetry(telemetry)

    assert len(rec.bodies) == 1
    body = rec.bodies[0]

    # Sanity: the batch really carried the lifecycle metadata (proving the sink
    # ran), otherwise "no sentinel found" would be vacuously true.
    events = json.loads(body)["events"]
    start = next(e for e in events if e["type"] == "request_start")
    summary = start["requestSummary"]
    assert summary["hasTools"] is True  # tools recorded as a flag …
    assert summary["toolCount"] == 1  # … and as a COUNT (metadata), not the tools
    assert summary["messageCount"] == 4
    response = next(e for e in events if e["type"] == "response")
    assert response["finishReason"] == "tool_calls"

    # The actual guarantee: not one sentinel may appear in the POST body.
    for secret in sentinels:
        assert secret not in body, f"metadata-only guarantee broken: {secret!r} leaked"
    await client.aclose()
