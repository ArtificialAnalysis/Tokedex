"""OpenAI :class:`ContractFixtures` (port of ``contract.fixtures.ts``).

Builds the provider contract bundle from the committed ``conformance/vectors/openai``
suites. ``make_provider(http_client)`` wires :func:`openai` at the injected
:class:`httpx2.AsyncClient` (the mock-transport seam), so
:func:`tokedex.conformance.run_provider_contract` drives the real provider
through the harness against recorded native bytes.
"""

from __future__ import annotations

from pathlib import Path

import httpx2

from tokedex.conformance import ContractFixtures
from tokedex.core.provider import Provider
from tokedex.providers.openai.client import openai

__all__ = ["make_provider", "openai_contract_fixtures"]


def make_provider(http_client: httpx2.AsyncClient) -> Provider:
    """Build the OpenAI provider pointed at the injected (mock) transport."""
    return openai(
        api_key="sk-contract",
        api="chat_completions",
        http_client=http_client,
        input_modalities=["image", "file"],
    )


def openai_contract_fixtures(*, root: str | Path | None = None) -> ContractFixtures:
    """Build the full OpenAI contract bundle from the exported vectors."""
    return ContractFixtures.from_vectors("openai", make_provider, root=root)
