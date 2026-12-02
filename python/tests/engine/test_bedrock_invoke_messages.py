"""Claude on Bedrock InvokeModel: the Messages envelope, SigV4, and event-stream bodies.

A shipped Messages deployment is rebound to an invented Bedrock region, model ARN and
key pair. Every response is synthetic and nothing leaves the process.
"""

from __future__ import annotations

import base64
import binascii
import copy
import json
import struct
from typing import Any
from urllib.parse import quote

import httpx2
import pytest
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import content_digest, load_runtime
from tokedex.core.errors import ProviderError, RouterError
from tokedex.core.ir import FidelityDecision, FidelityError
from tokedex.engine.errors import GatewayError
from tokedex.engine.runtime import CallOptions, load_provider_facts

Json = dict[str, Any]

ORIGIN = "https://bedrock-runtime.eu-west-3.amazonaws.com"
ARN = "arn:aws:bedrock:eu-west-3:000000000000:inference-profile/eu.fixture-model-v1:0"
TRANSPORT: Json = {
    "basePath": "",
    "requestPath": "/model/{model}/invoke",
    "streamPath": "/model/{model}/invoke-with-response-stream",
    "messagesEnvelope": {
        "model": "path",
        "anthropicVersion": "bedrock-2023-05-31",
        "stream": "path",
        "betas": "body",
        "streamFraming": "aws-event-stream",
    },
}
SIGV4: Json = {
    "type": "aws-sigv4",
    "service": "bedrock",
    "accessKeyIdReference": "FIXTURE_AWS_KEY_ID",
}
ENV = {"FIXTURE_AWS_SECRET": "fixture-secret-access-value", "FIXTURE_AWS_KEY_ID": "AKIDEXAMPLE"}
MODEL = "fixture-bedrock-invoke"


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


def _chunk(event: Json) -> bytes:
    inner = base64.b64encode(json.dumps(event).encode()).decode()
    return _frame(
        {":event-type": "chunk", ":content-type": "application/json", ":message-type": "event"},
        json.dumps({"bytes": inner}).encode(),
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


NATIVE: Json = {
    "id": "msg_fixture",
    "type": "message",
    "role": "assistant",
    "model": "fixture-upstream",
    "content": [{"type": "text", "text": "ready"}],
    "stop_reason": "end_turn",
    "usage": {"input_tokens": 1, "output_tokens": 1},
}
START: Json = {"type": "message_start", "message": {**NATIVE, "content": [], "stop_reason": None}}
EVENTS: list[Json] = [
    START,
    {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
    {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ready"}},
    {"type": "content_block_stop", "index": 0},
    {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 1}},
    {"type": "message_stop"},
]


@pytest.fixture
def authority(monkeypatch: pytest.MonkeyPatch) -> Json:
    runtime = load_runtime()
    compiled = runtime["compiled"]
    deployments = {entry["deploymentId"]: entry for entry in compiled["deployments"]}
    group = next(
        entry
        for entry in compiled["deploymentGroups"]
        if entry["enabled"]
        and entry["clientDialectId"] == "anthropic.messages"
        and len(entry["deploymentIds"]) == 1
        and deployments[entry["deploymentIds"][0]]["operations"][0]["providerDialectId"]
        == "anthropic.messages"
    )
    group["publicModelId"] = MODEL
    deployment = deployments[group["deploymentIds"][0]]
    deployment["providerApiOrigin"] = ORIGIN
    deployment["nativeTransport"] = copy.deepcopy(TRANSPORT)
    deployment["modelPathSegments"] = [ARN]
    deployment["credentialResolverRef"] = {"kind": "environment", "reference": "FIXTURE_AWS_SECRET"}
    for operation in deployment["operations"]:
        operation["authProfileId"] = "fixture.sigv4"
        operation["authProfile"] = SIGV4
    compiled["contentDigest"] = content_digest(
        compiled["schemaVersion"] + "/content",
        {key: value for key, value in compiled.items() if key != "contentDigest"},
    )
    facts = copy.deepcopy(load_provider_facts())
    facts["providerBindings"].append(
        {
            "providerId": deployment["providerId"],
            "trustedImplementationId": deployment["trustedImplementationId"],
            "origin": ORIGIN,
            "providerTenantId": deployment["providerTenantId"],
            "credential": "FIXTURE_AWS_SECRET",
        }
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return compiled


def _request(**extra: Any) -> Json:
    return {"model": MODEL, "input": "hi", "maxOutputTokens": 2048, **extra}


async def _run(
    _authority: Json,
    reply: httpx2.Response,
    *,
    streamed: bool,
    env: dict[str, str] | None = None,
    faults: frozenset[str] = frozenset(),
) -> tuple[list[httpx2.Request], list[Any], BaseException | None]:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return reply

    events: list[Any] = []
    error: BaseException | None = None
    values = ENV if env is None else env

    def credentials(name: str) -> str | None:
        # A custody fault on the names in `faults`; every other name reads as set or unset.
        if name in faults:
            raise RuntimeError("custody fault")
        return values.get(name)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credentials, http_client=client) as router:
            try:
                if streamed:
                    async for event in router.stream(_request(), CallOptions()):
                        events.append(event)
                else:
                    events.append(await router.create(_request(), CallOptions()))
            except (ProviderError, RouterError, GatewayError) as caught:
                error = caught
    return sent, events, error


def _event_stream(frames: list[bytes]) -> httpx2.Response:
    return httpx2.Response(
        200,
        headers={"content-type": "application/vnd.amazon.eventstream"},
        content=b"".join(frames),
    )


async def test_buffered_invoke_puts_the_model_in_the_path_and_signs_for_bedrock(
    authority: Json,
) -> None:
    sent, events, error = await _run(authority, httpx2.Response(200, json=NATIVE), streamed=False)
    assert error is None and events[0].status == "completed"
    request = sent[0]
    assert str(request.url) == f"{ORIGIN}/model/{quote(ARN, safe='')}/invoke"
    body = json.loads(request.content)
    assert body["anthropic_version"] == "bedrock-2023-05-31"
    assert "model" not in body and "stream" not in body
    for header in ("anthropic-version", "anthropic-beta", "x-api-key"):
        assert header not in request.headers
    authorization = request.headers["authorization"]
    assert authorization.startswith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/")
    assert "/eu-west-3/bedrock/aws4_request, SignedHeaders=" in authorization
    assert ENV["FIXTURE_AWS_SECRET"] not in str(request.headers)


@pytest.mark.parametrize("streamed", [False, True])
async def test_a_bedrock_api_key_is_sent_as_a_bearer_token_without_the_key_pair(
    authority: Json, streamed: bool
) -> None:
    for deployment in authority["deployments"]:
        for operation in deployment["operations"]:
            if operation.get("authProfile") == SIGV4:
                operation["authProfile"] = {
                    **SIGV4,
                    "bearerTokenReference": "FIXTURE_BEDROCK_API_KEY",
                }
    authority["contentDigest"] = content_digest(
        authority["schemaVersion"] + "/content",
        {key: value for key, value in authority.items() if key != "contentDigest"},
    )
    reply = (
        _event_stream([_chunk(event) for event in EVENTS])
        if streamed
        else httpx2.Response(200, json=NATIVE)
    )
    # Invented value; no key pair is set.
    sent, _, error = await _run(
        authority, reply, streamed=streamed, env={"FIXTURE_BEDROCK_API_KEY": "fixture-api-key"}
    )
    assert error is None, error
    assert sent[0].headers["authorization"] == "Bearer fixture-api-key"
    assert [name for name in sent[0].headers if name.lower().startswith("x-amz-")] == []
    # With neither, nothing is sent.
    sent, _, error = await _run(
        authority, httpx2.Response(200, json=NATIVE), streamed=False, env={}
    )
    assert error is not None and sent == []


async def test_an_incomplete_pair_sends_the_api_key_and_a_fault_on_a_set_pair_fails_closed(
    authority: Json,
) -> None:
    for deployment in authority["deployments"]:
        for operation in deployment["operations"]:
            if operation.get("authProfile") == SIGV4:
                operation["authProfile"] = {
                    **SIGV4,
                    "bearerTokenReference": "FIXTURE_BEDROCK_API_KEY",
                }
    authority["contentDigest"] = content_digest(
        authority["schemaVersion"] + "/content",
        {key: value for key, value in authority.items() if key != "contentDigest"},
    )
    api_key = {"FIXTURE_BEDROCK_API_KEY": "fixture-api-key"}
    for env, faults in [
        # The key id unset: the secret is unused, so its custody fault is never met.
        (api_key, frozenset({"FIXTURE_AWS_SECRET"})),
        # The key id set and the secret not set: an incomplete pair.
        ({**api_key, "FIXTURE_AWS_KEY_ID": "AKIDEXAMPLE"}, frozenset[str]()),
    ]:
        sent, events, error = await _run(
            authority, httpx2.Response(200, json=NATIVE), streamed=False, env=env, faults=faults
        )
        assert error is None and events[0].status == "completed", (env, error)
        assert len(sent) == 1
        assert sent[0].headers["authorization"] == "Bearer fixture-api-key"
    # A custody fault reading a set key pair refuses, and never falls back to the API key.
    for faults in (frozenset({"FIXTURE_AWS_SECRET"}), frozenset({"FIXTURE_AWS_KEY_ID"})):
        sent, _, error = await _run(
            authority,
            httpx2.Response(200, json=NATIVE),
            streamed=False,
            env={**ENV, **api_key},
            faults=faults,
        )
        assert error is not None and sent == [], faults


async def test_streamed_invoke_decodes_chunks_without_a_body_stream_flag(authority: Json) -> None:
    sent, events, error = await _run(
        authority, _event_stream([_chunk(event) for event in EVENTS]), streamed=True
    )
    assert error is None
    assert str(sent[0].url) == f"{ORIGIN}/model/{quote(ARN, safe='')}/invoke-with-response-stream"
    assert "stream" not in json.loads(sent[0].content)
    assert sent[0].headers["accept"] == "application/vnd.amazon.eventstream"
    assert events[-1].type == "response.completed"
    deltas = [event.delta for event in events if event.type == "response.output_text.delta"]
    assert "".join(deltas) == "ready"


async def test_a_beta_the_host_refuses_is_unsupported_here_and_never_sent_the_others_still_are(
    authority: Json,
) -> None:
    refused, kept = "fixture-refused-beta-2099-01-01", "fixture-beta-2099-01-01"
    deployment = next(
        entry for entry in authority["deployments"] if entry["providerApiOrigin"] == ORIGIN
    )
    # The host's reviewed envelope lists the betas it answers with a 400.
    deployment["nativeTransport"]["messagesEnvelope"]["refusedBetas"] = [refused]
    sent: list[httpx2.Request] = []
    decisions: list[FidelityDecision] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=NATIVE)

    def carrying(*betas: str) -> Json:
        return _request(providerOptions={"anthropic": {"betas": list(betas)}})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=ENV.get, http_client=client) as router:
            options = CallOptions(on_fidelity_decision=decisions.append)
            with pytest.raises(FidelityError) as refusal:
                await router.create(carrying(refused, kept), options)
            assert refusal.value.phase == "request"
            assert [
                (issue.fidelity, issue.feature)
                for issue in refusal.value.issues
                if issue.path == "$.headers.anthropic-beta"
            ] == [("unsupported", f"anthropic-beta {refused} on {deployment['providerId']}")]
            # Refused while the request is analysed: before the caller's admission and any send.
            assert decisions == [] and sent == []
            response = await router.create(carrying(kept), options)
    assert response.status == "completed" and len(decisions) == 1
    assert json.loads(sent[0].content)["anthropic_beta"] == [kept]


@pytest.mark.parametrize(
    "kind,code",
    [
        ("throttlingException", "rate_limit_error"),
        ("serviceUnavailableException", "overloaded_error"),
        ("validationException", "invalid_request_error"),
        ("fixtureUnlistedException", "api_error"),
    ],
)
async def test_a_stream_exception_fails_the_stream_with_its_anthropic_error(
    authority: Json, kind: str, code: str
) -> None:
    _, events, error = await _run(
        authority, _event_stream([_chunk(START), _exception(kind)]), streamed=True
    )
    # Python's engine raises a Messages terminal error event, naming its Anthropic type.
    assert isinstance(error, ProviderError), events
    assert error.data.provider_code == code


_PING = base64.b64encode(b'{"type":"ping"} ').decode()
_ERROR = json.dumps({"type": "error", "error": {"type": "api_error", "message": "x"}}).encode()
_MALFORMED: dict[str, bytes] = {
    "not-base64": _frame({":event-type": "chunk", ":message-type": "event"}, b'{"bytes":"***"}'),
    # 0xC3 0x28 is not UTF-8.
    "not-utf8": _frame({":event-type": "chunk", ":message-type": "event"}, b'{"bytes":"wyg="}'),
    # The ping with nonzero padding bits: b64decode accepts it, the decoder must not.
    "loose-base64": _frame(
        {":event-type": "chunk", ":message-type": "event"},
        json.dumps({"bytes": _PING[:-3] + "B=="}).encode(),
    ),
    "no-event-type": _frame({":message-type": "event"}, json.dumps({"bytes": _PING}).encode()),
    "no-exception-type": _frame({":message-type": "exception"}, _ERROR),
    "no-error-code": _frame({":message-type": "error", ":error-message": "x"}, b""),
    "no-error-message": _frame({":message-type": "error", ":error-code": "x"}, b""),
    "no-message-type": _frame({}, _ERROR),
    # Python's json accepts NaN and recurses per nesting level; TypeScript refuses both.
    "nan": _frame(
        {":event-type": "chunk", ":message-type": "event"},
        json.dumps({"bytes": base64.b64encode(b'{"type":"ping","n":NaN}').decode()}).encode(),
    ),
    "deep": _frame(
        {":event-type": "chunk", ":message-type": "event"},
        json.dumps(
            {
                "bytes": base64.b64encode(
                    b'{"type":"ping","n":' + b"[" * 16000 + b"]" * 16000 + b"}"
                ).decode()
            }
        ).encode(),
    ),
}


@pytest.mark.parametrize("case", ["corrupt", "truncated", *_MALFORMED])
async def test_a_malformed_event_stream_is_an_invalid_response(authority: Json, case: str) -> None:
    frames = [_chunk(event) for event in EVENTS]
    if case == "corrupt":
        frames[1] = frames[1][:-1] + bytes([frames[1][-1] ^ 1])
    elif case == "truncated":
        frames = [b"".join(frames)[:-3]]
    else:
        frames.insert(1, _MALFORMED[case])
    _, _, error = await _run(authority, _event_stream(frames), streamed=True)
    assert isinstance(error, ProviderError)
    assert error.data.subkind == "ServerError" and error.data.invalid_response


async def test_a_well_formed_unknown_event_is_skipped(authority: Json) -> None:
    unknown = _frame(
        {":event-type": "fixtureFutureEvent", ":message-type": "event"}, json.dumps({}).encode()
    )
    frames = [_chunk(event) for event in EVENTS]
    _, events, error = await _run(
        authority, _event_stream([frames[0], unknown, *frames[1:]]), streamed=True
    )
    assert error is None and events[-1].type == "response.completed"


def test_the_envelope_body_keeps_stream_unless_the_path_chooses_it() -> None:
    from tokedex.engine.runtime import enveloped_messages_body

    body = {"model": "m", "stream": True, "max_tokens": 1, "anthropic_beta": ["stale"]}
    path_addressed = {"model": "path", "anthropicVersion": "fixture-2099-01-01"}
    assert enveloped_messages_body(body, path_addressed, ["fixture-beta"]) == {
        "anthropic_version": "fixture-2099-01-01",
        "stream": True,
        "max_tokens": 1,
    }
    bedrock = TRANSPORT["messagesEnvelope"]
    assert enveloped_messages_body(body, bedrock, ["b", "a", "b"]) == {
        "anthropic_version": "bedrock-2023-05-31",
        "max_tokens": 1,
        "anthropic_beta": ["b", "a"],
    }


async def test_an_event_stream_host_bound_to_an_api_key_is_never_ready(
    authority: Json,
) -> None:
    deployment = next(
        entry for entry in authority["deployments"] if entry.get("nativeTransport") == TRANSPORT
    )
    for operation in deployment["operations"]:
        operation["authProfileId"] = "fixture.key"
        operation["authProfile"] = {"type": "api-key", "header": "x-api-key"}
    reads: list[str] = []

    def read(name: str) -> str | None:
        reads.append(name)
        return ENV.get(name)

    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(500))
    ) as client:
        async with ManagedEngine(credentials=read, http_client=client) as router:
            assert not router.deployment_ready(router._deployments[deployment["deploymentId"]])  # pyright: ignore[reportPrivateUsage]
    assert "FIXTURE_AWS_SECRET" not in reads


async def test_a_signing_chat_row_of_the_same_provider_does_not_pin_the_invoke_deployment(
    authority: Json, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Mantle and InvokeModel share a provider: Mantle's Chat row (service
    # bedrock-mantle) pins only its own wires, so the Invoke deployment keeps
    # its own bedrock profile and is served.
    from tokedex.engine import runtime as runtime_module

    deployment = next(
        entry for entry in authority["deployments"] if entry.get("nativeTransport") == TRANSPORT
    )
    facts = runtime_module.load_provider_facts()
    facts["openAiCompatibleHosts"] = [
        *facts["openAiCompatibleHosts"],
        {
            "providerId": deployment["providerId"],
            "pathPrefix": "/v1",
            "authProfile": {**SIGV4, "service": "bedrock-mantle"},
        },
    ]
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    sent, events, error = await _run(authority, httpx2.Response(200, json=NATIVE), streamed=False)
    assert error is None and events[0].status == "completed"
    assert "/eu-west-3/bedrock/aws4_request" in sent[0].headers["authorization"]


@pytest.mark.parametrize("streamed", [False, True])
async def test_an_upstream_echo_of_the_bare_signature_is_scrubbed(
    authority: Json, streamed: bool
) -> None:
    signatures: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        signature = request.headers["authorization"].rsplit("Signature=", 1)[-1]
        signatures.append(signature)
        return httpx2.Response(400, json={"message": f"rejected signature {signature}"})

    error: ProviderError | None = None
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=ENV.get, http_client=client) as router:
            try:
                if streamed:
                    async for _ in router.stream(_request(), CallOptions()):
                        pass
                else:
                    await router.create(_request(), CallOptions())
            except ProviderError as caught:
                error = caught
    assert error is not None and len(signatures) == 1
    assert len(signatures[0]) == 64
    assert signatures[0] not in str(error)
    assert signatures[0] not in repr(error.data)
