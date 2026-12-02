"""Synchronous and asynchronous clients for the native Batch HTTP API."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Literal, cast
from urllib.parse import quote

import httpx2

from tokedex.core._internal.streams import closing_stream
from tokedex.core.provider import CancelToken
from tokedex.engine.native_batch import BatchError as BatchClientError
from tokedex.engine.native_batch import EmbeddedBatches, batch_errors
from tokedex.engine.provider_pin import (
    PROVIDER_PIN_HEADER,
    call_provider_order,
    call_provider_pin,
    format_provider_pin,
)
from tokedex.engine.runtime import CompiledEngine
from tokedex.providers._async import CancelTokenTriggered, race_with_cancel
from tokedex.sdk._gateway import GatewayHost
from tokedex.sdk._resources import Resource
from tokedex.sdk._streams import AsyncOwner, AsyncStream
from tokedex.sdk._sync import SyncRuntime, SyncStream

BatchOperation = Literal["chat.completions", "responses", "messages", "generateContent"]
BatchResultFile = Literal["output", "errors"]


@dataclass(frozen=True, kw_only=True)
class BatchCallOptions:
    """Options for one Batch request."""

    cancel: CancelToken | None = None
    providers: Sequence[str] | None = None
    """On ``create``: the providers allowed to serve the job, overriding the embedded Router's
    default. Reading a job back follows the deployment it was submitted to."""
    provider_order: Sequence[str] | None = None
    """On ``create``: the providers the job prefers, most preferred first, as a call's
    ``provider_order``. It goes to the first of them that can run it."""


@dataclass(frozen=True, kw_only=True)
class BatchResultOptions(BatchCallOptions):
    """Options for reading results. ``file="errors"`` selects the error file."""

    file: BatchResultFile | None = None


class _BatchBody(httpx2.AsyncByteStream):
    def __init__(self, body: httpx2.AsyncByteStream, cancel: CancelToken) -> None:
        self.body, self.cancel = body, cancel
        self._closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        try:
            async with closing_stream(self.body.__aiter__()) as chunks:
                while True:
                    try:
                        yield await race_with_cancel(anext(chunks), self.cancel)
                    except StopAsyncIteration:
                        return
                    except CancelTokenTriggered:
                        raise asyncio.CancelledError("Batch request cancelled") from None
        finally:
            await self.aclose()

    async def aclose(self) -> None:
        if not self._closed:
            self._closed = True
            await self.body.aclose()


class _FileChunks(AsyncIterator[bytes]):
    def __init__(self, response: httpx2.Response) -> None:
        self._response = response
        self._body = cast(httpx2.AsyncByteStream, response.stream)
        self._chunks = self._body.__aiter__()

    def __aiter__(self) -> _FileChunks:
        return self

    async def __anext__(self) -> bytes:
        return await anext(self._chunks)

    async def aclose(self) -> None:
        # Closing an unstarted async generator does not run its finally block.
        # Retain the response body and close it explicitly on every owner exit.
        self._response.is_closed = True
        try:
            close = getattr(self._chunks, "aclose", None)
            if close is not None:
                await close()
        finally:
            await self._body.aclose()


class _OwnedBatchBody(httpx2.AsyncByteStream):
    def __init__(self, stream: AsyncStream[bytes]) -> None:
        self.stream = stream

    def __aiter__(self) -> AsyncIterator[bytes]:
        return self.stream

    async def aclose(self) -> None:
        await self.stream.aclose()


class _ProviderFileBody(httpx2.AsyncByteStream):
    def __init__(self, response: httpx2.Response) -> None:
        self._response = response

    def __aiter__(self) -> AsyncIterator[bytes]:
        return self._response.aiter_bytes()

    async def aclose(self) -> None:
        await self._response.aclose()


@dataclass(frozen=True, kw_only=True)
class BatchItem:
    """One independent request in a job: a unique ``custom_id`` and a native body."""

    custom_id: str
    body: Mapping[str, object]


@dataclass(frozen=True)
class BatchJob:
    """A job: the router ``id`` to keep, and the provider's ``native`` response."""

    id: str
    native: Mapping[str, object]


@dataclass(frozen=True)
class BatchFileResult:
    """An open JSONL response; use sync or async reads matching the Batch client."""

    response: httpx2.Response
    kind: Literal["file"] = field(default="file", init=False)


@dataclass(frozen=True)
class BatchInlineResult:
    """Results a provider returned inline."""

    data: object
    kind: Literal["inline"] = field(default="inline", init=False)


@dataclass(frozen=True)
class BatchDownloadsResult:
    """Signed provider download links, by name."""

    urls: Mapping[str, str]
    kind: Literal["downloads"] = field(default="downloads", init=False)


BatchResult = BatchFileResult | BatchInlineResult | BatchDownloadsResult


def _record(value: object) -> dict[str, object] | None:
    return cast("dict[str, object]", value) if isinstance(value, dict) else None


def _json_record(response: httpx2.Response) -> dict[str, object] | None:
    try:
        return _record(response.json())
    except ValueError:
        return None


class AsyncBatchesResource(Resource):
    """Submit, poll, cancel and read native Batch jobs through the router."""

    def __init__(
        self,
        host: GatewayHost | CompiledEngine,
        owner: AsyncOwner,
        embedded: EmbeddedBatches | None,
    ) -> None:
        super().__init__(owner)
        self._gateway = host if isinstance(host, GatewayHost) else None
        self._embedded = embedded

    @Resource.owned_call
    async def create(
        self,
        *,
        model: str,
        operation: BatchOperation,
        items: Sequence[BatchItem],
        client_dialect_id: str | None = None,
        options: BatchCallOptions | None = None,
    ) -> BatchJob:
        """Submit a job. Repeating a submission can create another upstream job."""
        if self._embedded is not None:
            # A malformed pin or order is the caller's ValueError, before anything is read or sent.
            providers = self._embedded.engine.provider_pin_for(
                options.providers if options else None
            )
            pin = call_provider_pin(providers, None)
            order = call_provider_order(options.provider_order if options else None, None)
            with batch_errors(creating=True):
                identifier, native = await self._embedded.submit(
                    model,
                    operation,
                    client_dialect_id,
                    [(item.custom_id, item.body) for item in items],
                    options.cancel if options else None,
                    pin,
                    order,
                )
            return BatchJob(identifier, native)
        body: dict[str, object] = {
            "model": model,
            "operation": operation,
            "items": [{"customId": item.custom_id, "body": dict(item.body)} for item in items],
        }
        if client_dialect_id is not None:
            body["clientDialectId"] = client_dialect_id
        return await self._job("POST", "/v1/batches", body, options, order_model=model)

    @Resource.owned_call
    async def retrieve(self, id: str, options: BatchCallOptions | None = None) -> BatchJob:
        """Read a job's current status from its provider."""
        return await self._lifecycle(id, options, cancel=False)

    @Resource.owned_call
    async def cancel(self, id: str, options: BatchCallOptions | None = None) -> BatchJob:
        """Request cancellation of an active job."""
        return await self._lifecycle(id, options, cancel=True)

    async def _lifecycle(
        self, id: str, options: BatchCallOptions | None, *, cancel: bool
    ) -> BatchJob:
        if self._embedded is not None:
            with batch_errors():
                driver, upstream = await self._embedded.reopen(
                    id, options.cancel if options else None
                )
                return BatchJob(id, await driver.job(upstream, cancel=cancel))
        return await self._job(
            "POST" if cancel else "GET",
            self._job_url(id, "/cancel" if cancel else ""),
            options=options,
        )

    @Resource.owned_call
    async def results(
        self,
        id: str,
        options: BatchResultOptions | None = None,
        *,
        file: BatchResultFile | None = None,
    ) -> BatchResult:
        """Read a job's results as a file stream, inline data or download links."""
        file = file if file is not None else options.file if options is not None else None
        if file is not None and file not in ("output", "errors"):
            raise ValueError("Expected output or errors")
        suffix = "/results" + ("?file=" + file if file is not None else "")
        if self._embedded is not None:
            cancel = options.cancel if options else None
            with batch_errors():
                driver, upstream = await self._embedded.reopen(id, cancel)
                value = await driver.results(upstream, file)
            if not isinstance(value, httpx2.Response):
                return (
                    BatchInlineResult(value["data"])
                    if value["kind"] == "inline"
                    else BatchDownloadsResult(value["urls"])
                )
            headers = {"content-type": "application/x-ndjson", "cache-control": "no-store"}
            request = httpx2.Request("GET", self._job_url(id, suffix))
            if value.is_stream_consumed:
                response = httpx2.Response(200, request=request, content=value.content)
                response.headers = httpx2.Headers(headers)
                return BatchFileResult(response)
            if cancel:
                value.stream = _BatchBody(cast(httpx2.AsyncByteStream, value.stream), cancel)
            response = httpx2.Response(
                200, headers=headers, request=request, stream=_ProviderFileBody(value)
            )
            is_file = True
        else:
            response = await self._request(
                "GET", self._job_url(id, suffix), options=options, stream=True
            )
            is_file = (
                response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
                == "application/x-ndjson"
            )
        if is_file:
            if not response.is_stream_consumed:
                response.stream = _OwnedBatchBody(self._owner.stream(_FileChunks(response)))
            return BatchFileResult(response)
        try:
            await response.aread()
            value = _json_record(response)
            if value is not None:
                if value.get("kind") == "inline" and "data" in value:
                    return BatchInlineResult(value["data"])
                if value.get("kind") == "downloads":
                    urls = _record(value.get("urls"))
                    if urls is not None and all(isinstance(url, str) for url in urls.values()):
                        return BatchDownloadsResult(cast("dict[str, str]", urls))
            raise BatchClientError(response.status_code, "Invalid Batch results response")
        finally:
            await response.aclose()

    def _job_url(self, id: str, suffix: str = "") -> str:
        if id in ("", ".", "..") or "/" in id or "\\" in id:
            raise ValueError("Invalid Batch job ID")
        return f"/v1/batches/{quote(id, safe='')}{suffix}"

    async def _job(
        self,
        method: str,
        url: str,
        body: Mapping[str, object] | None = None,
        options: BatchCallOptions | None = None,
        *,
        order_model: str | None = None,
    ) -> BatchJob:
        response = await self._request(method, url, body, options=options, order_model=order_model)
        value = _json_record(response)
        if value is not None:
            id = value.get("id")
            native = _record(value.get("native"))
            if isinstance(id, str) and native is not None:
                return BatchJob(id=id, native=native)
        raise BatchClientError(response.status_code, "Invalid Batch job response")

    async def _request(
        self,
        method: str,
        url: str,
        body: Mapping[str, object] | None = None,
        *,
        options: BatchCallOptions | None = None,
        stream: bool = False,
        order_model: str | None = None,
    ) -> httpx2.Response:
        cancel = options.cancel if options is not None else None
        if cancel is not None and cancel.aborted:
            raise asyncio.CancelledError("Batch request cancelled")
        assert self._gateway is not None
        pin = call_provider_pin(options.providers if options is not None else None, None)
        # Only creating a job reads an order: the job's own model names the Router's.
        order = (
            call_provider_order(options.provider_order if options is not None else None, None)
            if order_model is not None
            else None
        )
        pending = self._gateway.request(
            method,
            url,
            dict(body) if body is not None else None,
            headers={
                "cache-control": "no-store",
                **({} if pin is None else {PROVIDER_PIN_HEADER: format_provider_pin(pin)}),
            },
            stream=stream,
            provider_order=order,
            order_model=order_model,
        )
        try:
            response = (
                await race_with_cancel(
                    pending, cancel, cleanup_abandoned=lambda response: response.aclose()
                )
                if cancel is not None
                else await pending
            )
        except CancelTokenTriggered:
            raise asyncio.CancelledError("Batch request cancelled") from None
        except httpx2.HTTPStatusError as error:
            body = _json_record(error.response)
            detail = _record(body.get("error")) if body else None
            code = detail.get("code") if detail else None
            raise BatchClientError(
                error.response.status_code, str(error), code if isinstance(code, str) else None
            ) from None
        if stream and cancel is not None:
            response.stream = _BatchBody(cast(httpx2.AsyncByteStream, response.stream), cancel)
        return response


class _BlockingBatchBody(httpx2.SyncByteStream):
    def __init__(self, stream: SyncStream[bytes]) -> None:
        self._stream = stream

    def __iter__(self) -> Iterator[bytes]:
        yield from self._stream

    def close(self) -> None:
        self._stream.close()


def _blocking_file(response: httpx2.Response, runtime: SyncRuntime) -> httpx2.Response:
    if response.is_stream_consumed:
        return response
    body = response.stream
    assert isinstance(body, _OwnedBatchBody)
    return httpx2.Response(
        response.status_code,
        headers=response.headers,
        stream=_BlockingBatchBody(SyncStream(runtime, body.stream)),
        request=response.request,
        extensions=response.extensions,
        history=response.history,
        default_encoding=response.default_encoding,
    )


class BatchesResource:
    """Blocking native Batch operations sharing the router's connection pool and lifetime."""

    def __init__(self, runtime: SyncRuntime, resource: AsyncBatchesResource) -> None:
        self._runtime = runtime
        self._async = resource

    def create(
        self,
        *,
        model: str,
        operation: BatchOperation,
        items: Sequence[BatchItem],
        client_dialect_id: str | None = None,
        options: BatchCallOptions | None = None,
    ) -> BatchJob:
        """Submit a job. Repeating a submission can create another upstream job."""
        return self._runtime.run(
            self._async.create(
                model=model,
                operation=operation,
                items=items,
                client_dialect_id=client_dialect_id,
                options=options,
            )
        )

    def retrieve(self, id: str, options: BatchCallOptions | None = None) -> BatchJob:
        """Read the current provider status of a job."""
        return self._runtime.run(self._async.retrieve(id, options))

    def cancel(self, id: str, options: BatchCallOptions | None = None) -> BatchJob:
        """Request cancellation of an active job."""
        return self._runtime.run(self._async.cancel(id, options))

    def results(
        self,
        id: str,
        options: BatchResultOptions | None = None,
        *,
        file: BatchResultFile | None = None,
    ) -> BatchResult:
        """Read inline results, download URLs, or a streaming synchronous HTTP response."""
        result = self._runtime.run(self._async.results(id, options, file=file))
        if not isinstance(result, BatchFileResult):
            return result
        return BatchFileResult(_blocking_file(result.response, self._runtime))
