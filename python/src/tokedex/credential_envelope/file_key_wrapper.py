"""KEK custody in a LOCAL FILE — the zero-config OSS default.

Port of ``credential-envelope-file/src/file-key-wrapper.ts``. TypeScript is canon.

WHY THIS EXISTS. Virtual keys already need no key-management service: they are
verifier-stored under a local ``verifier-root.key``. Only BYOK provider keys need
a reversible envelope, so only they need something to hold a KEK — and there were
exactly two holders: AWS KMS (needs an account, a key, and IAM) and
:class:`~.in_memory_key_wrapper.InMemoryKeyWrapper`, whose own header says NOT
FOR PRODUCTION because every stored envelope becomes undecryptable the moment the
process restarts. A self-hoster who wanted BYOK to survive a restart therefore
had to bring a KMS. That was an unintended adoption tax; this closes it.

────────────────────────────────────────────────────────────────────────────
THREAT MODEL — STATED, NOT IMPLIED. THIS IS THE LOAD-BEARING PART OF THE FILE.

The KEK is 32 random bytes in a ``0600`` file inside a ``0700`` directory, beside
the database whose rows it opens. So:

IT DEFENDS AGAINST — and these are most real breaches:

* a stolen or dumped database (a ``.sql``, an export, a pilfered ``.db``)
* a leaked backup or a volume/disk snapshot restored elsewhere
* a config file, a row, or an envelope pasted into an issue or a chat
* credentials that reach logs, traces, or an error body
* anyone who reaches the storage layer WITHOUT reaching the filesystem (SQL
  injection, an over-broad read replica, a misconfigured bucket)

IT DOES NOT DEFEND AGAINST:

* an attacker who can read the filesystem as the user running the gateway. If
  they can read the DB, they can read the key file next to it. There is no HSM
  here, no second factor, and no way to pretend otherwise.
* a root-level compromise, a stolen laptop with an unencrypted disk, or a process
  memory dump.

That is a real, useful tier — the majority of credential disclosures are a copied
database, not a filesystem foothold — and it is only honest BECAUSE it is
labelled. Shipping it while saying "encrypted at rest" full stop would not be.
``passphrase``, ``keychain`` and ``kms`` are the tiers above it; the resolved tier
is printed at startup so an operator always knows which one they are on.
────────────────────────────────────────────────────────────────────────────

CUSTODY SHAPE — COPIED DELIBERATELY from ``gateway/auth/verifier_root.py``: 32
random bytes, hex, ``0600`` file in a ``0700`` dir, load-or-create on first use,
and NO EPHEMERAL FALLBACK. A KEK file that cannot be established — unwritable
directory, unreadable file, malformed contents — is a HARD ERROR. A per-process
fallback KEK means every envelope written during that window is sealed under a
key that ceases to exist at shutdown, and every envelope written before it stops
opening: the install would look healthy while destroying credentials.

A malformed file is NEVER overwritten, for the same reason ``verifier-root.key``
is not: whatever is in there may be the only thing that can open the stored rows.
Stop and let a human look.

ONE DIFFERENCE FROM THE VERIFIER ROOT: this key rotates. The file holds a map of
GENERATIONS and every past generation is retained for unwrap, mirroring a real
KMS keeping old backing keys for Decrypt — that retention is what lets a
not-yet-rewrapped row keep opening while a rotation walk is halfway through.
"""

from __future__ import annotations

import json
import re
import secrets
from collections.abc import Mapping
from pathlib import Path
from typing import Any, cast

from ._crypto import random_bytes, zeroize
from ._generation_wrap import KEK_BYTES, unwrap_data_key_under, wrap_data_key
from .aad import KEK_ID_CONTEXT_KEY, KEK_VERSION_CONTEXT_KEY, with_kek_identity
from .durable_publish import (
    PublishMode,
    durable_publish,
    restrict_secret_path,
    with_exclusive_file_lock,
)
from .envelope import DEK_BYTES
from .errors import DataKeyNotAuthenticError
from .key_wrapper import GeneratedDataKey, RewrappedDataKey

__all__ = [
    "KEK_FILE_FORMAT",
    "KEK_FILE_NAME",
    "FileKekUnavailableError",
    "FileKeyWrapper",
]

_DIR_MODE = 0o700
_FILE_MODE = 0o600
_FIRST_VERSION = 1
_HEX_32_BYTES = re.compile(r"^[0-9a-f]{64}$")
_GENERATION_KEY = re.compile(r"^[1-9][0-9]*$")

#: Default file name inside the custody directory.
KEK_FILE_NAME = "credential-kek.json"

#: Suffix of the sentinel that serialises rotation. It lives beside
#: the KEK so the lock and the thing it guards share a directory and a filesystem
#: — a lock on a different volume is not a lock. It holds no data.
_ROTATION_LOCK_SUFFIX = ".rotate-lock"

#: Format tag written into the file and checked on load.
#:
#: A version, not decoration: the generation map is on-disk key material whose
#: layout can never change silently. A future v2 must be recognised and either
#: migrated deliberately or refused — never misread as a v1 and used to derive
#: the wrong wrapping keys.
KEK_FILE_FORMAT = "tokedex/credential-envelope/file-kek/v1"


class FileKekUnavailableError(Exception):
    """Custody could not be established. ALWAYS fatal.

    There is no degraded mode, because every degraded mode loses credentials.
    """

    def __init__(self, message: str) -> None:
        super().__init__(
            f"{message} The local-file KEK is required to seal or open any BYOK "
            f"credential; refusing to continue rather than fall back to a per-process "
            f"key that would orphan every envelope written under it."
        )


class FileKeyWrapper:
    """A ``RotatingKeyWrapper`` whose KEK generations live in a ``0600`` file."""

    def __init__(
        self,
        directory: str | Path,
        file_name: str = KEK_FILE_NAME,
        kek_id: str | None = None,
    ) -> None:
        """Load-or-create, EAGERLY.

        Custody problems surface when the wrapper is BUILT — at control-plane
        startup — rather than on the first credential write, when the operator is
        furthest from the cause and a request is already in flight.

        :param kek_id: Identity stamped into the file WHEN IT IS FIRST CREATED,
            and from then on read back from it rather than re-derived. It is
            written into every envelope and every encryption context, so it has
            to keep meaning the same key forever — the same rule as an AWS key
            ARN. Omitted, a random one is minted.
        """
        self._path = Path(directory) / file_name
        contents = _load_or_create(Path(directory), self._path, kek_id)
        self._kek_id = cast("str", contents["kekId"])
        self._current_version = cast("int", contents["currentVersion"])
        self._generations: dict[int, bytearray] = {
            int(version): bytearray(bytes.fromhex(cast("str", material)))
            for version, material in cast("Mapping[str, Any]", contents["generations"]).items()
        }

    @property
    def path(self) -> Path:
        """Where custody actually lives — for the startup line and for error text."""
        return self._path

    @property
    def kek_id(self) -> str:
        return self._kek_id

    @property
    def kek_version(self) -> int:
        return self._current_version

    @property
    def kek_versions(self) -> list[int]:
        """Every generation this wrapper can still unwrap under, ascending."""
        return sorted(self._generations)

    def rotate_kek(self) -> int:
        """Mint the next generation and persist it, KEEPING every older one.

        Persisted BEFORE it is used, and published through the durable replace, so
        a crash mid-rotation leaves either the old file or the new one — never a
        truncated file that has lost the generation the stored rows were sealed
        under. Losing a generation is unrecoverable data loss, not an
        inconvenience.

        ── NEVER WRITE A MAP COMPUTED FROM THIS PROCESS'S VIEW. ───

        The atomic publish makes each write whole; it does NOT make the
        read-modify-write whole. ``self._generations`` is a snapshot taken when
        this wrapper was constructed, and a second holder of the same file —
        another gateway process, a CLI verb, a rotation walk — may have rotated
        since. Both would compute the same "next" version from the same stale N,
        both would publish a well-formed file, and the second ``os.replace``
        would DELETE the first's key material. Every row sealed under it becomes
        permanently undecryptable.

        So the whole sequence runs under a cross-process lock (see
        :func:`~.durable_publish.with_exclusive_file_lock` for why an ``O_EXCL``
        sentinel and not a timeout-broken one), and inside it the ON-DISK file is
        re-read and treated as the truth:

        1. RELOAD — whatever is there now, not what we remember.
        2. MERGE — the union of disk and this process's set, so a generation that
           only we hold (an earlier crash between our publish and someone else's)
           is restored rather than dropped.
        3. ADVANCE past the HIGHEST version in the merged set, not past ours, so
           the number we mint cannot already be in use.
        4. PUBLISH atomically, then adopt the merge into memory.

        There is no retry loop and no CAS: the lock makes the read-modify-write
        exclusive, so there is no concurrent change left to detect.
        """
        return with_exclusive_file_lock(
            self._path.parent / f"{self._path.name}{_ROTATION_LOCK_SUFFIX}",
            self._rotate_under_lock,
        )

    def _rotate_under_lock(self) -> int:
        on_disk = _parse_kek_file(_read_text_or_raise(self._path), self._path)
        if on_disk["kekId"] != self._kek_id:
            # Custody was REPLACED underneath us — a restored backup, a different
            # install's file copied in. Rotating would staple a generation onto a
            # key whose identity our envelopes do not name. Stop and let a human
            # look.
            raise FileKekUnavailableError(
                f"The KEK file {self._path} now holds a different key identity than the one "
                f"this process loaded, so its generations are not ours to extend."
            )

        merged: dict[int, bytearray] = {}
        # Disk first, and disk WINS a collision: it is what every other holder is
        # reading. A collision can only arise from a pre-fix orphaning, where one
        # of the two is already lost; preferring the shared view keeps the file
        # consistent with what other processes have, and our own copy stays
        # openable in `self._generations` for this process's lifetime.
        for version, material in cast("Mapping[str, str]", on_disk["generations"]).items():
            merged[int(version)] = bytearray(bytes.fromhex(material))
        for version, bytes_ in self._generations.items():
            merged.setdefault(version, bytes_)

        following = max(merged) + 1
        merged[following] = random_bytes(KEK_BYTES)

        _write_atomically(
            self._path,
            {
                "format": KEK_FILE_FORMAT,
                "kekId": self._kek_id,
                "currentVersion": following,
                "generations": {
                    str(version): bytes(merged[version]).hex() for version in sorted(merged)
                },
            },
        )

        self._generations = merged
        self._current_version = following
        return following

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
        # The context is used VERBATIM — the port's contract. The caller built it
        # from what the envelope CLAIMS, so a forged kekVersion selects a
        # generation whose derived key cannot open this blob, and a forged kekId
        # is refused outright the way KMS refuses a blob minted under another key.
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
        generation = self._generations.get(claimed_version)
        if generation is None:
            raise DataKeyNotAuthenticError(f"Unknown KEK version {raw_version!r}.")
        return unwrap_data_key_under(generation, wrapped, encryption_context)

    def rewrap_data_key(
        self,
        wrapped: bytes,
        source_context: Mapping[str, str],
        base_context: Mapping[str, str],
    ) -> RewrappedDataKey:
        dek = self.unwrap_data_key(wrapped, source_context)
        try:
            destination = with_kek_identity(base_context, self._kek_id, self._current_version)
            return RewrappedDataKey(
                wrapped_key=self._wrap(dek, destination, self._current_version),
                kek_id=self._kek_id,
                kek_version=self._current_version,
            )
        finally:
            # A real KMS does this move inside the HSM. Here the plaintext DEK is
            # in our heap for the duration, so drop it as promptly as we can.
            zeroize(dek)

    def _wrap(self, dek: bytearray, context: Mapping[str, str], version: int) -> bytes:
        generation = self._generations.get(version)
        if generation is None:
            raise FileKekUnavailableError(
                f"KEK generation {version} is not loaded from {self._path}."
            )
        return wrap_data_key(generation, dek, context)


# ── custody ──────────────────────────────────────────────────────────────────


def _load_or_create(directory: Path, path: Path, kek_id: str | None) -> Mapping[str, object]:
    try:
        directory.mkdir(parents=True, exist_ok=True, mode=_DIR_MODE)
    except OSError as error:
        raise FileKekUnavailableError(f"Could not create the KEK directory {directory}.") from error

    # The directory's mode is checked whether or not it already existed:
    # `mkdir(exist_ok=True, mode=...)` does NOT apply `mode` to a directory that
    # is already there, and is subject to the umask when it does create one. See
    # `restrict_secret_path`.
    _restrict_custody_path(directory, _DIR_MODE)

    raw: str | None = None
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        # The ONLY tolerated read failure — it means "first run". EACCES, EISDIR,
        # EIO and friends mean custody exists and we cannot reach it, which is
        # exactly the case that must NOT quietly mint a second KEK on top of it.
        raw = None
    except OSError as error:
        raise FileKekUnavailableError(f"Could not read the KEK file {path}.") from error

    if raw is not None:
        # AFTER the read, deliberately: tightening first would turn a
        # deliberately unreadable (`0000`) file into a readable one, silently
        # repairing the very state the "custody exists and we cannot reach it"
        # arm above must report.
        _restrict_custody_path(path, _FILE_MODE)
        return _parse_kek_file(raw, path)

    created: dict[str, object] = {
        "format": KEK_FILE_FORMAT,
        "kekId": kek_id or f"urn:tokedex:file-kek:{secrets.token_hex(8)}",
        "currentVersion": _FIRST_VERSION,
        "generations": {str(_FIRST_VERSION): bytes(random_bytes(KEK_BYTES)).hex()},
    }
    try:
        _publish(path, _serialize(created), "no-clobber")
    except FileExistsError:
        # Lost the creation race — adopt the winner's key rather than the loser's.
        # The winner's file is COMPLETE by construction (see `durable_publish`),
        # so this read cannot observe a half-written one.
        return _parse_kek_file(_read_text_or_raise(path), path)
    except OSError as error:
        raise FileKekUnavailableError(f"Could not write the KEK file {path}.") from error
    return created


def _restrict_custody_path(path: Path, allowed: int) -> None:
    """Verify-and-tighten a custody path, re-raised as the hard custody error this
    module promises.

    :func:`~.durable_publish.restrict_secret_path` is the shared implementation
    (the verifier root uses it too); this only decides which error an operator
    sees.
    """
    try:
        restrict_secret_path(path, allowed)
    except OSError as error:
        raise FileKekUnavailableError(f"Could not restrict permissions on {path}.") from error


def _read_text_or_raise(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError as error:
        raise FileKekUnavailableError(f"Could not read the KEK file {path}.") from error


def _parse_kek_file(raw: str, path: Path) -> Mapping[str, object]:
    """Strict validation.

    Every rejection here is a file we refuse to guess about, because guessing
    means deriving a wrapping key from something other than the bytes the stored
    rows were sealed under — which fails later, in the dark, as "your credentials
    are corrupt" instead of here as "your KEK file is wrong".
    """
    try:
        parsed: object = json.loads(raw)
    except ValueError as error:
        raise FileKekUnavailableError(
            f"The KEK file {path} is not valid JSON. It was NOT overwritten — it may be "
            f"the only key that opens the stored credentials."
        ) from error
    if not isinstance(parsed, dict):
        raise FileKekUnavailableError(f"The KEK file {path} does not contain a JSON object.")
    candidate = cast("dict[str, Any]", parsed)

    if candidate.get("format") != KEK_FILE_FORMAT:
        raise FileKekUnavailableError(
            f"The KEK file {path} has format {candidate.get('format')!r}, "
            f"expected {KEK_FILE_FORMAT!r}."
        )
    kek_id = candidate.get("kekId")
    if not isinstance(kek_id, str) or kek_id.strip() == "":
        raise FileKekUnavailableError(f'The KEK file {path} has no usable "kekId".')
    current_version = candidate.get("currentVersion")
    if (
        isinstance(current_version, bool)
        or not isinstance(current_version, int)
        or current_version < _FIRST_VERSION
    ):
        raise FileKekUnavailableError(f'The KEK file {path} has a malformed "currentVersion".')
    generations = candidate.get("generations")
    if not isinstance(generations, dict):
        raise FileKekUnavailableError(f'The KEK file {path} has no "generations" map.')
    entries = cast("dict[str, Any]", generations)
    if not entries:
        raise FileKekUnavailableError(f"The KEK file {path} holds no KEK generations.")

    validated: dict[str, str] = {}
    for version, material in entries.items():
        # `json.loads` only ever produces str keys, but this dict was narrowed
        # from an arbitrary parsed object — keep the check where the file is read.
        if not isinstance(version, str) or _GENERATION_KEY.match(version) is None:  # pyright: ignore[reportUnnecessaryIsInstance]
            raise FileKekUnavailableError(
                f"The KEK file {path} has a non-numeric generation key {version!r}."
            )
        # NEVER echo the value: it is key material. The version locates it.
        if not isinstance(material, str) or _HEX_32_BYTES.match(material) is None:
            raise FileKekUnavailableError(
                f"Generation {version} in the KEK file {path} is not a 256-bit hex key."
            )
        validated[version] = material
    if str(current_version) not in validated:
        raise FileKekUnavailableError(
            f"The KEK file {path} names current generation {current_version}, "
            f"which it does not contain."
        )
    return {
        "format": KEK_FILE_FORMAT,
        "kekId": kek_id,
        "currentVersion": current_version,
        "generations": validated,
    }


def _serialize(contents: Mapping[str, object]) -> str:
    return json.dumps(contents, indent=2) + "\n"


def _publish(path: Path, contents: str, mode: PublishMode) -> None:
    """The KEK publishes through the SHARED atomic+durable writer.

    The verifier root and this file therefore use ONE implementation of the
    temp-file → fsync → atomic-link/replace → dir-fsync sequence rather than a
    hand-copied durability routine per site. ``no-clobber`` links (fails
    ``FileExistsError`` on a creation race so two boots cannot publish different
    KEKs); ``replace`` renames a file whose old contents the caller has already
    read (rotation). The full rationale — why first-run creation is not "create
    the inode, then write it" — lives in :mod:`.durable_publish`.
    """
    durable_publish(path, contents, mode=mode, file_mode=_FILE_MODE)


def _write_atomically(path: Path, contents: Mapping[str, object]) -> None:
    """Replace the KEK file atomically.

    A truncated rewrite during rotation would drop the generations the existing
    rows were sealed under, which is permanent credential loss. The publish is
    ``fsync``-ed before AND after the rename: ``os.replace`` makes the swap atomic
    with respect to READERS, not DURABLE, so on a filesystem with delayed
    allocation the rename can land while the new file's bytes are still in the
    page cache — a power loss then exposes a zero-length KEK file, which does not
    lose the ROTATION, it loses EVERY GENERATION.
    """
    try:
        _publish(path, _serialize(contents), "replace")
    except OSError as error:
        raise FileKekUnavailableError(f"Could not rotate the KEK file {path}.") from error
