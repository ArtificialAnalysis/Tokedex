"""OpenAI provider contract suite.

Drives the real :func:`openai` provider through the reusable
:func:`run_provider_contract` harness against an :class:`httpx2.MockTransport`
serving the committed ``conformance/vectors/openai`` suites — the cross-language
conformance proof for the Python client.
"""

from __future__ import annotations

from tokedex.conformance import run_provider_contract
from tokedex.providers.openai.contract_fixtures import openai_contract_fixtures


async def test_openai_provider_contract() -> None:
    # Runs base + every capability suite OpenAI declares (vision, streaming,
    # tool-streaming, structured, multiple-system, parallel-tools, reasoning).
    await run_provider_contract(openai_contract_fixtures())
