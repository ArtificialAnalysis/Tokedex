"""A KeyWrapper for tests and local development.

Port of ``credential-envelope/src/in-memory-key-wrapper.ts``.

It stands in for AWS KMS, so it has to reproduce the two KMS behaviours the
security properties actually rest on:

1. ENCRYPTION CONTEXT IS BINDING. A DEK wrapped under one context cannot be
   unwrapped under another. Implemented by deriving the wrapping key from
   ``HKDF(KEK generation, info=canonical context)`` AND passing the same bytes as
   AES-GCM additional data — either one alone would do; both make the failure
   unambiguous.
2. ROTATION RETAINS OLD GENERATIONS. :meth:`InMemoryKeyWrapper.rotate_kek` mints
   a new generation and bumps the version, but every previous generation stays
   available for unwrap, exactly as a KMS keeps old backing keys for decrypt.
   That is what lets a not-yet-rewrapped envelope keep opening during a rotation
   walk.

NOT FOR PRODUCTION: the KEK lives in this process's heap. There is no HSM, no IAM
policy on the unwrap, and no audit trail — the three things that make the real
KMS worth calling.
"""

from __future__ import annotations

from collections.abc import Mapping

from ._crypto import random_bytes, sha256, zeroize
from ._generation_wrap import KEK_BYTES, WRAP_NONCE_BYTES, unwrap_data_key_under, wrap_data_key
from .aad import KEK_ID_CONTEXT_KEY, KEK_VERSION_CONTEXT_KEY, with_kek_identity
from .envelope import DEK_BYTES
from .errors import DataKeyNotAuthenticError
from .key_wrapper import GeneratedDataKey, RewrappedDataKey

__all__ = ["KEK_BYTES", "WRAP_NONCE_BYTES", "InMemoryKeyWrapper"]

FIRST_VERSION = 1


class InMemoryKeyWrapper:
    """An in-process stand-in for AWS KMS. Implements ``RotatingKeyWrapper``."""

    def __init__(self, kek_id: str | None = None, dev_seed: bytes | None = None) -> None:
        """
        :param kek_id: Stable identity for this "key". Rotation bumps the
            version, never the id — as with a KMS key ARN.
        :param dev_seed: DEVELOPMENT ONLY. Derive the KEK generations
            deterministically from this seed instead of minting random ones, so a
            process restart can still open envelopes written by the previous run.
            Without it the KEK dies with the process and yesterday's rows are
            permanently unopenable — correct for a test double, useless for a
            local demo. A seeded KEK is by definition reproducible by anyone
            holding the seed, so this must never carry a real credential.
            Production custody is a KMS, or the file KEK.
        """
        self._kek_id = kek_id or f"urn:tokedex:in-memory-kek:{bytes(random_bytes(8)).hex()}"
        self._dev_seed = dev_seed
        #: Key material per generation. Populated eagerly when random, lazily
        #: when seeded.
        self._generations: dict[int, bytearray] = {}
        #: Which generations exist at all — seeded mode derives bytes on demand.
        self._versions: set[int] = {FIRST_VERSION}
        self._current_version = FIRST_VERSION
        if self._dev_seed is None:
            self._generations[FIRST_VERSION] = random_bytes(KEK_BYTES)

    @property
    def kek_id(self) -> str:
        return self._kek_id

    @property
    def kek_version(self) -> int:
        return self._current_version

    def rotate_kek(self) -> int:
        """Mint the next KEK generation, keeping every older one available for unwrap."""
        self._current_version += 1
        self._versions.add(self._current_version)
        if self._dev_seed is None:
            self._generations[self._current_version] = random_bytes(KEK_BYTES)
        return self._current_version

    def _generation(self, version: int) -> bytearray:
        """Key material for one generation.

        Seeded mode derives it as ``SHA-256(seed || "tokedex/in-memory-kek/vN")``
        and caches it, so the same seed reproduces the same generations in the
        same order across restarts — and across LANGUAGES: this derivation is
        byte-identical to the TypeScript one, which is what lets the
        cross-language test seal in TS and open here.
        """
        cached = self._generations.get(version)
        if cached is not None:
            return cached
        if version not in self._versions or self._dev_seed is None:
            raise DataKeyNotAuthenticError(f"Unknown KEK version {version}.")
        derived = sha256(self._dev_seed + f"tokedex/in-memory-kek/v{version}".encode())
        self._generations[version] = derived
        return derived

    def generate_data_key(self, encryption_context: Mapping[str, str]) -> GeneratedDataKey:
        context = with_kek_identity(encryption_context, self._kek_id, self._current_version)
        dek = random_bytes(DEK_BYTES)
        wrapped = self._wrap(dek, context, self._current_version)
        return GeneratedDataKey(
            plaintext_key=dek,
            wrapped_key=wrapped,
            kek_id=self._kek_id,
            kek_version=self._current_version,
        )

    def unwrap_data_key(self, wrapped: bytes, encryption_context: Mapping[str, str]) -> bytearray:
        # The context is used VERBATIM (the port's contract): the caller built it
        # from what the envelope claims, so a forged kekVersion selects a
        # generation whose derived key cannot open this blob — and a forged kekId
        # is rejected outright, the way KMS refuses a blob minted by another key.
        claimed_kek_id = encryption_context.get(KEK_ID_CONTEXT_KEY)
        if claimed_kek_id != self._kek_id:
            raise DataKeyNotAuthenticError(
                f"Wrapped key claims KEK {claimed_kek_id!r}, which this wrapper does not hold."
            )
        raw_version = encryption_context.get(KEK_VERSION_CONTEXT_KEY)
        try:
            claimed_version = int(str(raw_version))
        except ValueError:
            raise DataKeyNotAuthenticError(f"Unknown KEK version {raw_version!r}.") from None
        if claimed_version not in self._versions:
            raise DataKeyNotAuthenticError(f"Unknown KEK version {raw_version!r}.")
        return unwrap_data_key_under(self._generation(claimed_version), wrapped, encryption_context)

    def rewrap_data_key(
        self,
        wrapped: bytes,
        source_context: Mapping[str, str],
        base_context: Mapping[str, str],
    ) -> RewrappedDataKey:
        dek = self.unwrap_data_key(wrapped, source_context)
        try:
            destination = with_kek_identity(base_context, self._kek_id, self._current_version)
            wrapped_key = self._wrap(dek, destination, self._current_version)
            return RewrappedDataKey(
                wrapped_key=wrapped_key,
                kek_id=self._kek_id,
                kek_version=self._current_version,
            )
        finally:
            # A real KMS does this move inside the HSM; here the plaintext DEK is
            # in our heap for the duration, so drop it as promptly as we can.
            zeroize(dek)

    def _wrap(self, dek: bytearray, context: Mapping[str, str], version: int) -> bytes:
        # The scheme itself lives in `_generation_wrap`, SHARED with
        # `FileKeyWrapper` — see that module for why it is shared rather than
        # written twice with a comment claiming the two agree.
        return wrap_data_key(self._generation(version), dek, context)
