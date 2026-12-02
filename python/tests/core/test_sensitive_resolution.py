"""Secret traversal preserves reference custody, resolution order and source values."""

from typing import Any

import pytest

from tokedex.core._internal.sensitive import resolve_sensitive_values
from tokedex.core.ir import SensitiveReference, create_invocation_secret_registry


@pytest.mark.parametrize("tracking", [False, True])
def test_nested_references_resolve_per_occurrence_without_mutating_input(tracking: bool) -> None:
    registry = create_invocation_secret_registry()
    first = registry.store("fixture-first-secret")
    second = registry.store("fixture-second-secret")
    calls: list[SensitiveReference] = []
    opened = ["fixture-existing-secret"] if tracking else None
    opaque = (first,)
    unissued = dict(first)
    nested: dict[str, Any] = {"value": second, "again": first}
    items: list[Any] = [first, nested, None, 7, False, "text", opaque, unissued]
    source = {"items": items, "last": second}

    def resolve(reference: SensitiveReference) -> str:
        calls.append(reference)
        return f"{registry.resolve(reference)}-{len(calls)}"

    result = resolve_sensitive_values(source, resolve, opened)

    assert calls == [first, second, first, second]
    assert result == {
        "items": [
            "fixture-first-secret-1",
            {"value": "fixture-second-secret-2", "again": "fixture-first-secret-3"},
            None,
            7,
            False,
            "text",
            opaque,
            unissued,
        ],
        "last": "fixture-second-secret-4",
    }
    assert result is not source and result["items"] is not items
    assert result["items"][1] is not nested
    assert result["items"][6] is opaque
    assert source["items"] is items and items[0] is first
    assert items[1] is nested and nested["value"] is second and nested["again"] is first
    assert source["last"] is second
    if tracking:
        assert opened == [
            "fixture-existing-secret",
            "fixture-first-secret-1",
            "fixture-second-secret-2",
            "fixture-first-secret-3",
            "fixture-second-secret-4",
        ]


@pytest.mark.parametrize("failure", [ValueError("fixture failure"), BaseException("fixture abort")])
def test_resolution_failure_preserves_exception_and_tracks_only_successes(
    failure: BaseException,
) -> None:
    registry = create_invocation_secret_registry()
    first = registry.store("fixture-first-secret")
    failed = registry.store("fixture-failed-secret")
    after = registry.store("fixture-after-secret")
    calls: list[SensitiveReference] = []
    opened: list[str] = []
    source = [first, {"failed": failed}, after]

    def resolve(reference: SensitiveReference) -> str:
        calls.append(reference)
        if reference is failed:
            raise failure
        return registry.resolve(reference)

    with pytest.raises(type(failure)) as caught:
        resolve_sensitive_values(source, resolve, opened)

    assert caught.value is failure
    assert calls == [first, failed]
    assert opened == ["fixture-first-secret"]
    assert source == [first, {"failed": failed}, after]


def test_no_reference_needs_no_resolver_access() -> None:
    def resolve(reference: SensitiveReference) -> str:
        pytest.fail("plain values must not access the resolver")

    source = {"nested": [None, 3, {"authorization": "ordinary-string"}]}
    opened: list[str] = []
    assert resolve_sensitive_values(source, resolve, opened) == source
    assert opened == []
