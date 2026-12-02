"""The Phase 1 negative suite, ported from ``envelope.test.ts``.

Every test here is a property the AWS KMS implementation must reproduce; none of
them needs AWS. Run entirely locally against the in-memory wrapper.

The point of the suite is the TRANSPLANT properties: an envelope is welded to its
identity at two independent layers (the AES-GCM AAD over the ciphertext, and the
encryption context over the DEK wrap), and each layer must reject a transplant on
its own.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import replace

import pytest

from tokedex.credential_envelope import (
    DEK_BYTES,
    NONCE_BYTES,
    Base64DecodeError,
    DataKeyNotAuthenticError,
    Envelope,
    EnvelopeAad,
    EnvelopeAadMismatchError,
    EnvelopeDecryptionError,
    EnvelopeSchemaError,
    GeneratedDataKey,
    InMemoryKeyWrapper,
    KeyWrapperError,
    RewrapUnsupportedError,
    bytes_to_base64,
    deserialize_envelope,
    encryption_context_from_aad,
    open_envelope,
    rewrap_envelope,
    seal_envelope,
    serialize_envelope,
    with_kek_identity,
)

ACME = EnvelopeAad(
    tenant_id="acme",
    credential_binding_id="b-123",
    provider_slot="openai/api-key",
    credential_version=7,
    schema_version=1,
)
GLOBEX = EnvelopeAad(
    tenant_id="globex",
    credential_binding_id="b-987",
    provider_slot="anthropic/api-key",
    credential_version=2,
    schema_version=1,
)
SECRET = b"sk-live-sentinel-0123456789-provider-key"


# ── test doubles ─────────────────────────────────────────────────────────────


class UnavailableWrapper:
    """Every call fails, the way a throttled or unreachable KMS behaves."""

    def generate_data_key(self, encryption_context: Mapping[str, str]) -> GeneratedDataKey:
        raise RuntimeError("KMS unreachable")

    def unwrap_data_key(self, wrapped: bytes, encryption_context: Mapping[str, str]) -> bytearray:
        raise RuntimeError("KMS unreachable")

    def rewrap_data_key(
        self,
        wrapped: bytes,
        source_context: Mapping[str, str],
        base_context: Mapping[str, str],
    ) -> object:
        raise RuntimeError("KMS unreachable")


class ContextBlindWrapper:
    """Ignores the encryption context entirely.

    A deliberately WEAKER wrapper than any real KMS, used to isolate the AES-GCM
    AAD layer in one test. Never a model for a real implementation. Note it has
    no ``rewrap_data_key``, which is also what makes it the double for the
    "wrapper cannot rotate" case.
    """

    _DEK = bytes([7]) * DEK_BYTES

    def generate_data_key(self, encryption_context: Mapping[str, str]) -> GeneratedDataKey:
        return GeneratedDataKey(
            plaintext_key=bytearray(self._DEK),
            wrapped_key=bytes(self._DEK),
            kek_id="urn:tokedex:context-blind-kek",
            kek_version=1,
        )

    def unwrap_data_key(self, wrapped: bytes, encryption_context: Mapping[str, str]) -> bytearray:
        return bytearray(self._DEK)


# ── seal / open ──────────────────────────────────────────────────────────────


def test_round_trips_a_credential_and_produces_a_section_9_shaped_envelope() -> None:
    wrapper = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, wrapper)

    assert envelope.schema_version == 1
    assert envelope.algorithm == "AES-256-GCM"
    assert len(envelope.nonce) == NONCE_BYTES
    assert envelope.aad == ACME
    assert envelope.kek_id == wrapper.kek_id
    assert envelope.kek_version == 1
    assert envelope.rewrapped_at is None
    assert envelope.created_at.endswith("Z")
    assert envelope.created_at[4] == "-" and envelope.created_at[10] == "T"

    assert open_envelope(envelope, ACME, wrapper) == SECRET


def test_never_leaves_the_plaintext_credential_anywhere_in_the_stored_form() -> None:
    wrapper = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, wrapper)
    stored = serialize_envelope(envelope)

    # ABSENCE half — the leak scan, the local half of the sentinel sweep.
    sentinel = SECRET.decode()
    surfaces = [
        json.dumps(stored),
        repr(envelope),
        str(envelope),
        bytes_to_base64(envelope.ciphertext),
    ]
    for surface in surfaces:
        assert sentinel not in surface
        assert bytes_to_base64(SECRET) not in surface
        assert SECRET.hex() not in surface

    # PRESENCE half, over the SAME subject — an absence assertion alone would
    # pass just as well against an envelope of the wrong secret, or of nothing.
    # The round trip is lossless and yields exactly the byte string we sealed.
    reopened = open_envelope(deserialize_envelope(json.loads(json.dumps(stored))), ACME, wrapper)
    assert reopened == SECRET


def test_rejects_a_transplanted_ciphertext_in_both_directions() -> None:
    wrapper = InMemoryKeyWrapper()
    acme = seal_envelope(SECRET, ACME, wrapper)
    globex = seal_envelope(b"sk-globex-key", GLOBEX, wrapper)

    # Tenant B's ciphertext dropped into tenant A's row (and vice versa): the DEK
    # unwraps — it is A's own row — but the ciphertext is not authentic under A's
    # DEK and AAD.
    with pytest.raises(EnvelopeDecryptionError):
        open_envelope(replace(acme, ciphertext=globex.ciphertext), ACME, wrapper)
    with pytest.raises(EnvelopeDecryptionError):
        open_envelope(replace(globex, ciphertext=acme.ciphertext), GLOBEX, wrapper)


def test_rejects_a_transplanted_wrapped_dek() -> None:
    wrapper = InMemoryKeyWrapper()
    acme = seal_envelope(SECRET, ACME, wrapper)
    globex = seal_envelope(b"sk-globex-key", GLOBEX, wrapper)

    # The wrap layer is welded to the same identity, so B's DEK cannot be
    # unwrapped while claiming to be A.
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(replace(acme, wrapped_dek=globex.wrapped_dek), ACME, wrapper)
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(replace(globex, wrapped_dek=acme.wrapped_dek), GLOBEX, wrapper)


@pytest.mark.parametrize(
    "mutation",
    [
        {"tenant_id": "acme-eu"},
        {"credential_binding_id": "b-124"},
        {"provider_slot": "openai/admin-key"},
        {"credential_version": 8},
        {"schema_version": 2},
    ],
    ids=["tenantId", "credentialBindingId", "providerSlot", "credentialVersion", "schemaVersion"],
)
def test_rejects_an_expectation_differing_in_any_single_aad_field(
    mutation: Mapping[str, object],
) -> None:
    wrapper = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, wrapper)
    with pytest.raises(EnvelopeAadMismatchError):
        open_envelope(envelope, replace(ACME, **mutation), wrapper)  # type: ignore[arg-type]


def test_rejects_an_envelope_whose_aad_block_was_rewritten_to_match_the_expectation() -> None:
    wrapper = InMemoryKeyWrapper()
    acme = seal_envelope(SECRET, ACME, wrapper)
    # Attacker edits the row's identity columns so the equality check passes. The
    # DEK was wrapped under ACME's encryption context, so the unwrap fails.
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(replace(acme, aad=GLOBEX), GLOBEX, wrapper)


def test_rejects_a_rewritten_aad_on_the_aes_gcm_layer_alone_with_no_help_from_the_wrapper() -> None:
    # A context-blind wrapper (hands back the same DEK for any context) strips
    # away the KMS half of the binding, leaving only the ciphertext's own AAD. It
    # still fails — the two layers are independently protective.
    wrapper = ContextBlindWrapper()
    acme = seal_envelope(SECRET, ACME, wrapper)

    assert open_envelope(acme, ACME, wrapper) == SECRET
    with pytest.raises(EnvelopeDecryptionError):
        open_envelope(replace(acme, aad=GLOBEX), GLOBEX, wrapper)


def test_rejects_an_envelope_that_lies_about_its_kek_version_or_kek_id() -> None:
    wrapper = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, wrapper)
    wrapper.rotate_kek()  # so version 2 exists and is a plausible lie

    for lie in (
        replace(envelope, kek_version=2),
        replace(envelope, kek_version=99),
        replace(envelope, kek_id="urn:tokedex:in-memory-kek:someone-elses"),
    ):
        with pytest.raises(DataKeyNotAuthenticError):
            open_envelope(lie, ACME, wrapper)
    # …and the untouched envelope still opens, so the lie is what failed.
    assert open_envelope(envelope, ACME, wrapper) == SECRET


def test_rejects_a_flipped_byte_anywhere_in_the_ciphertext() -> None:
    wrapper = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, wrapper)
    for index in (0, len(envelope.ciphertext) // 2, len(envelope.ciphertext) - 1):
        flipped = bytearray(envelope.ciphertext)
        flipped[index] ^= 0x01
        with pytest.raises(EnvelopeDecryptionError):
            open_envelope(replace(envelope, ciphertext=bytes(flipped)), ACME, wrapper)


def test_rejects_a_flipped_byte_in_the_nonce_or_the_wrapped_dek() -> None:
    wrapper = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, wrapper)

    nonce = bytearray(envelope.nonce)
    nonce[0] ^= 0x01
    with pytest.raises(EnvelopeDecryptionError):
        open_envelope(replace(envelope, nonce=bytes(nonce)), ACME, wrapper)

    wrapped = bytearray(envelope.wrapped_dek)
    wrapped[-1] ^= 0x01
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(replace(envelope, wrapped_dek=bytes(wrapped)), ACME, wrapper)


def test_mints_a_unique_nonce_and_a_unique_dek_for_every_seal() -> None:
    wrapper = InMemoryKeyWrapper()
    nonces: set[bytes] = set()
    deks: set[bytes] = set()
    runs = 200

    for index in range(runs):
        aad = replace(ACME, credential_binding_id=f"b-{index}")
        envelope = seal_envelope(SECRET, aad, wrapper)
        nonces.add(envelope.nonce)
        # Recover the DEK through the port to prove uniqueness — the core never
        # exposes it, and the wrapper keeps no plaintext copy to inspect.
        context = with_kek_identity(
            encryption_context_from_aad(aad), envelope.kek_id, envelope.kek_version
        )
        dek = wrapper.unwrap_data_key(envelope.wrapped_dek, context)
        assert len(dek) == DEK_BYTES
        deks.add(bytes(dek))

    assert len(nonces) == runs, "nonce reuse detected"
    assert len(deks) == runs, "DEK reuse detected"


def test_the_dek_the_wrapper_handed_over_is_zeroized_after_a_seal() -> None:
    """The core must not leave key material live in a buffer it was lent."""
    handed_out: list[bytearray] = []
    inner = InMemoryKeyWrapper()

    class RecordingWrapper:
        def generate_data_key(self, encryption_context: Mapping[str, str]) -> GeneratedDataKey:
            generated = inner.generate_data_key(encryption_context)
            handed_out.append(generated.plaintext_key)
            return generated

        def unwrap_data_key(
            self, wrapped: bytes, encryption_context: Mapping[str, str]
        ) -> bytearray:
            unwrapped = inner.unwrap_data_key(wrapped, encryption_context)
            handed_out.append(unwrapped)
            return unwrapped

    wrapper = RecordingWrapper()
    envelope = seal_envelope(SECRET, ACME, wrapper)
    assert open_envelope(envelope, ACME, wrapper) == SECRET

    assert len(handed_out) == 2, "both the seal and the open borrowed a DEK"
    for dek in handed_out:
        assert bytes(dek) == bytes(DEK_BYTES), "a borrowed DEK was left live in memory"


# ── rewrap ───────────────────────────────────────────────────────────────────


def test_rewrap_moves_the_dek_leaves_ciphertext_identical_and_keeps_both_openable() -> None:
    wrapper = InMemoryKeyWrapper()
    original = seal_envelope(SECRET, ACME, wrapper)
    assert original.kek_version == 1

    assert wrapper.rotate_kek() == 2

    # Before the walk reaches it, a v1 envelope still opens — old generations are
    # retained, exactly as a KMS retains backing keys for decrypt.
    assert open_envelope(original, ACME, wrapper) == SECRET

    rewrapped = rewrap_envelope(original, wrapper)
    assert rewrapped.kek_version == 2
    assert rewrapped.kek_id == original.kek_id  # rotation bumps the version, not the identity
    assert rewrapped.rewrapped_at is not None
    assert rewrapped.ciphertext == original.ciphertext  # customer data untouched
    assert rewrapped.nonce == original.nonce
    assert rewrapped.wrapped_dek != original.wrapped_dek  # …but the wrap moved
    assert rewrapped.aad == original.aad
    assert rewrapped.created_at == original.created_at

    assert open_envelope(rewrapped, ACME, wrapper) == SECRET
    # The pre-rewrap row is still valid too — a rotation walk is not atomic, and
    # a mid-walk reader must not break.
    assert open_envelope(original, ACME, wrapper) == SECRET


def test_still_refuses_a_transplant_after_a_rewrap() -> None:
    wrapper = InMemoryKeyWrapper()
    sealed = seal_envelope(SECRET, ACME, wrapper)
    wrapper.rotate_kek()
    acme = rewrap_envelope(sealed, wrapper)
    globex = seal_envelope(b"sk-globex-key", GLOBEX, wrapper)

    with pytest.raises(EnvelopeDecryptionError):
        open_envelope(replace(acme, ciphertext=globex.ciphertext), ACME, wrapper)
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(replace(acme, wrapped_dek=globex.wrapped_dek), ACME, wrapper)


def test_refuses_to_rewrap_through_a_wrapper_that_cannot_rotate() -> None:
    wrapper = ContextBlindWrapper()  # no rewrap_data_key
    envelope = seal_envelope(SECRET, ACME, wrapper)
    with pytest.raises(RewrapUnsupportedError):
        rewrap_envelope(envelope, wrapper)


# ── key wrapper failures ─────────────────────────────────────────────────────


def test_fails_closed_when_the_wrapper_cannot_mint_a_dek() -> None:
    with pytest.raises(KeyWrapperError) as caught:
        seal_envelope(SECRET, ACME, UnavailableWrapper())
    assert "mint a data key" in str(caught.value)
    assert "KMS unreachable" in str(caught.value.__cause__)


def test_fails_closed_when_the_wrapper_cannot_unwrap_a_dek() -> None:
    good = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, good)

    with pytest.raises(KeyWrapperError) as caught:
        open_envelope(envelope, ACME, UnavailableWrapper())
    assert "unwrap the data key" in str(caught.value)
    # The envelope is unharmed: a KMS outage is not data loss.
    assert open_envelope(envelope, ACME, good) == SECRET


def test_tells_an_unavailable_kms_apart_from_an_inauthentic_wrapped_dek() -> None:
    # Same fail-closed outcome, deliberately different types: one is retryable
    # and one is an alarm. A caller that cannot distinguish them either retries a
    # tampered row forever or pages someone for a transient outage.
    good = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, good)

    with pytest.raises(KeyWrapperError) as outage:
        open_envelope(envelope, ACME, UnavailableWrapper())
    assert not isinstance(outage.value, DataKeyNotAuthenticError)

    with pytest.raises(DataKeyNotAuthenticError) as tamper:
        open_envelope(replace(envelope, kek_version=42), ACME, good)
    assert not isinstance(tamper.value, KeyWrapperError)


def test_still_recognises_an_authenticity_failure_from_a_different_copy_of_the_package() -> None:
    """The regression the ``name`` fallback exists for.

    Two copies of this module (a src-layout checkout beside an installed wheel, a
    vendored copy, a reloaded module) give two distinct classes, ``isinstance``
    returns False, and a transplant is reclassified as a retryable outage.
    """
    from tokedex.credential_envelope import is_data_key_not_authentic_error

    class DataKeyNotAuthenticError(Exception):  # noqa: N818 — mimics the foreign copy's name
        """Structurally identical error from 'another copy' of the package."""

    assert is_data_key_not_authentic_error(DataKeyNotAuthenticError("not authentic"))
    assert not is_data_key_not_authentic_error(RuntimeError("something else"))
    assert not is_data_key_not_authentic_error(None)

    class ForeignWrapper:
        def generate_data_key(self, encryption_context: Mapping[str, str]) -> GeneratedDataKey:
            raise DataKeyNotAuthenticError("not authentic")

        def unwrap_data_key(
            self, wrapped: bytes, encryption_context: Mapping[str, str]
        ) -> bytearray:
            raise DataKeyNotAuthenticError("not authentic")

    good = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, good)

    # Surfaced as-is, NOT re-wrapped into a KeyWrapperError.
    with pytest.raises(DataKeyNotAuthenticError) as caught:
        open_envelope(envelope, ACME, ForeignWrapper())
    assert not isinstance(caught.value, KeyWrapperError)


def test_fails_closed_when_the_wrapper_cannot_rewrap_during_rotation() -> None:
    good = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, good)
    with pytest.raises(KeyWrapperError):
        rewrap_envelope(envelope, UnavailableWrapper())
    assert open_envelope(envelope, ACME, good) == SECRET


# ── storage boundary ─────────────────────────────────────────────────────────


def test_deserialize_rejects_a_malformed_stored_envelope() -> None:
    wrapper = InMemoryKeyWrapper()
    stored = serialize_envelope(seal_envelope(SECRET, ACME, wrapper))

    def broken(**overrides: object) -> dict[str, object]:
        return {**stored, **overrides}

    for payload, expected in [
        (broken(algorithm="AES-128-GCM"), EnvelopeSchemaError),
        (broken(schemaVersion=2), EnvelopeSchemaError),
        (broken(schemaVersion="1"), EnvelopeSchemaError),
        (broken(ciphertext="not base64!!"), Base64DecodeError),
        (broken(nonce=bytes_to_base64(b"short")), EnvelopeSchemaError),
        (broken(kekId=""), EnvelopeSchemaError),
        (broken(kekVersion=-1), EnvelopeSchemaError),
        (broken(kekVersion=True), EnvelopeSchemaError),
        (broken(createdAt=""), EnvelopeSchemaError),
        (broken(rewrappedAt=7), EnvelopeSchemaError),
        (broken(aad={"tenantId": "acme"}), EnvelopeSchemaError),
        (broken(ciphertext=bytes_to_base64(b"")), EnvelopeSchemaError),
    ]:
        with pytest.raises(expected):
            deserialize_envelope(payload)


def test_serialize_round_trip_is_byte_exact() -> None:
    wrapper = InMemoryKeyWrapper()
    envelope = seal_envelope(SECRET, ACME, wrapper)
    again = deserialize_envelope(json.loads(json.dumps(serialize_envelope(envelope))))
    assert again == envelope


def test_the_stored_shape_uses_the_cross_language_camel_case_keys() -> None:
    """The stored form is a wire contract with the TS and Rust ports.

    Pinned by name: a snake_case key here would round-trip perfectly within
    Python and be unreadable by the gateway that wrote the row.
    """
    stored = serialize_envelope(seal_envelope(SECRET, ACME, InMemoryKeyWrapper()))
    assert set(stored) == {
        "schemaVersion",
        "ciphertext",
        "nonce",
        "algorithm",
        "wrappedDek",
        "kekId",
        "kekVersion",
        "aad",
        "createdAt",
        "rewrappedAt",
    }
    assert set(stored["aad"]) == {
        "credentialBindingId",
        "credentialVersion",
        "providerSlot",
        "schemaVersion",
        "tenantId",
    }
    # json.dumps must not choke on any value — it is stored in a JSON column.
    assert isinstance(json.dumps(stored), str)


def test_seal_rejects_a_non_bytes_secret_and_a_bad_schema_version() -> None:
    wrapper = InMemoryKeyWrapper()
    with pytest.raises(EnvelopeSchemaError):
        seal_envelope("a string, not bytes", ACME, wrapper)  # type: ignore[arg-type]
    with pytest.raises(EnvelopeSchemaError):
        seal_envelope(SECRET, replace(ACME, schema_version=2), wrapper)


def test_seal_rejects_a_wrapper_that_returns_a_wrong_length_dek() -> None:
    class ShortDekWrapper:
        def generate_data_key(self, encryption_context: Mapping[str, str]) -> GeneratedDataKey:
            return GeneratedDataKey(
                plaintext_key=bytearray(16), wrapped_key=b"x", kek_id="k", kek_version=1
            )

        def unwrap_data_key(
            self, wrapped: bytes, encryption_context: Mapping[str, str]
        ) -> bytearray:
            return bytearray(16)

    with pytest.raises(EnvelopeSchemaError):
        seal_envelope(SECRET, ACME, ShortDekWrapper())


def test_an_empty_secret_still_seals_and_opens() -> None:
    """A zero-length credential is not a special case: GCM still emits a tag."""
    wrapper = InMemoryKeyWrapper()
    envelope = seal_envelope(b"", ACME, wrapper)
    assert len(envelope.ciphertext) == 16, "the GCM tag alone"
    assert open_envelope(envelope, ACME, wrapper) == b""


def test_a_dev_seeded_wrapper_survives_a_restart() -> None:
    """The property the file KEK will have to have, proved on the seeded double."""
    seed = b"deterministic-dev-seed"
    first = InMemoryKeyWrapper(kek_id="urn:test:kek", dev_seed=seed)
    stored = serialize_envelope(seal_envelope(SECRET, ACME, first))

    del first  # the process "restarts"; nothing of the old wrapper survives
    second = InMemoryKeyWrapper(kek_id="urn:test:kek", dev_seed=seed)
    assert open_envelope(deserialize_envelope(stored), ACME, second) == SECRET

    # A DIFFERENT seed must not open it — otherwise the test above proves nothing.
    other = InMemoryKeyWrapper(kek_id="urn:test:kek", dev_seed=b"a-different-seed")
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(deserialize_envelope(stored), ACME, other)


def test_envelope_repr_does_not_leak_the_ciphertext_as_text() -> None:
    """Not a secret, but the reason the type declines stringification hooks."""
    envelope = seal_envelope(SECRET, ACME, InMemoryKeyWrapper())
    assert isinstance(envelope, Envelope)
    assert SECRET.decode() not in repr(envelope)
