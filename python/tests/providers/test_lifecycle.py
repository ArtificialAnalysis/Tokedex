"""HTTP-client ownership through the public provider cleanup seam."""

from __future__ import annotations

from collections.abc import Callable

import httpx2
import pytest

from tokedex.core import aclose_provider
from tokedex.core.provider import Provider
from tokedex.providers.anthropic import anthropic
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible

ProviderFactory = Callable[[httpx2.AsyncClient | None], Provider]


def _openai(client: httpx2.AsyncClient | None) -> Provider:
    return openai(api="chat_completions", api_key="key", http_client=client)


def _anthropic(client: httpx2.AsyncClient | None) -> Provider:
    return anthropic(api_key="key", http_client=client)


def _google(client: httpx2.AsyncClient | None) -> Provider:
    return google(api_key="key", http_client=client)


def _openai_compatible(client: httpx2.AsyncClient | None) -> Provider:
    return openai_compatible(base_url="http://localhost", http_client=client)


_FACTORIES: list[tuple[str, ProviderFactory]] = [
    ("tokedex.providers.openai.client.httpx2.AsyncClient", _openai),
    ("tokedex.providers.anthropic.client.httpx2.AsyncClient", _anthropic),
    ("tokedex.providers.google.client.httpx2.AsyncClient", _google),
    (
        "tokedex.providers.openai_compatible.client.httpx2.AsyncClient",
        _openai_compatible,
    ),
]


@pytest.mark.parametrize(("client_constructor", "factory"), _FACTORIES)
async def test_aclose_provider_closes_factory_owned_client(
    monkeypatch: pytest.MonkeyPatch,
    client_constructor: str,
    factory: ProviderFactory,
) -> None:
    owned = httpx2.AsyncClient()
    monkeypatch.setattr(client_constructor, lambda: owned)
    try:
        provider = factory(None)
        await aclose_provider(provider)
        assert owned.is_closed
    finally:
        if not owned.is_closed:
            await owned.aclose()


@pytest.mark.parametrize("factory", [case[1] for case in _FACTORIES])
async def test_aclose_provider_leaves_injected_client_caller_owned(
    factory: ProviderFactory,
) -> None:
    injected = httpx2.AsyncClient()
    try:
        provider = factory(injected)
        await aclose_provider(provider)
        assert not injected.is_closed
    finally:
        await injected.aclose()
