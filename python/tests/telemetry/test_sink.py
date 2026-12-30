"""``tokedex_telemetry`` driver: the imperative shell over an httpx2 ``MockTransport`` +
a fixed clock.

Ports ``sink.test.ts`` — no timers anywhere; a batch flushes on reaching
``max_batch`` or via ``flush_telemetry(t)``. Adds a swap-before-POST drain test
and a retry-attempt mapper test (the pure batching/sampling logic is covered in
``test_reducer.py``).
"""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Awaitable, Callable, Generator, Iterator
from contextlib import contextmanager
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx2
import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.core import ChatRequest, ChatResponse, RequestContext, Usage, define_provider
from tokedex.core.errors import NetworkErrorData, ProviderErrorData
from tokedex.core.router import Route
from tokedex.core.sinks import (
    ErrorEvent,
    RequestStartEvent,
    RequestSummary,
    ResponseEvent,
    RetryAttemptSinkEvent,
)
from tokedex.telemetry import Telemetry, aclose_telemetry, flush_telemetry, tokedex_telemetry
from tokedex.telemetry.config import TokedexTelemetryOptions

FIXED_NOW = "2026-01-02T03:04:05.000Z"

REQ_START = RequestStartEvent(
    request_id="req_1",
    provider="openai",
    model="gpt-4o-mini",
    started_at="2026-01-01T00:00:00.000Z",
    request_summary=RequestSummary(
        message_count=2, has_tools=False, has_images=False, has_reasoning=False
    ),
)

RESP = ResponseEvent(
    request_id="req_1",
    provider="openai",
    model="gpt-4o-mini",
    duration_ms=100,
    usage=Usage(input_tokens=10, output_tokens=5, total_tokens=15),
    finish_reason="stop",
)


class _Recorder:
    """A sync ``MockTransport`` handler recording each request + its body."""

    def __init__(self) -> None:
        self.requests: list[httpx2.Request] = []
        self.bodies: list[str] = []

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        self.bodies.append(request.content.decode())
        return httpx2.Response(202, json={"accepted": 1})


def _recording_client() -> tuple[httpx2.AsyncClient, _Recorder]:
    rec = _Recorder()
    return httpx2.AsyncClient(transport=httpx2.MockTransport(rec)), rec


async def _emit(maybe: Awaitable[None] | None) -> None:
    """Await a sink method result (the `Sink` surface types each as
    ``Awaitable[None] | None``; telemetry's are async)."""
    if maybe is not None:
        await maybe


def _telemetry(
    client: httpx2.AsyncClient,
    *,
    max_batch: int | None = None,
    sample_rate: float | None = None,
    now: Callable[[], str] | None = None,
) -> Telemetry:
    return tokedex_telemetry(
        TokedexTelemetryOptions(
            endpoint="http://x",
            http_client=client,
            max_batch=max_batch,
            sample_rate=sample_rate,
            now=now,
        )
    )


async def test_flush_posts_batch_with_auth_fixed_sentat_and_envelope() -> None:
    client, rec = _recording_client()
    t = tokedex_telemetry(
        TokedexTelemetryOptions(
            collector_token="synthetic-collector-token",
            endpoint="http://x/ingest",
            http_client=client,
            now=lambda: FIXED_NOW,
        )
    )

    await _emit(t.sink.on_request_start(REQ_START))
    await _emit(t.sink.on_response(RESP))
    await flush_telemetry(t)

    assert len(rec.requests) == 1
    call = rec.requests[0]
    assert str(call.url) == "http://x/ingest"
    assert call.method == "POST"
    assert call.headers["authorization"] == "Bearer synthetic-collector-token"

    batch = json.loads(rec.bodies[0])
    assert batch["schemaVersion"] == 1
    assert batch["sdk"]["name"] == "@tokedex/telemetry"
    assert batch["sentAt"] == FIXED_NOW  # sentAt must come from the injected clock
    assert len(batch["events"]) == 2
    assert batch["events"][0]["type"] == "request_start"
    assert batch["events"][0]["requestSummary"]["messageCount"] == 2
    assert batch["events"][1]["type"] == "response"
    assert batch["events"][1]["usage"]["totalTokens"] == 15
    assert batch["events"][1]["finishReason"] == "stop"
    await client.aclose()


def test_removed_api_key_option_is_rejected() -> None:
    with pytest.raises(TypeError):
        TokedexTelemetryOptions(api_key="synthetic-old-key", endpoint="http://x")  # pyright: ignore[reportCallIssue]
    with pytest.raises(TypeError):
        TokedexTelemetryOptions("synthetic-old-key", "http://x")  # pyright: ignore[reportCallIssue]


class _LoopbackCollector:
    """A 127.0.0.1 server whose ``/ingest`` answers ``status`` with ``Location: location``."""

    def __init__(self, status: int, location: str = "/target") -> None:
        self.requests: list[tuple[str, Message, str]] = []
        collector = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length).decode()
                collector.requests.append((self.path, self.headers, body))
                if self.path == "/target":
                    self.send_response(202)
                else:
                    self.send_response(status)
                    self.send_header("Location", location)
                self.send_header("Content-Length", "0")
                self.end_headers()

            do_GET = do_POST

            def log_message(self, format: str, *args: object) -> None:
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.endpoint = f"{self.origin}/ingest"


@contextmanager
def _serving(collector: _LoopbackCollector) -> Generator[_LoopbackCollector]:
    thread = threading.Thread(target=collector.server.serve_forever, daemon=True)
    thread.start()
    try:
        yield collector
    finally:
        collector.server.shutdown()
        collector.server.server_close()
        thread.join(timeout=HANG_LIMIT_SECONDS)


@pytest.fixture(params=[301, 302, 303, 307, 308])
def loopback_collector(request: pytest.FixtureRequest) -> Iterator[_LoopbackCollector]:
    with _serving(_LoopbackCollector(request.param)) as collector:
        yield collector


@pytest.mark.parametrize("collector_token", ["synthetic-collector-token", None])
@pytest.mark.parametrize("injected_follow_redirects", [False, True])
async def test_collector_token_reaches_only_the_named_endpoint(
    loopback_collector: _LoopbackCollector,
    collector_token: str | None,
    injected_follow_redirects: bool,
) -> None:
    client = httpx2.AsyncClient(follow_redirects=True) if injected_follow_redirects else None
    t = tokedex_telemetry(
        TokedexTelemetryOptions(
            collector_token=collector_token,
            endpoint=loopback_collector.endpoint,
            http_client=client,
        )
    )
    await _emit(t.sink.on_request_start(REQ_START))
    await flush_telemetry(t)
    await aclose_telemetry(t)
    if client is not None:
        await client.aclose()

    assert [path for path, _, _ in loopback_collector.requests] == ["/ingest"]
    _, headers, body = loopback_collector.requests[0]
    expected = None if collector_token is None else [f"Bearer {collector_token}"]
    assert headers.get_all("authorization") == expected
    assert json.loads(body)["events"][0]["requestId"] == "req_1"


async def test_a_cross_origin_redirect_target_receives_nothing() -> None:
    with (
        _serving(_LoopbackCollector(202)) as elsewhere,
        _serving(_LoopbackCollector(307, location=f"{elsewhere.origin}/target")) as collector,
    ):
        client = httpx2.AsyncClient(follow_redirects=True)
        t = tokedex_telemetry(
            TokedexTelemetryOptions(
                collector_token="synthetic-collector-token",
                endpoint=collector.endpoint,
                http_client=client,
            )
        )
        await _emit(t.sink.on_request_start(REQ_START))
        await flush_telemetry(t)
        await client.aclose()

    assert [path for path, _, _ in collector.requests] == ["/ingest"]
    assert elsewhere.requests == []


@pytest.mark.parametrize("collector_token", ["synthetic-collector-token", None])
@pytest.mark.parametrize("client_credential", ["default-header", "auth", "endpoint-userinfo"])
async def test_the_sink_alone_decides_authorization_on_an_injected_client(
    client_credential: str, collector_token: str | None
) -> None:
    kept = {"x-synthetic-client": "kept"}
    if client_credential == "default-header":
        client = httpx2.AsyncClient(
            headers={**kept, "Authorization": "Bearer synthetic-client-default"}
        )
    elif client_credential == "auth":
        client = httpx2.AsyncClient(headers=kept, auth=("synthetic-user", "synthetic-password"))
    else:
        client = httpx2.AsyncClient(headers=kept)
    with _serving(_LoopbackCollector(202)) as collector:
        endpoint = collector.endpoint
        if client_credential == "endpoint-userinfo":
            endpoint = str(
                httpx2.URL(endpoint).copy_with(
                    username="synthetic-user", password="synthetic-password"
                )
            )
        t = tokedex_telemetry(
            TokedexTelemetryOptions(
                collector_token=collector_token, endpoint=endpoint, http_client=client
            )
        )
        await _emit(t.sink.on_request_start(REQ_START))
        await flush_telemetry(t)
        await client.aclose()

    assert len(collector.requests) == 1
    _, headers, _ = collector.requests[0]
    expected = None if collector_token is None else [f"Bearer {collector_token}"]
    assert headers.get_all("authorization") == expected
    assert headers.get("x-synthetic-client") == "kept"


async def test_nothing_flushes_below_max_batch_until_flush_called() -> None:
    client, rec = _recording_client()
    t = _telemetry(client)
    await _emit(t.sink.on_request_start(REQ_START))
    assert len(rec.requests) == 0  # below max_batch, no timer — still buffered
    await flush_telemetry(t)
    assert len(rec.requests) == 1
    await client.aclose()


async def test_aclose_telemetry_closes_owned_client() -> None:
    t = tokedex_telemetry(TokedexTelemetryOptions(endpoint="http://unused"))

    await aclose_telemetry(t)

    assert t.config.http_client.is_closed


async def test_on_error_forwards_metadata_only_no_free_text() -> None:
    client, rec = _recording_client()
    t = _telemetry(client)
    err = ErrorEvent(
        request_id="req_2",
        provider="openai",
        model="gpt-4o-mini",
        usage=Usage(input_tokens=10, output_tokens=5, total_tokens=15),
        data=ProviderErrorData(
            subkind="RateLimit",
            provider="openai",
            model="gpt-4o-mini",
            status_code=429,
            message="rate limited: do-not-leak",
            retry_after_ms=5000,
        ),
    )
    await _emit(t.sink.on_error(err))
    await flush_telemetry(t)

    body = rec.bodies[0]
    ev = json.loads(body)["events"][0]
    assert ev["type"] == "error"
    assert ev["error"]["kind"] == "Provider"
    assert ev["error"]["subkind"] == "RateLimit"
    assert ev["error"]["statusCode"] == 429
    assert ev["error"]["retryAfterMs"] == 5000
    assert "usage" not in ev
    assert "message" not in ev["error"]
    assert "do-not-leak" not in body  # free-text error message must not be forwarded
    await client.aclose()


async def test_on_retry_attempt_maps_route_and_drops_message() -> None:
    async def _chat(_req: ChatRequest, _ctx: RequestContext) -> ChatResponse:
        raise RuntimeError("not called")

    provider = define_provider(name="openai", capabilities=[], chat=_chat)
    ev = RetryAttemptSinkEvent(
        request_id="req_9",
        route=Route(provider=provider, model="gpt-4o-mini"),
        attempt=1,
        error=NetworkErrorData(
            subkind="Timeout", provider="openai", model="gpt-4o-mini", message="boom-do-not-leak"
        ),
        backoff_ms=250,
    )
    client, rec = _recording_client()
    t = _telemetry(client)
    await _emit(t.sink.on_retry_attempt(ev))
    await flush_telemetry(t)

    body = rec.bodies[0]
    ev_wire = json.loads(body)["events"][0]
    assert ev_wire == {
        "type": "retry_attempt",
        "requestId": "req_9",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "attempt": 1,
        "backoffMs": 250,
        "error": {"kind": "Network", "subkind": "Timeout"},
    }
    assert "boom-do-not-leak" not in body
    await client.aclose()


async def test_buffer_swapped_before_post_so_concurrent_events_go_to_next_batch() -> None:
    release = asyncio.Event()
    in_flight = asyncio.Event()
    bodies: list[str] = []

    async def handler(request: httpx2.Request) -> httpx2.Response:
        bodies.append(request.content.decode())
        in_flight.set()
        await release.wait()  # hold the POST open while we enqueue another event
        return httpx2.Response(202)

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    t = _telemetry(client, now=lambda: FIXED_NOW)

    await _emit(t.sink.on_request_start(REQ_START))  # buffer: [request_start]
    flush_task = asyncio.create_task(flush_telemetry(t))  # blocks inside the handler
    await in_flight.wait()  # POST in flight; buffer already swapped empty

    # Enqueue another event WHILE the POST is open — it must land in the NEXT batch.
    await _emit(t.sink.on_response(RESP))
    release.set()
    await flush_task

    first = json.loads(bodies[0])
    assert len(first["events"]) == 1
    assert first["events"][0]["type"] == "request_start"

    # The response event is still buffered; a second flush ships exactly it.
    await flush_telemetry(t)
    second = json.loads(bodies[1])
    assert len(second["events"]) == 1
    assert second["events"][0]["type"] == "response"
    await client.aclose()


async def test_public_response_without_usage_preserves_unknown_terminal_reason() -> None:
    client, rec = _recording_client()
    telemetry = _telemetry(client)
    event = ResponseEvent(
        request_id="fixture",
        provider="fixture",
        model="fixture",
        duration_ms=1,
        finish_reason="provider-specific-terminal",
    )
    await _emit(telemetry.sink.on_response(event))
    await flush_telemetry(telemetry)
    wire = json.loads(rec.bodies[0])["events"][0]
    assert wire["finishReason"] == "provider-specific-terminal"
    assert "usage" not in wire
    await client.aclose()
