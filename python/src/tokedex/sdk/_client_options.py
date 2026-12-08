"""Shared construction settings for the synchronous and asynchronous clients."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Generic, TypeVar

import httpx2
from pydantic import SecretStr

from tokedex.core.ir import FidelityPolicy
from tokedex.engine.credentials import CredentialSource, SecretInput, secret_string
from tokedex.engine.provider_pin import router_provider_order
from tokedex.engine.runtime import (
    ContinuationOptions,
    CredentialLookup,
    CustomModel,
    LifecycleObserver,
)
from tokedex.engine.workload_identity import IdentitySource
from tokedex.sdk._not_given import NOT_GIVEN, NotGiven

ResponseHeaders = Callable[[Mapping[str, str]], None]
HttpClient = TypeVar("HttpClient", httpx2.Client, httpx2.AsyncClient)


@dataclass(frozen=True)
class RouterSettings(Generic[HttpClient]):
    """Settings shared by both clients; the transport type follows the client."""

    credentials: CredentialLookup | None = None
    custom_models: Sequence[CustomModel] = ()
    fireworks_account_id: str | None = None
    xiaomi_batch_origin: str | None = None
    batch_receipt_secret: SecretInput | None = None
    batch_owner_key: str = "embedded"
    continuation: ContinuationOptions | None = None
    observer: LifecycleObserver | None = None
    http_client: HttpClient | None = None
    fetch_document: httpx2.AsyncBaseTransport | None = None
    authority: dict[str, Any] | None = None
    now: Callable[[], float] | None = None
    provider_order: Mapping[str, Sequence[str]] | None = None
    """The providers a call to each model prefers when it names no order of its own,
    keyed by the exact model id the call names, such as ``{"vendor/model": ["alpha"]}``."""
    providers: Sequence[str] | None = None
    """The default provider list for embedded calls. A call's own list takes precedence."""
    identity_sources: Mapping[str, IdentitySource] | None = None
    """Identity tokens for workload identity federation, by source name. Each source is
    bound to the one credential binding whose principal may name it, such as
    ``OPENAI_WORKLOAD_IDENTITY``. A principal set in that binding is then exchanged for a
    short-lived provider token, and each exchanged identity token is read again only after
    it has rotated."""

    def __post_init__(self) -> None:
        if self.credentials is not None and not isinstance(self.credentials, CredentialSource):
            object.__setattr__(self, "credentials", CredentialSource(self.credentials))
        if self.provider_order is not None:
            # Refused when the Router is built, naming the model.
            object.__setattr__(self, "provider_order", router_provider_order(self.provider_order))
        if isinstance(self.batch_receipt_secret, str):
            object.__setattr__(
                self, "batch_receipt_secret", secret_string(self.batch_receipt_secret)
            )


@dataclass(frozen=True)
class GatewayConnection:
    """A gateway-mode Router's connection and its own settings."""

    base_url: str
    api_key: SecretStr
    default_headers: Mapping[str, str] | None
    on_response_headers: ResponseHeaders | None
    provider_order: Mapping[str, tuple[str, ...]]


def gateway_connection(
    base_url: str | NotGiven,
    api_key: SecretInput | NotGiven,
    default_headers: Mapping[str, str] | None | NotGiven,
    on_response_headers: ResponseHeaders | None | NotGiven,
    options: object,
    keywords: dict[str, Any],
) -> GatewayConnection | None:
    """Select a remote connection only when both gateway credentials are explicit."""
    if (
        base_url is NOT_GIVEN
        and api_key is NOT_GIVEN
        and on_response_headers is NOT_GIVEN
        and default_headers is NOT_GIVEN
    ):
        return None
    if not isinstance(base_url, str) or not isinstance(api_key, (str, SecretStr)):
        raise TypeError("gateway mode requires both base_url and api_key")
    if options is not None or keywords.keys() - {"http_client", "provider_order"}:
        raise TypeError(
            "gateway mode accepts only base_url, api_key, http_client, "
            "default_headers, on_response_headers and provider_order"
        )
    order = keywords.get("provider_order")
    return GatewayConnection(
        base_url,
        secret_string(api_key),
        None if isinstance(default_headers, NotGiven) else default_headers,
        None if isinstance(on_response_headers, NotGiven) else on_response_headers,
        router_provider_order(order) if order is not None else {},
    )


def requested_fidelity(raw: str | None, policy: FidelityPolicy | None) -> FidelityPolicy | None:
    """Match gateway ingress validation and preserve the strictest explicit policy."""
    name = (raw or "").strip()
    if not name:
        return policy
    if name not in ("strict", "best_effort"):
        raise ValueError("x-tokedex-fidelity-policy must be strict or best_effort")
    return "strict" if name == "strict" or policy == "strict" else "best_effort"
