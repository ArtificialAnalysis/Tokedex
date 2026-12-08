"""Resolve invocation credentials independently from continuation declaration identity."""

from __future__ import annotations

import hashlib
import inspect
import json
from collections.abc import Callable, Mapping, Set
from typing import Any

from pydantic import SecretStr

from tokedex.engine.endpoint import resolve_endpoint
from tokedex.engine.errors import GatewayError
from tokedex.engine.workload_identity import (
    principal_set,
    workload_identity_of,
    workload_identity_use,
)

Account = tuple[str | None, str]
AccountCache = dict[str, Account]


def _inline_profile(operation: dict[str, Any]) -> dict[str, Any]:
    profile: dict[str, Any] = operation.get("authProfile") or {}
    return profile


class DeploymentAccounts:
    """Keep one credential resolution per invocation and define its continuation identity."""

    def __init__(
        self,
        authority: Mapping[str, Any],
        credential: Callable[[str], str | None],
        credential_names: Set[str],
        auth_profile: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
    ) -> None:
        self._authority = (authority["tenantId"], authority["revision"], authority["contentDigest"])
        self._credential = credential
        self._credential_names = credential_names
        # The engine's own profile resolver, so a derived profile id classifies as an inline one.
        self._auth_profile = auth_profile or _inline_profile

    async def resolve(self, deployment: Mapping[str, Any], accounts: AccountCache) -> Account:
        identifier: str = deployment["deploymentId"]
        if identifier in accounts:
            return accounts[identifier]
        reference = deployment["credentialResolverRef"]
        custom = reference["kind"] == "custom"
        structured = not custom and any(
            self._auth_profile(operation).get("type")
            # A key in a structured format (service-account JSON, PEM) spans lines.
            in {"oauth2-jwt-bearer", "snowflake-keypair-jwt"}
            for operation in deployment.get("operations", [deployment.get("operation", {})])
        )
        if custom:
            source: Any = deployment.get("_apiKey")
            value: Any = source() if callable(source) else source
            if inspect.isawaitable(value):
                value = await value
            if isinstance(value, SecretStr):
                value = value.get_secret_value()
        elif any(
            self._auth_profile(operation).get("bearerTokenReference") is not None
            for operation in deployment.get("operations", [deployment.get("operation", {})])
        ):
            # A SigV4 profile with a Bedrock API key reads its secret only when
            # signing, once its key id is set; the account is the declaration's.
            value = None
        else:
            try:
                value = self._credential(reference["reference"])
            except Exception:
                if structured:
                    raise GatewayError(
                        "Configuration",
                        "credential exchange failed: service-account material is unavailable",
                    ) from None
                raise
        if value is not None and (
            not isinstance(value, str)
            or not value.strip()
            or (not structured and any(character in value for character in "\r\n\0"))
        ):
            raise GatewayError(
                "Configuration", "provider credential resolver did not return a valid string"
            )
        if custom:
            # Custom servers have no sealed declaration: their actual account and
            # target still own stored responses and tool leases.
            target = {
                "provider": deployment["providerId"],
                "origin": deployment["providerApiOrigin"],
                "model": deployment["upstreamModelId"],
                "operations": deployment["operations"],
            }
            if any(
                operation["providerDialectId"] == "anthropic.messages"
                for operation in deployment["operations"]
            ):
                target.update(limits=deployment["limits"], native=deployment["native"])
            identity = [
                reference,
                value,
                target,
            ]
        else:
            # Compiled state belongs to a sealed deployment declaration. Rotating
            # the live credential does not change that declaration.
            identity = [*self._authority, identifier]
        accounts[identifier] = (value, _digest(identity))
        return accounts[identifier]

    def declared_digest(self, deployment: Mapping[str, Any]) -> str:
        """A compiled deployment's account digest, read without its credential.

        A principal authorizes in place of the key, so the key is never read.
        """
        if deployment["credentialResolverRef"]["kind"] == "custom":
            raise GatewayError("Configuration", "a custom server's account is its key")
        return _digest([*self._authority, deployment["deploymentId"]])

    async def continuation(self, deployment: Mapping[str, Any], accounts: AccountCache) -> Account:
        try:
            resolve_endpoint(deployment, self._credential, self._credential_names)
        except Exception:
            raise GatewayError(
                "NotFound", "no enabled deployment has its required credentials"
            ) from None
        # A principal that is set authorizes alone, so the key beside it is never read.
        if self.principal_used(deployment):
            return None, self.declared_digest(deployment)
        return await self.resolve(deployment, accounts)

    def principal_used(self, deployment: Mapping[str, Any]) -> bool:
        """Whether a workload identity principal is set for this deployment, and so used."""
        identity = workload_identity_of(deployment)
        return (
            identity is not None
            and workload_identity_use(principal_set(self._credential(identity.reference))).principal
        )


def _digest(identity: Any) -> str:
    return "sha256:" + hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
