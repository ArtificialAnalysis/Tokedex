"""``openai_compatible`` :class:`ContractFixtures` (port of ``contract.fixtures.ts``).

Builds the provider contract bundle from the committed ``conformance/vectors/local-llm``
suites — OpenAI-compatible wire shapes shared by LM Studio / Ollama / any
Chat-Completions host. ``make_provider(http_client)`` wires :func:`openai_compatible`
at the injected (mock) transport with the declarative capability set the local-LLM
vectors exercise (``toolCalling`` / ``parallelToolCalls`` / ``structuredOutput`` /
``vision`` — plus the always-on ``streaming``), so
:func:`tokedex.conformance.run_provider_contract` drives the real generic client
through the harness against recorded native bytes.

The vector ``provider`` id is ``local-llm`` (the suite directory) while the
expected response ``provider`` is ``local-test`` (what ``make_provider`` names the
client) — matching the TS fixtures these vectors were exported from.
"""

from __future__ import annotations

from pathlib import Path

import httpx2

from tokedex.conformance import ContractFixtures
from tokedex.core.provider import Provider
from tokedex.providers.openai_compatible.client import (
    LocalLlmDeclarativeCapability,
    openai_compatible,
)

__all__ = ["CONTRACT_CAPABILITIES", "make_provider", "openai_compatible_contract_fixtures"]

#: The declarative capabilities the local-LLM vectors require fixtures for. Must
#: line up with the suites declared in ``conformance/vectors/local-llm/index.json``
#: (``streaming`` is always-on and not listed here).
CONTRACT_CAPABILITIES: tuple[LocalLlmDeclarativeCapability, ...] = (
    "toolCalling",
    "parallelToolCalls",
    "structuredOutput",
    "vision",
)


def make_provider(http_client: httpx2.AsyncClient) -> Provider:
    """Build the generic OpenAI-compatible provider pointed at the injected
    (mock) transport, named to match the local-LLM vectors' expected response."""
    return openai_compatible(
        name="local-test",
        base_url="http://127.0.0.1:65535",
        capabilities=CONTRACT_CAPABILITIES,
        http_client=http_client,
    )


def openai_compatible_contract_fixtures(
    *,
    root: str | Path | None = None,
) -> ContractFixtures:
    """Build the full contract bundle from the exported local-LLM vectors."""
    return ContractFixtures.from_vectors("local-llm", make_provider, root=root)
