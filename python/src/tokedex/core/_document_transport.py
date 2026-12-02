"""Document-only HTTPS connections, pinned to checked public DNS answers."""

from __future__ import annotations

import asyncio
import ipaddress
import socket

import httpx2


class DocumentDestinationRefused(ValueError):
    pass


# These special ranges are not consistently classified across supported Python
# versions. Other private, shared, reserved and multicast space uses ipaddress.
_SPECIAL_ADDRESSES = tuple(
    ipaddress.ip_network(network) for network in ("192.0.0.0/24", "192.88.99.0/24", "3fff::/20")
)


def public_address(value: str) -> bool:
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return False
    if (
        "%" in value
        or not address.is_global
        or address.is_multicast
        or address.is_reserved
        or any(address in network for network in _SPECIAL_ADDRESSES)
    ):
        return False
    return not isinstance(address, ipaddress.IPv6Address) or not (
        address.is_site_local or address.sixtofour is not None or address.teredo is not None
    )


class PublicDocumentTransport(httpx2.AsyncBaseTransport):
    """Pin every hop before dispatch, preserving the URL's Host and TLS identity.

    The default transport has no proxy or HTTP/2 and retains no connections, so
    two hostnames sharing an IP never reuse the first hostname's TLS session.
    An injected transport is trusted: it must honor the numeric destination and
    sni_hostname, without proxies, redirect following or cross-host TLS reuse.
    It is borrowed; its owner remains responsible for closing it.
    """

    def __init__(self, transport: httpx2.AsyncBaseTransport | None = None) -> None:
        self._owned = transport is None
        self._transport = transport or httpx2.AsyncHTTPTransport(
            trust_env=False,
            http2=False,
            limits=httpx2.Limits(max_connections=4, max_keepalive_connections=0),
        )

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        hostname = request.url.raw_host.decode("ascii")
        try:
            address = ipaddress.ip_address(hostname)
        except ValueError:
            try:
                answers = await asyncio.get_running_loop().getaddrinfo(
                    hostname, request.url.port or 443, type=socket.SOCK_STREAM
                )
            except OSError:
                raise httpx2.ConnectError("document hostname could not be resolved") from None
            addresses = list(dict.fromkeys(str(answer[4][0]) for answer in answers))
        else:
            addresses = [str(address)]
        if not addresses or any(not public_address(address) for address in addresses):
            raise DocumentDestinationRefused("document destination is not public")

        last_error: httpx2.ConnectError | httpx2.ConnectTimeout | None = None
        for address in addresses:
            pinned = httpx2.Request(
                request.method,
                request.url.copy_with(host=address),
                headers=request.headers,
                stream=request.stream,
                extensions={**request.extensions, "sni_hostname": hostname},
            )
            try:
                return await self._transport.handle_async_request(pinned)
            except (httpx2.ConnectError, httpx2.ConnectTimeout) as error:
                last_error = error
        assert last_error is not None
        raise last_error

    async def aclose(self) -> None:
        if self._owned:
            await self._transport.aclose()
