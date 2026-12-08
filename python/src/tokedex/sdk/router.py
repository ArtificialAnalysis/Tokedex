"""Synchronous catalogue client over the shared asynchronous execution engine."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, cast, overload

import httpx2

from tokedex.engine.credentials import SecretInput
from tokedex.engine.custom import CustomProtocol as RouterCustomProtocol
from tokedex.engine.custom import MessagesConfig as RouterMessagesConfig
from tokedex.engine.runtime import (
    ContinuationOptions,
    CredentialLookup,
    CustomModel,
    LifecycleObserver,
)
from tokedex.engine.workload_identity import IdentitySource
from tokedex.sdk._client_options import ResponseHeaders, RouterSettings, gateway_connection
from tokedex.sdk._limits import LimitsResource
from tokedex.sdk._models import ModelsResource
from tokedex.sdk._native_resources import (
    AsyncResponsesResource,
    ChatCompletionsResource,
    GenerateContentResource,
    MessagesResource,
    ResponsesResource,
)
from tokedex.sdk._not_given import NOT_GIVEN, NotGiven, provided
from tokedex.sdk._streams import AsyncStream
from tokedex.sdk._sync import SyncRuntime, SyncStream, async_client_from_sync
from tokedex.sdk.async_router import (
    AsyncChatResource,
    AsyncRouter,
    AsyncRouterOptions,
)
from tokedex.sdk.batch import BatchesResource


class ChatResource:
    """Synchronous native Chat Completions operations."""

    def __init__(self, runtime: SyncRuntime, resource: AsyncChatResource) -> None:
        self.completions = ChatCompletionsResource(runtime, resource.completions)


@dataclass(frozen=True)
class RouterOptions(RouterSettings[httpx2.Client]):
    """Construction options for the synchronous :class:`Router`."""


class Router:
    """Serve the catalogue or a Tokedex gateway synchronously with a persistent HTTP pool.

    Use ``with Router() as router`` or call :meth:`close` to release resources.
    Injected ``httpx2.Client`` instances stay caller-owned. Callbacks and async
    state adapters execute on the Router's private event-loop thread; a callback
    must not make a blocking call back into the same Router. This also applies
    to borrowed HTTP-client hooks, which execute on worker threads.
    """

    @overload
    def __init__(
        self,
        *,
        base_url: str,
        api_key: SecretInput,
        http_client: httpx2.Client | None = None,
        default_headers: Mapping[str, str] | None = None,
        on_response_headers: ResponseHeaders | None = None,
        provider_order: Mapping[str, Sequence[str]] | None = None,
    ) -> None: ...

    @overload
    def __init__(self, options: RouterOptions) -> None: ...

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
        http_client: httpx2.Client | None = None,
        fetch_document: httpx2.AsyncBaseTransport | None = None,
        authority: dict[str, Any] | None = None,
        now: Callable[[], float] | None = None,
        providers: Sequence[str] | None = None,
        provider_order: Mapping[str, Sequence[str]] | None = None,
        identity_sources: Mapping[str, IdentitySource] | None = None,
    ) -> None: ...

    def __init__(
        self,
        options: RouterOptions | None = None,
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
        http_client: httpx2.Client | None | NotGiven = NOT_GIVEN,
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
            raise TypeError("pass RouterOptions or keyword options, not both")
        options = options or RouterOptions(**kwargs)
        if options.http_client is not None and not isinstance(
            cast(object, options.http_client), httpx2.Client
        ):
            raise TypeError("Router requires an httpx2.Client; use AsyncRouter for an AsyncClient")
        if connection is not None:
            self._initialize(
                options.http_client,
                lambda borrowed: AsyncRouter(
                    base_url=connection.base_url,
                    api_key=connection.api_key,
                    http_client=borrowed,
                    default_headers=connection.default_headers,
                    on_response_headers=connection.on_response_headers,
                    provider_order=connection.provider_order,
                ),
            )
            return
        self._initialize(
            options.http_client,
            lambda borrowed: AsyncRouter(
                credentials=options.credentials,
                custom_models=options.custom_models,
                fireworks_account_id=options.fireworks_account_id,
                xiaomi_batch_origin=options.xiaomi_batch_origin,
                batch_receipt_secret=options.batch_receipt_secret,
                batch_owner_key=options.batch_owner_key,
                continuation=options.continuation,
                observer=options.observer,
                http_client=borrowed,
                fetch_document=options.fetch_document,
                authority=options.authority,
                now=options.now,
                providers=options.providers,
                provider_order=options.provider_order,
                identity_sources=options.identity_sources,
            ),
        )

    def _initialize(
        self,
        client: httpx2.Client | None,
        build: Callable[[httpx2.AsyncClient | None], AsyncRouter],
    ) -> None:
        self._runtime = SyncRuntime()

        async def initialize() -> tuple[AsyncRouter, httpx2.AsyncClient | None]:
            borrowed = async_client_from_sync(client) if client is not None else None
            try:
                router = build(borrowed)
            except BaseException:
                if borrowed is not None:
                    await borrowed.aclose()
                raise
            return router, borrowed

        try:
            self._async, self._borrowed = self._runtime.run(initialize())
        except BaseException:
            self._runtime.close()
            raise
        self.generate_content = GenerateContentResource(self._runtime, self._async.generate_content)
        self.limits = LimitsResource(self._runtime, self._async.limits)
        self.models = ModelsResource(self._runtime, self._async.models)
        self.batches = BatchesResource(self._runtime, self._async.batches)
        self.chat = ChatResource(self._runtime, self._async.chat)
        self.responses = ResponsesResource(self._runtime, self._async.responses)
        self.messages = MessagesResource(self._runtime, self._async.messages)

    def close(self) -> None:
        """Close active work, streams and owned resources; borrowed clients remain open."""

        async def finalize() -> None:
            try:
                await self._async.aclose()
            finally:
                if self._borrowed is not None:
                    await self._borrowed.aclose()

        self._runtime.close(finalize())

    def __enter__(self) -> Router:
        self._runtime.run(self._async.__aenter__())
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()


RouterCustomModel = CustomModel
RouterContinuationOptions = ContinuationOptions
RouterCredentials = CredentialLookup
RouterIdentitySource = IdentitySource


__all__ = [
    "Router",
    "AsyncRouter",
    "RouterOptions",
    "AsyncRouterOptions",
    "SyncStream",
    "AsyncStream",
    "RouterCustomModel",
    "RouterCustomProtocol",
    "RouterMessagesConfig",
    "RouterContinuationOptions",
    "RouterCredentials",
    "RouterIdentitySource",
    "ChatResource",
    "ResponsesResource",
    "AsyncChatResource",
    "AsyncResponsesResource",
]
