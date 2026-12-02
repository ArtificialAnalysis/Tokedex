"""A caller's provider order ranks members inside each Group the call reaches."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import install_invented_providers

from tokedex.catalogue import load_runtime
from tokedex.core.errors import ProviderError
from tokedex.engine import CompiledEngine
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]


async def test_a_caller_order_ranks_each_fallback_group_on_its_own_and_never_reorders_groups(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority = install_invented_providers(
        monkeypatch,
        {
            "fixture/root": [("alpha-1", "alpha"), ("beta-1", "beta")],
            "fixture/fallback": [("gamma-2", "gamma"), ("beta-2", "beta")],
        },
        max_total_native_attempts=1,
    )
    single = next(
        strategy
        for strategy in load_runtime()["registries"]["routingStrategy"]["strategies"]
        if strategy["routingStrategyId"] == "routing.single.v1"
    )
    root, fallback = authority["deploymentGroups"]
    for group in (root, fallback):
        group["routingStrategy"] = single
    root["routing"].update(
        maxRequestNativeAttempts=2,
        fallbackRules=[
            {"failureClassId": "provider-unavailable", "fallbackGroupIds": [fallback["groupId"]]}
        ],
    )
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        return httpx2.Response(503, json={"error": {"message": "fixture failure"}})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials={"OPENAI_API_KEY": "fixture-key"}, http_client=client)
        with pytest.raises(ProviderError):
            await engine.create(
                {"model": "fixture/root", "input": "hi"}, CallOptions(provider_order=("beta",))
            )
        with pytest.raises(ProviderError):
            # A provider only the fallback Group has does not pull that Group ahead.
            await engine.create(
                {"model": "fixture/root", "input": "hi"}, CallOptions(provider_order=("gamma",))
            )
        await engine.close()
    assert sent == ["beta-1", "beta-2", "alpha-1", "gamma-2"]
