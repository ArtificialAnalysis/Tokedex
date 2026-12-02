"""Every shared credential-envelope vector has a Python consumer for each case list.

``test_aad_vector.py`` and ``test_cross_language_vector.py`` parametrize over the
case lists of ``conformance/vectors/credential-envelope``. This file fails when
that directory gains a vector file or a case list that no Python test reads, or
when a listed consumer test disappears, so the vectors cannot outgrow the Python
port without a red test.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import cast

import pytest

from tokedex.conformance import vectors_root

VECTOR_DIR = vectors_root() / "credential-envelope"
HERE = Path(__file__).parent

# vector file -> case list (dotted path) -> (test file, test parametrized over it)
CONSUMERS: dict[str, dict[str, tuple[str, str]]] = {
    "aad-canonicalization.json": {
        "aad.positive": ("test_aad_vector.py", "test_aad_positive_matches_the_pinned_hex"),
        "aad.negative": ("test_aad_vector.py", "test_aad_negative_is_rejected"),
        "aad.mustDifferPairs": ("test_aad_vector.py", "test_aad_must_differ_pairs"),
        "context.positive": (
            "test_aad_vector.py",
            "test_context_positive_matches_the_pinned_hex",
        ),
        "context.negative": ("test_aad_vector.py", "test_context_negative_is_rejected"),
        "context.mustEqualPairs": ("test_aad_vector.py", "test_context_must_equal_pairs"),
        "context.mustDifferPairs": ("test_aad_vector.py", "test_context_must_differ_pairs"),
    },
    "sealed-envelope.json": {
        "cases": (
            "test_cross_language_vector.py",
            "test_a_typescript_sealed_envelope_opens_in_python",
        ),
        "mustReject": (
            "test_cross_language_vector.py",
            "test_the_pinned_tampering_cases_are_rejected_with_the_named_error",
        ),
    },
}


def _case_lists(node: object, prefix: str = "") -> dict[str, int]:
    """Every list of objects in a vector, keyed by dotted path, with its length."""
    found: dict[str, int] = {}
    if isinstance(node, dict):
        for key, child in cast("dict[str, object]", node).items():
            found.update(_case_lists(child, f"{prefix}.{key}" if prefix else key))
    elif isinstance(node, list):
        items = cast("list[object]", node)
        if items and isinstance(items[0], dict):
            found[prefix] = len(items)
    return found


def test_every_shared_vector_file_has_python_consumers() -> None:
    assert {path.name for path in VECTOR_DIR.glob("*.json")} == set(CONSUMERS)


@pytest.mark.parametrize("name", sorted(CONSUMERS))
def test_every_case_list_in_the_vector_is_consumed(name: str) -> None:
    lists = _case_lists(json.loads((VECTOR_DIR / name).read_text(encoding="utf-8")))
    assert set(lists) == set(CONSUMERS[name]), f"{name}: case lists without a Python consumer"
    assert all(lists.values()), f"{name}: an empty case list"
    for test_file, test_name in CONSUMERS[name].values():
        source = (HERE / test_file).read_text(encoding="utf-8")
        assert name in source, f"{test_file} no longer loads {name}"
        assert f"def {test_name}(" in source, f"{test_file} lost {test_name}"
