"""The endpoint catalog: every (model, provider) the router can choose from.

Endpoints load from ``fixtures/endpoints.json``, a bundled snapshot, so the offline
CLI and the tests need no database. The serving path builds its own catalog from the
rung config instead - see ``server._catalog_endpoint``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Protocol, cast

from tokedex.adaptive.domain import Endpoint, TaskClass, Tier


class RouterSettings(Protocol):
    """Minimal fixture-setting seam retained for the offline catalog helper."""

    fixture_path: Path


class EndpointCatalog:
    def __init__(self, endpoints: list[Endpoint]) -> None:
        self._by_id = {e.id: e for e in endpoints}

    def __len__(self) -> int:
        return len(self._by_id)

    def all(self) -> list[Endpoint]:
        return list(self._by_id.values())

    def get(self, endpoint_id: str) -> Endpoint:
        return self._by_id[endpoint_id]

    def find(self, endpoint_id: str) -> Endpoint | None:
        return self._by_id.get(endpoint_id)

    def candidates_for_class(
        self, task_class: TaskClass, min_tier: Tier | None = None
    ) -> list[Endpoint]:
        out = [e for e in self._by_id.values() if e.quality_for(task_class) > 0]
        if min_tier is not None:
            out = [e for e in out if e.tier >= min_tier]
        return out


def load_catalog(settings: RouterSettings | None = None) -> EndpointCatalog:
    if settings is None:
        raise ValueError("portable adaptive-router callers must pass an explicit fixture setting")
    return load_from_fixture(settings.fixture_path)


def load_from_fixture(path: Path) -> EndpointCatalog:
    raw = cast(dict[str, list[dict[str, Any]]], json.loads(Path(path).read_text()))
    endpoints = [_endpoint_from_record(r) for r in raw["endpoints"]]
    return EndpointCatalog(endpoints)


def _endpoint_from_record(r: dict[str, Any]) -> Endpoint:
    raw_quality = cast(dict[str, float], r.get("quality_by_class", {}))
    quality_by_class = {TaskClass(k): v for k, v in raw_quality.items()}
    return Endpoint(
        id=r["id"],
        model_slug=r["model_slug"],
        model_name=r["model_name"],
        provider_slug=r["provider_slug"],
        tier=Tier[r["tier"].upper()],
        price_input=r["price_input"],
        price_output=r["price_output"],
        cache=r.get("cache", {}),
        output_tps=r.get("output_tps", 0.0),
        ttft_seconds=r.get("ttft_seconds", 0.0),
        overall_quality=r.get("overall_quality", 0.0),
        quality_by_class=quality_by_class,
        healthy=r.get("healthy", True),
    )
