"""Crypto primitives — the ONLY source of randomness and AEAD in this package.

Port of ``credential-envelope/src/webcrypto.ts``, with the one unavoidable
substitution: TypeScript has WebCrypto in every target runtime, and Python has no
AES in the standard library at all. So this package depends on ``cryptography``
(PyCA), the same library the rest of the Python ecosystem uses for AEAD, over
OpenSSL. Algorithms and parameters are identical to the canon — AES-256-GCM with
a 12-byte nonce and a 16-byte tag appended to the ciphertext, HKDF-SHA256 with an
empty salt — so the BYTES are unchanged; only the call site differs.

Randomness is :mod:`secrets` (``os.urandom``), never :mod:`random`.
"""

from __future__ import annotations

import secrets

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

__all__ = [
    "AeadAuthenticationError",
    "aes_gcm_decrypt",
    "aes_gcm_encrypt",
    "hkdf_sha256",
    "random_bytes",
    "sha256",
    "zeroize",
]


class AeadAuthenticationError(Exception):
    """AES-GCM tag check failed. Deliberately package-local.

    Callers translate this into the error that describes WHICH layer failed —
    :class:`~.errors.EnvelopeDecryptionError` for the credential ciphertext,
    :class:`~.errors.DataKeyNotAuthenticError` for a wrapped DEK — because those
    two are opposite operational stories even though the primitive failure is the
    same.
    """


def random_bytes(length: int) -> bytearray:
    """Cryptographically secure random bytes, mutable so they can be zeroized."""
    return bytearray(secrets.token_bytes(length))


def zeroize(buffer: bytearray | None) -> None:
    """Best-effort erasure of key material.

    HONEST LIMITS — this overwrites ONE buffer we hold a reference to. CPython
    can and does keep copies we cannot reach: ``cryptography`` copies the key
    into an OpenSSL context with no Python-visible handle, a ``bytes`` made from
    this buffer anywhere is immutable and uncollectable on demand, and there are
    no locked or non-swappable pages. Treat this as shortening the window, not
    closing it; the real containment is that plaintext key material exists only
    inside one call.

    This is why every DEK in this package is a ``bytearray`` and never ``bytes``:
    ``bytes`` is immutable, so a DEK typed as ``bytes`` could not be erased at
    all — the type is load-bearing, not incidental.
    """
    if buffer is not None:
        buffer[:] = b"\x00" * len(buffer)


def aes_gcm_encrypt(key: bytes | bytearray, nonce: bytes, plaintext: bytes, aad: bytes) -> bytes:
    """AES-256-GCM. Returns ciphertext with the 16-byte tag appended.

    Same layout as WebCrypto's ``subtle.encrypt``, so a ciphertext produced by
    the TypeScript canon is byte-compatible with this one.
    """
    return AESGCM(bytes(key)).encrypt(nonce, plaintext, aad)


def aes_gcm_decrypt(key: bytes | bytearray, nonce: bytes, ciphertext: bytes, aad: bytes) -> bytes:
    """AES-256-GCM open. Raises :class:`AeadAuthenticationError` on a tag mismatch."""
    try:
        return AESGCM(bytes(key)).decrypt(nonce, ciphertext, aad)
    except InvalidTag as error:
        raise AeadAuthenticationError("AES-GCM authentication failed.") from error


def hkdf_sha256(ikm: bytes | bytearray, info: bytes, length: int) -> bytearray:
    """HKDF-SHA256 with an EMPTY salt, matching the canon's WebCrypto parameters.

    An empty salt is fine here: the IKM is already 256 uniformly random bits.
    RFC 5869 says an absent salt is HashLen zero bytes, and HMAC pads any key
    shorter than the block size with zeros — so ``b""`` and 32 zero bytes are the
    same HMAC key, and this agrees with WebCrypto's ``salt: new Uint8Array(0)``
    whichever of the two it means. (Not left to reasoning alone: the
    cross-language test opens a TypeScript-sealed envelope with these bytes.)
    """
    return bytearray(
        HKDF(algorithm=hashes.SHA256(), length=length, salt=b"", info=info).derive(bytes(ikm))
    )


def sha256(data: bytes) -> bytearray:
    digest = hashes.Hash(hashes.SHA256())
    digest.update(data)
    return bytearray(digest.finalize())
