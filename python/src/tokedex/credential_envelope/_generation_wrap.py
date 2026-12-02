"""The DEK wrap/unwrap scheme shared by every LOCAL KeyWrapper.

``InMemoryKeyWrapper`` and ``FileKeyWrapper`` must produce BYTE-IDENTICAL wrapped
DEKs for the same (generation, context) — the TypeScript canon says so in as many
words ("Byte-for-byte the scheme ``InMemoryKeyWrapper`` uses, and deliberately
so") and then implements it twice, because the two live in separate npm packages
and the core one has to stay Cloudflare-Worker-safe. Python has no such
constraint, so the shared thing is SHARED. A comment promising two
implementations agree is exactly the sort of promise that quietly stops being
true; one function cannot drift from itself.

THE SCHEME, once:

* one wrapping key per (KEK generation, encryption context), via
  ``HKDF-SHA256(generation, salt=empty, info=canonical context)``;
* AES-256-GCM over the DEK with a fresh 12-byte nonce, the SAME canonical context
  bytes as additional data, and the nonce prefixed to the output.

The context is bound TWICE — through HKDF ``info`` and again as AEAD additional
data. Either alone would be enough to make a transplant fail; both make the
failure unambiguous rather than merely likely.

HKDF is the right tool because the context is neither secret nor uniformly
random, so it belongs in ``info`` and not in the key material.
"""

from __future__ import annotations

from collections.abc import Mapping

from ._crypto import (
    AeadAuthenticationError,
    aes_gcm_decrypt,
    aes_gcm_encrypt,
    hkdf_sha256,
    random_bytes,
    zeroize,
)
from .aad import canonicalize_encryption_context
from .envelope import DEK_BYTES
from .errors import DataKeyNotAuthenticError

__all__ = ["KEK_BYTES", "WRAP_NONCE_BYTES", "wrap_data_key", "unwrap_data_key_under"]

KEK_BYTES = 32
WRAP_NONCE_BYTES = 12


def wrap_data_key(
    generation: bytes | bytearray, dek: bytes | bytearray, context: Mapping[str, str]
) -> bytes:
    """``nonce || AES-256-GCM(HKDF(generation, info=context), dek, aad=context)``."""
    info = canonicalize_encryption_context(context)
    wrapping_key = hkdf_sha256(generation, info, KEK_BYTES)
    try:
        nonce = bytes(random_bytes(WRAP_NONCE_BYTES))
        return nonce + aes_gcm_encrypt(wrapping_key, nonce, bytes(dek), info)
    finally:
        zeroize(wrapping_key)


def unwrap_data_key_under(
    generation: bytes | bytearray, wrapped: bytes, context: Mapping[str, str]
) -> bytearray:
    """Reverse :func:`wrap_data_key`, or raise :class:`DataKeyNotAuthenticError`.

    The caller is responsible for having selected ``generation`` from the KEK
    identity the ENVELOPE CLAIMS — that is what makes a forged ``kekVersion``
    select a generation whose derived key cannot open this blob.
    """
    if len(wrapped) <= WRAP_NONCE_BYTES:
        raise DataKeyNotAuthenticError("Wrapped data key is truncated.")
    info = canonicalize_encryption_context(context)
    wrapping_key = hkdf_sha256(generation, info, KEK_BYTES)
    try:
        nonce, body = wrapped[:WRAP_NONCE_BYTES], wrapped[WRAP_NONCE_BYTES:]
        dek = bytearray(aes_gcm_decrypt(wrapping_key, nonce, body, info))
    except AeadAuthenticationError as cause:
        # Wrapped under a different context (another tenant, another binding,
        # another KEK generation) or simply corrupted — not authentic either way.
        raise DataKeyNotAuthenticError(
            "Wrapped data key failed authentication under this encryption context."
        ) from cause
    finally:
        zeroize(wrapping_key)
    if len(dek) != DEK_BYTES:
        zeroize(dek)
        raise DataKeyNotAuthenticError("Unwrapped data key has the wrong length.")
    return dek
