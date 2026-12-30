"""Exercise the OTLP HTTP drain against real, synthetic loopback collectors."""

from __future__ import annotations

import json
import threading
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx2
import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.telemetry.observability import OtelExportPayload
from tokedex.telemetry.observability_http import OtelHttpExportError, create_otel_http_drain

PAYLOAD: OtelExportPayload = {
    "resourceSpans": [
        {"resource": {"attributes": [{"key": "synthetic", "value": {"intValue": 7}}]}}
    ]
}
VENDOR_HEADERS = {
    "x-synthetic-vendor-key": "synthetic-otlp-key",
    "x-synthetic-project": "synthetic-trace-project",
}


@dataclass
class _Request:
    method: str
    path: str
    body: str
    vendor_headers: dict[str, str | None]
    content_type: str | None


class _Collector:
    def __init__(self, status: int, location: str = "/target") -> None:
        self.requests: list[_Request] = []
        collector = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                collector.requests.append(
                    _Request(
                        method=self.command,
                        path=self.path,
                        body=self.rfile.read(length).decode(),
                        vendor_headers={key: self.headers.get(key) for key in VENDOR_HEADERS},
                        content_type=self.headers.get("content-type"),
                    )
                )
                response_status = 202 if self.path == "/target" else status
                body = f"synthetic collector status {response_status}".encode()
                self.send_response(response_status)
                self.send_header("Location", location)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST

            def log_message(self, format: str, *args: object) -> None:
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.endpoint = f"{self.origin}/traces"


@contextmanager
def _serving(status: int, location: str = "/target") -> Generator[_Collector]:
    collector = _Collector(status, location)
    thread = threading.Thread(target=collector.server.serve_forever, daemon=True)
    thread.start()
    try:
        yield collector
    finally:
        collector.server.shutdown()
        collector.server.server_close()
        thread.join(timeout=HANG_LIMIT_SECONDS)


def _assert_export_request(requests: list[_Request]) -> None:
    assert len(requests) == 1
    request = requests[0]
    assert request.method == "POST"
    assert request.path == "/traces"
    assert json.loads(request.body) == PAYLOAD
    assert request.vendor_headers == VENDOR_HEADERS
    assert request.content_type == "application/json"


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
@pytest.mark.parametrize("cross_origin", [False, True], ids=["same-origin", "cross-origin"])
@pytest.mark.parametrize("injected_client", [False, True], ids=["default", "injected-follow"])
async def test_redirect_never_receives_export(
    status: int, cross_origin: bool, injected_client: bool
) -> None:
    with _serving(202) as elsewhere:
        location = f"{elsewhere.origin}/target" if cross_origin else "/target"
        with _serving(status, location) as collector:
            client = httpx2.AsyncClient(follow_redirects=True) if injected_client else None
            drain = create_otel_http_drain(
                url=collector.endpoint, headers=VENDOR_HEADERS, http_client=client
            )
            error: str | None = None
            try:
                try:
                    await drain.export(PAYLOAD)
                except OtelHttpExportError as caught:
                    error = str(caught)
            finally:
                await drain.aclose()
                if client is not None:
                    await client.aclose()

        original = [request for request in collector.requests if request.path == "/traces"]
        targets = [request for request in collector.requests if request.path != "/traces"]
        targets.extend(elsewhere.requests)
        print(
            json.dumps(
                {
                    "status": status,
                    "cross_origin": cross_origin,
                    "injected_client": injected_client,
                    "collector": [asdict(request) for request in original],
                    "targets": [asdict(request) for request in targets],
                    "export_error": error,
                },
                sort_keys=True,
            )
        )
        _assert_export_request(original)
        assert targets == []
        assert error == (
            f"OTLP HTTP export failed with status {status}: synthetic collector status {status}"
        )


@pytest.mark.parametrize("status", [200, 202, 204, 400, 503])
@pytest.mark.parametrize("injected_client", [False, True], ids=["default", "injected-follow"])
async def test_direct_collector_response(status: int, injected_client: bool) -> None:
    with _serving(status) as collector:
        client = httpx2.AsyncClient(follow_redirects=True) if injected_client else None
        drain = create_otel_http_drain(
            url=collector.endpoint, headers=VENDOR_HEADERS, http_client=client
        )
        try:
            if status < 300:
                await drain.export(PAYLOAD)
            else:
                with pytest.raises(
                    OtelHttpExportError,
                    match=(
                        f"^OTLP HTTP export failed with status {status}: "
                        f"synthetic collector status {status}$"
                    ),
                ):
                    await drain.export(PAYLOAD)
        finally:
            await drain.aclose()
            if client is not None:
                assert not client.is_closed
                assert client.follow_redirects is True
                await client.aclose()

    _assert_export_request(collector.requests)
