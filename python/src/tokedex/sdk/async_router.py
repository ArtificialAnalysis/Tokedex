"""The catalogue-serving SDK host and its convenience resources."""

from __future__ import annotations

import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, cast, overload

import httpx2

from tokedex.engine.credentials import SecretInput
from tokedex.engine.native_batch import EmbeddedBatches
from tokedex.engine.runtime import (
    CompiledEngine,
    ContinuationOptions,
    CredentialLookup,
    CustomModel,
    LifecycleObserver,
)
from tokedex.engine.workload_identity import IdentitySource
from tokedex.sdk._client_options import ResponseHeaders, RouterSettings, gateway_connection
from tokedex.sdk._gateway import GatewayHost
from tokedex.sdk._limits import AsyncLimitsResource
from tokedex.sdk._models import AsyncModelsResource
from tokedex.sdk._native_resource import NativeHost
from tokedex.sdk._native_resources import (
    AsyncChatCompletionsResource,
    AsyncGenerateContentResource,
    AsyncMessagesResource,
    AsyncResponsesResource,
)
from tokedex.sdk._not_given import NOT_GIVEN, NotGiven, provided
from tokedex.sdk._streams import AsyncOwner, AsyncStream
from tokedex.sdk.batch import AsyncBatchesResource


@dataclass(frozen=True)
class AsyncRouterOptions(RouterSettings[httpx2.AsyncClient]):
    """Construction options for :class:`AsyncRouter`. Every field is optional."""


class AsyncRouter:
    """Serve the compiled catalogue in process or connect to a Tokedex gateway.

    Each call names a catalogue/custom model. Credential values are resolved
    lazily from ``credentials`` (the process environment by default). An injected
    HTTP client belongs to the caller; otherwise this AsyncRouter owns and closes it.
    """

    @overload
    def __init__(
        self,
        *,
        base_url: str,
        api_key: SecretInput,
        http_client: httpx2.AsyncClient | None = None,
        default_headers: Mapping[str, str] | None = None,
        on_response_headers: ResponseHeaders | None = None,
        provider_order: Mapping[str, Sequence[str]] | None = None,
    ) -> None: ...

    @overload
    def __init__(self, options: AsyncRouterOptions) -> None: ...

    @overload
    def __init__(
        self,
        options: None = None,
        *,
        fireworks_account_id: str | None = None,
        xiaomi_batch_origin: str | None = None,
        batch_receipt_secret: SecretInput | None = None,
        batch_owner_key: str = "embedded",
        credentials: CredentialLookup | None = None,
        custom_models: Sequence[CustomModel] = (),
        continuation: ContinuationOptions | None = None,
        observer: LifecycleObserver | None = None,
        http_client: httpx2.AsyncClient | None = None,
        fetch_document: httpx2.AsyncBaseTransport | None = None,
        authority: dict[str, Any] | None = None,
        now: Callable[[], float] | None = None,
        providers: Sequence[str] | None = None,
        provider_order: Mapping[str, Sequence[str]] | None = None,
        identity_sources: Mapping[str, IdentitySource] | None = None,
    ) -> None: ...

    def __init__(
        self,
        options: AsyncRouterOptions | None = None,
        *,
        base_url: str | NotGiven = NOT_GIVEN,
        api_key: SecretInput | NotGiven = NOT_GIVEN,
        default_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        on_response_headers: ResponseHeaders | None | NotGiven = NOT_GIVEN,
        fireworks_account_id: str | None | NotGiven = NOT_GIVEN,
        xiaomi_batch_origin: str | None | NotGiven = NOT_GIVEN,
        batch_receipt_secret: SecretInput | None | NotGiven = NOT_GIVEN,
        batch_owner_key: str | NotGiven = NOT_GIVEN,
        credentials: CredentialLookup | None | NotGiven = NOT_GIVEN,
        custom_models: Sequence[CustomModel] | NotGiven = NOT_GIVEN,
        continuation: ContinuationOptions | None | NotGiven = NOT_GIVEN,
        observer: LifecycleObserver | None | NotGiven = NOT_GIVEN,
        http_client: httpx2.AsyncClient | None | NotGiven = NOT_GIVEN,
        fetch_document: httpx2.AsyncBaseTransport | None | NotGiven = NOT_GIVEN,
        authority: dict[str, Any] | None | NotGiven = NOT_GIVEN,
        now: Callable[[], float] | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Mapping[str, Sequence[str]] | None | NotGiven = NOT_GIVEN,
        identity_sources: Mapping[str, IdentitySource] | None | NotGiven = NOT_GIVEN,
    ) -> None:
        kwargs = provided(
            fireworks_account_id=fireworks_account_id,
            xiaomi_batch_origin=xiaomi_batch_origin,
            batch_receipt_secret=batch_receipt_secret,
            batch_owner_key=batch_owner_key,
            credentials=credentials,
            custom_models=custom_models,
            continuation=continuation,
            observer=observer,
            http_client=http_client,
            fetch_document=fetch_document,
            authority=authority,
            now=now,
            providers=providers,
            provider_order=provider_order,
            identity_sources=identity_sources,
        )
        connection = gateway_connection(
            base_url, api_key, default_headers, on_response_headers, options, kwargs
        )
        if options is not None and kwargs:
            raise TypeError("pass AsyncRouterOptions or keyword options, not both")
        options = options or AsyncRouterOptions(**kwargs)
        if options.http_client is not None and not isinstance(
            cast(object, options.http_client), httpx2.AsyncClient
        ):
            raise TypeError(
                "AsyncRouter requires an httpx2.AsyncClient; use Router for an httpx2.Client"
            )
        if connection is not None:
            self._initialize(
                GatewayHost(
                    connection.base_url,
                    connection.api_key,
                    options.http_client,
                    connection.default_headers,
                    connection.on_response_headers,
                    connection.provider_order,
                ),
                None,
                "",
            )
            return
        engine = CompiledEngine(
            credentials=options.credentials,
            custom_models=list(options.custom_models),
            continuation=options.continuation,
            observer=options.observer,
            http_client=options.http_client,
            fetch_document=options.fetch_document,
            authority=options.authority,
            providers=options.providers,
            provider_order=options.provider_order,
            now=options.now or time.time,
            identity_sources=options.identity_sources,
        )
        self._initialize(
            engine,
            options.batch_receipt_secret,
            options.batch_owner_key,
            options.fireworks_account_id,
            options.xiaomi_batch_origin,
        )

    def _initialize(
        self,
        engine: NativeHost,
        receipt_secret: SecretInput | None,
        owner_key: str,
        fireworks_account_id: str | None = None,
        xiaomi_batch_origin: str | None = None,
    ) -> None:
        self._engine = engine
        self._owner = AsyncOwner()
        batches = (
            EmbeddedBatches(
                engine, receipt_secret, owner_key, fireworks_account_id, xiaomi_batch_origin
            )
            if isinstance(engine, CompiledEngine)
            else None
        )
        self.batches = AsyncBatchesResource(engine, self._owner, batches)
        self.limits = AsyncLimitsResource(engine, self._owner)
        self.models = AsyncModelsResource(engine, self._owner, batches)
        self.generate_content = AsyncGenerateContentResource(engine, self._owner)
        self.chat = AsyncChatResource(self._engine, self._owner)
        self.responses = AsyncResponsesResource(self._engine, self._owner)
        self.messages = AsyncMessagesResource(self._engine, self._owner)

    async def close(self) -> None:
        """Cancel and drain active calls and streams, then close the owned HTTP pool.

        An injected client stays open. Repeated closure waits for the same cleanup.
        Active callbacks and their child tasks cannot close this client. Detached
        tasks may close it after their originating operation finishes.
        """
        await self._owner.close(self._engine.close)

    async def aclose(self) -> None:
        """Alias of :meth:`close`."""
        await self.close()

    async def __aenter__(self) -> AsyncRouter:
        self._owner.ensure_open()
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.close()


class AsyncChatResource:
    """Native Chat Completions operations."""

    def __init__(self, engine: NativeHost, owner: AsyncOwner) -> None:
        self.completions = AsyncChatCompletionsResource(engine, owner)


RouterCustomModel = CustomModel
RouterContinuationOptions = ContinuationOptions
RouterCredentials = CredentialLookup
RouterIdentitySource = IdentitySource

__all__ = [
    "AsyncRouter",
    "AsyncRouterOptions",
    "RouterCustomModel",
    "RouterContinuationOptions",
    "RouterCredentials",
    "RouterIdentitySource",
    "AsyncChatResource",
    "AsyncResponsesResource",
    "AsyncStream",
]
