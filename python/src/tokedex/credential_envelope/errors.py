"""Envelope failure modes. Port of ``credential-envelope/src/errors.ts``.

Every failure mode is its own type, and every one of them is a HARD failure.
There is no "close enough" path through this package: a mismatch anywhere — AAD,
encryption context, KEK identity, algorithm, schema — surfaces as a rejection,
never as a partially-trusted plaintext.

Error messages carry IDENTIFIERS only (tenant, binding, slot, versions). They
never carry plaintext secrets, DEK bytes, or ciphertext, because these strings
end up in logs and error responses.
"""

from __future__ import annotations

__all__ = [
    "DataKeyNotAuthenticError",
    "EnvelopeAadMismatchError",
    "EnvelopeDecryptionError",
    "EnvelopeError",
    "EnvelopeSchemaError",
    "KeyWrapperError",
    "RewrapUnsupportedError",
    "is_data_key_not_authentic_error",
]


class EnvelopeError(Exception):
    """Base for every envelope failure."""


class EnvelopeAadMismatchError(EnvelopeError):
    """The envelope's own ``aad`` block disagrees with the AAD the caller expected."""

    def __init__(self, field: str, expected: str, actual: str) -> None:
        super().__init__(
            f'Envelope AAD mismatch on "{field}": expected {expected}, envelope carries {actual}.'
        )
        self.field = field


class EnvelopeSchemaError(EnvelopeError):
    """Malformed input: bad field types, unsupported schema/algorithm, wrong sizes."""


class EnvelopeDecryptionError(EnvelopeError):
    """AES-GCM authentication failed.

    This is the transplant/tamper alarm: a swapped ciphertext, a swapped DEK, a
    rewritten AAD, or a flipped byte all land here.
    """

    def __init__(self, message: str | None = None) -> None:
        super().__init__(
            message
            or "Envelope decryption failed: the ciphertext is not authentic under this key and AAD."
        )


class RewrapUnsupportedError(EnvelopeError):
    """``rewrap_envelope`` was called on a wrapper with no ``rewrap_data_key``."""

    def __init__(self) -> None:
        super().__init__(
            "This KeyWrapper cannot re-wrap a data key: it does not implement rewrap_data_key()."
        )


class DataKeyNotAuthenticError(EnvelopeError):
    """The wrapped DEK is not authentic under the encryption context it was presented with.

    A swapped ``wrapped_dek`` column, a row moved between tenants, a forged
    ``kek_version``, a corrupted blob.

    SEPARATE FROM :class:`KeyWrapperError` ON PURPOSE. Both fail closed, but they
    are opposite operational stories and must not share a retry policy or an
    alarm. An unavailable KMS is transient — retry behind a warm lease. An
    inauthentic DEK means a stored row was rewritten: retrying is pointless and
    treating it as an outage buries the one signal that matters.
    """


class KeyWrapperError(EnvelopeError):
    """The KeyWrapper (KMS) could not mint or unwrap a DEK — unreachable, denied, throttled.

    Callers MUST treat this as fail-closed: no envelope was produced, nothing was
    stored.
    """

    def __init__(self, operation: str) -> None:
        super().__init__(f"Key wrapper failed to {operation}.")
        self.operation = operation


def is_data_key_not_authentic_error(error: object) -> bool:
    """Recognise an authenticity failure WITHOUT relying on ``isinstance`` alone.

    Mirrors the TS ``name`` fallback, and it is not idle mirroring here either: a
    module imported twice under two ``sys.modules`` keys (a src-layout checkout
    beside an installed wheel, a vendored copy, a reloaded module in a test
    harness) yields two distinct ``DataKeyNotAuthenticError`` classes. The
    ``isinstance`` check would then silently return False and a tamper alarm
    would be reclassified as a retryable outage — the exact failure this type was
    introduced to prevent, reintroduced by a packaging accident that no test of
    either copy would catch.
    """
    return isinstance(error, DataKeyNotAuthenticError) or (
        type(error).__name__ == "DataKeyNotAuthenticError"
    )
