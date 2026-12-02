"""Every reviewed Python equivalent remains importable from its explicit namespace."""

from __future__ import annotations

import importlib
import json
from pathlib import Path

import pytest

CONTRACT = Path(__file__).parents[4] / "conformance/sdk-runtime/export-contract.v1.json"
SYMBOLS: list[str] = sorted(
    {entry["python"]["symbol"] for entry in json.loads(CONTRACT.read_text())["exports"]}
)


@pytest.mark.parametrize("symbol", SYMBOLS)
def test_reviewed_python_equivalent_is_importable(symbol: str) -> None:
    module, _, name = symbol.rpartition(".")
    assert hasattr(importlib.import_module(module), name), symbol
