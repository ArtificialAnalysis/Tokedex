from __future__ import annotations

import asyncio
import gc
import json
from collections.abc import AsyncIterator, Iterator
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import httpx2
import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex import AsyncRouter, Router
from tokedex.core import CancelToken
from tokedex.sdk.batch import (
    BatchCallOptions,
    BatchClientError,
    BatchDownloadsResult,
    BatchFileResult,
    BatchInlineResult,
    BatchItem,
    BatchResultOptions,
)


class JsonlStream(httpx2.AsyncByteStream):
    started = False
    closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        self.started = True
        yield b'{"custom_id":"request-'
        yield b'1"}\n'

    async def aclose(self) -> None:
        self.closed = True


async def test_batch_lifecycle_preserves_prefix_and_streams_results() -> None:
    stream = JsonlStream()
    job_id = "opaque-router-id"
    path = "/router/api/v1/batches"
    calls: list[tuple[str, str]] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        target = request.url.raw_path.decode("ascii")
        calls.append((request.method, target))
        assert request.headers["authorization"] == "Bearer fixture-router-key"
        assert request.headers["cache-control"] == "no-store"
        match request.method, target:
            case "POST", target if target == path:
                assert json.loads(request.content) == {
                    "model": "fixture-model",
                    "operation": "responses",
                    "clientDialectId": "openai.responses",
                    "items": [{"customId": "request-1", "body": {"input": "hello"}}],
                }
                return httpx2.Response(201, json={"id": job_id, "native": {"status": "validating"}})
            case "GET", target if target == f"{path}/{job_id}":
                return httpx2.Response(200, json={"id": job_id, "native": {"status": "completed"}})
            case "GET", target if target == f"{path}/{job_id}/results?file=errors":
                return httpx2.Response(
                    200,
                    headers={"content-type": "Application/X-NDJSON; charset=utf-8"},
                    stream=stream,
                )
            case "POST", target if target == f"{path}/{job_id}/cancel":
                return httpx2.Response(200, json={"id": job_id, "native": {"status": "cancelling"}})
            case _:
                pytest.fail(f"Unexpected Batch request {request.method} {target}")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as http_client:
        async with AsyncRouter(
            base_url="https://router.test/router/api/?#",
            api_key="fixture-router-key",
            http_client=http_client,
        ) as batches:
            submitted = await batches.batches.create(
                model="fixture-model",
                operation="responses",
                items=[BatchItem(custom_id="request-1", body={"input": "hello"})],
                client_dialect_id="openai.responses",
            )
            assert submitted.id == job_id
            assert submitted.native["status"] == "validating"
            assert (await batches.batches.retrieve(submitted.id)).native["status"] == "completed"
            result = await batches.batches.results(submitted.id, file="errors")
            assert isinstance(result, BatchFileResult)
            assert not stream.started
            assert [line async for line in result.response.aiter_lines()] == [
                '{"custom_id":"request-1"}'
            ]
            assert stream.closed
            assert (await batches.batches.cancel(submitted.id)).native["status"] == "cancelling"
        assert not http_client.is_closed

    assert calls == [
        ("POST", path),
        ("GET", f"{path}/{job_id}"),
        ("GET", f"{path}/{job_id}/results?file=errors"),
        ("POST", f"{path}/{job_id}/cancel"),
    ]


@pytest.mark.parametrize(
    ("wire", "result"),
    [
        ({"kind": "inline", "data": None}, BatchInlineResult(data=None)),
        (
            {"kind": "downloads", "urls": {"output": "https://provider.test/signed"}},
            BatchDownloadsResult(urls={"output": "https://provider.test/signed"}),
        ),
    ],
)
async def test_batch_results_preserve_provider_formats(
    wire: dict[str, object], result: BatchInlineResult | BatchDownloadsResult
) -> None:
    def respond(request: httpx2.Request) -> httpx2.Response:
        assert request.url.raw_path == b"/v1/batches/router-id/results"
        return httpx2.Response(200, json=wire)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        batches = AsyncRouter(
            base_url="https://router.test", api_key="fixture-router-key", http_client=client
        )
        assert await batches.batches.results("router-id") == result


async def test_batch_requests_preserve_http_errors_and_do_not_follow_redirects() -> None:
    def respond(request: httpx2.Request) -> httpx2.Response:
        assert request.url.host == "router.test"
        assert request.headers["authorization"] == "Bearer fixture-router-key"
        assert "cookie" not in request.headers
        if request.method == "POST":
            return httpx2.Response(307, headers={"location": "https://other.test/redirect"})
        return httpx2.Response(
            404,
            json={
                "error": {
                    "code": "batch_job_unavailable",
                    "message": "The Batch job is unavailable.",
                }
            },
        )

    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(respond),
        follow_redirects=True,
        auth=("fixture-user", "fixture-password"),
        cookies={"session": "fixture-cookie"},
    ) as client:
        batches = AsyncRouter(
            base_url="https://router.test", api_key="fixture-router-key", http_client=client
        )
        with pytest.raises(BatchClientError, match="The Batch job is unavailable.") as missing:
            await batches.batches.results("router-id")
        assert missing.value.status == 404
        assert missing.value.code == "batch_job_unavailable"
        with pytest.raises(BatchClientError, match="Gateway returned HTTP 307") as redirect:
            await batches.batches.cancel("router-id")
        assert redirect.value.status == 307
        with pytest.raises(ValueError, match="Invalid Batch job ID"):
            await batches.batches.retrieve("../router-id")


async def test_batch_cancel_token_stops_dispatch_and_stream_reads() -> None:
    class PendingBody(httpx2.AsyncByteStream):
        closed = False
        reading = asyncio.Event()

        async def __aiter__(self) -> AsyncIterator[bytes]:
            self.reading.set()
            await asyncio.Event().wait()
            yield b"unreachable"

        async def aclose(self) -> None:
            self.closed = True

    body = PendingBody()
    calls = 0

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(200, headers={"content-type": "application/x-ndjson"}, stream=body)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        batches = AsyncRouter(
            base_url="https://router.test", api_key="fixture-key", http_client=client
        )
        pre_cancelled = CancelToken()
        pre_cancelled.abort()
        with pytest.raises(asyncio.CancelledError):
            await batches.batches.retrieve("job", BatchCallOptions(cancel=pre_cancelled))
        assert calls == 0
        token = CancelToken()
        result = await batches.batches.results(
            "job", BatchResultOptions(cancel=token, file="output")
        )
        assert isinstance(result, BatchFileResult)
        task = asyncio.create_task(result.response.aread())
        await asyncio.wait_for(body.reading.wait(), HANG_LIMIT_SECONDS)
        token.abort()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert body.closed and calls == 1


async def test_async_batch_closes_active_and_abandoned_file_reads() -> None:
    class Body(httpx2.AsyncByteStream):
        def __init__(self) -> None:
            self.reading = asyncio.Event()
            self.closes = 0

        async def __aiter__(self) -> AsyncIterator[bytes]:
            self.reading.set()
            await asyncio.Event().wait()
            yield b"never"

        async def aclose(self) -> None:
            self.closes += 1

    bodies = [Body(), Body()]
    pending_bodies = iter(bodies)
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(
                200, headers={"content-type": "application/x-ndjson"}, stream=next(pending_bodies)
            )
        )
    ) as transport:
        client = AsyncRouter(
            base_url="https://router.test", api_key="fixture-key", http_client=transport
        )
        unread = await client.batches.results("unread")
        del unread
        for _ in range(3):
            await asyncio.sleep(0)
        gc.collect()
        active = await client.batches.results("active")
        assert isinstance(active, BatchFileResult)
        reading = asyncio.create_task(active.response.aread())
        await asyncio.wait_for(bodies[1].reading.wait(), HANG_LIMIT_SECONDS)
        await asyncio.wait_for(client.aclose(), HANG_LIMIT_SECONDS)
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(reading, HANG_LIMIT_SECONDS)
        assert [body.closes for body in bodies] == [1, 1]
        assert not bodies[0].reading.is_set()
        assert active.response.is_closed and not transport.is_closed
        await client.aclose()


async def test_async_batch_file_callbacks_cannot_close_their_client() -> None:
    callbacks: list[str] = []

    class Body(httpx2.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            with pytest.raises(RuntimeError, match="AsyncRouter.*active callback"):
                await client.aclose()
            callbacks.append("read")
            yield b"{}\n"

        async def aclose(self) -> None:
            with pytest.raises(RuntimeError, match="AsyncRouter.*active callback"):
                await client.aclose()
            callbacks.append("close")

    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(
                200, headers={"content-type": "application/x-ndjson"}, stream=Body()
            )
        )
    ) as transport:
        async with AsyncRouter(
            base_url="https://router.test", api_key="fixture-key", http_client=transport
        ) as client:
            result = await client.batches.results("job")
            assert isinstance(result, BatchFileResult)
            assert await result.response.aread() == b"{}\n"
        assert callbacks == ["read", "close"]


async def test_async_batch_closes_other_files_after_one_cleanup_fails() -> None:
    closed: list[str] = []

    class Body(httpx2.AsyncByteStream):
        def __init__(self, name: str) -> None:
            self.name = name

        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b"{}\n"

        async def aclose(self) -> None:
            closed.append(self.name)
            if self.name == "failed":
                raise ValueError("fixture cleanup failure")

    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda request: httpx2.Response(
                200,
                headers={"content-type": "application/x-ndjson"},
                stream=Body(request.url.path.split("/")[-2]),
            )
        )
    ) as transport:
        client = AsyncRouter(
            base_url="https://router.test", api_key="fixture-key", http_client=transport
        )
        await client.batches.results("failed")
        await client.batches.results("other")
        with pytest.raises(ValueError, match="fixture cleanup failure"):
            await client.aclose()
        assert sorted(closed) == ["failed", "other"]
        assert not transport.is_closed


@pytest.mark.parametrize("asynchronous", [False, True])
async def test_batch_file_can_close_before_the_first_read(asynchronous: bool) -> None:
    class Body(httpx2.SyncByteStream, httpx2.AsyncByteStream):
        started = False
        closes = 0

        def __iter__(self) -> Iterator[bytes]:
            self.started = True
            yield b"{}\n"

        async def __aiter__(self) -> AsyncIterator[bytes]:
            self.started = True
            yield b"{}\n"

        def close(self) -> None:
            self.closes += 1

        async def aclose(self) -> None:
            self.close()

    body = Body()
    transport = httpx2.MockTransport(
        lambda _: httpx2.Response(
            200, headers={"content-type": "application/x-ndjson"}, stream=body
        )
    )
    if asynchronous:
        async with httpx2.AsyncClient(transport=transport) as http:
            async with AsyncRouter(
                base_url="https://router.test", api_key="fixture-key", http_client=http
            ) as async_client:
                result = await async_client.batches.results("job")
                assert isinstance(result, BatchFileResult)
                await result.response.aclose()
                assert body.closes == 1 and result.response.is_closed
            assert not http.is_closed
    else:
        with httpx2.Client(transport=transport) as sync_http:
            with Router(
                base_url="https://router.test", api_key="fixture-key", http_client=sync_http
            ) as client:
                result = client.batches.results("job")
                assert isinstance(result, BatchFileResult)
                result.response.close()
                assert body.closes == 1 and result.response.is_closed
            assert not sync_http.is_closed
    assert not body.started and body.closes == 1


def test_sync_batch_lifecycle_and_file_ownership() -> None:
    class Body(httpx2.SyncByteStream):
        started = False
        closes = 0

        def __iter__(self) -> Iterator[bytes]:
            self.started = True
            yield b'{"custom_id":"one"}\n'
            yield b'{"custom_id":"two"}\n'

        def close(self) -> None:
            self.closes += 1

    bodies: list[Body] = []
    calls: list[tuple[str, str]] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        calls.append((request.method, request.url.raw_path.decode()))
        assert request.headers["authorization"] == "Bearer fixture-key"
        assert "cookie" not in request.headers
        if request.url.path.endswith("/results"):
            body = Body()
            bodies.append(body)
            return httpx2.Response(
                200, headers={"content-type": "application/x-ndjson"}, stream=body
            )
        if request.url.path.endswith("/batches"):
            assert json.loads(request.content)["items"][0]["customId"] == "one"
        return httpx2.Response(200, json={"id": "job", "native": {"status": "completed"}})

    with httpx2.Client(
        transport=httpx2.MockTransport(respond), cookies={"ignored": "cookie"}
    ) as transport:
        with Router(
            base_url="https://router.test/prefix", api_key="fixture-key", http_client=transport
        ) as client:
            job = client.batches.create(
                model="fixture",
                operation="responses",
                items=[BatchItem(custom_id="one", body={"input": "hello"})],
            )
            assert client.batches.retrieve(job.id).native["status"] == "completed"
            result = client.batches.results(job.id, file="errors")
            assert isinstance(result, BatchFileResult) and not bodies[0].started
            assert list(result.response.iter_lines()) == [
                '{"custom_id":"one"}',
                '{"custom_id":"two"}',
            ]
            assert bodies[0].closes == 1
            assert client.batches.cancel(job.id).id == "job"
            unread = client.batches.results(job.id)
            assert isinstance(unread, BatchFileResult)
        assert not transport.is_closed
        assert bodies[1].closes == 1 and not bodies[1].started
        unread.response.close()  # Safe after the client closed its underlying response.
        client.close()
        with pytest.raises(RuntimeError, match="Router is closed"):
            client.batches.retrieve("job")
    assert calls == [
        ("POST", "/prefix/v1/batches"),
        ("GET", "/prefix/v1/batches/job"),
        ("GET", "/prefix/v1/batches/job/results?file=errors"),
        ("POST", "/prefix/v1/batches/job/cancel"),
        ("GET", "/prefix/v1/batches/job/results"),
    ]


def test_sync_batch_cancellation_closes_stream_and_preserves_borrowed_client() -> None:
    reading, release = Event(), Event()

    class Body(httpx2.SyncByteStream):
        closed = False

        def __iter__(self) -> Iterator[bytes]:
            reading.set()
            assert release.wait(HANG_LIMIT_SECONDS)
            yield b"ignored\n"

        def close(self) -> None:
            self.closed = True

    body = Body()
    calls = 0

    def respond(request: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(200, headers={"content-type": "application/x-ndjson"}, stream=body)

    with httpx2.Client(transport=httpx2.MockTransport(respond)) as transport:
        with Router(
            base_url="https://router.test", api_key="fixture-key", http_client=transport
        ) as client:
            token = CancelToken()
            token.abort()
            with pytest.raises(asyncio.CancelledError):
                client.batches.retrieve("job", BatchCallOptions(cancel=token))
            assert calls == 0
            token = CancelToken()
            result = client.batches.results("job", BatchResultOptions(cancel=token))
            assert isinstance(result, BatchFileResult)
            with ThreadPoolExecutor(max_workers=1) as pool:
                pending = pool.submit(result.response.read)
                try:
                    assert reading.wait(HANG_LIMIT_SECONDS)
                    token.abort()
                finally:
                    release.set()
                with pytest.raises(asyncio.CancelledError):
                    pending.result(timeout=HANG_LIMIT_SECONDS)
            assert body.closed and calls == 1
        assert not transport.is_closed


def test_sync_batch_preserves_buffered_file_and_json_result_formats() -> None:
    replies = [
        httpx2.Response(200, headers={"content-type": "application/x-ndjson"}, content=b"{}\n"),
        httpx2.Response(200, json={"kind": "inline", "data": None}),
        httpx2.Response(
            200, json={"kind": "downloads", "urls": {"output": "https://fixture.test"}}
        ),
    ]
    with httpx2.Client(transport=httpx2.MockTransport(lambda _: replies.pop(0))) as transport:
        with Router(
            base_url="https://router.test", api_key="fixture-key", http_client=transport
        ) as client:
            file = client.batches.results("job")
            assert isinstance(file, BatchFileResult)
            assert list(file.response.iter_lines()) == ["{}"]
            assert client.batches.results("job") == BatchInlineResult(None)
            assert client.batches.results("job") == BatchDownloadsResult(
                {"output": "https://fixture.test"}
            )
