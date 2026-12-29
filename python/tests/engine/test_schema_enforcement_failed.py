"""A Messages turn that never matched its schema, as each client API and the tool loops see it."""

from __future__ import annotations

import copy
import json
from collections.abc import AsyncGenerator, Callable
from typing import Any

import httpx2
import pytest
from pydantic import BaseModel
from tests.engine.support import GENERIC_AUTHORITY, omit_installed_router_rows, on_responses

from tokedex import AsyncRouter, run_tools, stream_tools
from tokedex.catalogue import load_runtime
from tokedex.core import tool
from tokedex.core.errors import NetworkError
from tokedex.core.ir import FidelityError, FidelityPolicy, create_in_memory_continuation_lease_store
from tokedex.engine.runtime import ContinuationOptions
from tokedex.engine.state import create_in_memory_response_continuation_store

Json = dict[str, Any]
CHAT = "openai.chat-completions"
RESPONSES = "openai.responses"
MESSAGES = "anthropic.messages"
GOOGLE = "google.generate-content"
POLICIES: list[FidelityPolicy | None] = ["strict", "best_effort", None]
MODEL = "fixture-fallback"
FAILED = "schema_enforcement_failed"
ISSUE = {
    "path": "$.termination",
    "feature": "Anthropic schema_enforcement_failed",
    "fidelity": "unsupported",
    "reason": "The output never matched the request's schema, so the whole turn must be discarded, "
    "including any tool call in it. The turn was billed.",
}


def _messages_member(member: Json) -> None:
    member.update(
        providerId="anthropic",
        providerApiId="anthropic-messages",
        providerApiOrigin="https://api.anthropic.com",
        trustedImplementationId="anthropic.direct",
        adapterManifestRef={"adapterId": "anthropic.messages", "adapterVersion": "1.0.0"},
        providerTenantId="anthropic-default",
        credentialResolverRef={"kind": "environment", "reference": "ANTHROPIC_API_KEY"},
    )
    member.pop("nativeBatchTransport", None)


def _on_messages(operation: Json) -> None:
    operation.update(
        providerDialectId=MESSAGES,
        nativeOperationId="anthropic.messages.create",
        authProfileId="anthropic.api-key",
        requestContractId="anthropic.messages.request.v2",
        responseContractId="anthropic.messages.response.v1",
        streamContractId="anthropic.messages.stream.v1",
        replayContractId="anthropic.messages.replay.v1",
        errorContractId="anthropic.messages.error.v1",
        continuationDomainId="anthropic.messages.conversation",
        effectiveBehaviorBindings=[
            {"behaviorContractId": identifier, "parameterBindings": []}
            for identifier in (
                "behavior.chat.history.v1",
                "behavior.anthropic.messages.function-roundtrip.v1",
                "behavior.anthropic.messages.streaming.v1",
            )
        ]
        + [
            {
                "behaviorContractId": "chat.output.json-schema",
                "parameterBindings": [
                    {
                        "parameterId": "control.honoring",
                        "parameterDomainId": "domain.control.honoring.exact.v1",
                    }
                ],
            }
        ],
    )
    operation["fidelityAdmission"] = {
        "defaultMode": "best_effort",
        "requestModes": ["strict", "best_effort"],
        "degradationDecisions": [],
    }
    operation.pop("reviewedDegradationApprovals", None)


def _authority(client: str, wires: dict[str, str]) -> Json:
    """The generic authority with one client API, and each invented member on the given wire."""
    authority: Json = json.loads(GENERIC_AUTHORITY.read_text())

    def on(wire: str, operation: Json) -> Json:
        if wire == MESSAGES:
            _on_messages(operation)
            return operation
        moved = on_responses(operation)
        moved["operationId"] = operation["operationId"]
        return moved

    for member in authority["deployments"]:
        wire = wires[member["deploymentId"]]
        if wire == MESSAGES:
            _messages_member(member)
        member["operations"] = [on(wire, operation) for operation in member["operations"]]
    for group in authority["deploymentGroups"]:
        wire = wires[group["deploymentIds"][0]]
        group["clientDialectId"] = client
        group["projectionContract"]["clientDialectId"] = client
        group["operations"] = [on(wire, operation) for operation in group["operations"]]
        group["capabilities"] = [
            "conversation.history",
            "output.json-schema",
            "streaming.lifecycle",
            "tools.function-roundtrip",
        ]
    return authority


@pytest.fixture
def serve(monkeypatch: pytest.MonkeyPatch) -> Callable[[Json], None]:
    runtime = load_runtime()
    omit_installed_router_rows(monkeypatch)

    def install(authority: Json) -> None:
        installed = {**runtime, "compiled": authority}
        monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(installed))

    return install


MESSAGES_WIRE = {"fixture-alpha": MESSAGES, "fixture-beta": MESSAGES}
TEXT: Json = {"type": "text", "text": '{"city":"Oslo"}'}
COMPLETED: Json = {"type": "tool_use", "id": "toolu_first", "name": "weather", "input": {"city": 1}}


def _message(content: list[Json], stop: str) -> Json:
    return {
        "id": "msg_fixture",
        "type": "message",
        "role": "assistant",
        "model": "fixture-upstream",
        "content": content,
        "stop_reason": stop,
        "stop_sequence": None,
        "usage": {"input_tokens": 7, "output_tokens": 5},
    }


def _packets(stop: str, *, calls: bool) -> list[Json]:
    """Text, then with ``calls`` a completed call, then one the ending interrupted."""
    start = {**_message([], stop), "stop_reason": None}
    packets: list[Json] = [
        {"type": "message_start", "message": start},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": TEXT["text"]},
        },
        {"type": "content_block_stop", "index": 0},
    ]
    for index, identity, arguments, stops in (
        (1, "toolu_first", '{"city":1}', True),
        (2, "toolu_cut", '{"ci', False),
    ):
        if not calls:
            continue
        block: Json = {"type": "tool_use", "id": identity, "name": "weather", "input": {}}
        delta = {"type": "input_json_delta", "partial_json": arguments}
        packets.append({"type": "content_block_start", "index": index, "content_block": block})
        packets.append({"type": "content_block_delta", "index": index, "delta": delta})
        if stops:
            packets.append({"type": "content_block_stop", "index": index})
    return [
        *packets,
        {
            "type": "message_delta",
            "delta": {"stop_reason": stop, "stop_sequence": None},
            "usage": {"output_tokens": 5},
        },
        {"type": "message_stop"},
    ]


def _responses_packets() -> list[Json]:
    """The same completed call from a Responses provider."""
    call = {
        "type": "function_call",
        "id": "fc_first",
        "call_id": "call_first",
        "name": "weather",
        "arguments": '{"city":1}',
        "status": "completed",
    }
    response = {"id": "resp_up", "object": "response", "model": "fixture", "created_at": 1}
    events: list[Json] = [
        {"type": "response.created", "response": {**response, "status": "in_progress"}},
        {"type": "response.output_item.added", "item": {**call, "arguments": ""}},
        {"type": "response.function_call_arguments.delta", "delta": call["arguments"]},
        {"type": "response.function_call_arguments.done", "arguments": call["arguments"]},
        {"type": "response.output_item.done", "item": call},
        {"type": "response.completed", "response": {**response, "status": "completed"}},
    ]
    for number, event in enumerate(events):
        event["sequence_number"] = number
        if "response" in event:
            done = event["type"] == "response.completed"
            event["response"].update(
                output=[call] if done else [],
                usage={"input_tokens": 7, "output_tokens": 5, "total_tokens": 12},
            )
            continue
        event["output_index"] = 0
        if "item" not in event:
            event["item_id"] = call["id"]
    return events


class _Body(httpx2.AsyncByteStream):
    """One SSE packet per read, so a packet is read only once the last one's events are taken."""

    def __init__(
        self, packets: list[Json], ending: Callable[[], None] | None, broken: bool
    ) -> None:
        self.packets, self.ending, self.broken = packets, ending, broken

    async def __aiter__(self) -> AsyncGenerator[bytes, None]:
        for packet in self.packets:
            if packet["type"] in {"message_delta", "response.completed"}:
                if self.ending is not None:
                    self.ending()
                if self.broken:
                    raise httpx2.ReadError("fixture transport failure")
            yield f"event: {packet['type']}\ndata: {json.dumps(packet)}\n\n".encode()

    async def aclose(self) -> None:
        return None


class _Upstream:
    """Serves one turn on whichever wire each request arrives on."""

    def __init__(self, stop: str = FAILED, *, calls: bool = True) -> None:
        self.stop, self.calls = stop, calls
        self.sent: list[Json] = []
        self.unavailable: set[str] = set()
        self.ending: Callable[[], None] | None = None
        self.broken = False

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        self.sent.append(body)
        if body["model"] in self.unavailable:
            error = {"type": "overloaded_error", "message": "busy"}
            return httpx2.Response(529, json={"type": "error", "error": error})
        if body.get("stream"):
            packets = (
                _packets(self.stop, calls=self.calls)
                if request.url.path == "/v1/messages"
                else _responses_packets()
            )
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                stream=_Body(packets, self.ending, self.broken),
            )
        content = [TEXT, *([COMPLETED] if self.calls else [])]
        return httpx2.Response(200, json=_message(content, self.stop))


PARAMETERS: Json = {
    "type": "object",
    "properties": {"city": {"type": "integer"}},
    "required": ["city"],
    "additionalProperties": False,
}
STRICT_TOOL: Json = {
    "type": "function",
    "name": "weather",
    "parameters": PARAMETERS,
    "strict": True,
}


class _Harness:
    def __init__(self, client: str, upstream: _Upstream) -> None:
        self.client, self.upstream = client, upstream
        self.events: list[Json] = []
        self.leases: list[Json] = []
        self.commits: list[Any] = []
        # What the caller had when the upstream sent its ending.
        self.taken: list[Json] = []
        self.before_ending: list[Json] = []
        upstream.ending = lambda: self.before_ending.extend(self.taken)

        store = create_in_memory_response_continuation_store()
        leases = create_in_memory_continuation_lease_store()
        commit, put = store.commit, leases.put

        async def committed(record: Any) -> None:
            self.commits.append(record)
            await commit(record)

        async def leased(lease: Json) -> None:
            self.leases.append(lease)
            await put(lease)

        setattr(store, "commit", committed)
        setattr(leases, "put", leased)
        self.http = httpx2.AsyncClient(transport=httpx2.MockTransport(upstream))
        self.router = AsyncRouter(
            credentials={"ANTHROPIC_API_KEY": "fixture", "OPENAI_API_KEY": "fixture"},
            http_client=self.http,
            observer=self.events.append,
            continuation=ContinuationOptions(store=store, lease_store=leases, owner_key="fixture"),
        )

    async def __aenter__(self) -> _Harness:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.router.close()
        await self.http.aclose()

    async def ask(
        self,
        *,
        stream: bool,
        policy: FidelityPolicy | None = None,
        model: str = MODEL,
        **extra: Any,
    ) -> list[Json]:
        """One request with a strict tool (on Google, a JSON schema) as its public JSON."""
        options: Json = {"model": model, "fidelity": policy, **extra}
        resource: Any
        if self.client == CHAT:
            resource = self.router.chat.completions
            function = {key: value for key, value in STRICT_TOOL.items() if key != "type"}
            options["messages"] = [{"role": "user", "content": "weather?"}]
            options["tools"] = [{"type": "function", "function": function}]
        elif self.client == RESPONSES:
            resource = self.router.responses
            options.update(input="weather?", tools=[STRICT_TOOL])
        elif self.client == MESSAGES:
            resource = self.router.messages
            options["messages"] = [{"role": "user", "content": "weather?"}]
            options["max_tokens"] = 64
            options["tools"] = [{"name": "weather", "input_schema": PARAMETERS, "strict": True}]
        else:
            resource = self.router.generate_content
            options["contents"] = [{"role": "user", "parts": [{"text": "weather?"}]}]
            options["extra_body"] = {
                "generationConfig": {
                    "responseMimeType": "application/json",
                    "responseJsonSchema": PARAMETERS,
                }
            }
        if not stream:
            return [
                (await resource.create(**options)).model_dump(exclude_unset=True, by_alias=True)
            ]
        async with resource.stream(**options) as events:
            async for event in events:
                self.taken.append(event.model_dump(exclude_unset=True, by_alias=True))
        return self.taken

    def observed(self, stage: str) -> list[Json]:
        return [event for event in self.events if event["stage"] == stage]


def _completed_calls(events: list[Json]) -> list[Json]:
    """The events after which a caller may run a call."""
    return [
        event
        for event in events
        if event.get("type") == "response.function_call_arguments.done"
        or (
            event.get("type") == "response.output_item.done"
            and event["item"]["type"] == "function_call"
        )
        or any(
            "functionCall" in part
            for candidate in event.get("candidates", [])
            for part in candidate.get("content", {}).get("parts", [])
        )
        or any(choice.get("finish_reason") for choice in event.get("choices", []))
    ]


@pytest.mark.parametrize("calls", [True, False])
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("client", [CHAT, RESPONSES, GOOGLE])
async def test_a_translated_failed_turn_ends_as_one_billed_refusal(
    serve: Callable[[Json], None],
    client: str,
    policy: FidelityPolicy | None,
    stream: bool,
    calls: bool,
) -> None:
    serve(_authority(client, MESSAGES_WIRE))
    async with _Harness(client, _Upstream(calls=calls)) as harness:
        if not calls:
            events = await harness.ask(stream=stream, policy=policy)
            last = events[-1]
            assert "Oslo" in str(events)
            if client == GOOGLE:
                candidate = last["candidates"][0]
                assert candidate["finishReason"] == "MAX_TOKENS"
                assert candidate["finishMessage"].startswith(FAILED)
            else:
                assert last["x-tokedex-fidelity-v1"]["degradations"][-1]["source"] == FAILED
                if client == RESPONSES:
                    response = last["response"] if stream else last
                    assert response["incomplete_details"]["reason"] == "max_output_tokens"
                    await harness.router.responses.create(
                        model=MODEL, input="Again", previous_response_id=response["id"], store=False
                    )
                    history = str(harness.upstream.sent[-1]["messages"])
                    assert "weather?" in history and "Again" in history and "Oslo" not in history
                else:
                    assert "length" in str(events)
            assert len(harness.upstream.sent) == (2 if client == RESPONSES else 1)
            return
        with pytest.raises(FidelityError) as caught:
            await harness.ask(stream=stream, policy=policy)
        assert [
            issue.model_dump(by_alias=True, exclude_none=True) for issue in caught.value.issues
        ] == [ISSUE]
        # The second member is never tried, and the one turn is observed with its usage.
        assert len(harness.upstream.sent) == 1
        (completion,) = harness.observed("completion")
        (response,) = completion["result"]["responses"]
        assert response["usage"]["inputTokens"] == 7 and response["usage"]["outputTokens"] == 5
        assert harness.commits == []
        assert _completed_calls(harness.taken) == []
        if not stream:
            assert harness.leases == []


@pytest.mark.parametrize("stop", [FAILED, "max_tokens"])
async def test_a_messages_caller_reads_the_turn_as_anthropic_sent_it(
    serve: Callable[[Json], None], stop: str
) -> None:
    serve(_authority(MESSAGES, MESSAGES_WIRE))
    async with _Harness(MESSAGES, _Upstream(stop)) as harness:
        events = await harness.ask(stream=True)
    blocks = [(event["type"], event.get("index")) for event in events]
    assert blocks == [
        ("message_start", None),
        ("content_block_start", 0),
        ("content_block_delta", 0),
        ("content_block_stop", 0),
        ("content_block_start", 1),
        ("content_block_delta", 1),
        ("content_block_stop", 1),
        ("content_block_start", 2),
        ("content_block_delta", 2),
        ("message_delta", None),
        ("message_stop", None),
    ]
    assert events[7]["content_block"]["id"] == "toolu_cut"
    assert events[8]["delta"]["partial_json"] == '{"ci'
    assert events[-2]["delta"]["stop_reason"] == stop
    assert "x-tokedex-fidelity-v1" not in events[-2]


async def test_a_failed_turn_leaves_no_continuation_for_a_messages_caller(
    serve: Callable[[Json], None],
) -> None:
    serve(_authority(MESSAGES, MESSAGES_WIRE))
    async with _Harness(MESSAGES, _Upstream()) as harness:
        (message,) = await harness.ask(stream=False)
        assert message["stop_reason"] == FAILED and message["content"][-1] == COMPLETED
        assert harness.leases == []
    async with _Harness(MESSAGES, _Upstream("max_tokens")) as harness:
        await harness.ask(stream=False)
        assert [lease["keys"][0]["callId"] for lease in harness.leases] == ["toolu_first"]


@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("client", [CHAT, RESPONSES])
async def test_a_cut_off_call_at_max_tokens_stays_an_ordinary_incomplete_reply(
    serve: Callable[[Json], None], client: str, policy: FidelityPolicy | None
) -> None:
    serve(_authority(client, MESSAGES_WIRE))
    async with _Harness(client, _Upstream("max_tokens")) as harness:
        events = await harness.ask(stream=True, policy=policy)
    if client == CHAT:
        reasons = [
            choice["finish_reason"]
            for event in events
            for choice in event["choices"]
            if choice.get("finish_reason")
        ]
        assert reasons == ["length"]
        return
    final = events[-1]["response"]
    assert events[-1]["type"] == "response.incomplete"
    assert final["incomplete_details"] == {"reason": "max_output_tokens"}
    assert [item["type"] for item in final["output"]] == ["message", "function_call"]
    assert [event["output_index"] for event in _completed_calls(events)] == [1, 1]
    # What the hold kept back comes out in the order it arrived.
    numbers = [event["sequence_number"] for event in events]
    assert numbers == sorted(set(numbers))


@pytest.mark.parametrize("client", [RESPONSES, GOOGLE])
async def test_only_a_messages_wire_holds_a_completed_call_back(
    serve: Callable[[Json], None], client: str
) -> None:
    serve(_authority(client, MESSAGES_WIRE))
    async with _Harness(client, _Upstream("max_tokens")) as harness:
        await harness.ask(stream=True)
        assert harness.before_ending != [] and _completed_calls(harness.before_ending) == []
        assert _completed_calls(harness.taken) != []

    # The same request on another wire hands its call over at once.
    serve(_authority(client, {"fixture-alpha": RESPONSES, "fixture-beta": RESPONSES}))
    async with _Harness(client, _Upstream()) as harness:
        await harness.ask(stream=True)
        assert _completed_calls(harness.before_ending) == _completed_calls(harness.taken) != []


async def test_a_failover_to_another_wire_ends_the_hold(serve: Callable[[Json], None]) -> None:
    authority = _authority(RESPONSES, {"fixture-alpha": MESSAGES, "fixture-beta": RESPONSES})
    groups = {group["groupId"]: group for group in authority["deploymentGroups"]}
    del groups["fixture-fallback"]
    groups["fixture-alpha"]["routing"]["fallbackRules"] = [
        {"failureClassId": "provider-unavailable", "fallbackGroupIds": ["fixture-beta"]}
    ]
    groups["fixture-alpha"]["routing"]["maxRequestNativeAttempts"] = 2
    authority["deploymentGroups"] = list(groups.values())
    serve(authority)
    upstream = _Upstream()
    upstream.unavailable.add("fixture-alpha")
    async with _Harness(RESPONSES, upstream) as harness:
        await harness.ask(stream=True, model="fixture-alpha")
        assert [body["model"] for body in upstream.sent] == ["fixture-alpha", "fixture-beta"]
        assert _completed_calls(harness.before_ending) == _completed_calls(harness.taken) != []


@pytest.mark.parametrize("client", [RESPONSES, GOOGLE])
async def test_a_broken_stream_drops_the_held_call(
    serve: Callable[[Json], None], client: str
) -> None:
    serve(_authority(client, MESSAGES_WIRE))
    upstream = _Upstream()
    upstream.broken = True
    async with _Harness(client, upstream) as harness:
        with pytest.raises(NetworkError):
            await harness.ask(stream=True)
        assert _completed_calls(harness.taken) == []
        observed = [event["event"]["event"]["type"] for event in harness.observed("chunk")]
        assert "response.function_call_arguments.done" in observed


@pytest.mark.parametrize("client", [RESPONSES, GOOGLE])
async def test_the_hold_is_bounded_and_its_overflow_is_not_retried(
    serve: Callable[[Json], None], client: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("tokedex.engine.schema_failure.MAX_BUFFERED_STREAM_BYTES", 16)
    serve(_authority(client, MESSAGES_WIRE))
    async with _Harness(client, _Upstream()) as harness:
        with pytest.raises(FidelityError) as caught:
            await harness.ask(stream=True)
        assert caught.value.issues[0].path == "$.stream"
        assert len(harness.upstream.sent) == 1


class Weather(BaseModel):
    city: int


@pytest.mark.parametrize("calls", [True, False])
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("policy", POLICIES)
@pytest.mark.parametrize("client", [CHAT, RESPONSES, MESSAGES, GOOGLE])
async def test_a_tool_loop_ends_with_the_refusal_and_runs_nothing(
    serve: Callable[[Json], None],
    client: str,
    policy: FidelityPolicy | None,
    stream: bool,
    calls: bool,
) -> None:
    serve(_authority(client, MESSAGES_WIRE))
    ran: list[Weather] = []
    steps: list[Any] = []
    weather = tool("weather", "Weather.", parameters=Weather, execute=ran.append)
    events: list[str] = []
    async with _Harness(client, _Upstream(calls=calls)) as harness:
        options: Json = {
            "model": MODEL,
            "tools": [weather],
            "client_dialect_id": client,
            "fidelity": policy,
            "on_step": steps.append,
        }
        if not calls:
            if stream:
                results = [
                    event.result
                    async for event in stream_tools(harness.router, "weather?", **options)
                    if event.type == "run.completed"
                ]
                result = results[0]
            else:
                result = await run_tools(harness.router, "weather?", **options)
            assert result.final_response.finish_reason == "length"
            assert FAILED in str(result.final_response.fidelity)
            assert "Oslo" not in str(result.messages)
            assert not ran and len(harness.upstream.sent) == 1
            return
        with pytest.raises(FidelityError) as caught:
            if stream:
                async for event in stream_tools(harness.router, "weather?", **options):
                    events.append(event.type)
            else:
                await run_tools(harness.router, "weather?", **options)
        assert caught.value.issues[0].reason == ISSUE["reason"]
        assert ran == [] and steps == []
        assert set(events) <= {"model.started", "model.delta"}
        assert len(harness.upstream.sent) == 1
        assert len(harness.observed("completion")) == 1


@pytest.mark.parametrize("stream", [False, True])
async def test_a_tool_loop_through_a_gateway_ends_with_the_refusal(stream: bool) -> None:
    weather = tool(
        "weather", "Weather.", parameters=Weather, execute=lambda _: pytest.fail("a call ran")
    )
    options: Json = {
        "model": MODEL,
        "tools": [weather],
        "client_dialect_id": MESSAGES,
        "max_output_tokens": 64,
    }
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(_Upstream())) as http,
        AsyncRouter(
            base_url="https://gateway.invalid", api_key="fixture", http_client=http
        ) as router,
    ):
        with pytest.raises(FidelityError) as caught:
            if stream:
                async for _ in stream_tools(router, "weather?", **options):
                    pass
            else:
                await run_tools(router, "weather?", **options)
    assert caught.value.issues[0].reason == ISSUE["reason"]


async def test_responses_parse_never_reads_a_failed_turn(serve: Callable[[Json], None]) -> None:
    serve(_authority(RESPONSES, MESSAGES_WIRE))
    async with _Harness(RESPONSES, _Upstream(calls=False)) as harness:
        result = await harness.router.responses.parse(
            model=MODEL, input="weather?", text_format=Weather, store=False
        )
        assert result.status == "incomplete" and result.output_parsed is None
