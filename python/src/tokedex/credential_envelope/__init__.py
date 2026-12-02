"""Envelope encryption for provider credentials.

Python port of ``typescript/packages/credential-envelope``. TypeScript is
conformance canon: this package matches its OBSERVABLE behaviour, and the bytes
it produces are pinned by the SHARED vectors under ``conformance/vectors/``, not
by anything restated here.

One fresh 256-bit DEK per record, AES-256-GCM, the five AAD fields welded into
the ciphertext, those same five plus the KEK identity welded into the DEK wrap.

The TS split across two packages (``credential-envelope`` and
``credential-envelope-file``) exists because the core must stay
Cloudflare-Worker-safe — WebCrypto only, no ``node:fs``. Python has no such
constraint, so the file-backed KEK wrapper lives here as a MODULE
(:mod:`~tokedex.credential_envelope.file_key_wrapper`) rather than a second
distribution. Same seam, one package.
"""

from __future__ import annotations

from .aad import (
    AAD_DOMAIN,
    AAD_FIELDS,
    CONTEXT_DOMAIN,
    KEK_ID_CONTEXT_KEY,
    KEK_VERSION_CONTEXT_KEY,
    MAX_SAFE_INTEGER,
    EnvelopeAad,
    assert_aad_equals,
    canonicalize_aad,
    canonicalize_encryption_context,
    encryption_context_from_aad,
    validate_aad,
    with_kek_identity,
)
from .envelope import (
    DEK_BYTES,
    ENVELOPE_ALGORITHM,
    ENVELOPE_SCHEMA_VERSION,
    NONCE_BYTES,
    Base64DecodeError,
    Envelope,
    base64_to_bytes,
    bytes_to_base64,
    deserialize_envelope,
    open_envelope,
    rewrap_envelope,
    seal_envelope,
    serialize_envelope,
)
from .errors import (
    DataKeyNotAuthenticError,
    EnvelopeAadMismatchError,
    EnvelopeDecryptionError,
    EnvelopeError,
    EnvelopeSchemaError,
    KeyWrapperError,
    RewrapUnsupportedError,
    is_data_key_not_authentic_error,
)
from .file_key_wrapper import (
    KEK_FILE_FORMAT,
    KEK_FILE_NAME,
    FileKekUnavailableError,
    FileKeyWrapper,
)
from .in_memory_key_wrapper import InMemoryKeyWrapper
from .key_wrapper import (
    GeneratedDataKey,
    KeyWrapper,
    RewrappedDataKey,
    RotatingKeyWrapper,
    supports_rewrap,
)

__all__ = [
    "AAD_DOMAIN",
    "AAD_FIELDS",
    "CONTEXT_DOMAIN",
    "DEK_BYTES",
    "ENVELOPE_ALGORITHM",
    "ENVELOPE_SCHEMA_VERSION",
    "KEK_ID_CONTEXT_KEY",
    "KEK_VERSION_CONTEXT_KEY",
    "MAX_SAFE_INTEGER",
    "NONCE_BYTES",
    "Base64DecodeError",
    "DataKeyNotAuthenticError",
    "Envelope",
    "EnvelopeAad",
    "EnvelopeAadMismatchError",
    "EnvelopeDecryptionError",
    "EnvelopeError",
    "EnvelopeSchemaError",
    "FileKekUnavailableError",
    "FileKeyWrapper",
    "GeneratedDataKey",
    "InMemoryKeyWrapper",
    "KEK_FILE_FORMAT",
    "KEK_FILE_NAME",
    "KeyWrapper",
    "KeyWrapperError",
    "RewrapUnsupportedError",
    "RewrappedDataKey",
    "RotatingKeyWrapper",
    "assert_aad_equals",
    "base64_to_bytes",
    "bytes_to_base64",
    "canonicalize_aad",
    "canonicalize_encryption_context",
    "deserialize_envelope",
    "encryption_context_from_aad",
    "is_data_key_not_authentic_error",
    "open_envelope",
    "rewrap_envelope",
    "seal_envelope",
    "serialize_envelope",
    "supports_rewrap",
    "validate_aad",
    "with_kek_identity",
]
