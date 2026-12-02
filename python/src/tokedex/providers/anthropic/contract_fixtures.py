"""Anthropic :class:`ContractFixtures` (port of ``contract.fixtures.ts``).

Builds the provider contract bundle from the committed ``conformance/vectors/anthropic``
suites. ``make_provider(http_client)`` wires :func:`anthropic` at the injected
:class:`httpx2.AsyncClient` (the mock-transport seam), so
:func:`tokedex.conformance.run_provider_contract` drives the real provider
through the harness against recorded native bytes — the same generic runners that
prove the OpenAI client, now exercising the Anthropic Messages translation +
parse + structured-output unwrap + cache-breakpoint paths.
"""

from __future__ import annotations

from pathlib import Path

import httpx2

from tokedex.conformance import ContractFixtures
from tokedex.core.provider import Provider
from tokedex.providers.anthropic.client import anthropic

__all__ = ["make_provider", "anthropic_contract_fixtures"]


def make_provider(http_client: httpx2.AsyncClient) -> Provider:
    """Build the Anthropic provider pointed at the injected (mock) transport."""
    return anthropic(
        api_key="sk-ant-contract",
        http_client=http_client,
        max_output_tokens=4096,
        input_modalities=["image", "file"],
        messages_wire={
            "adaptiveThinking": "refused",
            "outputEffort": "refused",
            "thinkingBlock": "accepted",
            "midConversationSystem": "accepted",
            "disabledThinking": "accepted",
        },
    )


def anthropic_contract_fixtures(*, root: str | Path | None = None) -> ContractFixtures:
    """Build the full Anthropic contract bundle from the exported vectors."""
    return ContractFixtures.from_vectors("anthropic", make_provider, root=root)
