"""Tests for the shared assertion helpers (subset match + schema compare)."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.conformance import (
    assert_json_subset,
    assert_schema_equal,
    assert_schema_subset,
    canonicalize_schema,
    check_json_subset,
    is_json_subset,
)

# ── assert_json_subset ───────────────────────────────────────────────────────


def test_extra_keys_in_actual_are_ignored() -> None:
    actual: dict[str, Any] = {"model": "gpt", "messages": [], "stream": False}
    expected: dict[str, Any] = {"model": "gpt", "messages": []}
    assert_json_subset(actual, expected)
    assert is_json_subset(actual, expected)


def test_nested_objects_subset_recursively() -> None:
    assert_json_subset({"a": {"b": 1, "c": 2}}, {"a": {"b": 1}})


def test_missing_key_fails_with_path() -> None:
    err = check_json_subset({"a": 1}, {"a": 1, "b": 2})
    assert err is not None
    assert "$.b" in err
    with pytest.raises(AssertionError, match=r"\$\.b"):
        assert_json_subset({"a": 1}, {"a": 1, "b": 2})


def test_value_mismatch_fails_with_path() -> None:
    err = check_json_subset({"usage": {"inputTokens": 4}}, {"usage": {"inputTokens": 5}})
    assert err is not None
    assert "$.usage.inputTokens" in err


def test_arrays_match_positionally_and_by_length() -> None:
    actual = [{"id": "a", "x": 1}, {"id": "b"}]
    expected = [{"id": "a"}, {"id": "b"}]
    assert_json_subset(actual, expected)

    err = check_json_subset([{"id": "a"}], expected)
    assert err is not None
    assert "array length differs" in err


def test_type_mismatch_reports_kinds() -> None:
    err = check_json_subset("x", {"k": 1})
    assert err is not None
    assert "expected an object, got string" in err

    err2 = check_json_subset({"k": 1}, [1])
    assert err2 is not None
    assert "expected an array, got object" in err2


def test_bool_is_not_a_number() -> None:
    # JSON semantics: true != 1, even though Python's True == 1.
    assert not is_json_subset({"x": True}, {"x": 1})
    assert not is_json_subset({"x": 1}, {"x": True})
    # ...but matching bools pass.
    assert is_json_subset({"x": True}, {"x": True})


def test_primitive_and_null_equality() -> None:
    assert is_json_subset({"a": None}, {"a": None})
    assert is_json_subset("hello", "hello")
    assert not is_json_subset("hello", "world")
    assert is_json_subset(5, 5)


# ── canonicalize_schema + assert_schema_equal ────────────────────────────────


def test_canonicalize_sorts_required_recursively() -> None:
    schema = {
        "type": "object",
        "properties": {"zebra": {"type": "string"}, "apple": {"type": "string"}},
        "required": ["zebra", "apple"],
        "additionalProperties": False,
    }
    canon = canonicalize_schema(schema)
    assert canon["required"] == ["apple", "zebra"]
    # Input is not mutated.
    assert schema["required"] == ["zebra", "apple"]


def test_canonicalize_leaves_enum_order_untouched() -> None:
    schema: dict[str, Any] = {"type": "string", "enum": ["c", "a", "b"]}
    assert canonicalize_schema(schema)["enum"] == ["c", "a", "b"]


def test_canonicalize_sorts_required_inside_nested_and_arrays() -> None:
    schema = {
        "type": "object",
        "properties": {
            "user": {
                "type": "object",
                "required": ["name", "address"],
            }
        },
        "items": [{"required": ["b", "a"]}],
        "required": ["user"],
    }
    canon = canonicalize_schema(schema)
    assert canon["properties"]["user"]["required"] == ["address", "name"]
    assert canon["items"][0]["required"] == ["a", "b"]


def test_assert_schema_equal_ignores_required_order_only() -> None:
    a = {
        "type": "object",
        "properties": {"name": {"type": "string"}, "address": {"type": "string"}},
        "required": ["address", "name"],
        "additionalProperties": False,
    }
    b = {
        "type": "object",
        "properties": {"name": {"type": "string"}, "address": {"type": "string"}},
        "required": ["name", "address"],
        "additionalProperties": False,
    }
    assert_schema_equal(a, b)


def test_assert_schema_equal_still_catches_real_differences() -> None:
    a = {"type": "object", "required": ["x"], "properties": {"x": {"type": "string"}}}
    b = {
        "type": "object",
        "required": ["x", "y"],
        "properties": {"x": {"type": "string"}, "y": {"type": "string"}},
    }
    with pytest.raises(AssertionError, match="schema mismatch"):
        assert_schema_equal(a, b)


def test_assert_schema_subset_ignores_required_order_in_embedded_schema() -> None:
    actual = {
        "model": "gpt-4o",
        "tools": [
            {
                "type": "function",
                "function": {
                    "name": "f",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "address": {"type": "string"},
                        },
                        "required": ["address", "name"],
                        "additionalProperties": False,
                    },
                },
            }
        ],
        "stream": False,
    }
    expected = {"tools": [{"function": {"parameters": {"required": ["name", "address"]}}}]}
    assert_schema_subset(actual, expected)
