"""Public compiled execution preserves the caller's admission boundary."""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path
from typing import Any

import httpx2
import pytest
from pydantic import BaseModel
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex import stream_tools
from tokedex.catalogue import single_wire_operation
from tokedex.core.ir import FidelityDecision, FidelityError
from tokedex.engine.runtime import CallOptions
from tokedex.sdk import AsyncRouter, RouterCustomModel

Json = dict[str, Any]


def _upstream(request: httpx2.Request) -> httpx2.Response:
    return httpx2.Response(
        200,
        json={
            "choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        },
    )


@pytest.mark.parametrize("stream", [False, True])
async def test_strict_request_cannot_be_weakened_by_best_effort_call_options(stream: bool) -> None:
    from tokedex.catalogue import load_runtime

    authority = load_runtime()["compiled"]
    group = next(
        value
        for value in authority["deploymentGroups"]
        if value["enabled"]
        and value["clientDialectId"] == "openai.responses"
        and any(
            rule["degradationId"] == "custom-tool-as-string-function"
            for rule in single_wire_operation(value)["fidelityAdmission"]["degradationDecisions"]
        )
    )
    members = {value["deploymentId"]: value for value in authority["deployments"]}
    credentials = {
        members[key]["credentialResolverRef"]["reference"]: "fixture"
        for key in group["deploymentIds"]
    }
    dispatched: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        dispatched.append(request)
        return _upstream(request)

    request: Json = {
        "model": group["publicModelId"],
        "input": "hello",
        "fidelity": "strict",
        "tools": [{"type": "custom", "name": "lookup"}],
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credentials, http_client=client) as router:
            with pytest.raises(FidelityError):
                if stream:
                    _ = [
                        event
                        async for event in router.stream(
                            request, CallOptions(fidelity="best_effort")
                        )
                    ]
                else:
                    await router.create(request, CallOptions(fidelity="best_effort"))
    assert dispatched == []


@pytest.mark.parametrize("returned", ["accept", "strict", "foreign", "invalid"])
async def test_candidate_admission_is_awaited_and_observation_follows_acceptance(
    returned: str,
) -> None:
    from tokedex.core.errors import ConfigurationError

    entered = asyncio.Event()
    release = asyncio.Event()
    dispatched: list[Json] = []
    observed: list[FidelityDecision] = []

    async def admit(decision: FidelityDecision) -> Any:
        entered.set()
        await release.wait()
        if returned == "strict":
            return decision.model_copy(update={"policy": "strict"})
        if returned == "foreign":
            return decision.model_copy(update={"provider_profile_id": "foreign"})
        if returned == "invalid":
            return {"policy": "strict"}
        return None

    def upstream(request: httpx2.Request) -> httpx2.Response:
        dispatched.append(json.loads(request.content))
        return _upstream(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={},
            custom_models=[RouterCustomModel("fixture", "https://fixture.invalid")],
            http_client=client,
        ) as router:
            task = asyncio.create_task(
                router.chat.completions.create(
                    model="fixture",
                    messages=[{"role": "user", "content": "hello"}],
                    fidelity="best_effort",
                    admit_fidelity=admit,
                    on_fidelity_decision=observed.append,
                )
            )
            await entered.wait()
            assert dispatched == [] and observed == []
            release.set()
            if returned in {"invalid", "foreign"}:
                with pytest.raises(ConfigurationError):
                    await task
                assert dispatched == [] and observed == []
            else:
                response = await task
                assert (
                    response.choices[0].message.content == "ready"
                    and len(dispatched) == len(observed) == 1
                )
                expected = "strict" if returned == "strict" else "best_effort"
                assert observed[0].policy == expected


async def test_streamed_run_retains_the_accepted_policy_on_its_completed_response() -> None:
    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200,
            text='data: {"id":"native-fixture","choices":[{"index":0,"delta":{"content":"ready"},'
            '"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        )

    def strict(value: FidelityDecision) -> FidelityDecision:
        return value.model_copy(update={"policy": "strict"})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={},
            custom_models=[RouterCustomModel("fixture", "https://fixture.invalid")],
            http_client=client,
        ) as router:
            events = [
                event
                async for event in stream_tools(
                    router,
                    "hello",
                    model="fixture",
                    tools=[],
                    admit_fidelity=strict,
                )
            ]
    final = next(event.result.final_response for event in events if event.type == "run.completed")
    assert final.text == "ready" and final.id == "native-fixture"
    fields = final.model_dump(by_alias=True, exclude_unset=True)
    assert not ({"reasoning", "reasoningSignature", "providerMetadata"} & fields.keys())
    assert final.assistant is not None and final.assistant.replay is not None
    assert final.fidelity is not None and final.fidelity.policy == "strict"


@pytest.mark.parametrize("output", [False, True])
async def test_streamed_run_preserves_usage_options_through_tools_and_output(
    monkeypatch: pytest.MonkeyPatch, output: bool
) -> None:
    from tokedex.catalogue import load_runtime
    from tokedex.core.tools import tool

    runtime = load_runtime()
    runtime["compiled"] = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)

    class Arguments(BaseModel):
        value: str

    class Answer(BaseModel):
        answer: str

    calls: list[Json] = []
    executed: list[str] = []

    def execute(arguments: Arguments) -> str:
        executed.append(arguments.value)
        return "ready"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        calls.append(body)
        if len(calls) == 1:
            delta: Json = {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "call-fixture",
                        "type": "function",
                        "function": {"name": "lookup", "arguments": '{"value":"fixture"}'},
                    }
                ]
            }
            finish = "tool_calls"
        else:
            delta = {"content": '{"answer":"ready"}' if len(calls) == 3 else "ready"}
            finish = "stop"
        frame = {
            "id": f"native-fixture-{len(calls)}",
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
        }
        return httpx2.Response(200, text="data: " + json.dumps(frame) + "\n\ndata: [DONE]\n\n")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={"OPENAI_API_KEY": "fixture"},
            http_client=client,
        ) as router:
            events = [
                event
                async for event in stream_tools(
                    router,
                    "hello",
                    model="fixture-alpha",
                    tools=[
                        tool("lookup", "Look up a value", parameters=Arguments, execute=execute)
                    ],
                    stream_options={"include_usage": False},
                    output_schema=Answer if output else None,
                )
            ]
    final = next(event.result for event in events if event.type == "run.completed")
    assert final.final_response.text == ('{"answer":"ready"}' if output else "ready")
    assert executed == ["fixture"] and len(calls) == (3 if output else 2)
    assert all(body["stream_options"] == {"include_usage": False} for body in calls)
    assert calls[1]["messages"][-1] == {
        "role": "tool",
        "tool_call_id": "call-fixture",
        "content": "ready",
    }
