"""The reviewed Snowflake Cortex Chat row, and its credential reservation.

Python's copy of the TypeScript OpenAI-compatible ``snowflake`` row, held equal
to it by ``conformance/vectors/snowflake/host-row.json``. A delivered
catalogue's deployment naming the Snowflake implementation is checked against
the row itself, so a mistaken projection is refused too. Checked when the
engine is built, before any credential is read.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from typing import Any

from tokedex.engine import aws_sigv4, snowflake_keypair

Json = dict[str, Any]

AUTH_PROFILE_ID = "snowflake.snowflake-keypair-jwt"
AUTH_PROFILE: Json = {
    "type": "snowflake-keypair-jwt",
    "header": "authorization",
    "credentialFormat": "pkcs8-pem.v1",
    "userReference": "SNOWFLAKE_USER",
    "tokenLifetimeSeconds": 3600,
    "refreshSkewSeconds": 300,
}
ROW: Json = {
    "implementationId": "snowflake.openai-compatible",
    "providerId": "snowflake",
    "providerTenantId": "snowflake-default",
    "credential": "SNOWFLAKE_PRIVATE_KEY",
    "reservedCredentials": ["SNOWFLAKE_PRIVATE_KEY", "SNOWFLAKE_USER"],
    "origin": "https://{account}.snowflakecomputing.com/api/v2/cortex",
    "pathPrefix": "/v1",
    "slots": {
        "account": {
            "kind": "host-label",
            "pattern": "^[a-z][a-z0-9]*-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$",
        }
    },
    "slotResolverRefs": {"account": {"kind": "environment", "reference": "SNOWFLAKE_ACCOUNT"}},
    "providerDialectId": "openai.chat-completions",
    "maxTokensField": "max_completion_tokens",
    "authProfileId": AUTH_PROFILE_ID,
    "authProfile": AUTH_PROFILE,
}
RESERVED_CREDENTIALS = frozenset(ROW["reservedCredentials"])


def _within_row(deployment: Json, profiles: list[Json]) -> bool:
    return (
        deployment.get("providerId") == ROW["providerId"]
        and deployment.get("providerTenantId") == ROW["providerTenantId"]
        and deployment.get("credentialResolverRef")
        == {"kind": "environment", "reference": ROW["credential"]}
        and deployment.get("providerApiOrigin") == ROW["origin"]
        and deployment.get("slots") == ROW["slots"]
        and deployment.get("slotResolverRefs") == ROW["slotResolverRefs"]
        and not deployment.get("nativeTransport")
        and all(
            operation.get("providerDialectId") == ROW["providerDialectId"]
            for operation in deployment["operations"]
        )
        and all(profile == AUTH_PROFILE for profile in profiles)
    )


def _reference(value: object) -> object:
    return value.get("reference") if isinstance(value, dict) else None  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]


def _read_names(deployment: Json, profiles: list[Json]) -> Iterable[object]:
    """Every name a deployment reads as a credential or a companion."""
    yield _reference(deployment.get("credentialResolverRef"))
    for profile in profiles:
        required, optional = aws_sigv4.companion_references(profile)
        yield from required
        yield from optional
        yield from snowflake_keypair.companion_references(profile)


def assert_snowflake_bindings(
    deployments: Iterable[Json], auth_profile: Callable[[Json], Json]
) -> None:
    """Refuse a Snowflake deployment outside its reviewed row, any other deployment
    that reads a reserved name, and any slot that names one."""
    for deployment in deployments:
        profiles = [auth_profile(operation) for operation in deployment["operations"]]
        references: Json = deployment.get("slotResolverRefs") or {}
        if any(_reference(reference) in RESERVED_CREDENTIALS for reference in references.values()):
            raise ValueError("compiled deployment reads a name reserved to Snowflake as a slot")
        if deployment.get("trustedImplementationId") == ROW["implementationId"]:
            if not _within_row(deployment, profiles):
                raise ValueError("compiled deployment is outside its reviewed Snowflake row")
        elif any(name in RESERVED_CREDENTIALS for name in _read_names(deployment, profiles)):
            raise ValueError("compiled deployment reads a credential reserved to Snowflake")
