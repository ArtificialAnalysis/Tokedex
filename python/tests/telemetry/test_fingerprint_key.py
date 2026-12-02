"""The observability key fingerprint must be KEYED, not a bare digest.

The contract allows telemetry to carry the calling
key's label and hash but never the raw key, and the redaction contract adds
"never an unsalted token hash". These tests pin the security-relevant half of
that: keyed, install-scoped, and secret-free — plus the display shape consumers
slice.
"""

from __future__ import annotations

import hashlib
import re
import stat
from pathlib import Path

import pytest

from tokedex.telemetry import fingerprint_secret
from tokedex.telemetry.fingerprint_key import (
    FINGERPRINT_KEY_ENV,
    FINGERPRINT_KEY_FILE,
    ensure_fingerprint_key_in,
    fingerprint_with_install_key,
    install_fingerprint_key,
    reset_install_fingerprint_key_for_tests,
)

SECRET = "sk-live-super-secret-value"


def _use_install(monkeypatch: pytest.MonkeyPatch, dir: Path) -> None:  # noqa: A002
    """Point the resolver at a throwaway "install" so nothing touches ``~/.tokedex``."""
    monkeypatch.delenv(FINGERPRINT_KEY_ENV, raising=False)
    monkeypatch.setattr(
        "tokedex.telemetry.fingerprint_key.default_fingerprint_key_dir", lambda: dir
    )
    reset_install_fingerprint_key_for_tests()


def test_keeps_the_label_underscore_16_hex_display_shape(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_install(monkeypatch, tmp_path / "shape")
    fingerprint = fingerprint_secret(SECRET)
    assert re.fullmatch(r"key_[0-9a-f]{16}", fingerprint)
    # ``key_label`` is built as ``virtual key {key_hash[-6:]}`` — that slice must
    # still be hex, not a truncated label.
    assert re.fullmatch(r"[0-9a-f]{6}", fingerprint[-6:])
    assert fingerprint_secret(SECRET, "openai").startswith("openai_")


def test_is_stable_across_calls_and_across_restarts_within_one_install(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_install(monkeypatch, tmp_path / "stable")
    first = fingerprint_secret(SECRET)
    assert fingerprint_secret(SECRET) == first

    # Simulate a gateway restart: same key file on disk, fresh in-memory cache.
    reset_install_fingerprint_key_for_tests()
    assert fingerprint_secret(SECRET) == first, "restart must not rotate the fingerprint"


def test_differs_across_installs_for_the_same_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_install(monkeypatch, tmp_path / "install-a")
    first = fingerprint_secret(SECRET)
    _use_install(monkeypatch, tmp_path / "install-b")
    second = fingerprint_secret(SECRET)
    assert first != second, "two installs must not produce a correlatable fingerprint"


def test_is_never_the_unsalted_sha256_of_the_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_install(monkeypatch, tmp_path / "unsalted")
    unsalted = hashlib.sha256(SECRET.encode()).hexdigest()
    fingerprint = fingerprint_secret(SECRET)
    assert fingerprint != f"key_{unsalted[:16]}", "regressed to a bare sha256 prefix"
    assert unsalted[:16] not in fingerprint
    # The full-length variant must not leak the digest either.
    assert unsalted[:16] not in fingerprint_with_install_key(SECRET)


def test_never_emits_the_raw_secret_or_the_key_material(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dir = tmp_path / "leak"
    _use_install(monkeypatch, dir)
    fingerprint = fingerprint_secret(SECRET)
    key = install_fingerprint_key()
    assert SECRET not in fingerprint
    assert "secret" not in fingerprint
    assert key not in fingerprint
    assert SECRET not in (dir / FINGERPRINT_KEY_FILE).read_text(encoding="utf-8")


def test_distinct_secrets_stay_distinct(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _use_install(monkeypatch, tmp_path / "distinct")
    assert fingerprint_secret(SECRET) != fingerprint_secret(f"{SECRET}-other")


def test_honors_an_explicit_key_env_for_fleet_wide_pinning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_install(monkeypatch, tmp_path / "pinned-a")
    monkeypatch.setenv(FINGERPRINT_KEY_ENV, "pinned-fleet-key")
    reset_install_fingerprint_key_for_tests()
    first = fingerprint_secret(SECRET)

    # A different install directory, same pinned key ⇒ the same fingerprint.
    monkeypatch.setattr(
        "tokedex.telemetry.fingerprint_key.default_fingerprint_key_dir",
        lambda: tmp_path / "pinned-b",
    )
    reset_install_fingerprint_key_for_tests()
    assert fingerprint_secret(SECRET) == first


def test_writes_the_key_0600_inside_a_0700_directory_and_is_load_or_create(
    tmp_path: Path,
) -> None:
    dir = tmp_path / "custody" / "events"
    created = ensure_fingerprint_key_in(dir)
    assert re.fullmatch(r"[0-9a-f]{64}", created), "32 random bytes, hex"
    assert ensure_fingerprint_key_in(dir) == created, "second call reads, never rotates"
    assert stat.S_IMODE(dir.stat().st_mode) == 0o700
    assert stat.S_IMODE((dir / FINGERPRINT_KEY_FILE).stat().st_mode) == 0o600
