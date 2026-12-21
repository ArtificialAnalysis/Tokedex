"""Gemini, Claude and partner models on Vertex AI: the reviewed rows' wire, and signed replay.

A shipped Gemini deployment, a shipped Messages deployment and a shipped Chat
deployment are rebound to the three Vertex rows (the TypeScript reference is provider-configuration
``vertex-hosts.ts``), on an invented project, with a service-account key made
per run. The token endpoint and the provider are local stubs; nothing leaves
the process. Claude on Vertex shares the Anthropic Messages continuation domain
with the Anthropic API, Bedrock and Azure, which accept each other's signed
thinking, so its signed state is sent as the client returned it. Gemini on
Vertex replays its thoughtSignature parts as Google returned them. A
Group may serve Gemini from Vertex beside the Gemini API: each host refuses the
other's thought signature, and that refusal is retried on the other host.
"""

from __future__ import annotations

import copy
import json
from collections.abc import Callable
from typing import Any

import httpx2
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex import AsyncRouter, Served
from tokedex.catalogue import content_digest, load_runtime, single_wire_operation
from tokedex.conformance.vectors import vectors_root
from tokedex.core.errors import ProviderError, RouterError
from tokedex.core.ir import FidelityError
from tokedex.engine import CompiledEngine, vertex_hosts
from tokedex.engine.fidelity import project_request
from tokedex.engine.runtime import CallOptions, load_provider_facts
from tokedex.engine.workload_identity import IdentitySource

Json = dict[str, Any]

PROFILE: Json = {
    "type": "oauth2-jwt-bearer",
    "header": "authorization",
    "credentialFormat": "service-account-json.v1",
    "tokenEndpoint": "https://oauth2.googleapis.com/token",
    "scope": "https://www.googleapis.com/auth/cloud-platform",
    "assertionLifetimeSeconds": 3600,
    "refreshSkewSeconds": 300,
    "exchangeTimeoutSeconds": 30,
}
REGIONAL = "https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}"
SLOTS: Json = {
    "location": {"kind": "host-label", "pattern": "^[a-z]+-[a-z]+[0-9]+$"},
    "project": {"kind": "path-segment", "pattern": "^[a-z][a-z0-9-]{4,28}[a-z0-9]$"},
}
SLOT_REFS: Json = {
    "location": {"kind": "environment", "reference": "VERTEX_LOCATION"},
    "project": {"kind": "environment", "reference": "VERTEX_PROJECT"},
}
ROWS: dict[str, Json] = {
    "gemini": {
        "implementation": "google.vertex",
        "dialect": "google.generate-content",
        "transport": {
            "basePath": "",
            "requestPath": "/publishers/google/models/{model}:generateContent",
            "streamPath": "/publishers/google/models/{model}:streamGenerateContent?alt=sse",
        },
        "upstream": "fixture-gemini",
        "path": "/publishers/google/models/fixture-gemini:generateContent",
    },
    "claude": {
        "implementation": "anthropic.vertex",
        "dialect": "anthropic.messages",
        "transport": {
            "basePath": "",
            "requestPath": "/publishers/anthropic/models/{model}:rawPredict",
            "streamPath": "/publishers/anthropic/models/{model}:streamRawPredict",
            "messagesEnvelope": {"model": "path", "anthropicVersion": "vertex-2023-10-16"},
        },
        "upstream": "fixture-claude@20260101",
        "path": "/publishers/anthropic/models/fixture-claude%4020260101:rawPredict",
    },
    # A partner model on Vertex's OpenAI endpoint: the model in the body, one path.
    "chat": {
        "implementation": "openai-compatible.vertex",
        "dialect": "openai.chat-completions",
        "transport": {"basePath": "", "requestPath": "/endpoints/openapi/chat/completions"},
        "upstream": "fixture-publisher/fixture-partner-maas",
        "path": "/endpoints/openapi/chat/completions",
    },
}
BASE = "https://north-east1-aiplatform.googleapis.com/v1/projects/fixture-project/locations/north-east1"
MODEL = "fixture-vertex"
REPLIES: dict[str, Json] = {
    "gemini": {
        "candidates": [
            {
                "content": {"role": "model", "parts": [{"text": "ready"}]},
                "finishReason": "STOP",
                "index": 0,
            }
        ],
        "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1, "totalTokenCount": 2},
    },
    "claude": {
        "id": "msg_fixture",
        "type": "message",
        "role": "assistant",
        "model": "fixture-upstream",
        "content": [{"type": "text", "text": "ready"}],
        "stop_reason": "end_turn",
        "usage": {"input_tokens": 1, "output_tokens": 1},
    },
    # As the probe found Vertex's OpenAI endpoint answering: reasoning in
    # reasoning_content, and no reasoning token count.
    "chat": {
        "id": "chatcmpl-fixture",
        "object": "chat.completion",
        "created": 0,
        "model": "fixture-upstream",
        "choices": [
            {
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": "ready",
                    "reasoning_content": "Thinking it over.",
                },
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3},
    },
}


def _material() -> str:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return json.dumps(
        {
            "type": "service_account",
            "client_email": "fixture@fixture-project.iam.example.invalid",
            "private_key_id": "fixture-key",
            "private_key": key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            ).decode(),
            "token_uri": "https://untrusted.example.invalid/token",
        }
    )


def _native_group(compiled: Json, dialect: str) -> tuple[Json, Json]:
    """A shipped single-member Group on the dialect's native lane, served as MODEL."""
    deployments = {entry["deploymentId"]: entry for entry in compiled["deployments"]}
    group = next(
        entry
        for entry in compiled["deploymentGroups"]
        if entry["enabled"]
        and entry["clientDialectId"] == dialect
        and len(entry["deploymentIds"]) == 1
        and deployments[entry["deploymentIds"][0]]["operations"][0]["providerDialectId"] == dialect
        # Claude's row stands in for Anthropic's own Group: a Messages host
        # serving another maker's model binds none of Claude's signed state.
        and (
            dialect != "anthropic.messages"
            or deployments[entry["deploymentIds"][0]]["providerId"] == "anthropic"
        )
    )
    group["publicModelId"] = MODEL
    return group, deployments[group["deploymentIds"][0]]


def _as_vertex(deployment: Json, row: Json) -> None:
    deployment.update(
        {
            "providerId": "vertex",
            "providerTenantId": "vertex-default",
            "trustedImplementationId": row["implementation"],
            "providerApiOrigin": REGIONAL,
            "slots": copy.deepcopy(SLOTS),
            "slotResolverRefs": copy.deepcopy(SLOT_REFS),
            "nativeTransport": copy.deepcopy(row["transport"]),
            "upstreamModelId": row["upstream"],
            "modelPathSegments": [row["upstream"]],
            "credentialResolverRef": {
                "kind": "environment",
                "reference": "VERTEX_SERVICE_ACCOUNT_JSON",
            },
        }
    )
    deployment.pop("wireModelId", None)
    for operation in deployment["operations"]:
        operation["authProfileId"] = "vertex.service-account"
        operation["authProfile"] = copy.deepcopy(PROFILE)


def _install(monkeypatch: pytest.MonkeyPatch, runtime: Json, deployment: Json) -> None:
    """Reseal the runtime and install it with a provider-facts row for the Vertex deployment."""
    compiled = runtime["compiled"]
    compiled["contentDigest"] = content_digest(
        compiled["schemaVersion"] + "/content",
        {key: value for key, value in compiled.items() if key != "contentDigest"},
    )
    facts = copy.deepcopy(load_provider_facts())
    # The provider-facts row follows the deployment, as a consistently mistaken delivery would.
    facts["providerBindings"].append(
        {
            "providerId": deployment["providerId"],
            "trustedImplementationId": deployment["trustedImplementationId"],
            "origin": deployment["providerApiOrigin"],
            "providerTenantId": deployment["providerTenantId"],
            "credential": deployment["credentialResolverRef"]["reference"],
        }
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)


def _rebind(
    monkeypatch: pytest.MonkeyPatch,
    family: str,
    change: Callable[[Json, Json], None] | None = None,
) -> None:
    row = ROWS[family]
    runtime = load_runtime()
    compiled = runtime["compiled"]
    _, deployment = _native_group(compiled, row["dialect"])
    _as_vertex(deployment, row)
    if change is not None:
        change(deployment, compiled)
    _install(monkeypatch, runtime, deployment)


VERTEX_GEMINI_DOMAIN = "vertex.generate-content.conversation"


def _beside_gemini_api(monkeypatch: pytest.MonkeyPatch, vertex_attempts: int = 1) -> Json:
    """Serve the shipped Gemini native Group from a Vertex member, then from its Gemini API
    member, in order with two attempts, each member on its own continuation domain."""
    runtime = load_runtime()
    compiled = runtime["compiled"]
    group, direct = _native_group(compiled, "google.generate-content")
    vertex = copy.deepcopy(direct)
    vertex["deploymentId"] = direct["deploymentId"] + "--vertex"
    _as_vertex(vertex, ROWS["gemini"])
    vertex["limits"]["maxNativeAttempts"] = vertex_attempts
    for operation in vertex["operations"]:
        operation["continuationDomainId"] = VERTEX_GEMINI_DOMAIN
    compiled["deployments"].append(vertex)
    group["deploymentIds"] = [vertex["deploymentId"], direct["deploymentId"]]
    single_wire_operation(group)["continuationDomainId"] = VERTEX_GEMINI_DOMAIN
    group["routingStrategy"] = next(
        strategy
        for strategy in runtime["registries"]["routingStrategy"]["strategies"]
        if strategy["routingStrategyId"] == "routing.ordered.v1"
    )
    group["routing"]["maxTotalNativeAttempts"] = group["totalNativeAttemptCeiling"] = 2
    _install(monkeypatch, runtime, vertex)
    return compiled


async def _run(
    family: str,
    request: Json,
    reply: Callable[[httpx2.Request], httpx2.Response] | None = None,
) -> tuple[list[httpx2.Request], list[httpx2.Request], Any, BaseException | None]:
    exchanges: list[httpx2.Request] = []
    sent: list[httpx2.Request] = []

    def upstream(outgoing: httpx2.Request) -> httpx2.Response:
        if str(outgoing.url) == PROFILE["tokenEndpoint"]:
            exchanges.append(outgoing)
            return httpx2.Response(
                200, json={"access_token": "fixture-vertex-token", "expires_in": 3600}
            )
        sent.append(outgoing)
        return reply(outgoing) if reply is not None else httpx2.Response(200, json=REPLIES[family])

    environment = {
        "VERTEX_SERVICE_ACCOUNT_JSON": _material(),
        "VERTEX_LOCATION": "north-east1",
        "VERTEX_PROJECT": "fixture-project",
        "GEMINI_API_KEY": "fixture-gemini-api-key",
    }
    result: Any = None
    error: BaseException | None = None
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=environment.get, http_client=client) as router:
            try:
                result = await router.create(request, CallOptions())
            except (FidelityError, ValueError, RouterError) as caught:
                error = caught
    return exchanges, sent, result, error


def _request(*history: Json) -> Json:
    return {
        "model": MODEL,
        "maxOutputTokens": 64,
        "input": [
            {"type": "message", "role": "user", "content": "Find it."},
            *history,
            {"type": "message", "role": "user", "content": "Again."},
        ],
    }


@pytest.mark.parametrize("family", ["gemini", "claude", "chat"])
@pytest.mark.parametrize("regional", [True, False])
async def test_vertex_identity_replaces_the_service_account_key(
    monkeypatch: pytest.MonkeyPatch, family: str, regional: bool
) -> None:
    def change(deployment: Json, _: Json) -> None:
        if not regional:
            deployment["providerApiOrigin"] = (
                "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global"
            )
            del deployment["slotResolverRefs"]["location"]
            del deployment["slots"]["location"]

    _rebind(monkeypatch, family, change)
    requests: list[httpx2.Request] = []
    reads: list[str] = []

    def credentials(name: str) -> str | None:
        reads.append(name)
        assert name != "VERTEX_SERVICE_ACCOUNT_JSON"
        return {
            "VERTEX_WORKLOAD_IDENTITY": json.dumps(
                {
                    "source": "pod",
                    "projectNumber": "12345",
                    "poolId": "pool",
                    "providerId": "issuer",
                }
            ),
            "VERTEX_PROJECT": "fixture-project",
            "VERTEX_LOCATION": "north-east1",
        }.get(name)

    def upstream(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        if str(request.url) == "https://sts.googleapis.com/v1/token":
            return httpx2.Response(
                200, json={"access_token": "federated", "expires_in": 3600, "token_type": "Bearer"}
            )
        return httpx2.Response(200, json=REPLIES[family])

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        ManagedEngine(
            credentials=credentials,
            http_client=client,
            identity_sources={"pod": IdentitySource("VERTEX_WORKLOAD_IDENTITY", lambda: "fixture")},
        ) as router,
    ):
        await router.create(_request(), CallOptions())
    base = (
        BASE
        if regional
        else ("https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global")
    )
    assert "VERTEX_SERVICE_ACCOUNT_JSON" not in reads
    assert [str(r.url) for r in requests] == [
        "https://sts.googleapis.com/v1/token",
        base + ROWS[family]["path"],
    ]
    assert requests[-1].headers["authorization"] == "Bearer federated"


@pytest.mark.parametrize("family", ["gemini", "claude", "chat"])
async def test_a_vertex_row_exchanges_a_token_and_sends_the_reviewed_wire(
    monkeypatch: pytest.MonkeyPatch, family: str
) -> None:
    _rebind(monkeypatch, family)
    exchanges, sent, result, error = await _run(family, _request())
    assert error is None and result.status == "completed"
    assert len(exchanges) == 1 and len(sent) == 1
    request = sent[0]
    assert str(request.url) == BASE + ROWS[family]["path"]
    assert request.headers["authorization"] == "Bearer fixture-vertex-token"
    body = json.loads(request.content)
    if family == "chat":
        assert body["model"] == ROWS["chat"]["upstream"]
        assert "Thinking it over." in json.dumps(result.output, default=str)
        return
    assert "model" not in body
    if family == "claude":
        assert body["anthropic_version"] == "vertex-2023-10-16"
        assert "anthropic-version" not in request.headers


SIGNED: dict[str, list[tuple[str, Json]]] = {
    "gemini": [
        (
            "output text",
            {
                "type": "message",
                "id": "message_fixture",
                "assistantMessageId": "assistant_fixture",
                "role": "assistant",
                "content": [
                    {
                        "type": "output_text",
                        "text": "Here it is.",
                        "annotations": [],
                        "providerState": [
                            {
                                "type": "google.thought_signature",
                                "signature": "Zml4dHVyZS10ZXh0LXNpZw==",
                                "encoding": "base64",
                            }
                        ],
                    }
                ],
            },
        ),
        (
            "a thought",
            {
                "type": "reasoning",
                "id": "reasoning_fixture",
                "assistantMessageId": "assistant_fixture",
                "summary": [],
                "content": [
                    {
                        "type": "reasoning_text",
                        "text": "Thinking it over.",
                        "providerState": [
                            {
                                "type": "google.thought_signature",
                                "signature": "Zml4dHVyZS10aG91Z2h0LXNpZw==",
                                "encoding": "base64",
                            }
                        ],
                    }
                ],
            },
        ),
    ],
    "claude": [
        (
            "a redacted_thinking block",
            {
                "type": "reasoning",
                "id": "reasoning_fixture",
                "assistantMessageId": "assistant_fixture",
                "summary": [],
                "content": [],
                "providerState": [
                    {"type": "anthropic.redacted_thinking", "data": "Zml4dHVyZS1yZWRhY3RlZA=="}
                ],
            },
        ),
        (
            "a thinking block",
            {
                "type": "reasoning",
                "id": "reasoning_fixture",
                "assistantMessageId": "assistant_fixture",
                "summary": [],
                "content": [{"type": "reasoning_text", "text": "Look it up."}],
                "providerState": [
                    {"type": "anthropic.thinking", "signature": "fixture-vertex-signature"}
                ],
            },
        ),
    ],
}


@pytest.mark.parametrize("label,item", SIGNED["gemini"])
async def test_gemini_signed_state_to_a_vertex_row_is_sent_verbatim(
    monkeypatch: pytest.MonkeyPatch, label: str, item: Json
) -> None:
    _rebind(monkeypatch, "gemini")
    signature = item["content"][0]["providerState"][0]["signature"]
    exchanges, sent, _, error = await _run("gemini", _request(item))
    assert error is None and len(exchanges) == 1 and len(sent) == 1, label
    parts = [
        part for content in json.loads(sent[0].content)["contents"] for part in content["parts"]
    ]
    assert [part.get("thoughtSignature") for part in parts if "thoughtSignature" in part] == [
        signature
    ], label


@pytest.mark.parametrize("label,item", SIGNED["claude"])
async def test_claude_signed_state_to_a_vertex_row_is_sent_verbatim(
    monkeypatch: pytest.MonkeyPatch, label: str, item: Json
) -> None:
    _rebind(monkeypatch, "claude")
    exchanges, sent, _, error = await _run("claude", _request(item))
    assert error is None and len(exchanges) == 1 and len(sent) == 1, label
    state = item["providerState"][0]
    blocks = [
        block
        for message in json.loads(sent[0].content)["messages"]
        if isinstance(message["content"], list)
        for block in message["content"]
        if block["type"] in {"thinking", "redacted_thinking"}
    ]
    expected = (
        {"signature": state["signature"]}
        if state["type"] == "anthropic.thinking"
        else {"data": state["data"]}
    )
    assert [{key: block[key] for key in expected} for block in blocks] == [expected], label


@pytest.mark.parametrize("family", ["gemini", "claude"])
async def test_the_same_history_without_signed_state_is_sent(
    monkeypatch: pytest.MonkeyPatch, family: str
) -> None:
    _rebind(monkeypatch, family)
    plain: Json = {
        "type": "message",
        "id": "message_fixture",
        "assistantMessageId": "assistant_fixture",
        "role": "assistant",
        "content": [{"type": "output_text", "text": "Here it is.", "annotations": []}],
    }
    _, sent, _, error = await _run(family, _request(plain))
    assert error is None and len(sent) == 1
    assert b"thoughtSignature" not in sent[0].content and b'"thinking"' not in sent[0].content


async def test_vertex_beside_the_gemini_api_loads_each_member_on_its_own_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    compiled = _beside_gemini_api(monkeypatch)
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: pytest.fail("no dispatch"))
    ) as client:
        # The supplied authority is held to the installed one, member by member.
        async with ManagedEngine(
            authority=copy.deepcopy(compiled), credentials={}, http_client=client
        ) as engine:
            members = engine.address_deployments(MODEL, "google.generate-content")
    assert sorted(member["trustedImplementationId"] for member in members) == [
        "google.direct",
        "google.vertex",
    ]
    assert len({member["operation"]["continuationDomainId"] for member in members}) == 2


SIGNATURE = "Zml4dHVyZS1kaXJlY3Qtc2lnbmF0dXJl"


def _signed_call() -> Json:
    """A history carrying a signed function call and its result, with no lease."""
    return {
        "model": MODEL,
        "maxOutputTokens": 64,
        "input": [
            {"type": "message", "role": "user", "content": "Find it."},
            {
                "type": "function_call",
                "callId": "call_fixture",
                "callIdSource": "provider",
                "name": "lookup",
                "arguments": json.dumps({"q": "x"}),
                "assistantMessageId": "assistant_fixture",
                "providerState": [
                    {
                        "type": "google.thought_signature",
                        "signature": SIGNATURE,
                        "encoding": "base64",
                    }
                ],
            },
            {
                "type": "function_call_output",
                "callId": "call_fixture",
                "output": json.dumps({"result": "found"}),
            },
        ],
        "tools": [
            {
                "type": "function",
                "name": "lookup",
                "description": "Find a fixture",
                "parameters": {"type": "object", "properties": {"q": {"type": "string"}}},
            }
        ],
    }


def _refused_signature(message: str) -> httpx2.Response:
    # Each host answers the other's thought signature with HTTP 400 INVALID_ARGUMENT.
    return httpx2.Response(
        400, json={"error": {"code": 400, "message": message, "status": "INVALID_ARGUMENT"}}
    )


# With two attempts of its own, the refusing member still isn't asked again.
@pytest.mark.parametrize("vertex_attempts", [1, 2])
async def test_vertex_beside_the_gemini_api_retries_a_refused_signature_on_the_other_host(
    monkeypatch: pytest.MonkeyPatch, vertex_attempts: int
) -> None:
    _beside_gemini_api(monkeypatch, vertex_attempts)

    def reply(request: httpx2.Request) -> httpx2.Response:
        if request.url.host.endswith("aiplatform.googleapis.com"):
            return _refused_signature("Invalid thought signature.")
        return httpx2.Response(200, json=REPLIES["gemini"])

    _, sent, result, error = await _run("gemini", _signed_call(), reply)
    assert error is None and result.status == "completed"
    assert [request.url.host for request in sent] == [
        "north-east1-aiplatform.googleapis.com",
        "generativelanguage.googleapis.com",
    ]
    for request in sent:
        parts = [
            part for content in json.loads(request.content)["contents"] for part in content["parts"]
        ]
        assert [part["thoughtSignature"] for part in parts if "thoughtSignature" in part] == [
            SIGNATURE
        ]


async def test_vertex_beside_the_gemini_api_does_not_retry_a_missing_signature(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # No host could take a request whose signature is missing altogether.
    _beside_gemini_api(monkeypatch)
    _, sent, _, error = await _run(
        "gemini",
        _signed_call(),
        lambda _: _refused_signature(
            "Function call is missing a thought_signature in functionCall parts."
        ),
    )
    assert isinstance(error, ProviderError) and error.data.status_code == 400
    assert len(sent) == 1


@pytest.mark.parametrize("stream", [False, True], ids=["create", "stream"])
@pytest.mark.parametrize("pin", [None, "vertex", "google"])
async def test_vertex_beside_the_gemini_api_native_call_reports_the_provider_that_served(
    monkeypatch: pytest.MonkeyPatch, pin: str | None, stream: bool
) -> None:
    compiled = _beside_gemini_api(monkeypatch)
    group = next(entry for entry in compiled["deploymentGroups"] if entry["publicModelId"] == MODEL)
    vertex, direct = group["deploymentIds"]
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        if str(request.url) == PROFILE["tokenEndpoint"]:
            return httpx2.Response(
                200, json={"access_token": "fixture-vertex-token", "expires_in": 3600}
            )
        sent.append(request)
        if stream:
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(REPLIES['gemini'])}\n\n",
            )
        return httpx2.Response(200, json=REPLIES["gemini"])

    served: list[Served] = []
    call: Json = {
        "model": MODEL,
        "contents": [{"role": "user", "parts": [{"text": "Find it."}]}],
        "on_served": served.append,
        **({"providers": [pin]} if pin is not None else {}),
    }
    credentials = {
        "VERTEX_SERVICE_ACCOUNT_JSON": _material(),
        "VERTEX_LOCATION": "north-east1",
        "VERTEX_PROJECT": "fixture-project",
        "GEMINI_API_KEY": "fixture-gemini-api-key",
    }
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(credentials=credentials, http_client=client) as router,
    ):
        if stream:
            async with router.generate_content.stream(**call) as events:
                assert [event async for event in events]
        else:
            await router.generate_content.create(**call)
    # In order, the Vertex member answers unless the pin names only the Gemini API.
    answered = ("google", direct) if pin == "google" else ("vertex", vertex)
    assert len(sent) == 1
    assert sent[0].url.host.endswith(
        "generativelanguage.googleapis.com" if pin == "google" else "aiplatform.googleapis.com"
    )
    assert [(entry.provider, entry.deployment) for entry in served] == [answered]


@pytest.mark.parametrize(
    ("domain", "dialect", "foreign"),
    [
        (
            VERTEX_GEMINI_DOMAIN,
            "google.generate-content",
            {"type": "anthropic.thinking", "signature": "fixture-signature"},
        ),
    ],
)
def test_a_vertex_continuation_domain_drops_another_familys_signed_reasoning(
    domain: str, dialect: str, foreign: Json
) -> None:
    group = next(
        entry
        for entry in load_runtime()["compiled"]["deploymentGroups"]
        if any(
            rule["degradationId"] == "drop-foreign-reasoning-replay"
            for rule in single_wire_operation(entry)["fidelityAdmission"]["degradationDecisions"]
        )
    )
    single_wire_operation(group)["continuationDomainId"] = domain
    item: Json = {
        "type": "reasoning",
        "id": "rs_fixture",
        "assistantMessageId": "assistant_fixture",
        "summary": [],
        "content": [{"type": "reasoning_text", "text": "Thinking it over."}],
        "providerState": [foreign],
    }
    request: Json = {
        "model": MODEL,
        "input": [{"type": "message", "role": "user", "content": "Find it."}, item],
    }
    projected, losses = project_request(
        request,
        {"operation": {"providerDialectId": dialect}},
        group,
        single_wire_operation(group),
        set(),
        "best_effort",
        defaulted=False,
    )
    assert [entry["type"] for entry in projected["input"]] == ["message"]
    assert [loss.feature for loss in losses] == ["foreign signed reasoning item"]


def test_the_reviewed_rows_equal_the_typescript_rows() -> None:
    vector = json.loads((vectors_root() / "vertex" / "host-rows.json").read_text())
    assert vector["reservedCredential"] == vertex_hosts.RESERVED_CREDENTIAL
    assert vector["authProfileId"] == vertex_hosts.AUTH_PROFILE_ID
    assert vector["authProfile"] == vertex_hosts.AUTH_PROFILE
    assert vector["rows"] == list(vertex_hosts.ROWS)


def _other(compiled: Json, deployment: Json) -> Json:
    """Another installed deployment, of another provider, with a static profile."""
    return next(
        entry
        for entry in compiled["deployments"]
        if entry is not deployment
        and entry["providerId"] != "vertex"
        and entry.get("slots") is None
        and all(operation.get("authProfile") is None for operation in entry["operations"])
    )


def _operations(target: Json, profile: Json) -> None:
    for operation in target["operations"]:
        operation["authProfile"] = profile


def _sigv4(**references: str) -> Json:
    return {"type": "aws-sigv4", "service": "bedrock", **references}


GLOBAL = "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global"
OUTSIDE: list[tuple[str, Callable[[Json, Json], None]]] = [
    (
        "another token endpoint",
        lambda d, _: _operations(
            d, {**PROFILE, "tokenEndpoint": "https://oauth2.fixture.invalid/token"}
        ),
    ),
    (
        "another scope",
        lambda d, _: _operations(d, {**PROFILE, "scope": "https://scope.fixture.invalid/all"}),
    ),
    (
        "another assertion lifetime",
        lambda d, _: _operations(d, {**PROFILE, "assertionLifetimeSeconds": 1800}),
    ),
    (
        "a static bearer profile",
        lambda d, _: _operations(d, {"type": "bearer", "header": "authorization"}),
    ),
    (
        "a static API-key profile",
        lambda d, _: _operations(d, {"type": "api-key", "header": "x-goog-api-key"}),
    ),
    (
        "another host",
        lambda d, _: d.update(
            providerApiOrigin=REGIONAL.replace("googleapis.com", "fixture.invalid")
        ),
    ),
    ("another slot grammar", lambda d, _: d["slots"]["location"].update(pattern="^.*$")),
    ("the global origin with regional slots", lambda d, _: d.update(providerApiOrigin=GLOBAL)),
    (
        "another transport",
        lambda d, _: d["nativeTransport"].update(
            requestPath="/publishers/fixture/models/{model}:predict"
        ),
    ),
    ("another ProviderTenant", lambda d, _: d.update(providerTenantId="vertex-fixture-other")),
    (
        "another credential",
        lambda d, _: d["credentialResolverRef"].update(reference="VERTEX_FIXTURE_OTHER_KEY_JSON"),
    ),
    (
        "another slot reference",
        lambda d, _: d["slotResolverRefs"]["project"].update(
            reference="VERTEX_FIXTURE_OTHER_PROJECT"
        ),
    ),
    ("another provider", lambda d, _: d.update(providerId="vertex-fixture-other")),
]
RESERVED: list[tuple[str, Callable[[Json, Json], None]]] = [
    (
        "another deployment's primary credential",
        lambda d, c: _other(c, d)["credentialResolverRef"].update(
            reference="VERTEX_SERVICE_ACCOUNT_JSON"
        ),
    ),
    (
        "a SigV4 access-key companion",
        lambda d, c: _operations(
            _other(c, d), _sigv4(accessKeyIdReference="VERTEX_SERVICE_ACCOUNT_JSON")
        ),
    ),
    (
        "a SigV4 session-token companion",
        lambda d, c: _operations(
            _other(c, d),
            _sigv4(
                accessKeyIdReference="FIXTURE_AWS_KEY_ID",
                sessionTokenReference="VERTEX_SERVICE_ACCOUNT_JSON",
            ),
        ),
    ),
    (
        "a slot reference",
        lambda d, c: _other(c, d).update(
            slotResolverRefs={
                "resource": {"kind": "environment", "reference": "VERTEX_SERVICE_ACCOUNT_JSON"}
            }
        ),
    ),
]


@pytest.mark.parametrize("family", ["gemini", "claude", "chat"])
@pytest.mark.parametrize(
    ("label", "change"), OUTSIDE + RESERVED, ids=[label for label, _ in OUTSIDE + RESERVED]
)
async def test_an_installed_deployment_outside_the_reviewed_row_is_refused_before_any_read(
    monkeypatch: pytest.MonkeyPatch, family: str, label: str, change: Callable[[Json, Json], None]
) -> None:
    _rebind(monkeypatch, family, change)
    reads: list[str] = []
    sent: list[httpx2.Request] = []

    def credential(name: str) -> str | None:
        reads.append(name)
        return None

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(500)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        with pytest.raises(ValueError, match="reviewed Vertex row|reserved to Vertex"):
            CompiledEngine(credentials=credential, http_client=client)
    assert (reads, sent) == ([], []), label


@pytest.mark.parametrize("missing", ["VERTEX_LOCATION", "VERTEX_PROJECT"])
def test_a_vertex_chat_row_with_an_unset_slot_is_not_ready_before_the_key_is_read(
    monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    _rebind(monkeypatch, "chat")
    environment = {
        "VERTEX_LOCATION": "north-east1",
        "VERTEX_PROJECT": "fixture-project",
        "VERTEX_SERVICE_ACCOUNT_JSON": "fixture-unread-key",
    }
    reads: list[str] = []

    def credential(name: str) -> str | None:
        reads.append(name)
        return environment.get(name)

    engine = CompiledEngine(credentials=credential)
    deployment = next(
        entry
        for entry in engine.authority["deployments"]
        if entry.get("trustedImplementationId") == ROWS["chat"]["implementation"]
    )
    assert engine.deployment_ready(deployment) is True
    environment.pop(missing)
    reads.clear()
    assert engine.deployment_ready(deployment) is False
    assert "VERTEX_SERVICE_ACCOUNT_JSON" not in reads


async def test_a_vertex_chat_error_echoing_the_token_does_not_disclose_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _rebind(monkeypatch, "chat")
    echoed = {"error": {"code": 401, "message": "echo Bearer fixture-vertex-token"}}
    _, sent, _, error = await _run(
        "chat", _request(), reply=lambda _: httpx2.Response(401, json=echoed)
    )
    assert isinstance(error, RouterError) and len(sent) == 1
    assert "fixture-vertex-token" not in repr(error) + str(error)
