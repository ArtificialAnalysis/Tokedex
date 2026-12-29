"""A request that declares no function is refused where it still asks for a call, and only there."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import load_runtime
from tokedex.core import Route, create_router, respond, stream_response
from tokedex.core.ir import CanonicalValidationError, FidelityError, FidelityPolicy
from tokedex.engine.runtime import CallOptions
from tokedex.providers.google import google

Json = dict[str, Any]
Refusals = list[tuple[str, str]]
CALLING = "tools.function-roundtrip"
FUNCTION: Json = {"type": "function", "name": "a", "parameters": {"type": "object"}}
NOTHING_TO_CALL = ("$.toolChoice", "tool choice without a function declaration")
NOT_A_FORCED_LIST = ("$.toolChoice", "allowed tools other than required functions")
CHOICES: list[tuple[Any, Refusals]] = [
    ("required", [NOTHING_TO_CALL]),
    ({"type": "allowed_tools", "mode": "auto", "tools": []}, [NOT_A_FORCED_LIST, NOTHING_TO_CALL]),
]

streamed = pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])
policies = pytest.mark.parametrize("policy", ["strict", "best_effort"])
no_function = pytest.mark.parametrize(
    "declared", [{}, {"tools": []}], ids=["no list", "an empty list"]
)
clients = pytest.mark.parametrize("own", [False, True], ids=["router", "own client"])


def _model(dialect: str, *, calls: bool) -> str:
    """A model one deployment serves on `dialect` for an API key, with function calling or not."""
    authority = load_runtime()["compiled"]
    keyed = {
        row["deploymentId"]
        for row in authority["deployments"]
        if all(wire.get("authProfile") is None for wire in row["operations"])
    }
    return next(
        group["publicModelId"]
        for group in authority["deploymentGroups"]
        if group["enabled"]
        and group.get("addressable", True)
        and group["clientDialectId"] == "openai.responses"
        and [wire["providerDialectId"] for wire in group["operations"]] == [dialect]
        and len(group["deploymentIds"]) == 1
        and keyed.issuperset(group["deploymentIds"])
        and (CALLING in group["capabilities"]) is calls
    )


def _reply(request: httpx2.Request) -> httpx2.Response:
    """A plain text answer, in the shape of the API the request was sent to."""
    if ":generateContent" in request.url.path or ":streamGenerateContent" in request.url.path:
        content = {"role": "model", "parts": [{"text": "Hi"}]}
        whole: Json = {"candidates": [{"index": 0, "content": content, "finishReason": "STOP"}]}
        frames = [whole]
    else:
        message = {"role": "assistant", "content": "Hi"}
        choice = {"index": 0, "finish_reason": "stop"}
        base: Json = {"id": "c1", "model": "fixture", "created": 1}
        whole = {**base, "object": "chat.completion", "choices": [{**choice, "message": message}]}
        frames = [
            {**base, "object": "chat.completion.chunk", "choices": [{**choice, "delta": message}]}
        ]
    if ":stream" not in request.url.path and not json.loads(request.content).get("stream"):
        return httpx2.Response(200, json=whole)
    content = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames)
    return httpx2.Response(200, headers={"content-type": "text/event-stream"}, content=content)


async def _send(
    policy: FidelityPolicy, stream: bool, *, model: str | None = None, **fields: Any
) -> tuple[list[Json], Refusals]:
    """What the provider is sent, and why the request is refused.

    The Router serves `model`. Without one, a Gemini client is asked on its own.
    """
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return _reply(request)

    def credentials(name: str) -> str | None:
        return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"

    asked: Json = {"model": model or "public", "input": "Hi", **fields}
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        try:
            if model is None:
                provider = google(api_key="fixture-key", http_client=client)
                own = create_router(routes=[Route(provider=provider, model="fixture")])
                asked["fidelity"] = policy
                if stream:
                    async for _ in stream_response(own, asked):
                        pass
                else:
                    await respond(own, asked)
            else:
                options = CallOptions(fidelity=policy)
                async with ManagedEngine(credentials=credentials, http_client=client) as router:
                    if stream:
                        async for _ in router.stream(asked, options):
                            pass
                    else:
                        await router.create(asked, options)
        except FidelityError as error:
            return sent, [(issue.path, issue.feature) for issue in error.issues]
    return sent, []


def _gemini(own: bool) -> str | None:
    return None if own else _model("google.generate-content", calls=True)


@streamed
@policies
@clients
@no_function
@pytest.mark.parametrize(("choice", "refusals"), CHOICES, ids=["required", "allowed"])
async def test_gemini_is_sent_no_choice_with_nothing_to_call(
    choice: Any, refusals: Refusals, declared: Json, own: bool, policy: FidelityPolicy, stream: bool
) -> None:
    sent, refused = await _send(policy, stream, model=_gemini(own), **declared, toolChoice=choice)
    assert refused == refusals
    assert sent == []


@clients
@no_function
@pytest.mark.parametrize("kind", ["function", "custom"])
async def test_a_choice_of_a_tool_that_is_not_declared_is_invalid(
    kind: str, declared: Json, own: bool
) -> None:
    choice = {"type": kind, "name": "a"}
    with pytest.raises(CanonicalValidationError, match="must name a declared tool"):
        await _send("best_effort", False, model=_gemini(own), **declared, toolChoice=choice)


@streamed
@policies
@clients
@no_function
async def test_gemini_needs_no_serial_calls_when_nothing_can_be_called(
    declared: Json, own: bool, policy: FidelityPolicy, stream: bool
) -> None:
    fields: Json = {**declared, "toolChoice": "auto", "parallelToolCalls": False}
    sent, refused = await _send(policy, stream, model=_gemini(own), **fields)
    assert refused == []
    assert len(sent) == 1
    assert sent[0]["contents"] == [{"role": "user", "parts": [{"text": "Hi"}]}]
    assert not {"tools", "toolConfig", "systemInstruction"} & sent[0].keys()


@streamed
@clients
async def test_gemini_cannot_be_held_to_serial_calls_of_a_declared_function(
    own: bool, stream: bool
) -> None:
    fields: Json = {"tools": [FUNCTION], "parallelToolCalls": False}
    sent, refused = await _send("strict", stream, model=_gemini(own), **fields)
    assert [path for path, _ in refused] == ["$.parallelToolCalls"]
    assert sent == []


@streamed
@policies
@no_function
@pytest.mark.parametrize(
    ("field", "value"), [("parallelToolCalls", True), ("maxToolCalls", 2)], ids=str
)
async def test_a_model_without_function_calling_is_not_asked_for_calls(
    field: str, value: Any, declared: Json, policy: FidelityPolicy, stream: bool
) -> None:
    model = _model("openai.chat-completions", calls=False)
    sent, refused = await _send(policy, stream, model=model, **declared, **{field: value})
    assert (f"$.{field}", CALLING) in refused
    assert sent == []


@streamed
@policies
@no_function
async def test_a_model_without_function_calling_may_be_told_not_to_call_in_parallel(
    declared: Json, policy: FidelityPolicy, stream: bool
) -> None:
    model = _model("openai.chat-completions", calls=False)
    sent, refused = await _send(policy, stream, model=model, **declared, parallelToolCalls=False)
    assert refused == []
    assert len(sent) == 1
