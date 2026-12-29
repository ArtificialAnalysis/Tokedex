"""Every field of every client API through the Python SDK.

Each request in ``conformance/parity/request-fields.v1.json`` sends the provider
what the gateway sent, reports the same changes, or is refused where the gateway
refused it.
"""

from __future__ import annotations

import json
from functools import partial
from typing import Any, cast

import httpx2
import pytest

from tokedex.core.ir import FidelityDecision
from tokedex.sdk import AsyncRouter, AsyncRouterOptions, RouterContinuationOptions

from . import test_parity as parity

FILE = cast(dict[str, Any], parity.read_json(parity.CORPUS / "request-fields.v1.json"))


@pytest.mark.parametrize("name", FILE["cells"])
async def test_every_field_reaches_the_provider_as_the_gateway_sends_it(name: str) -> None:
    cell = FILE["cells"][name]
    upstream: list[dict[str, Any]] = []

    async def answer(request: httpx2.Request) -> httpx2.Response:
        replay = parity.upstream_transport([{"json": cell["answer"]}], upstream)
        return await replay.handle_async_request(request)

    different: list[str] = []
    async with (
        httpx2.AsyncClient(
            transport=httpx2.MockTransport(answer), follow_redirects=False, timeout=None
        ) as client,
        AsyncRouter(
            AsyncRouterOptions(
                credentials=FILE["credentials"],
                now=lambda: 1_767_312_000,
                continuation=RouterContinuationOptions(owner_key=FILE["ownerKey"]),
                authority=parity.authority(FILE["authority"]),
                http_client=client,
            )
        ) as router,
    ):
        for row in cell["rows"]:
            outcome = {key: row[key] for key in row if key not in ("fields", "fidelity", "differs")}
            for policy in [row["fidelity"]] if "fidelity" in row else ["strict", "best_effort"]:
                upstream.clear()
                # The gateway sends one report; the SDK gives the route's changes and the
                # reply's to a callback each.
                reports: dict[str, FidelityDecision] = {}

                body = {"model": cell["model"], **cell["base"], **row["fields"]}
                call = {
                    "fidelity": policy,
                    "callbacks": {
                        name: partial(reports.__setitem__, name)
                        for name in ("on_fidelity_decision", "on_response_projection_report")
                    },
                }
                observed: dict[str, Any]
                try:
                    await parity.METHODS[cell["operation"]](router, body, call)
                    observed = {"sent": upstream[0]["body"]}
                    told = {
                        f"{entry.path} {entry.code}"
                        for report in reports.values()
                        for entry in (*report.degradations, *(report.issues or ()))
                    }
                    if told:
                        observed["told"] = sorted(told)
                except Exception as error:  # noqa: BLE001 - every refusal is compared
                    observed = {"failed": repr(error)} if upstream else {"refused": True}
                # A recorded gap must still differ: one that is fixed loses its row.
                if (observed != outcome) != ("python" in row.get("differs", [])):
                    different.append(
                        f"{policy} {json.dumps(row['fields'])}"
                        f"\n  sdk:     {json.dumps(observed)}\n  gateway: {json.dumps(outcome)}"
                    )
    assert different == [], "\n".join(different)
