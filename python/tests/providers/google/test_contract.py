"""Google provider contract suite.

Drives the real :func:`google` provider through the reusable
:func:`run_provider_contract` harness against an :class:`httpx2.MockTransport`
serving the committed ``conformance/vectors/google`` suites — the cross-language
conformance proof for the Python client.
"""

from __future__ import annotations

from tokedex.conformance import run_provider_contract
from tokedex.providers.google.contract_fixtures import google_contract_fixtures


async def test_google_provider_contract() -> None:
    # Runs base + every capability suite Google declares (vision, streaming,
    # tool-streaming, structured, reasoning).
    await run_provider_contract(google_contract_fixtures())
