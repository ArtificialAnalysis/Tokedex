"""AAD + encryption-context canonicalization, pinned by the SHARED vector.

The canonicalization is part of the on-disk format: if these bytes ever move,
every stored envelope becomes permanently undecryptable — you cannot open them to
rewrap them.

── THE BYTES ARE NOT PINNED HERE ────────────────────────────────────────────

They live in ``conformance/vectors/credential-envelope/aad-canonicalization.json``,
read by this file and by the TypeScript and Rust suites from the same path. That
is the shared case-set rule applied before the drift instead of after it: this is a CASE SET,
and a case set copied per language silently loses coverage — a case missing from
one copy asserts nothing, nothing goes red, and all three suites stay green while
the guarantee evaporates.

So: add a case to the JSON, not to this file. What stays here is the prose, the
structural decode, and the required-case-names guard.

WHY THE EXOTIC INPUTS ARE BUILT NUMERICALLY. Every string in the vector is an
ARRAY OF PARTS: a printable-ASCII literal, or an integer CODEPOINT rebuilt with
:func:`chr`. A raw U+0301 or U+0000 in JSON is indistinguishable from nothing (or
from a mangled byte) in an editor, a diff, and several JSON libraries — a
whitespace cleanup could silently delete the thing under test.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any, cast

import pytest

from tokedex.conformance import vectors_root
from tokedex.credential_envelope import (
    EnvelopeAad,
    EnvelopeSchemaError,
    canonicalize_aad,
    canonicalize_encryption_context,
    encryption_context_from_aad,
    validate_aad,
    with_kek_identity,
)

VECTOR = cast(
    "dict[str, Any]",
    json.loads(
        (vectors_root() / "credential-envelope" / "aad-canonicalization.json").read_text(
            encoding="utf-8"
        )
    ),
)

AAD = EnvelopeAad(
    tenant_id="acme",
    credential_binding_id="b-123",
    provider_slot="openai/api-key",
    credential_version=7,
    schema_version=1,
)


def build_string(parts: Sequence[Any]) -> str:
    """Rebuild a string from the vector's PARTS shape (see the module docstring)."""
    return "".join(chr(part) if isinstance(part, int) else cast("str", part) for part in parts)


def build_value(tagged: Mapping[str, Any]) -> object:
    if "string" in tagged:
        return build_string(cast("Sequence[Any]", tagged["string"]))
    if "uint" in tagged:
        return tagged["uint"]
    return tagged["json"]


def build_aad(case: Mapping[str, Any], field_order: Sequence[str] | None = None) -> object:
    """The case's AAD as a WIRE-named mapping, or its raw ``aadJson`` if it has one."""
    if "aad" not in case:
        return case.get("aadJson")
    fields = cast("dict[str, Any]", case["aad"])
    order = field_order if field_order is not None else list(fields)
    # Insertion order is observable on a Python dict, so this port CAN express the
    # orderIndependence case that Rust declares itself exempt from.
    return {name: build_value(fields[name]) for name in order if name in fields}


def build_context_entries(entries: Sequence[Mapping[str, Any]]) -> list[tuple[str, object]]:
    """The case's entries as a LIST of pairs — never a dict.

    A dict would collapse ``context_duplicate_key`` to a single entry with the
    last value winning, which is exactly the silent runtime-defined answer the
    encoder must refuse. The pairs go straight into the production encoder.
    """
    built: list[tuple[str, object]] = []
    for entry in entries:
        key = build_string(cast("Sequence[Any]", entry["key"]))
        value = (
            build_string(cast("Sequence[Any]", entry["value"]))
            if "value" in entry
            else entry["valueJson"]
        )
        built.append((key, value))
    return built


def _cases(section: str, polarity: str) -> list[dict[str, Any]]:
    return cast("list[dict[str, Any]]", VECTOR[section][polarity])


def _by_name(section: str, polarity: str) -> dict[str, dict[str, Any]]:
    return {case["name"]: case for case in _cases(section, polarity)}


def _ids(cases: Sequence[Mapping[str, Any]]) -> list[str]:
    return [cast("str", case["name"]) for case in cases]


# ── AAD ──────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("case", _cases("aad", "positive"), ids=_ids(_cases("aad", "positive")))
def test_aad_positive_matches_the_pinned_hex(case: Mapping[str, Any]) -> None:
    built = cast("Mapping[str, object]", build_aad(case))
    assert canonicalize_aad(built).hex() == case["expectedHex"], case["description"]


@pytest.mark.parametrize("case", _cases("aad", "negative"), ids=_ids(_cases("aad", "negative")))
def test_aad_negative_is_rejected(case: Mapping[str, Any]) -> None:
    built = cast("Mapping[str, object]", build_aad(case))
    with pytest.raises(EnvelopeSchemaError):
        canonicalize_aad(built)
    with pytest.raises(EnvelopeSchemaError):
        validate_aad(built)


def test_aad_is_independent_of_property_insertion_order() -> None:
    spec = cast("dict[str, Any]", VECTOR["aad"]["orderIndependence"])
    assert "python" not in spec.get("unsupported", []), (
        "this port CAN express insertion order, so it must not be exempt"
    )
    expected = _by_name("aad", "positive")[spec["equalsCase"]]
    reordered = cast("Mapping[str, object]", build_aad(expected, spec["fieldOrder"]))
    # Sanity: the scrambled order really is a different order, or this asserts nothing.
    assert list(reordered) != list(cast("Mapping[str, object]", build_aad(expected)))
    assert canonicalize_aad(reordered).hex() == expected["expectedHex"]


@pytest.mark.parametrize(
    "pair",
    VECTOR["aad"]["mustDifferPairs"],
    ids=[p["why"] for p in VECTOR["aad"]["mustDifferPairs"]],
)
def test_aad_must_differ_pairs(pair: Mapping[str, Any]) -> None:
    positives = _by_name("aad", "positive")
    left, right = (positives[name] for name in pair["pair"])
    # Asserted through the IMPLEMENTATION, not by comparing the vector's own two
    # strings to each other: comparing the file to itself would stay green under
    # an encoder that maps both inputs to the same bytes.
    left_hex = canonicalize_aad(cast("Mapping[str, object]", build_aad(left))).hex()
    right_hex = canonicalize_aad(cast("Mapping[str, object]", build_aad(right))).hex()
    assert left_hex != right_hex, pair["why"]


# ── Encryption context ───────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "case", _cases("context", "positive"), ids=_ids(_cases("context", "positive"))
)
def test_context_positive_matches_the_pinned_hex(case: Mapping[str, Any]) -> None:
    entries = cast(
        "Sequence[tuple[str, str]]", build_context_entries(cast("Sequence[Any]", case["entries"]))
    )
    assert canonicalize_encryption_context(entries).hex() == case["expectedHex"], case[
        "description"
    ]


@pytest.mark.parametrize(
    "case", _cases("context", "negative"), ids=_ids(_cases("context", "negative"))
)
def test_context_negative_is_rejected(case: Mapping[str, Any]) -> None:
    entries = cast(
        "Sequence[tuple[str, str]]", build_context_entries(cast("Sequence[Any]", case["entries"]))
    )
    with pytest.raises(EnvelopeSchemaError):
        canonicalize_encryption_context(entries)


@pytest.mark.parametrize(
    "pair",
    VECTOR["context"]["mustEqualPairs"],
    ids=[p["why"] for p in VECTOR["context"]["mustEqualPairs"]],
)
def test_context_must_equal_pairs(pair: Mapping[str, Any]) -> None:
    positives = _by_name("context", "positive")
    hexes = [
        canonicalize_encryption_context(
            cast("Sequence[tuple[str, str]]", build_context_entries(positives[name]["entries"]))
        ).hex()
        for name in pair["pair"]
    ]
    assert hexes[0] == hexes[1], pair["why"]


@pytest.mark.parametrize(
    "pair",
    VECTOR["context"]["mustDifferPairs"],
    ids=[p["why"] for p in VECTOR["context"]["mustDifferPairs"]],
)
def test_context_must_differ_pairs(pair: Mapping[str, Any]) -> None:
    positives = _by_name("context", "positive")
    hexes = [
        canonicalize_encryption_context(
            cast("Sequence[tuple[str, str]]", build_context_entries(positives[name]["entries"]))
        ).hex()
        for name in pair["pair"]
    ]
    assert hexes[0] != hexes[1], pair["why"]


# ── The cases that pin a DECISION, named ─────────────────────────────────────
#
# conformance/VECTORS.md: "Any case that pins a documented decision MUST appear
# in its port's required-case-names list." A case that only widens input coverage
# need not. These are the ones that exist because something was DECIDED, and
# would take the decision with them if they were dropped or renamed. No counts
# and no floors — see the same section for why.

REQUIRED_AAD_POSITIVES = [
    "aad_baseline_ascii",
    "aad_non_ascii_nfc",
    "aad_non_ascii_nfd",  # Unicode normalisation: none
    "aad_astral_tenant",  # lengths count bytes, not UTF-16 code units
    "aad_embedded_control_bytes",  # no escaping policy
    "aad_delimiter_smuggling",
    "aad_delimiter_smuggling_control",
    "aad_zero_versions",  # empty vs missing is not representable
    "aad_max_safe_integer_versions",  # the pinned integer range, top end
]

REQUIRED_AAD_NEGATIVES = [
    "aad_omitted_tenant_id",
    "aad_empty_tenant_id",
    "aad_unknown_field",  # rejection, not dropping
    "aad_version_as_string",
    "aad_tenant_as_number",
    "aad_version_negative",
    "aad_version_fractional",
    "aad_version_above_max_safe_integer",  # the pinned range, past the top
]

REQUIRED_CONTEXT_POSITIVES = [
    "context_baseline",
    "context_baseline_scrambled_input_order",
    "context_astral_key_ordering",  # UTF-8 byte order, never the language's sort
    "context_empty_value",
    "context_key_absent",
    "context_empty_map",
]

REQUIRED_CONTEXT_NEGATIVES = [
    "context_duplicate_key",
    "context_empty_key",
    "context_non_string_value",
]


def test_the_vector_still_pins_what_it_was_written_to_pin() -> None:
    for required, section, polarity in [
        (REQUIRED_AAD_POSITIVES, "aad", "positive"),
        (REQUIRED_AAD_NEGATIVES, "aad", "negative"),
        (REQUIRED_CONTEXT_POSITIVES, "context", "positive"),
        (REQUIRED_CONTEXT_NEGATIVES, "context", "negative"),
    ]:
        present = set(_by_name(section, polarity))
        for name in required:
            assert name in present, f"{section}.{polarity} lost the decision-pinning case {name!r}"


def test_pins_the_domain_labels_the_encoding_is_separated_by() -> None:
    aad_domain = cast("str", VECTOR["aadDomain"])
    context_domain = cast("str", VECTOR["contextDomain"])
    assert canonicalize_aad(AAD).startswith(aad_domain.encode())
    assert canonicalize_encryption_context({"tenantId": "acme"}).startswith(context_domain.encode())
    # The trailing newline is what stops a label prefix-colliding with a longer one.
    assert aad_domain.endswith("\n") and context_domain.endswith("\n")


# ── The structural decode ────────────────────────────────────────────────────
#
# Everything above compares the implementation against expectations the
# implementation produced. That is the right guard for an on-disk format — it
# makes the bytes immovable — but on its own it would be satisfied by ANY
# self-consistent encoder, including one that does not implement the documented
# frame. This walks the baseline bytes field by field from the SPEC, so the
# vector is anchored to the written rules and not only to itself.


def test_the_frame_is_the_documented_frame() -> None:
    raw = canonicalize_aad(AAD)
    domain = cast("str", VECTOR["aadDomain"]).encode()
    assert raw[: len(domain)] == domain, "domain label first"
    offset = len(domain)

    def read_u64() -> int:
        nonlocal offset
        value = int.from_bytes(raw[offset : offset + 8], "big")
        offset += 8
        return value

    def read_str() -> str:
        length = read_u64()
        nonlocal offset
        text = raw[offset : offset + length].decode("utf-8")
        offset += length
        return text

    assert read_u64() == 5, "field count"

    decoded: dict[str, str | int] = {}
    seen: list[str] = []
    for _ in range(5):
        name = read_str()
        seen.append(name)
        tag = raw[offset]
        offset += 1
        assert tag in (0x01, 0x02), f'type tag for "{name}" is string or uint'
        decoded[name] = read_str() if tag == 0x01 else read_u64()

    assert offset == len(raw), (
        "the frame consumes every byte — no trailing slack to hide a field in"
    )
    assert seen == list(VECTOR["aadFields"]), "fields appear in the one pinned order"
    assert decoded == {
        "credentialBindingId": "b-123",
        "credentialVersion": 7,
        "providerSlot": "openai/api-key",
        "schemaVersion": 1,
        "tenantId": "acme",
    }


def test_lengths_are_in_bytes_so_an_astral_codepoint_costs_four() -> None:
    from dataclasses import replace

    ascii_aad = canonicalize_aad(replace(AAD, tenant_id="aaaa"))
    astral_aad = canonicalize_aad(replace(AAD, tenant_id=chr(0x1F600)))
    # 'aaaa' is 4 bytes / 4 UTF-16 units; U+1F600 is 4 bytes / 2 UTF-16 units.
    # Equal total length is only possible if the prefix counts bytes.
    assert len(ascii_aad) == len(astral_aad)
    assert ascii_aad != astral_aad


def test_context_keys_sort_by_utf8_bytes() -> None:
    bmp = chr(0xFFFD)
    astral = chr(0x10000)
    raw = canonicalize_encryption_context([(astral, "astral"), (bmp, "replacement")])
    start = len(cast("str", VECTOR["contextDomain"]).encode()) + 8 + 8
    assert raw[start : start + 3].decode() == bmp, (
        "the canonical order is UTF-8 byte order: U+FFFD (ef bf bd) before U+10000 (f0 90 80 80)"
    )


# ── Non-vector behaviour the canon also pins ─────────────────────────────────


def test_validate_aad_rejects_empty_non_integer_negative_and_wrong_types() -> None:
    base = {
        "tenantId": "acme",
        "credentialBindingId": "b-123",
        "providerSlot": "openai/api-key",
        "credentialVersion": 7,
        "schemaVersion": 1,
    }
    bad: list[object] = [
        {**base, "tenantId": ""},
        {**base, "credentialBindingId": 42},
        {**base, "providerSlot": None},
        {**base, "credentialVersion": 7.5},
        {**base, "credentialVersion": -1},
        {**base, "schemaVersion": "1"},
        # Python-only hazard: bool IS an int subclass, so an unguarded isinstance
        # check would encode True as 1. TS rejects `true` (typeof !== 'number').
        {**base, "credentialVersion": True},
        {**base, "tenantId": True},
        None,
        "not-a-mapping",
    ]
    for value in bad:
        with pytest.raises(EnvelopeSchemaError):
            validate_aad(cast("Mapping[str, object]", value))


def test_validate_aad_rejects_an_unknown_property_rather_than_dropping_it() -> None:
    # This used to drop in TS. Dropping carries nothing unauthenticated — and
    # leaves a caller who added a field believing it is bound when it is not.
    with_extra = {**{k: v for k, v in encryption_context_from_aad(AAD).items()}, "notAField": "x"}
    with pytest.raises(EnvelopeSchemaError):
        validate_aad(cast("Mapping[str, object]", with_extra))
    assert validate_aad(AAD) == AAD


def test_lone_surrogates_are_rejected_rather_than_replaced() -> None:
    """A DELIBERATE DIVERGENCE from TS, pinned so it cannot be "fixed" back.

    ``json.loads('"\\ud800"')`` yields a lone surrogate here, and JS's
    ``JSON.parse`` does the same — so this is reachable from stored text in both.
    TS's ``TextEncoder`` maps EVERY unpaired surrogate to U+FFFD, so two distinct
    tenant ids canonicalize to identical AAD bytes. This port refuses instead.
    """
    from dataclasses import replace

    assert json.loads('"\\ud800"') == "\ud800", "the input really is reachable from JSON"
    with pytest.raises(EnvelopeSchemaError):
        canonicalize_aad(replace(AAD, tenant_id="\ud800"))
    with pytest.raises(EnvelopeSchemaError):
        canonicalize_encryption_context({"\ud800": "x"})


def test_encryption_context_flattens_the_aad_to_the_kms_string_map() -> None:
    assert encryption_context_from_aad(AAD) == {
        "credentialBindingId": "b-123",
        "credentialVersion": "7",
        "providerSlot": "openai/api-key",
        "schemaVersion": "1",
        "tenantId": "acme",
    }


def test_with_kek_identity_adds_and_refuses_to_overwrite() -> None:
    context = with_kek_identity(encryption_context_from_aad(AAD), "arn:aws:kms:key/abc", 3)
    assert context["kekId"] == "arn:aws:kms:key/abc"
    assert context["kekVersion"] == "3"
    for call in (
        lambda: with_kek_identity(context, "arn:aws:kms:key/abc", 3),
        lambda: with_kek_identity(encryption_context_from_aad(AAD), "", 3),
        lambda: with_kek_identity(encryption_context_from_aad(AAD), "k", -1),
    ):
        with pytest.raises(EnvelopeSchemaError):
            call()


def test_context_canonicalizes_independently_of_mapping_key_order() -> None:
    assert canonicalize_encryption_context({"b": "2", "a": "1"}) == canonicalize_encryption_context(
        {"a": "1", "b": "2"}
    )
    # And a mapping and the equivalent pair list agree, since the seal path uses
    # one and the vector drives the other.
    assert canonicalize_encryption_context({"a": "1", "b": "2"}) == (
        canonicalize_encryption_context([("b", "2"), ("a", "1")])
    )
