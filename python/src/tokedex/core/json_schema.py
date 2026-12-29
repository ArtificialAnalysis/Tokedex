"""Byte-faithful JSON-Schema strict-patcher + pydantic->canonical normalizer.

Two transforms, kept separate by design:

* :func:`strict_patch` — the **generator-agnostic** strip-``$schema`` →
  strict-compat check → patch-closed-objects pipeline. A byte-faithful port of
  ``strictPatchJsonSchema`` in ``internal/json-schema.ts`` (the same function the
  Rust port's ``strict_patch`` mirrors, and the function the conformance
  ``strict-patch.json`` ``patcherCases[]`` target directly). It NEVER inspects
  where the schema came from.

* :func:`normalize_generated_schema` — the pydantic→zod-shape reconciliation that
  runs **before** ``strict_patch`` so a ``pydantic.model_json_schema()`` output
  matches the zod-generated ``cases[]`` goldens: strip pydantic ``title``; inline
  non-recursive ``$defs`` / ``$ref`` (a genuinely recursive self-reference is
  correctly LEFT as a ``$ref`` so ``strict_patch`` flags it not-strict); retain
  null branches for required fields and keep omittable ``X | None = None``
  fields in the shape zod's ``.optional()`` emits; and close
  object schemas (``additionalProperties: false``) to match zod's always-closed
  ``z.object`` — leaving an explicit open ``additionalProperties`` (a
  ``dict``/record) untouched.

OpenAI strict mode (and the Anthropic / Google strict equivalents) only accept
"closed" schemas: every object has ``additionalProperties: false`` AND every
property is listed in ``required``. We auto-patch where possible and report
``strict_compatible=False`` for shapes the spec can't represent strictly
(free-form records, ``additionalProperties: true``, ``$ref`` siblings, recursive
``$ref``, ``allOf``, partial ``required``). ``default`` annotations are preserved
throughout — patching adds ``required`` but never strips a property's ``default``.
"""

from __future__ import annotations

import copy
from collections.abc import Sequence
from typing import Any, Literal, cast

from pydantic import BaseModel

__all__ = [
    "normalize_generated_schema",
    "pydantic_to_strict_json_schema",
    "strict_patch",
    "accepts_closed_schema",
]

_DEFS_KEYS = ("$defs", "definitions")
_DEFS_REF_PREFIX = "#/$defs/"
_DEFINITIONS_REF_PREFIX = "#/definitions/"

_Obj = dict[str, Any]


def _obj(node: Any) -> _Obj:
    """Narrow a value already known (via ``isinstance``) to be a JSON object."""
    return cast("_Obj", node)


def _arr(node: Any) -> list[Any]:
    """Narrow a value already known (via ``isinstance``) to be a JSON array."""
    return cast("list[Any]", node)


# ── strict_patch (generator-agnostic; patcherCases[] target) ─────────────────


def strict_patch(raw: Any) -> tuple[_Obj, bool]:
    """Strip ``$schema`` → check strict-compat → patch closed objects.

    Returns ``(json_schema, strict_compatible)``. The input is deep-copied first
    so the caller's schema is never mutated. A non-object top-level schema is
    degenerate (a bare primitive) — reported as ``({}, False)`` so the caller
    skips the strict bit and passes the raw shape through (port of the TS
    non-object guard).
    """
    cloned = copy.deepcopy(raw)
    if not isinstance(cloned, dict):
        return ({}, False)
    obj = _obj(cloned)
    obj.pop("$schema", None)
    strict_compatible = _is_strict_compatible(obj)
    if strict_compatible:
        _patch_closed_objects(obj)
    return (obj, strict_compatible)


_TYPED_KEYS = ("type", "anyOf", "oneOf", "allOf", "$ref", "enum", "const", "not")


def _is_strict_compatible(node: Any) -> bool:
    if not isinstance(node, dict):
        return True
    obj = _obj(node)

    # `$ref` siblings — OpenAI strict rejects a node carrying `$ref` + other keys.
    if "$ref" in obj and len(obj) > 1:
        return False

    # Self / recursive references (`$ref: "#"` or `$ref: "#/..."`).
    ref = obj.get("$ref")
    if isinstance(ref, str) and (ref == "#" or ref.startswith("#/")):
        return False

    # `allOf` (intersections) — strict mode has no AND combinator.
    if "allOf" in obj:
        return False

    # `oneOf` (exactly one branch): strict modes accept `anyOf` only.
    if "oneOf" in obj:
        return False

    # A schema with no type and no combinator (`Any`) accepts anything, and strict
    # modes want a type on every schema.
    if not any(key in obj for key in _TYPED_KEYS):
        return False

    # Free-form additionalProperties (anything other than literal `false`).
    if "additionalProperties" in obj and obj["additionalProperties"] is not False:
        return False

    # Optional properties: strict mode demands every property appear in
    # `required`. Auto-promoting optional→required would silently change the
    # user's contract, so we flag incompatible instead.
    properties = obj.get("properties")
    if isinstance(properties, dict):
        required = obj.get("required")
        required_count = len(_arr(required)) if isinstance(required, list) else 0
        if required_count < len(_obj(properties)):
            return False

    # Recurse into every schema-bearing position.
    if obj.get("type") == "array":
        items = obj.get("items")
        if isinstance(items, list):
            if not all(_is_strict_compatible(item) for item in _arr(items)):
                return False
        elif isinstance(items, dict):
            if not _is_strict_compatible(items):
                return False
    if isinstance(properties, dict):
        if not all(_is_strict_compatible(value) for value in _obj(properties).values()):
            return False
    for combinator in ("anyOf", "oneOf", "allOf"):
        arr = obj.get(combinator)
        if isinstance(arr, list):
            if not all(_is_strict_compatible(variant) for variant in _arr(arr)):
                return False
    definitions = obj.get("definitions")
    if isinstance(definitions, dict):
        if not all(_is_strict_compatible(value) for value in _obj(definitions).values()):
            return False
    return True


def _patch_closed_objects(node: Any) -> None:
    if not isinstance(node, dict):
        return
    obj = _obj(node)

    if obj.get("type") == "object" or isinstance(obj.get("properties"), dict):
        if "additionalProperties" not in obj:
            obj["additionalProperties"] = False
        properties = obj.get("properties")
        if isinstance(properties, dict):
            props = _obj(properties)
            all_keys = list(props.keys())
            existing = obj.get("required")
            existing_required = (
                [k for k in _arr(existing) if isinstance(k, str)]
                if isinstance(existing, list)
                else []
            )
            # Union preserving first-seen order (existing `required` first, then
            # any property not already listed) — `dict.fromkeys` dedups in order.
            obj["required"] = list(dict.fromkeys([*existing_required, *all_keys]))
            for value in props.values():
                _patch_closed_objects(value)

    if obj.get("type") == "array":
        items = obj.get("items")
        if isinstance(items, list):
            for item in _arr(items):
                _patch_closed_objects(item)
        elif isinstance(items, dict):
            _patch_closed_objects(items)

    for combinator in ("anyOf", "oneOf", "allOf"):
        arr = obj.get(combinator)
        if isinstance(arr, list):
            for variant in _arr(arr):
                _patch_closed_objects(variant)

    definitions = obj.get("definitions")
    if isinstance(definitions, dict):
        for value in _obj(definitions).values():
            _patch_closed_objects(value)


# ── normalize_generated_schema (pydantic -> zod-shape reconciliation) ────────


def normalize_generated_schema(schema: Any) -> Any:
    """Reconcile a ``pydantic.model_json_schema()`` output to the zod-equivalent
    shape ``strict_patch`` expects. See the module docstring for the full list of
    transforms. Pure: returns a fresh structure, never mutates the input."""
    if not isinstance(schema, dict):
        return copy.deepcopy(schema)
    src = _obj(schema)

    defs: _Obj = {}
    for defs_key in _DEFS_KEYS:
        block = src.get(defs_key)
        if isinstance(block, dict):
            defs.update(_obj(block))

    body: _Obj = {k: v for k, v in src.items() if k not in _DEFS_KEYS}
    inlined = _inline_refs(body, defs, frozenset())
    # `body` is an object, so `_inline_refs` + `_clean` always yield an object here.
    cleaned: _Obj = _obj(_clean(inlined))

    # If a genuinely recursive `$ref` survived inlining, re-attach the (cleaned)
    # `$defs` so the dangling reference still resolves; `strict_patch` will flag
    # the whole schema not-strict via its recursive-`$ref` check.
    if defs and _has_internal_ref(cleaned):
        cleaned["$defs"] = {name: _clean(body_def) for name, body_def in defs.items()}
    return cleaned


def _inline_refs(node: Any, defs: _Obj, stack: frozenset[str]) -> Any:
    if isinstance(node, dict):
        obj = _obj(node)
        ref = obj.get("$ref")
        if isinstance(ref, str):
            name = _ref_name(ref)
            if name is not None and name in defs and name not in stack:
                # Inline a copy of the target with `name` pushed on the cycle
                # stack so a self-reference deeper down is left as a `$ref`.
                return _inline_refs(copy.deepcopy(defs[name]), defs, stack | {name})
            # Unknown or recursive ref: leave the node (sans any nested $defs).
            return {k: v for k, v in obj.items() if k not in _DEFS_KEYS}
        return {k: _inline_refs(v, defs, stack) for k, v in obj.items() if k not in _DEFS_KEYS}
    if isinstance(node, list):
        return [_inline_refs(v, defs, stack) for v in _arr(node)]
    return node


# Keywords whose value is a map of name -> schema, a list of schemas, or a single
# schema. Every other keyword (`default`, `enum`, `const`, `examples`, `required`,
# ...) holds data, and a property map's keys are field names: neither is a schema,
# so neither is cleaned.
_SCHEMA_MAP_KEYS = frozenset({"patternProperties", "$defs", "definitions", "dependentSchemas"})
_SCHEMA_LIST_KEYS = frozenset({"anyOf", "oneOf", "allOf", "prefixItems"})
_SCHEMA_KEYS = frozenset(
    {"items", "additionalProperties", "not", "contains", "propertyNames", "if", "then", "else"}
)


def _clean_children(work: _Obj) -> _Obj:
    out: _Obj = {}
    for key, value in work.items():
        if key == "properties" and isinstance(value, dict):
            required = work.get("required")
            listed = _arr(required) if isinstance(required, list) else []
            out[key] = {
                name: _clean(schema, omittable=name not in listed)
                for name, schema in _obj(value).items()
            }
        elif key in _SCHEMA_MAP_KEYS and isinstance(value, dict):
            out[key] = {name: _clean(schema) for name, schema in _obj(value).items()}
        elif key in _SCHEMA_LIST_KEYS and isinstance(value, list):
            out[key] = [_clean(schema) for schema in _arr(value)]
        elif key in _SCHEMA_KEYS and isinstance(value, (dict, list)):
            out[key] = _clean(value)
        else:
            out[key] = copy.deepcopy(value)
    return out


def _clean(node: Any, *, omittable: bool = False) -> Any:
    """Strip generated annotations, preserve required nulls and close objects."""
    if isinstance(node, list):
        return [_clean(item) for item in _arr(node)]
    if not isinstance(node, dict):
        return node

    work: _Obj = dict(_obj(node))
    work.pop("title", None)
    optional_null_default = omittable and "default" in work and work["default"] is None
    if "default" in work and work["default"] is None:
        work.pop("default")
    # Zod targets OpenAPI 3.0, which has no `const`: a literal is a one-value enum.
    if "const" in work and "enum" not in work:
        work["enum"] = [work.pop("const")]
    # Pydantic writes a discriminated union as `oneOf` plus a `discriminator`
    # mapping. Its branches never overlap, so `anyOf` means the same, and strict
    # modes accept `anyOf` only.
    if "discriminator" in work and isinstance(work.get("oneOf"), list):
        work.pop("discriminator")
        work["anyOf"] = work.pop("oneOf")

    any_of = work.get("anyOf")
    if (
        optional_null_default
        and isinstance(any_of, list)
        and any(_is_null_schema(branch) for branch in _arr(any_of))
    ):
        non_null = [b for b in _arr(any_of) if not _is_null_schema(b)]
        del work["anyOf"]
        siblings: _Obj = _clean_children(work)
        if len(non_null) == 1 and isinstance(non_null[0], dict):
            # Merge the single surviving branch up; the node's own sibling keys
            # (e.g. `description`) win over the branch's.
            merged: _Obj = _obj(_clean(non_null[0]))
            merged.update(siblings)
            work = merged
        elif non_null:
            siblings["anyOf"] = [_clean(b) for b in non_null]
            work = siblings
        else:  # pragma: no cover - degenerate all-null union
            work = siblings
    else:
        work = _clean_children(work)

    if work.get("type") == "object" or isinstance(work.get("properties"), dict):
        if "additionalProperties" not in work:
            work["additionalProperties"] = False
        # A defaulted field is always present in the parsed output, so it is
        # required. The `X | None = None` optional lane lost its `default` above.
        properties = work.get("properties")
        if isinstance(properties, dict):
            required = work.get("required")
            listed = (
                [k for k in _arr(required) if isinstance(k, str)]
                if isinstance(required, list)
                else []
            )
            defaulted = [
                k for k, v in _obj(properties).items() if isinstance(v, dict) and "default" in v
            ]
            if any(k not in listed for k in defaulted):
                work["required"] = list(dict.fromkeys([*listed, *defaulted]))
    return work


def pydantic_to_strict_json_schema(model: type[BaseModel]) -> tuple[_Obj, bool]:
    """``pydantic`` model → normalized + strict-patched ``(json_schema, strict)``.

    The Python analog of ``zodToStrictJsonSchema``: generate the schema, run the
    canonical normalization, then the generator-agnostic ``strict_patch``. Used by
    :func:`tokedex.core.tools.tool` and (later) ``structured()``.
    """
    raw = model.model_json_schema()
    normalized = normalize_generated_schema(raw)
    return strict_patch(normalized)


# ── small helpers ────────────────────────────────────────────────────────────


def _is_null_schema(node: Any) -> bool:
    return isinstance(node, dict) and _obj(node).get("type") == "null"


def _ref_name(ref: str) -> str | None:
    for prefix in (_DEFS_REF_PREFIX, _DEFINITIONS_REF_PREFIX):
        if ref.startswith(prefix):
            return ref[len(prefix) :]
    return None


def _has_internal_ref(node: Any) -> bool:
    if isinstance(node, dict):
        obj = _obj(node)
        ref = obj.get("$ref")
        if isinstance(ref, str) and (ref == "#" or ref.startswith("#/")):
            return True
        return any(_has_internal_ref(v) for v in obj.values())
    if isinstance(node, list):
        return any(_has_internal_ref(v) for v in _arr(node))
    return False


# The keywords and string formats that hosts take in a strict schema. A host may refuse
# any other one once ``strict`` is set, though it takes the same schema without the flag.
# The catalogue names the hosts that take fewer.
_STRICT_KEYWORDS = frozenset(
    (
        *("type", "properties", "required", "additionalProperties", "items", "anyOf"),
        *("enum", "const", "$ref", "title", "description", "default", "examples"),
        *("pattern", "format", "minLength", "maxLength", "minItems", "maxItems"),
        *("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"),
    )
)
_STRICT_FORMATS = (
    *("date-time", "time", "date", "duration", "email"),
    *("hostname", "ipv4", "ipv6", "uuid"),
)


def accepts_closed_schema(
    raw: Any,
    fields: Literal["required", "optional"],
    *,
    responses: bool = False,
    refuses: Sequence[str] = (),
) -> bool:
    """Whether a caller's schema already fits this host's strict mode, exactly as written.

    Every object is closed and, unless ``fields`` is ``optional``, requires every property.
    A Responses host also takes ``multipleOf`` and definitions that refer to themselves, which
    many Chat hosts refuse. ``refuses`` names the keywords and string formats this host refuses.
    """
    if not isinstance(raw, dict):
        return False
    schema = _obj(raw)
    if schema.get("type") != "object" or "anyOf" in schema:
        return False
    keywords = (_STRICT_KEYWORDS | {"multipleOf"} if responses else _STRICT_KEYWORDS) - {*refuses}
    formats = [name for name in _STRICT_FORMATS if name not in refuses]
    targets: _Obj = {}
    for key in _DEFS_KEYS:
        definitions = schema.get(key, {})
        if not isinstance(definitions, dict):
            return False
        targets.update({f"#/{key}/{name}": node for name, node in _obj(definitions).items()})
    # False while a definition is being read, so meeting it again is a recursion.
    # ``#`` is the schema itself.
    read = {"#": False}

    def follow(reference: Any) -> bool:
        if not isinstance(reference, str):
            return False
        if reference in read:
            return read[reference] or responses
        read[reference] = False
        if not fits(targets.get(reference)):
            return False
        read[reference] = True
        return True

    def fits(value: Any) -> bool:
        if not isinstance(value, dict):
            return False
        node = _obj(value)
        if not node.keys() <= keywords:
            return False
        if "$ref" in node:
            return len(node) == 1 and follow(node["$ref"])
        if not any(key in node for key in ("type", "anyOf", "enum", "const")):
            return False
        if "format" in node and node["format"] not in formats:
            return False
        kind = node.get("type")
        types = _arr(kind) if isinstance(kind, list) else [kind]
        if "object" in types or "properties" in node:
            properties = node.get("properties", {})
            required = node.get("required", [])
            if (
                node.get("additionalProperties") is not False
                or not isinstance(properties, dict)
                or not isinstance(required, list)
            ):
                return False
            known = _obj(properties)
            names = {name for name in _arr(required) if isinstance(name, str)}
            if len(names) != len(_arr(required)) or not names <= known.keys():
                return False
            if fields == "required" and len(names) != len(known):
                return False
            if not all(fits(child) for child in known.values()):
                return False
        if ("array" in types or "items" in node) and not fits(node.get("items")):
            return False
        branches = node.get("anyOf", [])
        return isinstance(branches, list) and all(fits(branch) for branch in _arr(branches))

    root = {key: value for key, value in schema.items() if key not in _DEFS_KEYS}
    return fits(root) and all(follow(reference) for reference in targets)
