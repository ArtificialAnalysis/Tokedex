"""Shared conformance assertion helpers.

Two helpers the codec / provider / contract tests all route through, extracted
once instead of re-inlined per assertion (the lesson the Rust port hard-won):

* :func:`assert_json_subset` — the ``*Subset`` match convention from
  ``conformance/VECTORS.md``: every key/element in ``expected`` must equal the
  corresponding value in ``actual``; keys ``actual`` adds beyond ``expected`` are
  ignored. Arrays are positional and length-checked. Primitives compare by
  equality (with JSON's ``true != 1`` distinction preserved).

* :func:`assert_schema_equal` — JSON-Schema comparison with **order-insensitive
  ``required``**. ``required`` is semantically a *set* (provider strict modes
  ignore order), but the committed vectors keep it in declaration order while a
  generator (pydantic / schemars) may emit a different order. Every
  schema-comparing assertion canonicalises ``required`` as a set through the one
  :func:`canonicalize_schema` helper — never re-implemented per module. (Rust's
  explicit lesson: ``required`` is a set.)
"""

from __future__ import annotations

import json
from typing import Any, cast

# ── assert_json_subset ───────────────────────────────────────────────────────


def _kind(value: Any) -> str:
    # bool is a subclass of int — check it first.
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    return type(value).__name__


def _primitive_eq(actual: Any, expected: Any) -> bool:
    # Preserve the JSON distinction that a boolean is not a number: in Python
    # ``True == 1`` and ``False == 0``, which would let a bool spuriously
    # subset-match a number (and vice versa).
    if isinstance(actual, bool) or isinstance(expected, bool):
        return isinstance(actual, bool) and isinstance(expected, bool) and actual == expected
    return actual == expected


def _compact(value: Any) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=False)
    except (TypeError, ValueError):  # pragma: no cover - defensive
        return repr(value)


def _pretty(value: Any) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, indent=2, sort_keys=False)
    except (TypeError, ValueError):  # pragma: no cover - defensive
        return repr(value)


def _check_inner(actual: Any, expected: Any, path: str) -> str | None:
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            return f"at {path}: expected an object, got {_kind(actual)}"
        actual_map = cast("dict[str, Any]", actual)
        expected_map = cast("dict[str, Any]", expected)
        for key, exp_val in expected_map.items():
            if key not in actual_map:
                present = sorted(str(k) for k in actual_map)
                return f"at {path}.{key}: key missing in actual (present keys: {present})"
            err = _check_inner(actual_map[key], exp_val, f"{path}.{key}")
            if err is not None:
                return err
        return None
    if isinstance(expected, list):
        if not isinstance(actual, list):
            return f"at {path}: expected an array, got {_kind(actual)}"
        actual_arr = cast("list[Any]", actual)
        expected_arr = cast("list[Any]", expected)
        if len(actual_arr) != len(expected_arr):
            return (
                f"at {path}: array length differs "
                f"(actual {len(actual_arr)}, expected {len(expected_arr)})"
            )
        for i, (act_val, exp_val) in enumerate(zip(actual_arr, expected_arr, strict=True)):
            err = _check_inner(act_val, exp_val, f"{path}[{i}]")
            if err is not None:
                return err
        return None
    if _primitive_eq(actual, expected):
        return None
    return f"at {path}: {_compact(actual)} != {_compact(expected)}"


def check_json_subset(actual: Any, expected: Any) -> str | None:
    """Non-raising form: ``None`` on match, else a path-annotated message."""
    return _check_inner(actual, expected, "$")


def is_json_subset(actual: Any, expected: Any) -> bool:
    """Boolean predicate over :func:`check_json_subset`."""
    return check_json_subset(actual, expected) is None


def assert_json_subset(actual: Any, expected: Any) -> None:
    """Assert ``actual`` contains ``expected`` as a subset (see module docs).

    Raises ``AssertionError`` with a JSON-path-annotated message on the first
    mismatch.
    """
    err = check_json_subset(actual, expected)
    if err is not None:
        raise AssertionError(
            f"JSON subset mismatch: {err}\n"
            f"  actual:   {_pretty(actual)}\n"
            f"  expected: {_pretty(expected)}"
        )


# ── schema canonicalisation (required-order-insensitive) ─────────────────────


def canonicalize_schema(schema: Any) -> Any:
    """Return a deep copy with every ``required`` array sorted.

    ``required`` is the *only* array reordered — all other arrays (``enum``,
    ``anyOf``, ``oneOf``, tuple ``items``, …) stay positional, since their order
    is meaningful and already matches across generators.
    """
    if isinstance(schema, dict):
        schema_map = cast("dict[str, Any]", schema)
        out: dict[str, Any] = {}
        for key, value in schema_map.items():
            if key == "required" and isinstance(value, list):
                required_list = cast("list[Any]", value)
                out[key] = sorted(required_list, key=lambda x: x if isinstance(x, str) else "")
            else:
                out[key] = canonicalize_schema(value)
        return out
    if isinstance(schema, list):
        schema_list = cast("list[Any]", schema)
        return [canonicalize_schema(item) for item in schema_list]
    return schema


def assert_schema_equal(actual: Any, expected: Any) -> None:
    """Assert two JSON Schemas are equal **modulo ``required``-array order**.

    Use for end-to-end schema goldens (the generator output + strict-patch vs
    the committed declaration-order vectors).
    """
    actual_canon = canonicalize_schema(actual)
    expected_canon = canonicalize_schema(expected)
    if actual_canon != expected_canon:
        raise AssertionError(
            "schema mismatch (modulo required-order):\n"
            f"  actual:   {_pretty(actual_canon)}\n"
            f"  expected: {_pretty(expected_canon)}"
        )


def assert_schema_subset(actual: Any, expected: Any) -> None:
    """Subset-match a wire body that embeds JSON Schemas, ignoring ``required``
    order on both sides.

    Use instead of :func:`assert_json_subset` whenever the body carries a
    tool/response schema (``tools[].function.parameters``,
    ``responseFormat.jsonSchema``) — otherwise the positional array match trips
    on the sorted-vs-declaration ``required`` order.
    """
    assert_json_subset(canonicalize_schema(actual), canonicalize_schema(expected))
