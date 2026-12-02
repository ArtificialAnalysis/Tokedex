"""The shared tenant slot grammar cases, through the endpoint resolver."""

from __future__ import annotations

import json
from typing import Any

import pytest

from tokedex.conformance.vectors import vectors_root
from tokedex.engine.endpoint import resolve_endpoint
from tokedex.engine.errors import GatewayError


def _cases() -> list[dict[str, Any]]:
    path = vectors_root() / "tenant-slots" / "grammar.json"
    cases: list[dict[str, Any]] = json.loads(path.read_text())["cases"]
    return cases


@pytest.mark.parametrize("case", _cases(), ids=lambda case: case["name"])
def test_tenant_slot_case(case: dict[str, Any]) -> None:
    deployment = {
        "providerApiOrigin": case["origin"],
        "slots": case["slots"],
        "slotResolverRefs": case["slotResolverRefs"],
    }
    reads: list[str] = []

    def read(reference: str) -> str | None:
        reads.append(reference)
        return case["environment"].get(reference)

    expected = case["expected"]
    if "refused" in expected:
        with pytest.raises(GatewayError):
            resolve_endpoint(deployment, read, set())
        return
    origin, headers, _ = resolve_endpoint(deployment, read, set())
    assert origin == expected["origin"]
    assert headers == expected.get("headers", {})
    # A slot repeated across the host and the path is read once.
    assert sorted(reads) == sorted(ref["reference"] for ref in case["slotResolverRefs"].values())


def test_the_shared_cases_cover_leading_labels_and_their_refusals() -> None:
    names = {case["name"] for case in _cases()}
    assert "leading first label, repeated in the path" in names
    assert "leading label rendered at 64 octets" in names
    assert "whole first label" in names
