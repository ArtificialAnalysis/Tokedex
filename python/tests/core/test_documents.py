import asyncio
import ipaddress
import socket
import ssl
from typing import Any, cast

import httpcore2
import httpx2
import pytest

from tokedex.core.documents import DocumentFetchOptions, prepare_document_parts
from tokedex.core.errors import DocumentInputError, NetworkError
from tokedex.core.provider import CancelToken

_HTTPX_SEND = httpx2.AsyncHTTPTransport.handle_async_request


def _address_info(address: str, port: int) -> tuple[int, int, int, str, tuple[Any, ...]]:
    if ipaddress.ip_address(address).version == 6:
        return (socket.AF_INET6, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, port, 0, 0))
    return (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, port))


@pytest.fixture(autouse=True)
def public_document_dns(monkeypatch: pytest.MonkeyPatch) -> None:
    def resolve(_host: str, port: int, *_args: Any, **_kwargs: Any) -> list[Any]:
        return [_address_info("8.8.8.8", port)]

    monkeypatch.setattr(socket, "getaddrinfo", resolve)


class _DocumentStream(httpcore2.AsyncNetworkStream):
    def __init__(self, packet: bytes, tls: list[str | None], wire: list[bytes]) -> None:
        self.packet = packet
        self.tls = tls
        self.wire = wire

    async def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        packet, self.packet = self.packet, b""
        return packet

    async def write(self, buffer: bytes, timeout: float | None = None) -> None:
        self.wire.append(buffer)

    async def aclose(self) -> None:
        pass

    async def start_tls(
        self,
        ssl_context: ssl.SSLContext,
        server_hostname: str | None = None,
        timeout: float | None = None,
    ) -> httpcore2.AsyncNetworkStream:
        self.tls.append(server_hostname)
        return self


def _record_connections(
    monkeypatch: pytest.MonkeyPatch, *, redirect: bool
) -> tuple[list[str], list[str | None], list[bytes]]:
    destinations: list[str] = []
    tls: list[str | None] = []
    wire: list[bytes] = []

    async def connect(
        _backend: Any,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Any = None,
    ) -> httpcore2.AsyncNetworkStream:
        destinations.append(host)
        packet = (
            b"HTTP/1.1 302 Found\r\nLocation: https://another.example/document.pdf\r\n"
            b"Content-Length: 0\r\n\r\n"
            if redirect and len(destinations) == 1
            else b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\n%PDF-123"
        )
        return _DocumentStream(packet, tls, wire)

    monkeypatch.setattr("httpcore2._backends.auto.AutoBackend.connect_tcp", connect)
    # The TCP backend is fully replaced, so exercise HTTPX beneath the ordinary
    # test egress trap without allowing a socket to reach any network.
    monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", _HTTPX_SEND)
    return destinations, tls, wire


def request(*urls: str) -> dict[str, Any]:
    return {
        "model": "fixture",
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {"type": "input_file", "source": {"type": "url", "url": url}} for url in urls
                ],
            }
        ],
    }


@pytest.mark.parametrize("host", ["127.1", "0177.0.0.1", "0x7f.0.0.1", "0x7f000001"])
async def test_nonstandard_numeric_hosts_never_reach_transport(host: str) -> None:
    def unexpected(message: httpx2.Request) -> httpx2.Response:
        raise AssertionError("ambiguous numeric hosts must be refused before HTTP")

    with pytest.raises(DocumentInputError) as failure:
        await prepare_document_parts(
            request(f"https://{host}/document.pdf"), httpx2.MockTransport(unexpected)
        )
    assert failure.value.data.reason == "url-refused"


@pytest.mark.asyncio
async def test_redirect_to_private_address_is_refused_without_second_dispatch() -> None:
    calls: list[httpx2.Request] = []

    async def send(message: httpx2.Request) -> httpx2.Response:
        calls.append(message)
        return httpx2.Response(302, headers={"location": "https://127.0.0.1/secret"})

    with pytest.raises(DocumentInputError) as failure:
        await prepare_document_parts(
            request("https://fixture.example/document.pdf"), httpx2.MockTransport(send)
        )
    assert failure.value.data.reason == "url-refused"
    assert failure.value.data.path == "$.input[0].content[0]"
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_repeated_document_is_fetched_once_and_charged_for_every_copy() -> None:
    count = 0

    async def send(message: httpx2.Request) -> httpx2.Response:
        nonlocal count
        count += 1
        return httpx2.Response(
            200, content=b"%PDF-123", headers={"content-type": "application/pdf"}
        )

    with pytest.raises(DocumentInputError) as failure:
        await prepare_document_parts(
            request(*["https://fixture.example/a.pdf"] * 2),
            httpx2.MockTransport(send),
            options=DocumentFetchOptions(max_total_document_bytes=15),
        )
    assert failure.value.data.request_limit is not None
    assert failure.value.data.request_limit.unit == "bytes"
    prepared = await prepare_document_parts(
        request(*["https://fixture.example/a.pdf"] * 2), httpx2.MockTransport(send)
    )
    assert count == 2  # One read in each independent request.
    parts = prepared["input"][0]["content"]
    assert parts[0]["source"] == parts[1]["source"]
    assert parts[0]["source"]["data"] == "JVBERi0xMjM="


@pytest.mark.asyncio
async def test_pdf_header_does_not_admit_invalid_bytes() -> None:
    with pytest.raises(DocumentInputError) as failure:
        await prepare_document_parts(
            request("https://fixture.example/a.pdf"),
            httpx2.MockTransport(
                lambda _: httpx2.Response(
                    200, content=b"not a PDF", headers={"content-type": "application/pdf"}
                )
            ),
        )
    assert failure.value.data.reason == "unsupported-type"


@pytest.mark.asyncio
async def test_document_redirects_do_not_inherit_provider_auth_headers_or_cookies() -> None:
    calls: list[httpx2.Request] = []

    def send(message: httpx2.Request) -> httpx2.Response:
        calls.append(message)
        if len(calls) == 1:
            return httpx2.Response(
                302,
                headers={
                    "location": "https://another.example/document.pdf",
                    "set-cookie": "provider-session=obvious-cookie; Domain=.example; Secure",
                },
            )
        return httpx2.Response(200, content=b"%PDF-123")

    def unexpected_auth(_: httpx2.Request) -> httpx2.Request:
        raise AssertionError("provider authentication must not run for document reads")

    async def provider_request_hook(message: httpx2.Request) -> None:
        message.headers["x-provider-key"] = "obvious-hook-key"

    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(send),
        auth=unexpected_auth,
        headers={"authorization": "Bearer obvious-key", "x-api-key": "obvious-key"},
        cookies={"provider-session": "obvious-cookie"},
        event_hooks={"request": [provider_request_hook]},
    ) as client:
        with pytest.raises(TypeError, match="document transport, not a provider client"):
            await prepare_document_parts(
                request("https://fixture.example/document.pdf"),
                cast(httpx2.AsyncBaseTransport, cast(object, client)),
            )
    assert calls == []
    await prepare_document_parts(
        request("https://fixture.example/document.pdf"), httpx2.MockTransport(send)
    )
    assert len(calls) == 2
    for message in calls:
        assert set(message.headers) == {"host", "accept"}
        assert message.headers["accept"] == "application/pdf, */*;q=0.1"


@pytest.mark.parametrize(
    "addresses",
    [
        ["127.0.0.1"],
        ["fd00::1"],
        ["8.8.8.8", "127.0.0.1"],
        ["100.64.0.1"],
        ["224.0.0.1"],
        ["240.0.0.1"],
    ],
)
@pytest.mark.parametrize("redirect", [False, True])
async def test_private_dns_answers_are_refused_before_connection_on_every_hop(
    monkeypatch: pytest.MonkeyPatch, addresses: list[str], redirect: bool
) -> None:
    destinations, _, _ = _record_connections(monkeypatch, redirect=redirect)

    def resolve(host: str, port: int, *_args: Any, **_kwargs: Any) -> list[Any]:
        answer = ["8.8.8.8"] if redirect and host == "fixture.example" else addresses
        return [_address_info(address, port) for address in answer]

    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    with pytest.raises(DocumentInputError) as failure:
        await prepare_document_parts(request("https://fixture.example/document.pdf"))
    assert failure.value.data.reason == "url-refused"
    assert failure.value.data.path == "$.input[0].content[0]"
    assert destinations == (["8.8.8.8"] if redirect else [])


@pytest.mark.parametrize("address", ["8.8.8.8", "2606:4700::1111"])
async def test_document_connections_pin_dns_and_keep_tls_and_host_per_redirect(
    monkeypatch: pytest.MonkeyPatch, address: str
) -> None:
    destinations, tls, wire = _record_connections(monkeypatch, redirect=True)
    resolutions: list[str] = []

    def resolve(host: str, port: int, *_args: Any, **_kwargs: Any) -> list[Any]:
        resolutions.append(host)
        # Resolving the original hostname again would rebind it to loopback.
        answer = address if resolutions.count(host) == 1 else "127.0.0.1"
        return [_address_info(answer, port)]

    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    prepared = await prepare_document_parts(request("https://fixture.example/document.pdf"))
    assert prepared["input"][0]["content"][0]["source"]["data"] == "JVBERi0xMjM="
    assert destinations == [address, address]
    assert resolutions == ["fixture.example", "another.example"]
    assert tls == ["fixture.example", "another.example"]
    headers = [frame for frame in wire if frame.startswith(b"GET ")]
    assert len(headers) == 2
    assert b"Host: fixture.example\r\n" in headers[0]
    assert b"Host: another.example\r\n" in headers[1]


@pytest.mark.asyncio
async def test_cancel_interrupts_a_stalled_document_before_provider_egress() -> None:
    started = asyncio.Event()

    async def send(message: httpx2.Request) -> httpx2.Response:
        started.set()
        await asyncio.Event().wait()
        raise AssertionError("unreachable")

    cancel = CancelToken()
    task = asyncio.create_task(
        prepare_document_parts(
            request("https://fixture.example/a.pdf"), httpx2.MockTransport(send), cancel=cancel
        )
    )
    await started.wait()
    cancel.abort()
    with pytest.raises(NetworkError) as failure:
        await task
    assert failure.value.data.subkind == "Abort"
