"""THE RELEASE-GATING PROPERTY: an envelope sealed by TypeScript opens in Python.

``test_aad_vector.py`` pins the bytes that go INTO the AEAD tag. This pins the
whole stack built on top of them — AES-256-GCM, the DEK wrap, HKDF-SHA256 over
the canonical encryption context, the base64 storage shape, the camelCase stored
keys, and the rewrap path. A port that reproduces every AAD hex but derives its
wrapping key differently passes that vector and FAILS this one.

The envelopes are committed rather than generated at test time, so this needs no
Node toolchain to run and cannot silently start testing Python against Python:
the ciphertext in
``conformance/vectors/credential-envelope/sealed-envelope.json`` was produced by
the TypeScript canon and nothing here can regenerate it.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from copy import deepcopy
from typing import Any, cast

import pytest

from tokedex.conformance import vectors_root
from tokedex.credential_envelope import (
    DataKeyNotAuthenticError,
    EnvelopeDecryptionError,
    InMemoryKeyWrapper,
    base64_to_bytes,
    bytes_to_base64,
    deserialize_envelope,
    open_envelope,
    validate_aad,
)

VECTOR = cast(
    "dict[str, Any]",
    json.loads(
        (vectors_root() / "credential-envelope" / "sealed-envelope.json").read_text(
            encoding="utf-8"
        )
    ),
)


def build_string(parts: Sequence[Any]) -> str:
    return "".join(chr(part) if isinstance(part, int) else cast("str", part) for part in parts)


def build_aad_mapping(spec: Mapping[str, Any]) -> dict[str, object]:
    built: dict[str, object] = {}
    for name, tagged in spec.items():
        built[name] = (
            build_string(cast("Sequence[Any]", tagged["string"]))
            if "string" in tagged
            else tagged["uint"]
        )
    return built


EXPECTED_PLAINTEXT = build_string(VECTOR["expectedPlaintext"]["string"]).encode()
AAD = validate_aad(build_aad_mapping(cast("Mapping[str, Any]", VECTOR["aad"])))


def wrapper() -> InMemoryKeyWrapper:
    """The wrapper the vector was sealed under, rebuilt from the vector's own fields.

    The dev seed is PUBLIC and this is never a production custody mode — see the
    vector's `wrapper.note`. It exists so a fixed ciphertext can be reopened.
    """
    spec = cast("Mapping[str, Any]", VECTOR["wrapper"])
    return InMemoryKeyWrapper(
        kek_id=cast("str", spec["kekId"]),
        dev_seed=bytes.fromhex(cast("str", spec["devSeedHex"])),
    )


def _case(name: str) -> dict[str, Any]:
    for case in cast("list[dict[str, Any]]", VECTOR["cases"]):
        if case["name"] == name:
            return case
    raise AssertionError(f"the vector lost the case {name!r}")


@pytest.mark.parametrize("case", VECTOR["cases"], ids=[c["name"] for c in VECTOR["cases"]])
def test_a_typescript_sealed_envelope_opens_in_python(case: Mapping[str, Any]) -> None:
    """The property the OSS release is gated on."""
    keys = wrapper()
    if case["kekVersion"] > 1:
        # The rewrapped case names generation 2, so the wrapper has to have been
        # rotated to know that generation exists. Seeded mode derives it.
        keys.rotate_kek()

    envelope = deserialize_envelope(cast("Mapping[str, Any]", case["stored"]))
    assert envelope.kek_version == case["kekVersion"]
    assert envelope.aad == AAD, "the stored aad block round-trips through the wire names"
    assert open_envelope(envelope, AAD, keys) == EXPECTED_PLAINTEXT, case["description"]


def test_the_rewrap_left_the_customer_ciphertext_byte_identical() -> None:
    """The rotation walk is a metadata update, not a re-encrypt — across languages too."""
    first = _case("sealed_v1")["stored"]
    second = _case("rewrapped_v2")["stored"]
    assert first["ciphertext"] == second["ciphertext"]
    assert first["nonce"] == second["nonce"]
    assert first["wrappedDek"] != second["wrappedDek"], "…but the wrap did move"
    assert first["createdAt"] == second["createdAt"]
    assert second["rewrappedAt"] is not None and first["rewrappedAt"] is None


def test_the_committed_ciphertext_does_not_contain_the_plaintext() -> None:
    """Presence is asserted above; this is the paired absence over the same subject."""
    stored = _case("sealed_v1")["stored"]
    blob = json.dumps(stored)
    assert EXPECTED_PLAINTEXT.decode() not in blob
    assert bytes_to_base64(EXPECTED_PLAINTEXT) not in blob
    assert EXPECTED_PLAINTEXT.hex() not in blob
    # And the ciphertext really is the same length as the plaintext plus a GCM tag,
    # so the case is not accidentally sealing something else.
    assert len(base64_to_bytes(stored["ciphertext"])) == len(EXPECTED_PLAINTEXT) + 16


def _apply(mutation: Mapping[str, Any]) -> tuple[dict[str, Any], object]:
    """Return (mutated stored envelope, expected AAD) for a mustReject case."""
    stored = deepcopy(cast("dict[str, Any]", _case(cast("str", mutation["from"]))["stored"]))
    expected: object = AAD
    field = cast("str", mutation["field"])
    if field == "ciphertext":
        raw = bytearray(base64_to_bytes(cast("str", stored["ciphertext"])))
        raw[cast("int", mutation["flipByteAtIndex"])] ^= 0x01
        stored["ciphertext"] = bytes_to_base64(bytes(raw))
    elif field == "kekVersion":
        stored["kekVersion"] = mutation["setTo"]
    elif field.startswith("aad."):
        name = field.split(".", 1)[1]
        set_to = cast("Mapping[str, Any]", mutation["setTo"])
        value = build_string(cast("Sequence[Any]", set_to["string"]))
        # Rewritten in the stored block AND in the caller's expectation, so the
        # equality check passes and only the crypto can catch it.
        stored["aad"] = {**cast("dict[str, Any]", stored["aad"]), name: value}
        expected = validate_aad(cast("Mapping[str, object]", stored["aad"]))
    else:
        raise AssertionError(f"unhandled mutation field {field!r}")
    return stored, expected


@pytest.mark.parametrize(
    "case", VECTOR["mustReject"], ids=[c["name"] for c in VECTOR["mustReject"]]
)
def test_the_pinned_tampering_cases_are_rejected_with_the_named_error(
    case: Mapping[str, Any],
) -> None:
    """And with the RIGHT error: the two types drive opposite operational responses.

    An unavailable-KMS/decryption failure is a retry-or-alarm-on-the-blob story;
    a not-authentic wrapped DEK means a stored row was rewritten. A port that
    collapses them into one type would pass a looser test and lose the signal.
    """
    expected_error = {
        "EnvelopeDecryptionError": EnvelopeDecryptionError,
        "DataKeyNotAuthenticError": DataKeyNotAuthenticError,
    }[cast("str", case["expect"])]
    other = (
        DataKeyNotAuthenticError
        if expected_error is EnvelopeDecryptionError
        else EnvelopeDecryptionError
    )

    keys = wrapper()
    keys.rotate_kek()  # generation 2 exists, so the forged version is a plausible lie
    stored, expected_aad = _apply(cast("Mapping[str, Any]", case["mutate"]))

    with pytest.raises(expected_error) as caught:
        open_envelope(
            deserialize_envelope(stored),
            cast("Any", expected_aad),
            keys,
        )
    assert not isinstance(caught.value, other), case["description"]


def test_the_vector_still_pins_what_it_was_written_to_pin() -> None:
    assert {c["name"] for c in VECTOR["cases"]} >= {"sealed_v1", "rewrapped_v2"}
    assert {c["name"] for c in VECTOR["mustReject"]} >= {
        "corrupted_ciphertext",
        "forged_kek_version",
        "rewritten_aad_tenant",
    }
    # The AAD is deliberately awkward — non-ASCII and astral — so the case
    # exercises the length-prefixed encoding rather than pure ASCII.
    assert any(ord(ch) > 0x7F for ch in AAD.tenant_id)
    assert any(ord(ch) > 0xFFFF for ch in AAD.credential_binding_id)


def test_a_wrong_seed_cannot_open_the_committed_envelope() -> None:
    """Otherwise every assertion above would be satisfied by a wrapper that ignores its key."""
    spec = cast("Mapping[str, Any]", VECTOR["wrapper"])
    wrong = InMemoryKeyWrapper(kek_id=cast("str", spec["kekId"]), dev_seed=b"not-the-seed")
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(deserialize_envelope(_case("sealed_v1")["stored"]), AAD, wrong)
