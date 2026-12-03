"""Tests for the JSON-Schema strict-patcher + pydantic->canonical normalizer.

Two golden arrays from ``conformance/vectors/json-schema/strict-patch.json``
(loaded via ``tokedex.conformance.load_strict_patch``):

* ``patcherCases[]`` — **generator-agnostic**. Fed DIRECTLY to ``strict_patch``;
  must reproduce ``expected.jsonSchema`` **byte-for-byte** (key order included)
  and ``expected.strictCompatible``. These pin ``strict_patch`` in isolation and
  MUST pass first.
* ``cases[]`` — **end-to-end** (zod-inlined, no ``title``). For each case we
  define the equivalent pydantic model, run
  ``model_json_schema()`` → ``normalize_generated_schema`` → ``strict_patch``,
  and compare with ``assert_schema_equal`` (order-insensitive ``required``).

  Two ``cases[]`` have NO clean pydantic-model equivalent and are instead fed
  directly to ``strict_patch`` (they exercise the generator-agnostic patcher
  refusal, not the normalizer):
    - ``intersection_allof`` — ``z.intersection`` emits ``allOf``; pydantic
      multiple-inheritance MERGES rather than emitting ``allOf`` (that merge is
      ``intersection_merged_object``).
    - ``recursive_ref`` — zod's ``z.lazy`` self-ref serialises as ``$ref: "#"``,
      whereas pydantic uses ``$ref: "#/$defs/Node"`` (different ref text). The
      separate recursive-pydantic-model test below covers the normalizer's
      leave-the-recursive-ref behaviour.
"""

from __future__ import annotations

import json
from typing import Annotated, Any, Literal, cast

import pytest
from pydantic import BaseModel, Field, TypeAdapter

from tokedex.conformance import assert_schema_equal, load_strict_patch
from tokedex.core.json_schema import (
    normalize_generated_schema,
    pydantic_to_strict_json_schema,
    strict_patch,
)

_VECTORS = load_strict_patch()


# ── equivalent pydantic models for the cases[] goldens ───────────────────────


class _Single(BaseModel):
    city: str


class _TwoProps(BaseModel):
    city: str
    country: str


class _CityInfo(BaseModel):
    city: str
    population: float


class _Address(BaseModel):
    street: str


class _User(BaseModel):
    name: str
    address: _Address


class _Nested(BaseModel):
    user: _User


class _Item(BaseModel):
    id: str


class _ArrayOfObjects(BaseModel):
    items: list[_Item]


class _DefaultValue(BaseModel):
    city: str
    unit: Literal["c", "f"] = "c"


class _OptionalProp(BaseModel):
    a: str
    b: str | None = None


class _RequiredNullableProp(BaseModel):
    comment: str | None


# Pydantic multiple inheritance merges the fields into one object, as a Zod
# intersection of two objects does.
class _IntersectA(BaseModel):
    a: str


class _IntersectB(BaseModel):
    b: float


class _IntersectionMerged(_IntersectA, _IntersectB):
    pass


class _Circle(BaseModel):
    kind: Literal["circle"]
    radius: float


class _Square(BaseModel):
    kind: Literal["square"]
    side: float


class _DiscriminatedUnion(BaseModel):
    shape: Annotated[_Circle | _Square, Field(discriminator="kind")]


def _record_pipeline() -> tuple[dict[str, Any], bool]:
    raw = TypeAdapter(dict[str, str]).json_schema()
    return strict_patch(normalize_generated_schema(raw))


# name -> () -> (json_schema, strict_compatible) via the full Python pipeline.
_MODEL_PRODUCERS: dict[str, Any] = {
    "closed_object_single_prop": lambda: pydantic_to_strict_json_schema(_Single),
    "closed_object_two_props": lambda: pydantic_to_strict_json_schema(_TwoProps),
    "city_info": lambda: pydantic_to_strict_json_schema(_CityInfo),
    "nested_objects": lambda: pydantic_to_strict_json_schema(_Nested),
    "array_of_objects": lambda: pydantic_to_strict_json_schema(_ArrayOfObjects),
    "open_record": _record_pipeline,
    "default_value": lambda: pydantic_to_strict_json_schema(_DefaultValue),
    "optional_prop": lambda: pydantic_to_strict_json_schema(_OptionalProp),
    "required_nullable_prop": lambda: pydantic_to_strict_json_schema(_RequiredNullableProp),
    "intersection_merged_object": lambda: pydantic_to_strict_json_schema(_IntersectionMerged),
    "discriminated_union": lambda: pydantic_to_strict_json_schema(_DiscriminatedUnion),
}

# cases[] with no clean pydantic equivalent: fed straight to the patcher.
_DIRECT_CASES = {"intersection_allof", "recursive_ref"}


# ── patcherCases[]: generator-agnostic, byte-for-byte ────────────────────────


@pytest.mark.parametrize("case", _VECTORS.patcher_cases, ids=lambda c: c.name)
def test_patcher_cases_byte_for_byte(case: Any) -> None:
    patched, strict_compatible = strict_patch(case.input)
    assert strict_compatible is case.expected.strict_compatible
    assert patched == case.expected.json_schema
    # Byte-for-byte: key order must match the committed golden exactly.
    assert json.dumps(patched, ensure_ascii=False) == json.dumps(
        case.expected.json_schema, ensure_ascii=False
    )


def test_strict_patch_does_not_mutate_input() -> None:
    case = next(
        c
        for c in _VECTORS.patcher_cases
        if c.name == "open_object_gets_additional_properties_false"
    )
    before = json.dumps(case.input, ensure_ascii=False)
    strict_patch(case.input)
    assert json.dumps(case.input, ensure_ascii=False) == before


# ── cases[]: end-to-end (pydantic model + normalize + strict_patch) ──────────


@pytest.mark.parametrize("case", _VECTORS.cases, ids=lambda c: c.name)
def test_end_to_end_cases(case: Any) -> None:
    if case.name in _DIRECT_CASES:
        json_schema, strict_compatible = strict_patch(case.input)
    else:
        producer = _MODEL_PRODUCERS.get(case.name)
        assert producer is not None, f"no pydantic producer registered for case {case.name!r}"
        json_schema, strict_compatible = producer()
    assert strict_compatible is case.expected.strict_compatible, case.name
    assert_schema_equal(json_schema, case.expected.json_schema)


def test_every_case_is_covered() -> None:
    # Guard against a new vector case slipping through unmapped.
    covered = set(_MODEL_PRODUCERS) | _DIRECT_CASES
    names = {c.name for c in _VECTORS.cases}
    assert names <= covered, f"unmapped cases[]: {names - covered}"


# ── direct unit tests (port of json-schema.test.ts `zodToStrictJsonSchema`) ──


def test_auto_populates_required_with_every_property() -> None:
    schema, _ = pydantic_to_strict_json_schema(_TwoProps)
    assert sorted(schema["required"]) == ["city", "country"]


def test_discriminated_union_is_written_as_any_of_with_literal_enums() -> None:
    schema, strict_compatible = pydantic_to_strict_json_schema(_DiscriminatedUnion)
    shape = schema["properties"]["shape"]
    assert strict_compatible is True
    assert "oneOf" not in shape and "discriminator" not in shape
    assert [branch["properties"]["kind"] for branch in shape["anyOf"]] == [
        {"type": "string", "enum": ["circle"]},
        {"type": "string", "enum": ["square"]},
    ]


def test_optional_property_not_promoted_to_required() -> None:
    schema, strict_compatible = pydantic_to_strict_json_schema(_OptionalProp)
    assert strict_compatible is False
    assert schema["required"] == ["a"]
    assert "b" not in schema["required"]
    # The `X | None` lane is reconciled to the bare `X` shape (no anyOf-null).
    assert schema["properties"]["b"] == {"type": "string"}


def test_recurses_into_nested_objects() -> None:
    schema, strict_compatible = pydantic_to_strict_json_schema(_Nested)
    assert strict_compatible is True
    user = schema["properties"]["user"]
    assert user["additionalProperties"] is False
    assert user["properties"]["address"]["additionalProperties"] is False


def test_strips_pydantic_title_everywhere() -> None:
    schema, _ = pydantic_to_strict_json_schema(_Nested)

    def _has_title(node: Any) -> bool:
        if isinstance(node, dict):
            values = cast("dict[str, Any]", node).values()
            return "title" in node or any(_has_title(v) for v in values)
        if isinstance(node, list):
            return any(_has_title(v) for v in cast("list[Any]", node))
        return False

    assert not _has_title(schema)


def test_strips_top_level_dollar_schema() -> None:
    patched, _ = strict_patch(
        {
            "$schema": "http://json-schema.org/draft-07/schema#",
            "type": "object",
            "properties": {"x": {"type": "string"}},
            "required": ["x"],
        }
    )
    assert "$schema" not in patched


# Recursive Pydantic models retain their reference and are not strict-compatible.


def test_recursive_model_leaves_ref_and_flags_incompatible() -> None:
    class Node(BaseModel):
        value: str
        children: list[Node]

    schema, strict_compatible = pydantic_to_strict_json_schema(Node)
    # A genuinely recursive self-reference can't be inlined; it is LEFT as a
    # `$ref`, which strict_patch refuses.
    assert strict_compatible is False
    assert _contains_ref(schema)


def _contains_ref(node: Any) -> bool:
    if isinstance(node, dict):
        if "$ref" in node:
            return True
        return any(_contains_ref(v) for v in cast("dict[str, Any]", node).values())
    if isinstance(node, list):
        return any(_contains_ref(v) for v in cast("list[Any]", node))
    return False
