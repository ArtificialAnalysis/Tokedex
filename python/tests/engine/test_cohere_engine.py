"""Cohere's v2 Chat API through the compiled engine.

The TypeScript reference is ``provider-runtime-assets/src/cohere-composition.test.ts``. No
catalogue row names Cohere yet, so a shipped single-member Chat Group is rebound to the
reviewed ``cohere.direct`` binding with an invented model and key. Every response is
synthetic and nothing leaves the process.
"""

from __future__ import annotations

import asyncio
import copy
import gzip
import json
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import content_digest, load_runtime, single_wire_operation
from tokedex.core.errors import ProviderError, RouterError
from tokedex.core.ir import FidelityError
from tokedex.engine.errors import GatewayError
from tokedex.engine.runtime import CallOptions, load_provider_facts
from tokedex.providers.cohere import compiled as host
from tokedex.providers.error_body import MAX_ERROR_BODY_BYTES

Json = dict[str, Any]

MODEL = "fixture-cohere-model"
UPSTREAM = "fixture-command-upstream"
KEY = "fixture-cohere-key-value"
ENV = {host.BINDING["credential"]: KEY}
COHERE_OPERATION: Json = {
    "providerDialectId": "cohere.chat",
    "nativeOperationId": "cohere.chat.create",
    "requestContractId": "cohere.chat.request.v1",
    "responseContractId": "cohere.chat.response.v1",
    "streamContractId": "cohere.chat.stream.v1",
    "replayContractId": "cohere.chat.replay.v1",
    "errorContractId": "cohere.chat.error.v1",
    "continuationDomainId": "cohere.chat.conversation",
    "authProfileId": host.PROFILE_ID,
}
CHAT = "openai.chat-completions"


def _cohere_runtime(**deployment_fields: Any) -> tuple[Json, Json]:
    """The installed runtime with one single-member Chat Group rebound to Cohere."""
    runtime = load_runtime()
    compiled = runtime["compiled"]
    deployments = {entry["deploymentId"]: entry for entry in compiled["deployments"]}
    group = next(
        entry
        for entry in compiled["deploymentGroups"]
        if entry["enabled"]
        and entry["clientDialectId"] == CHAT
        and len(entry["deploymentIds"]) == 1
        and deployments[entry["deploymentIds"][0]]["operations"][0]["providerDialectId"] == CHAT
        and not deployments[entry["deploymentIds"][0]].get("slots")
    )
    group["publicModelId"] = MODEL
    deployment = deployments[group["deploymentIds"][0]]
    deployment.update(
        {
            "providerId": host.BINDING["providerId"],
            "trustedImplementationId": host.IMPLEMENTATION_ID,
            "providerApiOrigin": host.BINDING["origin"],
            "providerTenantId": host.BINDING["providerTenantId"],
            "upstreamModelId": UPSTREAM,
            "credentialResolverRef": copy.deepcopy(host.CREDENTIAL_REF),
        }
    )
    for key in ("wireModelId", "modelPathSegments", "nativeTransport", "native", "slots"):
        deployment.pop(key, None)
    for key, value in deployment_fields.items():
        if value is None:
            deployment.pop(key, None)
        else:
            deployment[key] = value
    for operation in [*deployment["operations"], single_wire_operation(group)]:
        operation.update(COHERE_OPERATION)
        operation.pop("authProfile", None)
    compiled["contentDigest"] = content_digest(
        compiled["schemaVersion"] + "/content",
        {key: value for key, value in compiled.items() if key != "contentDigest"},
    )
    return runtime, deployment


def _install(monkeypatch: pytest.MonkeyPatch, runtime: Json) -> None:
    facts = copy.deepcopy(load_provider_facts())
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)


@pytest.fixture
def authority(monkeypatch: pytest.MonkeyPatch) -> Json:
    runtime, deployment = _cohere_runtime()
    _install(monkeypatch, runtime)
    return deployment


BUFFERED: Json = {
    "id": "fixture-chat-1",
    "finish_reason": "COMPLETE",
    "message": {
        "role": "assistant",
        "content": [
            {"type": "thinking", "thinking": "Greet them."},
            {"type": "text", "text": "Hello!"},
        ],
    },
    "usage": {"tokens": {"input_tokens": 2, "output_tokens": 3}},
}
EVENTS: list[Json] = [
    {"type": "message-start", "id": "fixture-chat-2", "delta": {"message": {"role": "assistant"}}},
    {
        "type": "content-start",
        "index": 0,
        "delta": {"message": {"content": {"type": "text", "text": ""}}},
    },
    {"type": "content-delta", "index": 0, "delta": {"message": {"content": {"text": "Hello!"}}}},
    {"type": "content-end", "index": 0},
    {
        "type": "message-end",
        "delta": {
            "finish_reason": "COMPLETE",
            "usage": {"tokens": {"input_tokens": 2, "output_tokens": 3}},
        },
    },
]


def _sse(events: list[Json], tail: str = "") -> httpx2.Response:
    body = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events)
    return httpx2.Response(
        200, headers={"content-type": "text/event-stream"}, content=(body + tail).encode()
    )


def _request(**extra: Any) -> Json:
    return {"model": MODEL, "input": "Hi", **extra}


async def _run(
    reply: httpx2.Response | Callable[[httpx2.Request], httpx2.Response],
    *,
    streamed: bool,
    request: Json | None = None,
    reads: list[str] | None = None,
) -> tuple[list[httpx2.Request], list[Any], BaseException | None]:
    sent: list[httpx2.Request] = []

    def upstream(outgoing: httpx2.Request) -> httpx2.Response:
        sent.append(outgoing)
        return reply(outgoing) if callable(reply) else reply

    def credential(name: str) -> str | None:
        if reads is not None:
            reads.append(name)
        return ENV.get(name)

    events: list[Any] = []
    error: BaseException | None = None
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            try:
                if streamed:
                    async for event in router.stream(request or _request(), CallOptions()):
                        events.append(event)
                else:
                    events.append(await router.create(request or _request(), CallOptions()))
            except (RouterError, FidelityError, GatewayError) as caught:
                error = caught
    return sent, events, error


async def test_a_chat_group_on_cohere_reaches_v2_chat_with_its_bearer_key(
    authority: Json,
) -> None:
    sent, events, error = await _run(httpx2.Response(200, json=BUFFERED), streamed=False)
    assert error is None, error
    assert len(sent) == 1
    assert str(sent[0].url) == "https://api.cohere.com/v2/chat"
    assert sent[0].headers["authorization"] == f"Bearer {KEY}"
    body = json.loads(sent[0].content)
    assert body["model"] == UPSTREAM
    assert "stream" not in body or body["stream"] is False
    response = events[0]
    assert [item["type"] for item in response.output] == ["reasoning", "message"]
    assert response.provider == "cohere"


async def test_done_after_message_end_closes_the_stream(authority: Json) -> None:
    _, events, error = await _run(_sse(EVENTS, "data: [DONE]\n\n"), streamed=True)
    assert error is None, error
    assert events[-1].type == "response.completed"


async def test_done_before_message_end_is_an_invalid_response(authority: Json) -> None:
    _, _, error = await _run(_sse(EVENTS[:-1], "data: [DONE]\n\n"), streamed=True)
    assert isinstance(error, ProviderError), repr(error)
    assert error.data.invalid_response is True


async def test_a_stream_that_ends_before_message_end_fails(authority: Json) -> None:
    _, events, error = await _run(_sse(EVENTS[:-1]), streamed=True)
    assert error is not None, events
    assert not any(event.type == "response.completed" for event in events)


@pytest.mark.parametrize(
    "fields",
    [
        pytest.param({"providerApiOrigin": "https://api.cohere.example.test"}, id="an origin"),
        pytest.param(
            {"credentialResolverRef": {"kind": "environment", "reference": "OPENAI_API_KEY"}},
            id="another provider credential",
        ),
        pytest.param({"providerTenantId": "cohere-other"}, id="another account"),
        pytest.param({"trustedImplementationId": "openai.chat"}, id="another implementation"),
    ],
)
async def test_a_deployment_outside_its_reviewed_binding_is_never_served(
    monkeypatch: pytest.MonkeyPatch, fields: Json
) -> None:
    runtime, _ = _cohere_runtime(**fields)
    _install(monkeypatch, runtime)
    reads: list[str] = []
    try:
        sent, _, error = await _run(
            httpx2.Response(200, json=BUFFERED), streamed=False, reads=reads
        )
    except ValueError:
        # A binding the engine doesn't install is refused when the engine loads.
        return
    assert sent == []
    assert error is not None
    assert {host.BINDING["credential"], "OPENAI_API_KEY"}.isdisjoint(reads), reads


@pytest.mark.parametrize(
    "operation_fields",
    [
        pytest.param({"authProfileId": "openai.bearer"}, id="another profile id"),
        pytest.param(
            {"authProfile": {"type": "header", "header": "x-api-key"}},
            id="an inline profile under cohere.bearer",
        ),
    ],
)
def test_a_cohere_deployment_not_sent_with_the_exact_bearer_is_refused_at_load(
    monkeypatch: pytest.MonkeyPatch, operation_fields: Json
) -> None:
    runtime, deployment = _cohere_runtime()
    for operation in deployment["operations"]:
        operation.update(operation_fields)
    _install(monkeypatch, runtime)
    reads: list[str] = []

    def credential(name: str) -> str | None:
        reads.append(name)
        return ENV.get(name)

    with pytest.raises(ValueError, match="outside its reviewed Cohere binding"):
        ManagedEngine(credentials=credential)
    assert host.BINDING["credential"] not in reads


def test_another_deployment_reading_the_cohere_key_is_refused_at_load(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, cohere_deployment = _cohere_runtime()
    other = next(
        entry
        for entry in runtime["compiled"]["deployments"]
        if entry["deploymentId"] != cohere_deployment["deploymentId"]
        and entry["credentialResolverRef"].get("kind") == "environment"
    )
    other["credentialResolverRef"] = copy.deepcopy(host.CREDENTIAL_REF)
    compiled = runtime["compiled"]
    compiled["contentDigest"] = content_digest(
        compiled["schemaVersion"] + "/content",
        {key: value for key, value in compiled.items() if key != "contentDigest"},
    )
    _install(monkeypatch, runtime)
    with pytest.raises(ValueError, match="reserved to Cohere"):
        ManagedEngine(credentials=ENV.get)


@pytest.mark.parametrize("streamed", [False, True], ids=["buffered", "streamed"])
async def test_a_gzipped_failed_body_is_classified_from_its_decoded_bytes(
    authority: Json, streamed: bool
) -> None:
    body = gzip.compress(json.dumps({"message": "fixture validation text"}).encode())
    reply = httpx2.Response(
        400,
        headers={"content-encoding": "gzip", "content-type": "application/json"},
        content=body,
    )
    _, _, error = await _run(reply, streamed=streamed)
    assert isinstance(error, ProviderError), repr(error)
    assert error.data.subkind == "BadRequest"
    assert error.data.upstream is not None
    assert "fixture validation text" in json.dumps(error.data.upstream)


RAW_TOOLS: Json = {
    "tools": [{"type": "function", "function": {"name": "injected", "parameters": {}}}],
    "tool_choice": "REQUIRED",
}


@pytest.mark.parametrize("namespace", ["openai", "cohere"])
async def test_raw_tool_options_are_refused_before_any_request(
    authority: Json, namespace: str
) -> None:
    request = _request(providerOptions={"other": {namespace: RAW_TOOLS}})
    sent, _, error = await _run(
        httpx2.Response(200, json=BUFFERED), streamed=False, request=request
    )
    assert sent == []
    assert isinstance(error, FidelityError), repr(error)
    assert any(f"providerOptions.other.{namespace}" in issue.path for issue in error.issues)


@pytest.mark.parametrize(
    ("status", "subkind", "credential_fault"),
    [
        (401, "Authentication", True),
        (498, "Authentication", True),
        (429, "RateLimit", None),
        (503, "ServiceUnavailable", None),
    ],
)
async def test_http_errors_classify_and_withhold_the_key(
    authority: Json, status: int, subkind: str, credential_fault: bool | None
) -> None:
    reply = httpx2.Response(status, json={"message": f"rejected {KEY}"})
    _, _, error = await _run(reply, streamed=False)
    assert isinstance(error, ProviderError), repr(error)
    assert error.data.subkind == subkind
    assert error.data.credential_fault == credential_fault
    assert KEY not in json.dumps(error.data.model_dump(mode="json"))


class _FailedBody(httpx2.AsyncByteStream):
    """A failed body that counts the bytes pulled from it and can stall after them."""

    def __init__(self, chunks: int, *, stall: bool = False) -> None:
        self.chunks, self.stall, self.pulled = chunks, stall, 0

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield b'{"message":"'
        for _ in range(self.chunks):
            self.pulled += 1024
            yield b"x" * 1024
        if self.stall:
            await asyncio.sleep(30)
        yield b'"}'


@pytest.mark.parametrize("streamed", [False, True], ids=["buffered", "streamed"])
async def test_a_failed_body_is_read_only_to_its_preview_limit_and_loses_its_preview(
    authority: Json, streamed: bool
) -> None:
    body = _FailedBody(64)
    _, _, error = await _run(httpx2.Response(400, stream=body), streamed=streamed)
    assert isinstance(error, ProviderError), repr(error)
    assert error.data.subkind == "BadRequest"
    assert error.data.message == "cohere: provider request failed"
    # A cut-off body can end in part of a sent value that scrubbing cannot recognize.
    assert error.data.upstream is None
    assert body.pulled <= MAX_ERROR_BODY_BYTES + 1024


@pytest.mark.parametrize("streamed", [False, True], ids=["buffered", "streamed"])
async def test_a_stalled_failed_body_is_classified_at_its_read_deadline(
    authority: Json, streamed: bool
) -> None:
    _, _, error = await _run(
        httpx2.Response(503, stream=_FailedBody(1, stall=True)), streamed=streamed
    )
    assert isinstance(error, ProviderError), repr(error)
    assert error.data.subkind == "ServiceUnavailable"
