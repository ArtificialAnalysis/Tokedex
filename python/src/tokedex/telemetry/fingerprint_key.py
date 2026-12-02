"""The install-local HMAC fingerprint key.

Port of ``typescript/packages/gateway/src/fingerprint-key.ts``.

WHY THIS EXISTS. Telemetry records the calling key's "label and hash (never the
raw key)" and the redaction contract adds "never
an unsalted token hash". A bare ``sha256(secret)`` prefix satisfies the first
rule and violates the second: it is OFFLINE VERIFIABLE. A holder of a telemetry
export plus a candidate key can confirm the match locally, and two exports from
different installs correlate on the same value. So every fingerprint runs
through HMAC-SHA256 under a random key that never leaves the host — same secret
+ same install ⇒ same fingerprint; same secret + different install ⇒ unrelated
fingerprints; nothing is checkable without the key.

ONE KEY PER INSTALL. :func:`ensure_fingerprint_key_in` loads the
``fingerprint.key`` file, or creates it on first use; later calls read it and
never rotate it.

CUSTODY. 32 random bytes, hex, in a ``0600`` file inside a ``0700`` directory.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import secrets
import threading
from pathlib import Path

__all__ = [
    "FINGERPRINT_KEY_ENV",
    "FINGERPRINT_KEY_FILE",
    "default_fingerprint_key_dir",
    "ensure_fingerprint_key_in",
    "fingerprint_with_install_key",
    "install_fingerprint_key",
    "reset_install_fingerprint_key_for_tests",
]

_LOGGER = logging.getLogger("tokedex.fingerprint_key")

#: The shared key file name.
FINGERPRINT_KEY_FILE = "fingerprint.key"

#: Explicit key material. Set this to pin one fingerprint namespace across a
#: fleet of replicas (so the same virtual key fingerprints identically on every
#: node) — or, in tests, to keep the suite off the real state directory.
FINGERPRINT_KEY_ENV = "TOKEDEX_FINGERPRINT_KEY"

# Where the journal keeps its key. Same override the mutation coordinator honors,
# so pointing the journal elsewhere moves the shared key with it.
_JOURNAL_DIR_ENV = "TOKEDEX_CONTROL_JOURNAL_DIR"

_DIR_MODE = 0o700
_FILE_MODE = 0o600

_lock = threading.Lock()
_cached_key: str | None = None


def ensure_fingerprint_key_in(dir: Path) -> str:  # noqa: A002 - mirrors the TS parameter name
    """Load-or-create the install-local HMAC key in ``dir``, returned as hex.

    Idempotent and safe to call from either subsystem in either order: the first
    caller writes the key, every later caller reads the same bytes back.
    """
    dir.mkdir(parents=True, exist_ok=True, mode=_DIR_MODE)
    try:
        dir.chmod(_DIR_MODE)
    except OSError:  # pragma: no cover - non-POSIX
        pass
    path = dir / FINGERPRINT_KEY_FILE
    try:
        existing = path.read_text(encoding="utf-8").strip()
        if existing:
            return existing
    except OSError:
        pass  # Not there yet — fall through and create it.
    created = secrets.token_hex(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, _FILE_MODE)
    try:
        os.write(fd, created.encode("utf-8"))
    finally:
        os.close(fd)
    try:
        path.chmod(_FILE_MODE)
    except OSError:  # pragma: no cover - non-POSIX
        pass
    return created


def default_fingerprint_key_dir() -> Path:
    """The default install state directory for the shared key: ``<configDir>/events``."""
    override = os.environ.get(_JOURNAL_DIR_ENV)
    if override:
        return Path(override)
    return Path.home() / ".tokedex" / "events"


def install_fingerprint_key() -> str:
    """The process-wide install fingerprint key: the ``TOKEDEX_FINGERPRINT_KEY``
    override if set, else the shared ``fingerprint.key`` file.

    If the state directory is unwritable (read-only rootfs, no ``$HOME``) this
    falls back to a RANDOM PER-PROCESS key — never to an unkeyed digest.
    Fingerprints then stop being stable across restarts, which is a usability
    loss; emitting an offline-verifiable hash of a live API key would be a
    security loss.
    """
    global _cached_key
    with _lock:
        if _cached_key is not None:
            return _cached_key
        override = os.environ.get(FINGERPRINT_KEY_ENV)
        if override and override.strip():
            _cached_key = override.strip()
            return _cached_key
        try:
            _cached_key = ensure_fingerprint_key_in(default_fingerprint_key_dir())
        except OSError as error:
            _LOGGER.warning(
                "could not persist %s (%r); using a per-process fingerprint key "
                "(telemetry key hashes will not be stable across restarts). "
                "Set %s to pin one.",
                FINGERPRINT_KEY_FILE,
                error,
                FINGERPRINT_KEY_ENV,
            )
            _cached_key = secrets.token_hex(32)
        return _cached_key


def fingerprint_with_install_key(value: str, nbytes: int | None = None) -> str:
    """Keyed, non-reversible fingerprint of ``value``, hex, truncated to ``nbytes``
    bytes (``nbytes * 2`` hex chars); ``None`` keeps the full digest.

    Truncation is fine here: the HMAC key — not the output length — is what makes
    the value unverifiable offline.
    """
    digest = hmac.new(
        install_fingerprint_key().encode("utf-8"), value.encode("utf-8"), hashlib.sha256
    ).hexdigest()
    return digest if nbytes is None else digest[: nbytes * 2]


def reset_install_fingerprint_key_for_tests() -> None:
    """Test hook: drop the cached key so the next call re-resolves from the environment."""
    global _cached_key
    with _lock:
        _cached_key = None
