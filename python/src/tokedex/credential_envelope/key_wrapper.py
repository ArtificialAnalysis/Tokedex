"""The KMS port. Port of ``credential-envelope/src/key-wrapper.ts``.

This is the ONLY seam between the envelope core and a key-management service.
AWS KMS maps one-to-one: :meth:`KeyWrapper.generate_data_key` is
``GenerateDataKey`` (mint + wrap in one call, ``EncryptionContext`` = the map
below) and :meth:`KeyWrapper.unwrap_data_key` is ``Decrypt`` with the same
context. A local-file or in-memory implementation satisfies the same contract, so
nothing above this line knows which one it is talking to.

────────────────────────────────────────────────────────────────────────────
WHY THIS PORT IS SYNCHRONOUS AND THE TYPESCRIPT ONE IS NOT.

A recorded, deliberate divergence in API SHAPE — not in behaviour. Nothing
observable about the bytes, the ordering, or the failure modes changes.

TypeScript's core is ``async`` because its only crypto (WebCrypto ``subtle``) is
promise-based and its AWS SDK is promise-based; it has no choice. In Python the
same three inputs point the other way:

* ``cryptography`` (the AEAD) is synchronous;
* ``boto3``, the canonical AWS KMS client for Python, is synchronous;
* the call sites this has to wire into — ``gateway/control_plane/store.py`` and
  ``control_plane/operations.py`` — are entirely synchronous today, and the boot
  resolve path is not running inside an event loop at all.

Making the core ``async`` would therefore add an event loop to a sync boot path
in order to call two sync libraries. An async caller that needs it can reach for
``asyncio.to_thread``; the reverse (driving an async core from the sync boot
path) is the awkward direction.
────────────────────────────────────────────────────────────────────────────
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable

__all__ = [
    "GeneratedDataKey",
    "KeyWrapper",
    "RewrappedDataKey",
    "RotatingKeyWrapper",
    "supports_rewrap",
]


@dataclass(frozen=True)
class GeneratedDataKey:
    """A freshly minted DEK, in plaintext for immediate use and wrapped for storage."""

    #: The freshly minted DEK, 256 bits.
    #:
    #: A ``bytearray`` rather than ``bytes`` SO IT CAN BE ZEROIZED — see
    #: :func:`.._crypto.zeroize`. TypeScript additionally accepts a
    #: non-extractable ``CryptoKey`` here for implementations that can avoid
    #: exposing raw material; Python has no equivalent handle, so raw bytes are
    #: the only form. This value must never be logged, stored, or serialized.
    plaintext_key: bytearray = field(repr=False)
    #: ``Encrypt_KEK(DEK)`` — ciphertext, safe to store beside the record.
    wrapped_key: bytes
    #: Which key wrapped it (an AWS key ARN in the KMS implementation).
    kek_id: str
    #: Which rotation generation of that key — drives the lazy re-wrap walk.
    kek_version: int


@dataclass(frozen=True)
class RewrappedDataKey:
    """The result of moving a wrapped DEK onto the current KEK generation."""

    wrapped_key: bytes
    kek_id: str
    kek_version: int


@runtime_checkable
class KeyWrapper(Protocol):
    """Mint and unwrap DEKs under a KEK the caller never sees."""

    def generate_data_key(self, encryption_context: Mapping[str, str]) -> GeneratedDataKey:
        """Mint a fresh 256-bit DEK, returned both in plaintext and wrapped.

        The implementation MUST bind its OWN kek id/version into the encryption
        context it actually wraps under — use
        :func:`~.aad.with_kek_identity` — and report the same values back, so
        that an envelope cannot later lie about which key wrapped it.
        """
        ...

    def unwrap_data_key(self, wrapped: bytes, encryption_context: Mapping[str, str]) -> bytearray:
        """Unwrap a stored DEK.

        The context arrives fully formed (AAD fields PLUS the kek identity the
        envelope CLAIMS) and MUST be used VERBATIM: any difference from the
        wrap-time context — a swapped row, a forged version — has to fail.
        """
        ...


@runtime_checkable
class RotatingKeyWrapper(KeyWrapper, Protocol):
    """A :class:`KeyWrapper` that can also re-wrap — the rotation walk's primitive."""

    def rewrap_data_key(
        self,
        wrapped: bytes,
        source_context: Mapping[str, str],
        base_context: Mapping[str, str],
    ) -> RewrappedDataKey:
        """Move an already-wrapped DEK onto the CURRENT KEK generation.

        ``source_context`` is the context the DEK was wrapped under (AAD fields +
        the KEK identity the envelope claims). ``base_context`` is the AAD-derived
        context WITHOUT any KEK identity; the implementation stamps its own
        current identity onto it with :func:`~.aad.with_kek_identity` and reports
        back what it used.

        Modelled on AWS KMS ``ReEncrypt``, which decrypts under the source key and
        re-encrypts under the destination key inside the HSM — so on that
        implementation the plaintext DEK never leaves the KMS during a rotation.
        """
        ...


def supports_rewrap(wrapper: KeyWrapper) -> bool:
    """Whether ``wrapper`` implements the optional re-wrap half of the port.

    A plain ``isinstance(wrapper, RotatingKeyWrapper)`` would be the obvious
    spelling and is the WRONG one: ``runtime_checkable`` protocols check only
    that the attribute NAMES exist, and :class:`RotatingKeyWrapper` inherits
    :class:`KeyWrapper`'s two names, so the check reduces to the same
    ``hasattr`` anyway while reading as though it verified signatures. Spelled
    out here so nobody "tightens" it into something that looks stronger than it
    is.
    """
    return callable(getattr(wrapper, "rewrap_data_key", None))
