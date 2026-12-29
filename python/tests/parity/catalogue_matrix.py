"""Replay one shard of the gateway's catalogue reference through the public AsyncRouter."""

from __future__ import annotations

import json
import os
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx2
import pytest

from tokedex import AsyncRouter, AsyncRouterOptions, Served
from tokedex.core.ir import FidelityDecision
from tokedex.engine.runtime import CompiledEngine

from . import test_parity as parity

Row = dict[str, Any]
ROOT = Path(os.environ["TOKEDEX_PARITY_MATRIX"])
PARTS = sorted(ROOT.glob("[0-9]*.jsonl"))
FILES = [path for path in PARTS if path.stem.isdecimal()]
if not FILES:
    raise RuntimeError("missing gateway catalogue reference")


class Batch:
    def __init__(self, settings: Row) -> None:
        self.issuers = settings["issuers"]
        self.ready: set[str] = set()
        self.checked = 0
        self.now = 1767312000.0
        self.requests: list[Row] = []
        self.replay = parity.upstream_transport([], self.requests)

    async def send(self, request: httpx2.Request) -> httpx2.Response:
        if str(request.url) in self.issuers:
            return httpx2.Response(
                200,
                json={"access_token": "fixture-token", "expires_in": 3600, "token_type": "Bearer"},
            )
        return await self.replay.handle_async_request(request)

    async def execute(self, router: AsyncRouter, row: Row) -> Row:
        self.ready = set(row["ready"])
        self.checked = 0
        self.now += 3600
        self.requests = []
        self.replay = parity.upstream_transport(row["upstream"], self.requests)
        turns: list[Row] = []
        previous: dict[str, str] = {}
        handle = None
        for step in row["steps"]:
            decisions: list[Row] = []
            served: list[str | None] = []
            projections: list[Row] = []

            def admitted(decision: FidelityDecision) -> None:
                decisions.append(parity.plain(decision))

            def projected(report: FidelityDecision) -> None:
                projections.append(parity.plain(report))

            def serving(receipt: Served) -> None:
                served.append(receipt.deployment)

            callbacks = {
                "on_fidelity_decision": admitted,
                "on_response_projection_report": projected,
                "on_served": serving,
            }
            turn: Row = {"decisions": decisions, "served": served, "projections": projections}
            try:
                result, reported = await parity.observe_step(
                    router, {**step, "callbacks": callbacks}, previous
                )
                if reported is None:
                    turn.update(ok=True, result=result)
                    if row.get("handle") and not turns:
                        handle = previous.get("nativeCallId")
                else:
                    turn.update(ok=False, error=reported)
            except Exception as error:
                turn.update(ok=False, error=parity.error_record(error))
            turns.append({**turn, "count": len(self.requests)})
            if not turn["ok"]:
                break
        return {
            "id": row["id"],
            "requests": self.requests,
            "turns": turns,
            "handle": handle,
            "checked": self.checked,
        }


@pytest.fixture(scope="session")
async def embedded() -> AsyncIterator[tuple[Batch, AsyncRouter]]:
    # Keep one catalogue and one loop per worker. Each case sets a fresh
    # transport, advances the clock past backoff and scopes the ready set.
    settings = json.loads((ROOT / "settings.json").read_text())
    batch = Batch(settings)
    ready = CompiledEngine.deployment_ready

    def scoped(engine: CompiledEngine, deployment: Row) -> bool:
        batch.checked += 1
        return deployment["deploymentId"] in batch.ready and ready(engine, deployment)

    transport = httpx2.MockTransport(batch.send)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(CompiledEngine, "deployment_ready", scoped)
        async with (
            httpx2.AsyncClient(transport=transport, follow_redirects=False, timeout=None) as client,
            AsyncRouter(
                AsyncRouterOptions(
                    credentials=settings["credentials"],
                    http_client=client,
                    fetch_document=transport,
                    now=lambda: batch.now,
                )
            ) as router,
        ):
            yield batch, router


@pytest.mark.asyncio(loop_scope="session")
@pytest.mark.parametrize("path", FILES, ids=lambda path: path.stem)
async def test_embedded_catalogue_batch(path: Path, embedded: tuple[Batch, AsyncRouter]) -> None:
    batch, router = embedded
    with path.with_suffix(".python.jsonl").open("x") as output:
        seen: set[str] = set()
        for line in path.read_text().splitlines():
            row = json.loads(line)
            assert row["id"] not in seen
            seen.add(row["id"])
            result = await batch.execute(router, row)
            output.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n")
        assert seen
