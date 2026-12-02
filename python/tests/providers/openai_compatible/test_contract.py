"""``openai_compatible`` provider contract suite.

Drives the real :func:`openai_compatible` client through the reusable
:func:`run_provider_contract` harness against an :class:`httpx2.MockTransport`
serving the committed ``conformance/vectors/local-llm`` suites — the
cross-language conformance proof for the generic OpenAI-wire client.
"""

from __future__ import annotations

from tokedex.conformance import run_provider_contract
from tokedex.providers.openai_compatible.contract_fixtures import (
    openai_compatible_contract_fixtures,
)


async def test_openai_compatible_provider_contract() -> None:
    # Runs base + every capability suite the local-LLM vectors exercise:
    # vision, streaming, tool-streaming, structured, parallel-tools.
    await run_provider_contract(openai_compatible_contract_fixtures())
