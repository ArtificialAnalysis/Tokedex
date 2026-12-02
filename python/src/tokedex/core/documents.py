"""Bounded document and inline-only image materialization before dispatch."""

from __future__ import annotations

import asyncio
import base64
import copy
import ipaddress
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, cast
from urllib.parse import urljoin, urlsplit

import httpx2

from tokedex.core._document_transport import (
    DocumentDestinationRefused,
    PublicDocumentTransport,
    public_address,
)
from tokedex.core._internal.json import is_array, is_object
from tokedex.core.errors import (
    DocumentInputError,
    DocumentInputErrorData,
    DocumentRequestLimit,
    NetworkError,
    NetworkErrorData,
)
from tokedex.core.provider import CancelToken

DEFAULT_MAX_DOCUMENTS = 16
DEFAULT_MAX_DOCUMENT_BYTES = 12_000_000
DEFAULT_MAX_TOTAL_DOCUMENT_BYTES = 12_000_000


@dataclass(frozen=True)
class DocumentFetchOptions:
    """Limits for fetching URL-sourced documents and images: per-document and total byte caps, the
    document count cap, a timeout in milliseconds, and the redirect cap.
    """

    max_document_bytes: int = DEFAULT_MAX_DOCUMENT_BYTES
    max_total_document_bytes: int = DEFAULT_MAX_TOTAL_DOCUMENT_BYTES
    max_documents: int = DEFAULT_MAX_DOCUMENTS
    timeout_ms: int = 30_000
    max_redirects: int = 5


def _error(
    reason: Literal["unreachable", "url-refused", "too-large", "unsupported-type"],
    path: str,
    *,
    status: int | None = None,
    limit: DocumentRequestLimit | None = None,
) -> DocumentInputError:
    return DocumentInputError(
        DocumentInputErrorData(
            reason=reason,
            message=f"document at {path} could not be read: {reason}",
            path=path,
            status_code=status,
            request_limit=limit,
        )
    )


def _abort() -> NetworkError:
    return NetworkError(
        NetworkErrorData(
            subkind="Abort",
            provider="document",
            model="",
            message="document read was cancelled",
        )
    )


def assert_public_document_url(value: str, path: str = "$") -> None:
    """Raise `DocumentInputError` with reason `url-refused` unless `value` is an https URL, without
    credentials, whose host is a dotted DNS name or a public IPv4 address. Only the URL text is
    checked and no DNS lookup happens here; `path` locates the part in error messages.
    """
    try:
        url = urlsplit(value)
        host = (url.hostname or "").lower().rstrip(".")
        if url.scheme.lower() != "https" or url.username or url.password or not host:
            raise ValueError
        # IPv6 literals and nonstandard numeric spellings never reach DNS.
        if ":" in host or host.isdecimal():
            raise ValueError
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            if (
                "." not in host
                or all(
                    label.isdecimal()
                    or label.startswith("0x")
                    and all(character in "0123456789abcdef" for character in label[2:])
                    for label in host.split(".")
                )
                or host in {"metadata.google.internal", "instance-data.ec2.internal"}
                or host.endswith((".localhost", ".internal", ".local"))
            ):
                raise ValueError from None
        else:
            if not public_address(str(address)):
                raise ValueError
        # Force malformed or out-of-range ports through URL parsing now.
        _ = url.port
    except ValueError:
        raise _error("url-refused", path) from None


def readable_document(part: dict[str, Any]) -> bool:
    """Return True if `part` is an `input_file` part with a URL source whose media type is
    `application/pdf` or absent, or is `application/octet-stream` with a `.pdf` file name or URL
    path.
    """
    if part.get("type") != "input_file":
        return False
    source = part.get("source", {})
    if source.get("type") != "url":
        return False
    mime = str(source.get("mediaType") or "").split(";", 1)[0].strip().lower()
    if mime in {"", "application/pdf"}:
        return True
    if mime != "application/octet-stream":
        return False
    name = part.get("filename") or urlsplit(str(source.get("url", ""))).path
    return isinstance(name, str) and name.strip().lower().endswith(".pdf")


def _documents(
    request: dict[str, Any],
    *,
    inline_images: bool = False,
    documents: bool = True,
    image_url_requires_fetch: Callable[[str], bool] | None = None,
) -> list[tuple[dict[str, Any], str]]:
    found: list[tuple[dict[str, Any], str]] = []
    for root in ("instructions", "input"):
        items: Any = request.get(root)
        if not is_array(items):
            continue
        for index, item in enumerate(items):
            carrier = "content" if item.get("type") == "message" else "output"
            if item.get("type") not in {
                "message",
                "function_call_output",
                "custom_tool_call_output",
            }:
                continue
            parts = item.get(carrier)
            if not is_array(parts):
                continue
            for part_index, part in enumerate(parts):
                if not is_object(part):
                    continue
                source: dict[str, Any] = part.get("source") or {}
                image = (
                    inline_images
                    and source.get("type") == "url"
                    and (
                        image_url_requires_fetch is None or image_url_requires_fetch(source["url"])
                    )
                    and (
                        part.get("type") == "input_image"
                        or part.get("type") == "input_file"
                        and str(source.get("mediaType", "")).lower().startswith("image/")
                    )
                )
                if image or documents and readable_document(part):
                    found.append((part, f"$.{root}[{index}].{carrier}[{part_index}]"))
    return found


def with_fetched_document_placeholders(
    request: dict[str, Any],
    *,
    inline_images: bool = False,
    documents: bool = True,
    image_url_requires_fetch: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Return a deep copy of `request` in which every URL-sourced part that `prepare_document_parts`
    would fetch has an empty base64 source, keeping the request's shape without the document bytes.
    """
    result = copy.deepcopy(request)
    for part, _ in _documents(
        result,
        inline_images=inline_images,
        documents=documents,
        image_url_requires_fetch=image_url_requires_fetch,
    ):
        mime = part["source"].get("mediaType") or (
            "image/png" if part.get("type") == "input_image" else "application/pdf"
        )
        part["source"] = {"type": "base64", "mediaType": mime, "data": ""}
    return result


async def prepare_document_parts(
    request: dict[str, Any],
    transport: httpx2.AsyncBaseTransport | None = None,
    *,
    cancel: CancelToken | None = None,
    options: DocumentFetchOptions | None = None,
    inline_images: bool = False,
    documents: bool = True,
    image_url_requires_fetch: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Materialize PDFs over isolated public-only document connections.

    A provider AsyncClient is never accepted: its authentication, hooks, cookies
    and proxy configuration must not reach caller-selected document URLs.
    Optional transport injection is for trusted document transports; see
    PublicDocumentTransport's numeric-address/TLS contract.
    """
    if transport is not None and not isinstance(cast(object, transport), httpx2.AsyncBaseTransport):
        raise TypeError("document reads require a document transport, not a provider client")
    options = options or DocumentFetchOptions()
    if (
        min(
            options.max_document_bytes,
            options.max_total_document_bytes,
            options.max_documents,
            options.timeout_ms,
        )
        <= 0
        or options.max_redirects < 0
    ):
        raise ValueError("document bounds must be positive and redirects nonnegative")
    result = copy.deepcopy(request)
    parts = _documents(
        result,
        inline_images=inline_images,
        documents=documents,
        image_url_requires_fetch=image_url_requires_fetch,
    )
    if not parts:
        return request
    if len(parts) > options.max_documents:
        raise _error(
            "too-large",
            parts[options.max_documents][1],
            limit=DocumentRequestLimit(unit="documents", maximum=options.max_documents),
        )
    groups: dict[tuple[str, str], list[tuple[dict[str, Any], str]]] = {}
    for part, path in parts:
        source = part["source"]
        mime = str(source.get("mediaType") or "").split(";", 1)[0].strip().lower()
        category = (
            "image" if part.get("type") == "input_image" or mime.startswith("image/") else "pdf"
        )
        key = (category + ":" + mime, source["url"])
        groups.setdefault(key, []).append((part, path))
    remaining = options.max_total_document_bytes
    semaphore = asyncio.Semaphore(4)

    async def fetch(group: list[tuple[dict[str, Any], str]]) -> None:
        nonlocal remaining
        async with semaphore:
            path = group[0][1]
            url = group[0][0]["source"]["url"]
            declared_mime = (
                str(group[0][0]["source"].get("mediaType") or "").split(";", 1)[0].strip().lower()
            )
            image = group[0][0].get("type") == "input_image" or declared_mime.startswith("image/")
            try:
                async with asyncio.timeout(options.timeout_ms / 1000):
                    for hop in range(options.max_redirects + 1):
                        assert_public_document_url(url, path)
                        if cancel is not None and cancel.aborted:
                            raise _abort()
                        # Build each hop independently, without response cookies.
                        response = await client.send(
                            httpx2.Request(
                                "GET",
                                url,
                                headers={
                                    "accept": "image/*" if image else "application/pdf, */*;q=0.1"
                                },
                            ),
                            auth=None,
                            follow_redirects=False,
                            stream=True,
                        )
                        try:
                            location = response.headers.get("location")
                            if response.status_code in {301, 302, 303, 307, 308} and location:
                                if hop == options.max_redirects:
                                    raise _error("unreachable", path, status=response.status_code)
                                url = urljoin(url, location)
                                continue
                            if not response.is_success:
                                raise _error("unreachable", path, status=response.status_code)
                            declared = response.headers.get("content-length", "")
                            if declared.isdecimal():
                                if int(declared) > options.max_document_bytes:
                                    raise _error("too-large", path)
                                if int(declared) * len(group) > remaining:
                                    raise _error(
                                        "too-large",
                                        path,
                                        limit=DocumentRequestLimit(
                                            unit="bytes", maximum=options.max_total_document_bytes
                                        ),
                                    )
                            data = bytearray()
                            async for chunk in response.aiter_bytes():
                                if cancel is not None and cancel.aborted:
                                    raise _abort()
                                if len(data) + len(chunk) > options.max_document_bytes:
                                    raise _error("too-large", path)
                                charged = len(chunk) * len(group)
                                if charged > remaining:
                                    raise _error(
                                        "too-large",
                                        path,
                                        limit=DocumentRequestLimit(
                                            unit="bytes", maximum=options.max_total_document_bytes
                                        ),
                                    )
                                remaining -= charged
                                data.extend(chunk)
                            mime = (
                                response.headers.get("content-type", "")
                                .split(";", 1)[0]
                                .strip()
                                .lower()
                            )
                            if image:
                                if not data or not mime.startswith("image/"):
                                    raise _error("unsupported-type", path)
                            else:
                                # PDFs are identified independently of HTTP headers.
                                if not data.startswith(b"%PDF-"):
                                    raise _error("unsupported-type", path)
                                mime = "application/pdf"
                            source = {
                                "type": "base64",
                                "mediaType": mime,
                                "data": base64.b64encode(data).decode("ascii"),
                            }
                            for part, _ in group:
                                part["source"] = source.copy()
                            return
                        finally:
                            await response.aclose()
            except DocumentDestinationRefused:
                raise _error("url-refused", path) from None
            except (TimeoutError, httpx2.HTTPError):
                raise _error("unreachable", path) from None

    async with httpx2.AsyncClient(
        transport=PublicDocumentTransport(transport),
        trust_env=False,
        timeout=options.timeout_ms / 1000,
    ) as client:
        tasks = [asyncio.create_task(fetch(group)) for group in groups.values()]
        cancellation = asyncio.create_task(cancel.wait()) if cancel is not None else None
        try:
            pending = asyncio.gather(*tasks)
            if cancellation is None:
                await pending
            else:
                completed, _ = await asyncio.wait(
                    [pending, cancellation], return_when=asyncio.FIRST_COMPLETED
                )
                if cancellation in completed:
                    pending.cancel()
                    try:
                        await pending
                    except asyncio.CancelledError:
                        pass
                    raise _abort()
                await pending
        finally:
            if cancellation is not None:
                cancellation.cancel()
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
    return result
