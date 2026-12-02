"""The three reviewed Vertex AI host rows, and their credential reservation.

Python's copy of TypeScript's provider-configuration ``vertex-hosts.ts``,
held equal to it by ``conformance/vectors/vertex/host-rows.json``. A delivered
catalogue's deployment naming a Vertex implementation is checked against the
row itself, not just against the installed deployment, so a mistaken
projection is refused too. Checked when the engine is built, before any
credential is read.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from typing import Any

from tokedex.core.account_rows import VERTEX_CHAT_IMPLEMENTATION
from tokedex.engine import aws_sigv4

Json = dict[str, Any]

RESERVED_CREDENTIAL = "VERTEX_SERVICE_ACCOUNT_JSON"
AUTH_PROFILE_ID = "vertex.service-account"
AUTH_PROFILE: Json = {
    "type": "oauth2-jwt-bearer",
    "header": "authorization",
    "credentialFormat": "service-account-json.v1",
    "tokenEndpoint": "https://oauth2.googleapis.com/token",
    "scope": "https://www.googleapis.com/auth/cloud-platform",
    "assertionLifetimeSeconds": 3600,
    "refreshSkewSeconds": 300,
    "exchangeTimeoutSeconds": 30,
}

_PROJECT: Json = {"kind": "path-segment", "pattern": "^[a-z][a-z0-9-]{4,28}[a-z0-9]$"}
_LOCATION: Json = {"kind": "host-label", "pattern": "^[a-z]+-[a-z]+[0-9]+$"}
_ACCOUNT: Json = {
    "providerId": "vertex",
    "providerTenantId": "vertex-default",
    "credential": RESERVED_CREDENTIAL,
    "slotResolverRefs": {
        "location": {"kind": "environment", "reference": "VERTEX_LOCATION"},
        "project": {"kind": "environment", "reference": "VERTEX_PROJECT"},
    },
    "templates": [
        {
            "origin": "https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}",
            "slots": {"location": _LOCATION, "project": _PROJECT},
        },
        {
            "origin": "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global",
            "slots": {"project": _PROJECT},
        },
    ],
}

ROWS: tuple[Json, ...] = (
    {
        **_ACCOUNT,
        "implementationId": "google.vertex",
        "providerDialectId": "google.generate-content",
        "nativeTransport": {
            "basePath": "",
            "requestPath": "/publishers/google/models/{model}:generateContent",
            "streamPath": "/publishers/google/models/{model}:streamGenerateContent?alt=sse",
        },
    },
    {
        **_ACCOUNT,
        "implementationId": "anthropic.vertex",
        "providerDialectId": "anthropic.messages",
        "nativeTransport": {
            "basePath": "",
            "requestPath": "/publishers/anthropic/models/{model}:rawPredict",
            "streamPath": "/publishers/anthropic/models/{model}:streamRawPredict",
            "messagesEnvelope": {"model": "path", "anthropicVersion": "vertex-2023-10-16"},
        },
    },
    # Partner models on Vertex's OpenAI endpoint: the model in the body, one path.
    {
        **_ACCOUNT,
        "implementationId": VERTEX_CHAT_IMPLEMENTATION,
        "providerDialectId": "openai.chat-completions",
        "nativeTransport": {
            "basePath": "",
            "requestPath": "/endpoints/openapi/chat/completions",
        },
    },
)
_BY_IMPLEMENTATION = {row["implementationId"]: row for row in ROWS}
# The rows served through the reviewed OpenAI-compatible Chat lane, as TypeScript's
# trusted adapters install them.
CHAT_IMPLEMENTATIONS = frozenset(
    row["implementationId"] for row in ROWS if row["providerDialectId"] == "openai.chat-completions"
)


# Provider dialects whose Groups may serve members from more than one continuation
# domain. Gemini on Google AI Studio and on Vertex sign with the same state type but
# refuse each other's signatures, each with a 400 the Google client marks
# `signed_state_rejected`. OpenAI and Azure OpenAI encrypt Responses reasoning under
# different keys and refuse each other's items with a 400 `invalid_encrypted_content`,
# which the Responses client marks the same way. The engine retries such a refusal on a
# member of another domain, so the conversation reaches the host that signed it. A
# dialect whose refusal no client marks stays single-domain.
_MULTI_DOMAIN_DIALECTS = frozenset(
    {_BY_IMPLEMENTATION["google.vertex"]["providerDialectId"], "openai.responses"}
)


def mixes_continuation_domains(provider_dialect_id: str) -> bool:
    """Whether a Group on this provider dialect may serve members from more than one
    continuation domain."""
    return provider_dialect_id in _MULTI_DOMAIN_DIALECTS


def _within_row(deployment: Json, row: Json, profiles: list[Json]) -> bool:
    slots = deployment.get("slots")
    template = next(
        (
            entry
            for entry in row["templates"]
            if entry["origin"] == deployment.get("providerApiOrigin") and entry["slots"] == slots
        ),
        None,
    )
    return (
        template is not None
        and deployment.get("providerId") == row["providerId"]
        and deployment.get("providerTenantId") == row["providerTenantId"]
        and deployment.get("credentialResolverRef")
        == {"kind": "environment", "reference": row["credential"]}
        and deployment.get("slotResolverRefs")
        == {name: row["slotResolverRefs"][name] for name in template["slots"]}
        and deployment.get("nativeTransport") == row["nativeTransport"]
        and all(
            operation.get("providerDialectId") == row["providerDialectId"]
            for operation in deployment["operations"]
        )
        and all(profile == AUTH_PROFILE for profile in profiles)
    )


def _reference(value: object) -> object:
    return value.get("reference") if isinstance(value, dict) else None  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]


def _names(deployment: Json, profiles: list[Json]) -> Iterable[object]:
    yield _reference(deployment.get("credentialResolverRef"))
    for profile in profiles:
        required, optional = aws_sigv4.companion_references(profile)
        yield from required
        yield from optional
    references: Json = deployment.get("slotResolverRefs") or {}
    for reference in references.values():
        yield _reference(reference)


def assert_vertex_bindings(
    deployments: Iterable[Json], auth_profile: Callable[[Json], Json]
) -> None:
    """Refuse a Vertex deployment outside its reviewed row, and any other
    deployment that names the reserved key as its credential, a companion or a slot."""
    for deployment in deployments:
        profiles = [auth_profile(operation) for operation in deployment["operations"]]
        row = _BY_IMPLEMENTATION.get(deployment.get("trustedImplementationId"))
        if row is not None:
            if not _within_row(deployment, row, profiles):
                raise ValueError("compiled deployment is outside its reviewed Vertex row")
        elif RESERVED_CREDENTIAL in _names(deployment, profiles):
            raise ValueError("compiled deployment reads a credential reserved to Vertex")
