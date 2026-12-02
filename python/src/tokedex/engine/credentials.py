"""Secret values and live credential sources used by the Python SDK and engine."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from inspect import isawaitable

from pydantic import Secret, SecretStr

from tokedex.engine.errors import GatewayError

SecretInput = str | SecretStr
CredentialLookup = Mapping[str, SecretInput | None] | Callable[[str], SecretInput | None]
CustomKeyLookup = Callable[[], SecretInput | Awaitable[SecretInput]]


def secret_string(value: object) -> SecretStr:
    if isinstance(value, SecretStr):
        return value
    if isinstance(value, str):
        return SecretStr(value)
    raise GatewayError(
        "Configuration", "provider credential resolver did not return a valid string"
    )


class CredentialSource(Secret[CredentialLookup]):
    """Hide caller-owned mappings and resolvers while observing rotations on every lookup."""

    def __call__(self, name: str) -> SecretStr | None:
        source = self.get_secret_value()
        value = source(name) if callable(source) else source.get(name)
        return None if value is None else secret_string(value)


class CustomKeyResolver(Secret[CustomKeyLookup]):
    """Hide a resolver's captured configuration and open its result only when requested."""

    async def __call__(self) -> SecretStr:
        value = self.get_secret_value()()
        if isawaitable(value):
            return secret_string(await value)
        return secret_string(value)
