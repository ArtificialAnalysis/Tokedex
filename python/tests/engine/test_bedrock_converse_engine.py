"""Bedrock Converse through the compiled engine: SigV4, the reviewed host row, event streams.

A shipped Responses Group is rebound to an invented Converse deployment on the reviewed
host row, in an invented region with an invented key pair. Every response is synthetic
and nothing leaves the process.
"""

from __future__ import annotations

import asyncio
import binascii
import copy
import json
import re
import struct
import time
import tracemalloc
from collections.abc import AsyncIterator, Callable
from typing import Any
from urllib.parse import quote

import httpx2
import pytest
from pydantic import BaseModel
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import content_digest, load_runtime, single_wire_operation
from tokedex.codecs.public import chat_completions_response
from tokedex.core.errors import NetworkError, ProviderError, RouterError
from tokedex.core.ir import FidelityDecision, FidelityError, FidelityPolicy
from tokedex.core.tools import tool
from tokedex.engine.errors import GatewayError
from tokedex.engine.runtime import CallOptions, load_provider_facts
from tokedex.providers import bedrock_converse as host
from tokedex.providers import error_body
from tokedex.sdk import AsyncRouter, run_tools

Json = dict[str, Any]

REGION = "eu-west-3"
ORIGIN = f"https://bedrock-runtime.{REGION}.amazonaws.com"
UPSTREAM = "fixture.converse-upstream-v1:0"
MODEL = "fixture-converse-model"
ENV = {
    "AWS_BEDROCK_SECRET_ACCESS_KEY": "fixture-secret-access-value",
    "AWS_BEDROCK_ACCESS_KEY_ID": "AKIDEXAMPLE",
    "AWS_BEDROCK_REGION": REGION,
}
WIRE: Json = {"namedToolChoice": "absent", "toolResultStatus": "absent"}
CONVERSE_OPERATION: Json = {
    "providerDialectId": "bedrock.converse",
    "nativeOperationId": "bedrock.converse.create",
    "requestContractId": "bedrock.converse.request.v1",
    "responseContractId": "bedrock.converse.response.v1",
    "streamContractId": "bedrock.converse.stream.v1",
    "replayContractId": "bedrock.converse.replay.v1",
    "errorContractId": "bedrock.converse.error.v1",
    "continuationDomainId": host.REPLAY_DOMAIN,
}


# No reviewed behavior contract admits Converse's signed replay state yet, so the fixture
# invents them, as the TypeScript composition test does.
_FIXTURE = "behavior.fixture.bedrock-converse"
REPLAY_BEHAVIORS = {
    f"{_FIXTURE}.signed-reasoning-state.v1": "reasoning.signed-state",
    f"{_FIXTURE}.redacted-reasoning-state.v1": "reasoning.redacted-state",
    f"{_FIXTURE}.signed-tool-continuation.v1": "continuation.signed-tool-state",
}


def _converse_runtime(
    *, lane: str = "openai.responses", replay: bool = True, **deployment_fields: Any
) -> tuple[Json, Json]:
    """The installed runtime with one single-member Group rebound to a Converse deployment."""
    runtime = load_runtime()
    compiled = runtime["compiled"]
    deployments = {entry["deploymentId"]: entry for entry in compiled["deployments"]}
    group = next(
        entry
        for entry in compiled["deploymentGroups"]
        if entry["enabled"]
        and entry["clientDialectId"] == lane
        and len(entry["deploymentIds"]) == 1
        and deployments[entry["deploymentIds"][0]]["operations"][0]["providerDialectId"] == lane
    )
    group["publicModelId"] = MODEL
    deployment = deployments[group["deploymentIds"][0]]
    deployment.update(
        {
            "providerId": host.HOST["providerId"],
            "trustedImplementationId": host.IMPLEMENTATION_ID,
            "providerApiOrigin": host.HOST["origin"],
            "providerTenantId": host.HOST["providerTenantId"],
            "slots": copy.deepcopy(host.HOST["slots"]),
            "slotResolverRefs": copy.deepcopy(host.HOST["slotResolverRefs"]),
            "nativeTransport": copy.deepcopy(host.HOST["nativeTransport"]),
            "native": {"adapterId": host.ADAPTER_ID, "converseWire": dict(WIRE)},
            "upstreamModelId": UPSTREAM,
            "credentialResolverRef": {"kind": "environment", "reference": host.HOST["credential"]},
        }
    )
    deployment.pop("wireModelId", None)
    deployment.pop("modelPathSegments", None)
    for key, value in deployment_fields.items():
        if value is None:
            deployment.pop(key, None)
        else:
            deployment[key] = value
    for operation in [*deployment["operations"], single_wire_operation(group)]:
        operation.update(CONVERSE_OPERATION)
        operation["authProfileId"] = host.PROFILE_ID
        operation.pop("authProfile", None)
    if replay:
        for identifier, capability in REPLAY_BEHAVIORS.items():
            compiled["behaviorContractDefinitions"].append(
                {
                    "area": "reasoning",
                    "behaviorContractId": identifier,
                    "capabilityId": capability,
                    "parameterRequirements": [],
                    "phase": "replay",
                    "requiredBehaviorContractIds": [],
                    "semanticOperationId": "chat.completions",
                }
            )
            for operation in [*deployment["operations"], single_wire_operation(group)]:
                operation["effectiveBehaviorBindings"].append(
                    {"behaviorContractId": identifier, "parameterBindings": []}
                )
            group["capabilities"] = sorted({*group["capabilities"], capability})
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
    runtime, deployment = _converse_runtime()
    _install(monkeypatch, runtime)
    return deployment


NATIVE: Json = {
    "output": {"message": {"role": "assistant", "content": [{"text": "ready"}]}},
    "stopReason": "end_turn",
    "usage": {"inputTokens": 3, "outputTokens": 1, "totalTokens": 4},
    "metrics": {"latencyMs": 7},
}


def _frame(headers: dict[str, str], payload: bytes) -> bytes:
    encoded = b"".join(
        bytes([len(name.encode())])
        + name.encode()
        + b"\x07"
        + struct.pack(">H", len(value.encode()))
        + value.encode()
        for name, value in headers.items()
    )
    prelude = struct.pack(">II", 12 + len(encoded) + len(payload) + 4, len(encoded))
    body = prelude + struct.pack(">I", binascii.crc32(prelude)) + encoded + payload
    return body + struct.pack(">I", binascii.crc32(body))


def _event(kind: str, payload: Json) -> bytes:
    return _frame(
        {":event-type": kind, ":content-type": "application/json", ":message-type": "event"},
        json.dumps(payload).encode(),
    )


def _exception(kind: str) -> bytes:
    return _frame(
        {
            ":exception-type": kind,
            ":content-type": "application/json",
            ":message-type": "exception",
        },
        json.dumps({"message": "fixture exception text"}).encode(),
    )


EVENTS: list[tuple[str, Json]] = [
    ("messageStart", {"role": "assistant"}),
    ("contentBlockDelta", {"contentBlockIndex": 0, "delta": {"text": "rea"}}),
    ("contentBlockDelta", {"contentBlockIndex": 0, "delta": {"text": "dy"}}),
    ("contentBlockStop", {"contentBlockIndex": 0}),
    ("messageStop", {"stopReason": "end_turn"}),
    ("metadata", {"usage": NATIVE["usage"], "metrics": {"latencyMs": 7}}),
]


def _event_stream(frames: list[bytes]) -> httpx2.Response:
    return httpx2.Response(
        200,
        headers={"content-type": "application/vnd.amazon.eventstream"},
        content=b"".join(frames),
    )


def _stream_of(events: list[tuple[str, Json]]) -> httpx2.Response:
    return _event_stream([_event(kind, payload) for kind, payload in events])


def _request(**extra: Any) -> Json:
    return {"model": MODEL, "input": "hi", "maxOutputTokens": 2048, **extra}


async def _run(
    reply: httpx2.Response | Callable[[httpx2.Request], httpx2.Response],
    *,
    streamed: bool,
    request: Json | None = None,
    env: dict[str, str] | None = None,
    reads: list[str] | None = None,
    options: CallOptions | None = None,
) -> tuple[list[httpx2.Request], list[Any], BaseException | None]:
    sent: list[httpx2.Request] = []

    def upstream(outgoing: httpx2.Request) -> httpx2.Response:
        sent.append(outgoing)
        return reply(outgoing) if callable(reply) else reply

    values = ENV if env is None else env

    def credential(name: str) -> str | None:
        if reads is not None:
            reads.append(name)
        return values.get(name)

    events: list[Any] = []
    error: BaseException | None = None
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            try:
                if streamed:
                    async for event in router.stream(request or _request(), options):
                        events.append(event)
                else:
                    events.append(await router.create(request or _request(), options))
            except (RouterError, FidelityError, GatewayError) as caught:
                error = caught
    return sent, events, error


async def test_buffered_converse_puts_the_model_in_the_path_and_signs_for_bedrock(
    authority: Json,
) -> None:
    sent, events, error = await _run(httpx2.Response(200, json=NATIVE), streamed=False)
    assert error is None, error
    assert events[0].status == "completed"
    assert events[0].output[0]["content"][0]["text"] == "ready"
    request = sent[0]
    assert str(request.url) == f"{ORIGIN}/model/{quote(UPSTREAM, safe='')}/converse"
    body = json.loads(request.content)
    assert body == {
        "messages": [{"role": "user", "content": [{"text": "hi"}]}],
        "inferenceConfig": {"maxTokens": 2048},
    }
    assert request.headers["accept"] == "application/json"
    authorization = request.headers["authorization"]
    assert authorization.startswith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/")
    assert f"/{REGION}/bedrock/aws4_request, SignedHeaders=" in authorization
    assert ENV["AWS_BEDROCK_SECRET_ACCESS_KEY"] not in str(request.headers)


@pytest.mark.parametrize("streamed", [False, True])
async def test_a_bedrock_api_key_is_sent_as_a_bearer_token_without_the_key_pair(
    authority: Json, streamed: bool
) -> None:
    reply = _stream_of(EVENTS) if streamed else httpx2.Response(200, json=NATIVE)
    # Invented values; AWS's own variable is set too, and is never read.
    env = {
        "AWS_BEDROCK_API_KEY": "fixture-bedrock-api-key",
        "AWS_BEARER_TOKEN_BEDROCK": "ambient-bedrock-api-key",
        "AWS_BEDROCK_REGION": REGION,
    }
    reads: list[str] = []
    sent, _, error = await _run(reply, streamed=streamed, env=env, reads=reads)
    assert error is None, error
    assert sent[0].headers["authorization"] == "Bearer fixture-bedrock-api-key"
    assert [name for name in sent[0].headers if name.lower().startswith("x-amz-")] == []
    assert "AWS_BEARER_TOKEN_BEDROCK" not in reads


async def test_the_key_pair_signs_when_a_bedrock_api_key_is_set_too(authority: Json) -> None:
    env = {**ENV, "AWS_BEDROCK_API_KEY": "fixture-bedrock-api-key"}
    sent, _, error = await _run(httpx2.Response(200, json=NATIVE), streamed=False, env=env)
    assert error is None, error
    assert sent[0].headers["authorization"].startswith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/")
    assert "fixture-bedrock-api-key" not in str(sent[0].headers)


async def test_neither_the_key_pair_nor_a_bedrock_api_key_sends_nothing(authority: Json) -> None:
    env = {"AWS_BEDROCK_REGION": REGION, "AWS_BEARER_TOKEN_BEDROCK": "ambient-bedrock-api-key"}
    sent, _, error = await _run(httpx2.Response(200, json=NATIVE), streamed=False, env=env)
    assert error is not None
    assert sent == []


async def test_streamed_converse_decodes_event_stream_frames(authority: Json) -> None:
    sent, events, error = await _run(_stream_of(EVENTS), streamed=True)
    assert error is None, error
    assert str(sent[0].url) == f"{ORIGIN}/model/{quote(UPSTREAM, safe='')}/converse-stream"
    assert "stream" not in json.loads(sent[0].content)
    assert sent[0].headers["accept"] == "application/vnd.amazon.eventstream"
    assert events[-1].type == "response.completed"
    deltas = [event.delta for event in events if event.type == "response.output_text.delta"]
    assert "".join(deltas) == "ready"


async def test_an_unknown_event_name_is_skipped(authority: Json) -> None:
    frames = [_event(*EVENTS[0]), _event("futureEvent", {"anything": [1]})]
    frames += [_event(kind, payload) for kind, payload in EVENTS[1:]]
    _, events, error = await _run(_event_stream(frames), streamed=True)
    assert error is None, error
    assert events[-1].type == "response.completed"


@pytest.mark.parametrize(
    ("kind", "subkind", "provider_type"),
    [
        ("throttlingException", "RateLimit", "throttlingException"),
        ("serviceUnavailableException", "ServiceUnavailable", "serviceUnavailableException"),
        ("validationException", "BadRequest", "validationException"),
        ("internalServerException", "ServerError", "internalServerException"),
        ("modelStreamErrorException", "ServerError", "modelStreamErrorException"),
        ("fixtureUnlistedException", "ServerError", None),
    ],
)
async def test_a_stream_exception_is_classified_and_its_prose_withheld(
    authority: Json, kind: str, subkind: str, provider_type: str | None
) -> None:
    reply = _event_stream([_event(*EVENTS[0]), _event(*EVENTS[1]), _exception(kind)])
    _, _, error = await _run(reply, streamed=True)
    assert isinstance(error, ProviderError), error
    assert error.data.subkind == subkind
    assert error.data.provider_type == provider_type
    assert error.data.message == "bedrock converse stream: provider reported an exception"
    assert "fixture exception text" not in json.dumps(error.data.model_dump(mode="json"))


async def test_a_protocol_error_frame_is_a_server_error(authority: Json) -> None:
    frame = _frame({":message-type": "error", ":error-code": "x", ":error-message": "y"}, b"")
    _, _, error = await _run(_event_stream([_event(*EVENTS[0]), frame]), streamed=True)
    assert isinstance(error, ProviderError), error
    assert error.data.subkind == "ServerError"


async def test_a_stream_that_closes_before_its_metadata_is_a_lost_connection(
    authority: Json,
) -> None:
    _, _, error = await _run(_stream_of(EVENTS[:-1]), streamed=True)
    assert isinstance(error, NetworkError), error
    assert error.data.subkind == "Other"


def _vectors() -> Json:
    from tokedex.conformance import load_suite

    return load_suite("amazon-bedrock", "base").model_dump(by_alias=True, exclude_none=True)


@pytest.mark.parametrize(
    "case", ["auth401", "rateLimit429", "contextOverflow", "untypedBadRequest"]
)
async def test_http_errors_classify_as_the_shared_vectors_expect(
    authority: Json, case: str
) -> None:
    negative = next(entry for entry in _vectors()["negative"] if entry["case"] == case)
    response = negative["response"]
    reply = httpx2.Response(response["status"], headers=response["headers"], json=response["body"])
    _, _, error = await _run(reply, streamed=False)
    assert isinstance(error, ProviderError), error
    expected = negative["expected"]
    assert error.data.subkind == expected["subkind"]
    for field, attribute in (("statusCode", "status_code"), ("retryAfterMs", "retry_after_ms")):
        if field in expected:
            assert getattr(error.data, attribute) == expected[field]
    assert error.data.credential_fault == (True if response["status"] == 401 else None)
    assert error.data.message == "bedrock converse: provider request failed"


def _clockless_retry_after_cases() -> list[Json]:
    """The shared Retry-After cases that need no clock: delays, and values that are none."""
    from tokedex.conformance.vectors import vectors_root

    path = vectors_root() / "provider-routing" / "retry-after.json"
    cases: list[Json] = json.loads(path.read_text())["cases"]
    return [
        case
        for case in cases
        if case["expectedMs"] is None or re.fullmatch(r"\s*[0-9.]+\s*", case["value"])
    ]


def _throttled(value: str | None) -> ProviderError:
    """The error Converse's classifier raises for a 429 carrying ``value`` as its Retry-After."""
    headers = {"x-amzn-errortype": "ThrottlingException"}
    reply = httpx2.Response(
        429, headers=headers if value is None else {**headers, "retry-after": value}
    )
    with pytest.raises(ProviderError) as raised:
        host.http_error(reply, "amazon-bedrock", UPSTREAM, [], b"{}", True)
    assert raised.value.data.subkind == "RateLimit"
    return raised.value


@pytest.mark.parametrize(
    "case", _clockless_retry_after_cases(), ids=lambda case: repr(case["value"])
)
def test_a_throttled_reply_reads_retry_after_as_the_shared_vector_does(case: Json) -> None:
    assert _throttled(case["value"]).data.retry_after_ms == case["expectedMs"]


@pytest.mark.parametrize("streamed", [False, True])
async def test_a_throttled_call_reads_retry_after_with_the_shared_parser(
    authority: Json, streamed: bool
) -> None:
    # A signed delay is no Retry-After, created or streamed.
    reply = httpx2.Response(429, headers={"retry-after": "+5"}, json={})
    _, _, error = await _run(reply, streamed=streamed)
    assert isinstance(error, ProviderError), error
    assert error.data.subkind == "RateLimit"
    assert error.data.retry_after_ms is None


@pytest.mark.manual
def test_a_throttled_reply_reads_an_asctime_retry_after_as_gmt_in_any_local_zone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # An asctime date names no zone; it is GMT, never the host's local time.
    monkeypatch.setenv("TZ", "Asia/Singapore")
    time.tzset()
    try:
        at = time.gmtime(time.time() + 600)
        weekday = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")[at.tm_wday]
        month = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov")
        month += ("Dec",)
        value = (
            f"{weekday} {month[at.tm_mon - 1]} {at.tm_mday:2d} "
            f"{at.tm_hour:02d}:{at.tm_min:02d}:{at.tm_sec:02d} {at.tm_year}"
        )
        waited = _throttled(value).data.retry_after_ms
    finally:
        monkeypatch.undo()
        time.tzset()
    assert waited is not None
    assert 590_000 <= waited <= 600_000


async def test_the_mid_stream_error_vector_fails_as_expected(authority: Json) -> None:
    from tokedex.conformance import load_suite

    suite = load_suite("amazon-bedrock", "streaming").model_dump(by_alias=True)
    frames: list[bytes] = []
    for record in suite["midStreamErrorSseBody"].strip().split("\n\n"):
        lines = dict(line.split(": ", 1) for line in record.splitlines())
        name = lines["event"]
        if name.startswith("exception "):
            frames.append(_exception(name.split(" ", 1)[1]))
        else:
            frames.append(_event(name, json.loads(lines["data"])))
    _, _, error = await _run(_event_stream(frames), streamed=True)
    assert isinstance(error, ProviderError), error
    expected = suite["midStreamErrorExpected"]
    assert (error.data.subkind, error.data.message) == (expected["subkind"], expected["message"])


async def test_a_redirect_is_never_followed_and_is_a_server_error(authority: Json) -> None:
    sent, _, error = await _run(
        httpx2.Response(307, headers={"location": "https://example.invalid/"}), streamed=False
    )
    assert len(sent) == 1
    assert isinstance(error, ProviderError), error
    assert error.data.subkind == "ServerError"
    assert error.data.credential_fault is None


class _FailedBody(httpx2.AsyncByteStream):
    """A failed response body that counts what is pulled from it, and can stall."""

    def __init__(self, chunks: int, *, stall: bool = False) -> None:
        self.chunks, self.stall, self.pulled = chunks, stall, 0

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield b'{"message":"ValidationException: '
        for _ in range(self.chunks):
            self.pulled += 1024
            yield b"x" * 1024
        if self.stall:
            await asyncio.sleep(30)
        yield b'"}'


@pytest.mark.parametrize("streamed", [False, True], ids=["buffered", "streamed"])
async def test_an_oversized_error_body_is_read_only_to_its_preview_limit(
    authority: Json, streamed: bool
) -> None:
    body = _FailedBody(64)
    _, _, error = await _run(httpx2.Response(400, stream=body), streamed=streamed)
    assert isinstance(error, ProviderError), error
    assert error.data.subkind == "BadRequest"
    assert error.data.upstream is None
    assert body.pulled <= error_body.MAX_ERROR_BODY_BYTES + 1024


@pytest.mark.parametrize("streamed", [False, True], ids=["buffered", "streamed"])
async def test_a_stalled_error_body_is_classified_at_its_read_deadline(
    authority: Json, streamed: bool
) -> None:
    _, _, error = await _run(
        httpx2.Response(503, stream=_FailedBody(1, stall=True)), streamed=streamed
    )
    assert isinstance(error, ProviderError), error
    assert error.data.subkind == "ServiceUnavailable"
    assert error.data.upstream is None


class _BrokenBody(httpx2.AsyncByteStream):
    """A successful response body that fails partway with a transport error."""

    def __init__(self, error: Exception) -> None:
        self.error = error

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield b'{"output":'
        raise self.error


@pytest.mark.parametrize(
    ("failure", "subkind"),
    [
        (httpx2.ReadTimeout("fixture read timeout"), "Timeout"),
        (httpx2.RemoteProtocolError("fixture peer closed"), "Other"),
        (httpx2.ReadError("fixture connection reset"), "Other"),
    ],
    ids=["read timeout", "protocol error", "read error"],
)
async def test_a_transport_failure_reading_a_successful_body_is_a_network_error(
    authority: Json, failure: Exception, subkind: str
) -> None:
    _, _, error = await _run(httpx2.Response(200, stream=_BrokenBody(failure)), streamed=False)
    assert isinstance(error, NetworkError), repr(error)
    assert error.data.subkind == subkind
    assert error.data.message == "provider transport failed"


class _Chunks(httpx2.AsyncByteStream):
    def __init__(self, chunks: list[bytes]) -> None:
        self.chunks = chunks

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            yield chunk


async def test_an_oversized_error_chunk_is_kept_only_to_the_preview_limit() -> None:
    chunk = b"x" * (error_body.MAX_ERROR_BODY_BYTES * 64)
    response = httpx2.Response(400, stream=_Chunks([b'{"message":"', chunk]))
    tracemalloc.start()
    try:
        body, complete = await error_body.read_error_body(response)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert (len(body), complete) == (error_body.MAX_ERROR_BODY_BYTES, False)
    # Only the preview's prefix of the chunk is copied, never the chunk itself.
    assert peak < len(chunk) // 4, peak


async def test_a_complete_small_error_body_keeps_its_scrubbed_preview(authority: Json) -> None:
    body = {"message": "fixture validation text"}
    _, _, error = await _run(httpx2.Response(400, json=body), streamed=True)
    assert isinstance(error, ProviderError), error
    assert error.data.upstream is not None
    assert "fixture validation text" in json.dumps(error.data.upstream)


@pytest.mark.parametrize(
    "extra",
    [
        {"seed": 7},
        {"topK": 4},
        {"toolChoice": "none", "tools": [{"type": "function", "name": "f"}]},
    ],
)
async def test_a_refused_control_is_refused_before_any_request(
    authority: Json, extra: Json
) -> None:
    sent, _, error = await _run(
        httpx2.Response(200, json=NATIVE), streamed=False, request=_request(**extra)
    )
    assert sent == []
    assert isinstance(error, FidelityError), error


OTHER_REGION = "FIXTURE_OTHER_REGION"
OTHER_SECRET = "FIXTURE_OTHER_SECRET_ACCESS_KEY"
ROW_REFERENCES = {
    host.HOST["credential"],
    host.HOST["slotResolverRefs"]["region"]["reference"],
    host.PROFILE["accessKeyIdReference"],
    host.PROFILE["sessionTokenReference"],
    OTHER_REGION,
    OTHER_SECRET,
}


@pytest.mark.parametrize(
    "fields",
    [
        pytest.param({"providerApiOrigin": ORIGIN}, id="a resolved origin instead of the template"),
        pytest.param(
            {"slots": {"region": {"kind": "host-label", "pattern": "^.+$"}}},
            id="another slot grammar",
        ),
        pytest.param(
            {
                "nativeTransport": {
                    **host.HOST["nativeTransport"],
                    "requestPath": "/model/{model}/invoke",
                }
            },
            id="another path",
        ),
        pytest.param({"native": None}, id="no wire record"),
        pytest.param(
            {
                "native": {
                    "adapterId": host.ADAPTER_ID,
                    "converseWire": {"namedToolChoice": "yes", "toolResultStatus": "absent"},
                }
            },
            id="an invalid wire record",
        ),
        pytest.param(
            {"slotResolverRefs": {"region": {"kind": "environment", "reference": OTHER_REGION}}},
            id="another region resolver",
        ),
        pytest.param(
            {"credentialResolverRef": {"kind": "environment", "reference": OTHER_SECRET}},
            id="another account",
        ),
    ],
)
async def test_a_deployment_outside_the_reviewed_row_is_never_served(
    monkeypatch: pytest.MonkeyPatch, fields: Json
) -> None:
    runtime, _ = _converse_runtime(**fields)
    _install(monkeypatch, runtime)
    reads: list[str] = []
    try:
        sent, _, error = await _run(httpx2.Response(200, json=NATIVE), streamed=False, reads=reads)
    except ValueError:
        # An origin outside the reviewed binding is refused when the engine loads.
        return
    assert sent == []
    assert isinstance(error, GatewayError), repr(error)
    assert "no enabled deployment" in str(error), repr(error)
    # Nothing the row or the altered deployment names is read: no slot, account or key.
    assert ROW_REFERENCES.isdisjoint(reads), reads


async def test_a_bearer_profile_is_never_used_for_converse(monkeypatch: pytest.MonkeyPatch) -> None:
    runtime, deployment = _converse_runtime()
    for operation in deployment["operations"]:
        operation["authProfileId"] = "amazon-bedrock.bearer"
    _install(monkeypatch, runtime)
    reads: list[str] = []
    sent, _, error = await _run(httpx2.Response(200, json=NATIVE), streamed=False, reads=reads)
    assert sent == []
    assert isinstance(error, GatewayError), repr(error)
    assert "no enabled deployment" in str(error), repr(error)
    assert host.HOST["credential"] not in reads


@pytest.mark.parametrize("lane", ["openai.chat-completions", "anthropic.messages"])
def test_a_converse_group_off_the_responses_lane_is_refused_when_loaded(
    monkeypatch: pytest.MonkeyPatch, lane: str
) -> None:
    runtime, _ = _converse_runtime(lane=lane)
    _install(monkeypatch, runtime)
    with pytest.raises(ValueError, match="can't carry Bedrock signed reasoning state"):
        ManagedEngine(credentials=ENV.get)


@pytest.mark.parametrize("lane", ["openai.chat-completions", "anthropic.messages"])
def test_a_converse_group_that_admits_no_signed_replay_loads_on_chat_and_messages(
    monkeypatch: pytest.MonkeyPatch, lane: str
) -> None:
    runtime, _ = _converse_runtime(lane=lane, replay=False)
    group = next(
        entry
        for entry in runtime["compiled"]["deploymentGroups"]
        if entry["publicModelId"] == MODEL
    )
    group["capabilities"] = sorted({*group["capabilities"]} - {*REPLAY_BEHAVIORS.values()})
    _install(monkeypatch, runtime)
    ManagedEngine(credentials=ENV.get)


SIGNED: Json = {
    "output": {
        "message": {
            "role": "assistant",
            "content": [
                {
                    "reasoningContent": {
                        "reasoningText": {"text": "Think.", "signature": "c2lnLWZpeHR1cmU="}
                    }
                },
                {"reasoningContent": {"redactedContent": "cmVkYWN0ZWQ="}},
                {"text": "ready"},
            ],
        }
    },
    "stopReason": "end_turn",
    "usage": {"inputTokens": 3, "outputTokens": 1, "totalTokens": 4},
    "metrics": {"latencyMs": 7},
}


async def test_signed_reasoning_replays_unchanged_on_the_next_turn(authority: Json) -> None:
    _, first, error = await _run(httpx2.Response(200, json=SIGNED), streamed=False)
    assert error is None, error
    output = first[0].model_dump(by_alias=True, exclude_unset=True)["output"]
    states = [item.get("providerState") for item in output if item["type"] == "reasoning"]
    assert states == [
        [{"type": "bedrock.reasoning", "signature": "c2lnLWZpeHR1cmU="}],
        [{"type": "bedrock.redacted_reasoning", "data": "cmVkYWN0ZWQ="}],
    ]
    follow_up = _request(
        input=[
            {"type": "message", "role": "user", "content": "hi"},
            *output,
            {"type": "message", "role": "user", "content": "again"},
        ]
    )
    sent, _, error = await _run(
        httpx2.Response(200, json=NATIVE), streamed=False, request=follow_up
    )
    assert error is None, error
    assert json.loads(sent[0].content)["messages"][1] == {
        "role": "assistant",
        "content": SIGNED["output"]["message"]["content"],
    }


async def test_text_around_a_tool_call_reaches_a_chat_caller_before_the_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime, _ = _converse_runtime(lane="openai.chat-completions", replay=False)
    _install(monkeypatch, runtime)
    call: Json = {"toolUseId": "native-call", "name": "lookup", "input": {}}
    content: list[Json] = [{"text": "Looking. "}, {"toolUse": call}, {"text": "One moment."}]
    reply: Json = {
        **NATIVE,
        "output": {"message": {"role": "assistant", "content": content}},
        "stopReason": "tool_use",
    }
    tool: Json = {"type": "function", "name": "lookup", "parameters": {"type": "object"}}
    reports: list[FidelityDecision] = []
    _, answers, error = await _run(
        httpx2.Response(200, json=reply),
        streamed=False,
        request=_request(tools=[tool]),
        options=CallOptions(on_response_projection_report=reports.append),
    )
    assert error is None, error
    message = chat_completions_response(answers[0], MODEL)["choices"][0]["message"]
    assert message["content"] == "Looking. One moment."
    assert [entry["function"]["name"] for entry in message["tool_calls"]] == ["lookup"]
    assert [loss.code for report in reports for loss in report.degradations] == [
        "provider.degradation.chat.block_order_changed"
    ]


async def test_foreign_reasoning_is_refused_before_any_request(authority: Json) -> None:
    follow_up = _request(
        fidelity="strict",
        input=[
            {"type": "message", "role": "user", "content": "hi"},
            {
                "type": "reasoning",
                "id": "rs_fixture",
                "assistantMessageId": "msg_fixture",
                "content": [{"type": "reasoning_text", "text": "Think."}],
                "summary": [],
                "providerState": [{"type": "anthropic.thinking", "signature": "Zm9yZWlnbg=="}],
            },
            {"type": "message", "role": "user", "content": "again"},
        ],
    )
    sent, _, error = await _run(
        httpx2.Response(200, json=NATIVE), streamed=False, request=follow_up
    )
    assert sent == []
    assert isinstance(error, FidelityError), repr(error)
    assert [issue.code for issue in error.issues] == [
        "provider.fidelity.bedrock.foreign_reasoning_replay"
    ]


class _Lookup(BaseModel):
    key: str


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
async def test_a_tool_that_only_the_helper_marked_strict_is_served_with_a_note(
    authority: Json, policy: FidelityPolicy
) -> None:
    made = tool(name="lookup", description="Look it up.", parameters=_Lookup, execute=str)
    assert made.strict_compatible is True
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []

    def upstream(outgoing: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(outgoing.content))
        return httpx2.Response(200, json=NATIVE)

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(credentials=ENV.get, http_client=client) as router,
    ):
        answer = await run_tools(
            router,
            "hi",
            model=MODEL,
            tools=[made],
            client_dialect_id="openai.responses",
            fidelity=policy,
            on_fidelity_decision=decisions.append,
        )
    assert answer.final_response.text == "ready"
    (decision,) = decisions
    assert decision.degradations == []
    assert [(issue.code, issue.path) for issue in decision.issues or []] == [
        ("request.legacy_chat_shape", "$.strictTools")
    ]
    assert "strict" not in json.dumps(sent[0]["toolConfig"])
