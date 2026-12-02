"""Anthropic provider contract suite.

Drives the real :func:`anthropic` provider through the reusable
:func:`run_provider_contract` harness against an :class:`httpx2.MockTransport`
serving the committed ``conformance/vectors/anthropic`` suites — the
cross-language conformance proof for the Python client.

Anthropic declares ``streaming``, ``toolCalling``, ``parallelToolCalls``,
``structuredOutput``, ``vision``, ``reasoning``, ``cacheControlHints`` and
``multipleSystemMessages``, so the harness runs base + vision + streaming +
tool-streaming + structured-output + multiple-system + parallel-tools +
reasoning + cache-control. ``structuredOutput`` is reached via the forced
synthetic-tool hack (no native JSON-schema mode); ``cacheControlHints`` exercises
the method-bearing ``apply_cache_breakpoints`` path.
"""

from __future__ import annotations

from tokedex.conformance import run_provider_contract
from tokedex.providers.anthropic.contract_fixtures import anthropic_contract_fixtures


async def test_anthropic_provider_contract() -> None:
    await run_provider_contract(anthropic_contract_fixtures())
