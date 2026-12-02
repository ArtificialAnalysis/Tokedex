"""Cohere's v2 Chat API as compiled routing serves it.

The port of TypeScript's ``cohere.direct`` trusted adapter
(``provider-runtime-assets/trusted-adapters``). No catalogue row names Cohere yet, so its
binding is reviewed here, and a deployment is served only when it restates it exactly.
The delivered provider facts carry its ``cohere.bearer`` profile and reserved key.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from tokedex.codecs.cohere import COHERE

Json = dict[str, Any]

IMPLEMENTATION_ID = "cohere.direct"
PROFILE_ID = "cohere.bearer"
# The client appends /v2/chat to the reviewed origin.
CHAT_PATH = "/v2/chat"

BINDING: Json = {
    "providerId": "cohere",
    "trustedImplementationId": IMPLEMENTATION_ID,
    "origin": "https://api.cohere.com",
    "providerTenantId": "cohere-default",
    "credential": "COHERE_API_KEY",
}
CREDENTIAL_REF: Json = {"kind": "environment", "reference": BINDING["credential"]}
# The delivered cohere.bearer profile, which every Cohere operation must resolve to exactly.
PROFILE: Json = {"type": "bearer", "header": "authorization"}


def is_cohere(deployment: Json) -> bool:
    return (
        deployment.get("providerId") == BINDING["providerId"]
        or deployment.get("trustedImplementationId") == IMPLEMENTATION_ID
        or any(
            operation.get("providerDialectId") == COHERE
            for operation in deployment.get("operations", [deployment.get("operation", {})])
        )
    )


def pinned(deployment: Json, auth_profile: Callable[[Json], Json]) -> bool:
    """A Cohere deployment restates its reviewed binding: implementation, provider, origin,
    account and key, on Cohere's dialect only, every operation resolving to the exact bearer
    profile. It is checked before any credential is read."""
    operations: list[Json] = deployment.get("operations") or []
    return (
        bool(operations)
        and all(
            operation.get("authProfileId") == PROFILE_ID
            and _resolved(auth_profile, operation) == PROFILE
            for operation in operations
        )
        and deployment.get("trustedImplementationId") == IMPLEMENTATION_ID
        and deployment.get("providerId") == BINDING["providerId"]
        and deployment.get("providerApiOrigin") == BINDING["origin"]
        and deployment.get("providerTenantId") == BINDING["providerTenantId"]
        and deployment.get("credentialResolverRef") == CREDENTIAL_REF
        and not deployment.get("slots")
        and not deployment.get("nativeTransport")
        and all(
            operation.get("providerDialectId") == COHERE
            for operation in deployment.get("operations", [deployment.get("operation", {})])
        )
    )


def _resolved(auth_profile: Callable[[Json], Json], operation: Json) -> Json | None:
    try:
        return auth_profile(operation)
    except (KeyError, TypeError, ValueError):
        return None


def assert_cohere_bindings(deployments: list[Json], auth_profile: Callable[[Json], Json]) -> None:
    """At load, before any credential is read: every Cohere deployment is within its binding,
    and no other deployment reads the key reserved to Cohere."""
    for deployment in deployments:
        if is_cohere(deployment):
            if not pinned(deployment, auth_profile):
                raise ValueError("compiled deployment is outside its reviewed Cohere binding")
        elif deployment.get("credentialResolverRef", {}).get("reference") == BINDING["credential"]:
            raise ValueError("compiled deployment reads a credential reserved to Cohere")


__all__ = [
    "PROFILE",
    "assert_cohere_bindings",
    "BINDING",
    "CHAT_PATH",
    "CREDENTIAL_REF",
    "IMPLEMENTATION_ID",
    "PROFILE_ID",
    "is_cohere",
    "pinned",
]
