"""Google :class:`ContractFixtures` (port of ``contract.fixtures.ts``).

Builds the provider contract bundle from the committed ``conformance/vectors/google``
suites. ``make_provider(http_client)`` wires :func:`google` at the injected
:class:`httpx2.AsyncClient` (the mock-transport seam), so
:func:`tokedex.conformance.run_provider_contract` drives the real provider
through the harness against recorded native bytes.

Google differences the generic harness already accommodates: the model rides the
URL path (``model_in_wire_body=False``), the history array is ``contents``
(``wire_messages_key='contents'``), image bytes land in
``inlineData: {mimeType, data(base64)}`` (a Google-specific ``base64WireMarker``),
and the error envelope carries a gRPC ``status`` string.
"""

from __future__ import annotations

from pathlib import Path

import httpx2

from tokedex.conformance import ContractFixtures
from tokedex.core.provider import Provider
from tokedex.providers.google.client import google

__all__ = ["google_contract_fixtures", "make_provider"]


def make_provider(http_client: httpx2.AsyncClient) -> Provider:
    """Build the Google provider pointed at the injected (mock) transport."""
    return google(
        api_key="AIza-contract",
        http_client=http_client,
        input_modalities=["image", "file", "audio", "video"],
    )


def google_contract_fixtures(*, root: str | Path | None = None) -> ContractFixtures:
    """Build the full Google contract bundle from the exported vectors."""
    return ContractFixtures.from_vectors("google", make_provider, root=root)
