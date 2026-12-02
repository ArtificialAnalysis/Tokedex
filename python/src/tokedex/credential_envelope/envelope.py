"""Envelope encryption — the credential store path and lease path, minus the I/O.

Port of ``credential-envelope/src/envelope.ts``. TypeScript is canon.

One fresh 256-bit DEK per record limits exposure to one credential; see
spec/credential-envelopes.md. AES-256-GCM with a fresh 12-byte nonce, the five
AAD fields welded into the ciphertext, the same five plus the KEK identity welded
into the DEK wrap. Nothing here touches a database, a network, or a file: seal
in, envelope out — so "no partial writes on failure" is structural rather than
something callers have to remember.

THE STORED FORM IS A CROSS-LANGUAGE CONTRACT. :func:`serialize_envelope` emits
the same camelCase JSON shape as the TypeScript ``StoredEnvelope``, and
:func:`deserialize_envelope` reads it, so an envelope written by the TS gateway
opens here and vice versa. That round trip is not asserted by reasoning — the
suite seals in TypeScript and opens the resulting JSON in Python.
"""

from __future__ import annotations

import base64
import binascii
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from typing import Any, TypeVar, cast

from ._crypto import (
    AeadAuthenticationError,
    aes_gcm_decrypt,
    aes_gcm_encrypt,
    random_bytes,
    zeroize,
)
from .aad import (
    EnvelopeAad,
    aad_wire_values,
    assert_aad_equals,
    canonicalize_aad,
    encryption_context_from_aad,
    validate_aad,
    with_kek_identity,
)
from .errors import (
    EnvelopeAadMismatchError,
    EnvelopeDecryptionError,
    EnvelopeSchemaError,
    KeyWrapperError,
    RewrapUnsupportedError,
    is_data_key_not_authentic_error,
)
from .key_wrapper import KeyWrapper, RewrappedDataKey, RotatingKeyWrapper, supports_rewrap

__all__ = [
    "DEK_BYTES",
    "ENVELOPE_ALGORITHM",
    "ENVELOPE_SCHEMA_VERSION",
    "NONCE_BYTES",
    "Base64DecodeError",
    "Envelope",
    "bytes_to_base64",
    "base64_to_bytes",
    "deserialize_envelope",
    "open_envelope",
    "rewrap_envelope",
    "seal_envelope",
    "serialize_envelope",
]

ENVELOPE_SCHEMA_VERSION = 1
ENVELOPE_ALGORITHM = "AES-256-GCM"
DEK_BYTES = 32  # 256-bit
NONCE_BYTES = 12  # GCM's nominal IV size — never reused; per-record DEKs make reuse moot

_T = TypeVar("_T")


class Base64DecodeError(EnvelopeSchemaError):
    """A stored blob is not valid base64.

    A subclass of :class:`~.errors.EnvelopeSchemaError` (TS keeps it standalone)
    so that "this stored row is malformed" is one catchable category here. It is
    still its own type, so a caller that wants to tell a corrupt blob from a bad
    field can.
    """

    def __init__(self, field: str) -> None:
        super().__init__(f"{field} is not valid base64.")
        self.field = field


@dataclass(frozen=True)
class Envelope:
    """The in-memory envelope.

    Mirrors spec/credential-envelopes.md's stored form, except that the three opaque
    blobs are bytes rather than base64 — base64 belongs to the storage boundary
    (:func:`serialize_envelope`), not to the value you hold in RAM.

    Deliberately absent: the plaintext credential, the raw DEK, and any
    operational field. Deliberately NOT given a custom ``__str__``/``__repr__``
    hook: nothing on this type is secret, but adding stringification hooks to
    crypto types is how secret-adjacent objects end up in logs, so the package
    declines the habit. (The dataclass ``__repr__`` prints only these fields,
    none of which is secret.)
    """

    schema_version: int
    ciphertext: bytes
    nonce: bytes
    algorithm: str
    wrapped_dek: bytes
    kek_id: str
    kek_version: int
    aad: EnvelopeAad
    created_at: str
    #: Set by :func:`rewrap_envelope` when a KEK rotation re-wraps the DEK.
    rewrapped_at: str | None = None


# ── seal / open / rewrap ─────────────────────────────────────────────────────


def seal_envelope(secret: bytes, aad: EnvelopeAad, wrapper: KeyWrapper) -> Envelope:
    """Encrypt one credential.

    ``secret`` is the caller's plaintext (a provider API key). It is read once and
    never retained; the caller owns zeroing its own copy. On ANY failure —
    wrapper unreachable, denied, bad input — this raises and no envelope exists,
    so there is nothing half-written to clean up.
    """
    validated = validate_aad(aad)
    _assert_schema_version(validated.schema_version)
    # Runtime-checked despite the annotation: the overwhelmingly likely mistake
    # here is passing the credential as a `str`, which would otherwise reach
    # AES-GCM and fail with a much less useful message — and `str` is exactly
    # what a caller reading a key out of config has in hand.
    if not isinstance(secret, bytes | bytearray):  # pyright: ignore[reportUnnecessaryIsInstance]
        raise EnvelopeSchemaError("secret must be bytes.")

    generated = _call_wrapper(
        lambda: wrapper.generate_data_key(encryption_context_from_aad(validated)),
        "mint a data key",
    )
    kek_id = _assert_non_empty_string(generated.kek_id, "kekId")
    kek_version = _assert_version(generated.kek_version, "kekVersion")

    dek = generated.plaintext_key
    try:
        if len(dek) != DEK_BYTES:
            raise EnvelopeSchemaError(
                f"Data key must be {DEK_BYTES} bytes (AES-256), got {len(dek)}."
            )
        nonce = bytes(random_bytes(NONCE_BYTES))
        ciphertext = aes_gcm_encrypt(dek, nonce, bytes(secret), canonicalize_aad(validated))
        return Envelope(
            schema_version=ENVELOPE_SCHEMA_VERSION,
            ciphertext=ciphertext,
            nonce=nonce,
            algorithm=ENVELOPE_ALGORITHM,
            wrapped_dek=generated.wrapped_key,
            kek_id=kek_id,
            kek_version=kek_version,
            aad=validated,
            created_at=_now_iso8601(),
            rewrapped_at=None,
        )
    finally:
        # Best-effort erasure of the plaintext DEK the wrapper handed us; see
        # `zeroize` for what that does and does not promise.
        zeroize(dek)


def open_envelope(envelope: Envelope, expected_aad: EnvelopeAad, wrapper: KeyWrapper) -> bytes:
    """Decrypt one credential.

    ``expected_aad`` is the identity the CALLER believes this row has
    (reconstructed from its own columns) — not the identity the envelope asserts.
    The two are compared before any crypto runs, and the same bytes then have to
    satisfy AES-GCM, so a rewritten ``aad`` block fails just as hard as a swapped
    ciphertext.
    """
    validated = validate_aad(expected_aad)
    _assert_envelope_shape(envelope)
    # ORDER IS LOAD-BEARING: shape and AAD are checked BEFORE the wrapper is
    # touched, so a mismatch costs ZERO KMS calls. Two consequences worth
    # keeping: the KMS cannot be used as a tampering oracle (probing rows
    # generates no Decrypt calls to observe, and no CloudTrail noise to hide in),
    # and a probe costs the operator nothing in spend or rate limit. Do not
    # "optimise" this by unwrapping first — a failed decrypt would be the same
    # answer at a price.
    assert_aad_equals(envelope.aad, validated, EnvelopeAadMismatchError)

    # The context is built from what the envelope CLAIMS its wrapping key is, so
    # a forged kekId/kekVersion asks the KMS to unwrap under a context the wrap
    # was never made under.
    context = with_kek_identity(
        encryption_context_from_aad(validated), envelope.kek_id, envelope.kek_version
    )
    dek = _call_wrapper(
        lambda: wrapper.unwrap_data_key(envelope.wrapped_dek, context), "unwrap the data key"
    )
    try:
        if len(dek) != DEK_BYTES:
            raise EnvelopeSchemaError(
                f"Data key must be {DEK_BYTES} bytes (AES-256), got {len(dek)}."
            )
        return aes_gcm_decrypt(
            dek, envelope.nonce, envelope.ciphertext, canonicalize_aad(validated)
        )
    except AeadAuthenticationError as cause:
        raise EnvelopeDecryptionError() from cause
    finally:
        zeroize(dek)


def rewrap_envelope(envelope: Envelope, wrapper: KeyWrapper) -> Envelope:
    """KEK rotation, the cheap way.

    Move the wrapped DEK from the key the envelope names onto the wrapper's
    CURRENT key, then update two fields plus ``rewrapped_at``. The credential
    ciphertext and nonce are carried across byte-identically — that is what makes
    the rotation walk (``WHERE kek_version < ?``) a metadata update instead of a
    re-encrypt of every customer credential.

    The DEK moves through ``rewrap_data_key``, not through unwrap-then-wrap here,
    so on a real KMS the plaintext DEK never crosses back into our process during
    a rotation, and the credential plaintext is never involved at all.
    """
    _assert_envelope_shape(envelope)
    validated = validate_aad(envelope.aad)
    if not supports_rewrap(wrapper):
        raise RewrapUnsupportedError()
    rotating = cast("RotatingKeyWrapper", wrapper)

    source_context = with_kek_identity(
        encryption_context_from_aad(validated), envelope.kek_id, envelope.kek_version
    )
    base_context = encryption_context_from_aad(validated)
    rewrapped: RewrappedDataKey = _call_wrapper(
        lambda: rotating.rewrap_data_key(envelope.wrapped_dek, source_context, base_context),
        "re-wrap the data key onto the current KEK",
    )
    following = replace(
        envelope,
        wrapped_dek=rewrapped.wrapped_key,
        kek_id=_assert_non_empty_string(rewrapped.kek_id, "kekId"),
        kek_version=_assert_version(rewrapped.kek_version, "kekVersion"),
        rewrapped_at=_now_iso8601(),
    )
    _assert_ciphertext_unchanged(envelope, following)
    return following


def _assert_ciphertext_unchanged(before: Envelope, after: Envelope) -> None:
    """A re-wrap that altered the credential ciphertext would mean the rotation walk
    is quietly re-encrypting data — a correctness and cost bug, and a sign the
    wrapper is doing something other than what it claims. Cheap to check, so check.
    """
    if before.ciphertext != after.ciphertext or before.nonce != after.nonce:
        raise EnvelopeSchemaError("Re-wrap must not alter the credential ciphertext or nonce.")


# ── storage boundary ─────────────────────────────────────────────────────────


def serialize_envelope(envelope: Envelope) -> dict[str, Any]:
    """The storage form: §9's JSON, base64 for the blobs, safe for a JSON column.

    Keys are camelCase and match the TypeScript ``StoredEnvelope`` EXACTLY. This
    is a wire format shared with the other two ports, not a Python-side detail.
    """
    _assert_envelope_shape(envelope)
    return {
        "schemaVersion": envelope.schema_version,
        "ciphertext": bytes_to_base64(envelope.ciphertext),
        "nonce": bytes_to_base64(envelope.nonce),
        "algorithm": envelope.algorithm,
        "wrappedDek": bytes_to_base64(envelope.wrapped_dek),
        "kekId": envelope.kek_id,
        "kekVersion": envelope.kek_version,
        "aad": dict(aad_wire_values(envelope.aad)),
        "createdAt": envelope.created_at,
        "rewrappedAt": envelope.rewrapped_at,
    }


def deserialize_envelope(stored: Mapping[str, Any]) -> Envelope:
    """Rebuild an :class:`Envelope` from the stored JSON shape.

    Every field is validated here rather than trusted, because this is where
    attacker-controllable storage enters the process.
    """
    # The annotation is a promise made by the CALLER; this function's whole job
    # is that the promise is not trusted. `json.loads` of a tampered row yields
    # a list, a string, or None just as easily as a mapping.
    if not isinstance(stored, Mapping):  # pyright: ignore[reportUnnecessaryIsInstance]
        raise EnvelopeSchemaError("Stored envelope must be an object.")
    values = stored

    algorithm = values.get("algorithm")
    if algorithm != ENVELOPE_ALGORITHM:
        raise EnvelopeSchemaError(
            f"Unsupported envelope algorithm {algorithm!r}; expected {ENVELOPE_ALGORITHM}."
        )
    rewrapped_at = values.get("rewrappedAt")
    if rewrapped_at is not None and not isinstance(rewrapped_at, str):
        raise EnvelopeSchemaError("Envelope rewrappedAt must be an ISO-8601 string or null.")
    created_at = values.get("createdAt")
    if not isinstance(created_at, str) or created_at == "":
        raise EnvelopeSchemaError("Envelope createdAt must be a non-empty ISO-8601 string.")
    schema_version = values.get("schemaVersion")
    _assert_schema_version(schema_version)

    envelope = Envelope(
        schema_version=cast("int", schema_version),
        ciphertext=base64_to_bytes(values.get("ciphertext"), "ciphertext"),
        nonce=base64_to_bytes(values.get("nonce"), "nonce"),
        algorithm=ENVELOPE_ALGORITHM,
        wrapped_dek=base64_to_bytes(values.get("wrappedDek"), "wrappedDek"),
        kek_id=_assert_non_empty_string(values.get("kekId"), "kekId"),
        kek_version=_assert_version(values.get("kekVersion"), "kekVersion"),
        aad=validate_aad(cast("Mapping[str, object]", values.get("aad"))),
        created_at=created_at,
        rewrapped_at=rewrapped_at,
    )
    _assert_envelope_shape(envelope)
    return envelope


def bytes_to_base64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def base64_to_bytes(text: object, field: str = "value") -> bytes:
    """Strict base64 decode.

    ``validate=True`` so that stray characters are an ERROR rather than silently
    skipped — Python's default would discard anything outside the alphabet, which
    would let two different stored strings decode to the same ciphertext.
    """
    if not isinstance(text, str):
        raise Base64DecodeError(field)
    try:
        return base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError) as error:
        raise Base64DecodeError(field) from error


# ── internals ────────────────────────────────────────────────────────────────


def _now_iso8601() -> str:
    """Millisecond-precision UTC with a ``Z`` suffix — TypeScript's ``toISOString``.

    Matched deliberately: ``createdAt`` is not bound into the AAD, but it IS in
    the shared stored shape, and two ports writing visibly different timestamp
    spellings into the same column is the kind of drift that gets "fixed" later
    by whichever reader is stricter.
    """
    now = datetime.now(UTC)
    return f"{now.strftime('%Y-%m-%dT%H:%M:%S')}.{now.microsecond // 1000:03d}Z"


def _assert_envelope_shape(envelope: Envelope) -> None:
    # Same reason as `deserialize_envelope`: a dataclass annotation is not a
    # runtime guarantee, and this is the one gate every crypto path runs through.
    if not isinstance(envelope, Envelope):  # pyright: ignore[reportUnnecessaryIsInstance]
        raise EnvelopeSchemaError("Envelope must be an Envelope.")
    _assert_schema_version(envelope.schema_version)
    if envelope.algorithm != ENVELOPE_ALGORITHM:
        raise EnvelopeSchemaError(
            f"Unsupported envelope algorithm {envelope.algorithm!r}; expected {ENVELOPE_ALGORITHM}."
        )
    for field, value in (
        ("ciphertext", envelope.ciphertext),
        ("nonce", envelope.nonce),
        ("wrappedDek", envelope.wrapped_dek),
    ):
        if len(value) == 0:
            raise EnvelopeSchemaError(f"Envelope {field} must be non-empty bytes.")
    if len(envelope.nonce) != NONCE_BYTES:
        raise EnvelopeSchemaError(
            f"Envelope nonce must be {NONCE_BYTES} bytes, got {len(envelope.nonce)}."
        )
    _assert_non_empty_string(envelope.kek_id, "kekId")
    _assert_version(envelope.kek_version, "kekVersion")
    if envelope.created_at == "":
        raise EnvelopeSchemaError("Envelope createdAt must be a non-empty ISO-8601 string.")
    aad = validate_aad(envelope.aad)
    if aad.schema_version != envelope.schema_version:
        raise EnvelopeSchemaError(
            f"Envelope schemaVersion {envelope.schema_version} disagrees with its AAD "
            f"schemaVersion {aad.schema_version}."
        )


def _assert_schema_version(version: object) -> None:
    if version != ENVELOPE_SCHEMA_VERSION or isinstance(version, bool):
        raise EnvelopeSchemaError(
            f"Unsupported envelope schemaVersion {version!r}; "
            f"this build understands {ENVELOPE_SCHEMA_VERSION}."
        )


def _assert_non_empty_string(value: object, field: str) -> str:
    if not isinstance(value, str) or value == "":
        raise EnvelopeSchemaError(f"Envelope {field} must be a non-empty string.")
    return value


def _assert_version(value: object, field: str) -> int:
    # `bool` is an `int` in Python; see aad.py's module docstring.
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise EnvelopeSchemaError(f"Envelope {field} must be a non-negative integer.")
    return value


def _call_wrapper(operation: Callable[[], _T], description: str) -> _T:
    """Funnel every call into the port so the caller can tell the two failure
    stories apart: "the KMS is down" (:class:`~.errors.KeyWrapperError` — retry,
    fail closed, serve from a warm lease) and "this wrapped DEK is not authentic
    under its claimed identity" (:class:`~.errors.DataKeyNotAuthenticError` —
    never retry, raise an alarm). The latter is passed through unchanged;
    anything else is transport.
    """
    try:
        return operation()
    except Exception as cause:
        if is_data_key_not_authentic_error(cause):
            raise
        raise KeyWrapperError(description) from cause
