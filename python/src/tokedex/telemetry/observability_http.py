"""Dependency-light OTLP/HTTP JSON trace drain."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping

import httpx2

from tokedex.telemetry.observability import (
    OtelAttributeValue,
    OtelExportPayload,
)

__all__ = [
    "MAX_OTLP_ERROR_DETAIL_CHARS",
    "OtelHttpDrain",
    "OtelHttpExportError",
    "create_otel_http_drain",
]

MAX_OTLP_ERROR_DETAIL_CHARS = 512


class OtelHttpExportError(RuntimeError):
    """Raised by a raw HTTP drain when its collector rejects an export."""


class OtelHttpDrain:
    """POST one OTLP JSON payload per completed call."""

    def __init__(
        self,
        *,
        url: str,
        name: str = "otlp-http",
        headers: Mapping[str, str] | None = None,
        resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
        payload_transform: Callable[[OtelExportPayload], OtelExportPayload] | None = None,
        http_client: httpx2.AsyncClient | None = None,
    ) -> None:
        self.name = name
        self.url = url
        self.headers = dict(headers or {})
        self.resource_attributes = dict(resource_attributes or {})
        self._payload_transform = payload_transform
        self._owns_http_client = http_client is None
        self._http_client = http_client if http_client is not None else httpx2.AsyncClient()
        self._close_lock = asyncio.Lock()
        self._closed = False

    @property
    def closed(self) -> bool:
        return self._closed

    async def export(self, payload: OtelExportPayload) -> None:
        if self._closed:
            raise RuntimeError(f'OTLP drain "{self.name}" is closed')
        outbound_payload = (
            payload if self._payload_transform is None else self._payload_transform(payload)
        )
        response = await self._http_client.post(
            self.url,
            json=outbound_payload,
            headers={"content-type": "application/json", **self.headers},
            follow_redirects=False,
        )
        try:
            if 200 <= response.status_code < 300:
                return
            detail = _bounded_response_detail(response)
            suffix = f": {detail}" if detail else ""
            raise OtelHttpExportError(
                f"OTLP HTTP export failed with status {response.status_code}{suffix}"
            )
        finally:
            await response.aclose()

    async def flush(self) -> None:
        """HTTP exports settle inline, so no buffered work remains."""

    async def aclose(self) -> None:
        async with self._close_lock:
            if self._closed:
                return
            self._closed = True
            if self._owns_http_client:
                await self._http_client.aclose()


def create_otel_http_drain(
    *,
    url: str,
    name: str = "otlp-http",
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    payload_transform: Callable[[OtelExportPayload], OtelExportPayload] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    return OtelHttpDrain(
        url=url,
        name=name,
        headers=headers,
        resource_attributes=resource_attributes,
        payload_transform=payload_transform,
        http_client=http_client,
    )


def _bounded_response_detail(response: httpx2.Response) -> str:
    try:
        detail = response.text.strip()
    except Exception:
        detail = response.content.decode("utf-8", errors="replace").strip()
    if len(detail) <= MAX_OTLP_ERROR_DETAIL_CHARS:
        return detail
    return f"{detail[:MAX_OTLP_ERROR_DETAIL_CHARS]}…"
