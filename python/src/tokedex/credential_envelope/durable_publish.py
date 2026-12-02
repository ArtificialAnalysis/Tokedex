"""Atomic, durable publication of a secret file — port of
``credential-envelope-file/src/durable-publish.ts``.

Extracted from the KEK writer so every secret-bearing file uses ONE
implementation rather than a hand-copied durability routine per site (the
cross-language-copy defect, one level down). The verifier root and the KEK both
publish through here.

THE CONTRACT, and why each step is load-bearing:

1. Write to a TEMP file, not the target. Creating the final inode and THEN
   writing it leaves a window in which a concurrent reader sees a file that
   EXISTS and is EMPTY, and a healthy install fails with "this file is corrupt".
   Measured (16 threads, ~1 in 10) for the KEK; the same shape exists for any
   create-then-write secret file.
2. Loop the write: ``write(2)`` may be short, and a secret file that lost its
   tail publishes as valid-looking, unusable material.
3. ``fsync`` the file BEFORE publishing: the publish step is atomic, but an
   unflushed write is not on disk, and a crash between them loses the content
   while leaving the (published) name — the store persists but its root does
   not, and every verifier under it becomes uncheckable.
4. Publish in ONE step: ``os.link`` for no-clobber creation (fails
   ``FileExistsError`` rather than clobbering — two racing creators must not each
   publish a different secret, leaving the loser unable to read the winner's
   data), ``os.replace`` for a replace that has already read what it overwrites
   (rotation, store rewrite).
5. ``fsync`` the DIRECTORY: the atomic publish updates a directory entry, which
   is itself only durable after the parent dir is synced.
"""

from __future__ import annotations

import os
import secrets
import time
from collections.abc import Callable
from pathlib import Path
from typing import Literal, TypeVar

__all__ = [
    "PublishMode",
    "durable_publish",
    "fsync_dir",
    "restrict_secret_path",
    "with_exclusive_file_lock",
]

#: How a fully-written temp file becomes the target.
#:
#: ``no-clobber`` refuses to replace an existing file — first-run creation. It
#: raises :class:`FileExistsError` when the target already exists, so the caller
#: can adopt the winner of a race. ``replace`` overwrites whatever is there — a
#: rewrite that has already read the old file.
PublishMode = Literal["no-clobber", "replace"]

_T = TypeVar("_T")


def durable_publish(path: Path, contents: str, *, mode: PublishMode, file_mode: int) -> None:
    """Write ``contents`` to ``path`` atomically and durably.

    On ``no-clobber``, raises the raw OS error (:class:`FileExistsError`
    included) so the caller can distinguish a lost creation race from a real
    failure. Never leaves a partial file at ``path``, and never a stray temp file
    on the happy path.
    """
    temporary = path.parent / f"{path.name}.tmp-{os.getpid()}-{secrets.token_hex(4)}"
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, file_mode)
        try:
            # `os.open`'s mode argument is masked by the umask; a secret file must
            # not inherit a permissive one, so the bits are set explicitly.
            os.fchmod(fd, file_mode)
            payload = contents.encode("utf-8")
            written = 0
            while written < len(payload):
                written += os.write(fd, payload[written:])
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        _unlink_quietly(temporary)
        raise

    published = False
    try:
        if mode == "no-clobber":
            os.link(temporary, path)
        else:
            os.replace(temporary, path)
        published = True
    finally:
        # `link` leaves the temp name behind on success; `replace` consumes it.
        # Either way the directory must not keep stray secret material.
        if mode == "no-clobber" or not published:
            _unlink_quietly(temporary)

    fsync_dir(path.parent)


def restrict_secret_path(path: Path, allowed: int) -> None:
    """Verify — and if necessary TIGHTEN — the permission bits of a secret path.

    THE DEFECT THIS CLOSES. ``0700``/``0600`` used to be applied only where a
    path was CREATED. Custody that arrives any other way — restored from a
    backup, unpacked from an archive, materialised by config management, copied
    by an operator, inherited through a permissive umask on a pre-existing
    directory — kept whatever mode it came with. A ``0644`` KEK beside a ``0755``
    directory means every local user can read the key that opens the credential
    rows, which is precisely the protection this tier claims to provide,
    ineffective for exactly the installs (restored, provisioned) most likely to
    be production ones.

    TIGHTEN, DON'T MERELY REFUSE — the decision, recorded. Hard-failing on a
    too-open file was the alternative and matches the surrounding fail-closed
    posture, but it turns an upgrade into an outage for every install whose mode
    drifted, with the only remedy a ``chmod`` the process could equally well have
    performed itself. Tightening is idempotent, leaves the same end state, and is
    still fail-closed where it counts: if the mode is STILL too open after the
    attempt, that is a hard error, because at that point the filesystem cannot
    express the protection the tier is advertising and pretending otherwise is
    the dishonesty this package's threat model exists to avoid.

    WHAT IT CANNOT UNDO: anything that already read the file while it was open.
    Tightening closes the exposure going forward; it is not a reason to skip
    rotating a key that was world-readable on a shared host.

    "Tighten" means tighten. A mode STRICTER than ``allowed`` (an operator who
    set ``0400``) is left exactly as it is.
    """

    def too_open() -> int:
        return (path.stat().st_mode & 0o777) & ~allowed

    if too_open() == 0:
        return
    os.chmod(path, allowed)
    remaining = too_open()
    if remaining != 0:
        raise PermissionError(
            f"{path} still permits {_format_mode(remaining)} after tightening it to "
            f"{_format_mode(allowed)}. Secret material must not be readable beyond its "
            f"owner; this filesystem appears unable to express that."
        )


def _format_mode(mode: int) -> str:
    return f"0{mode:03o}"


def with_exclusive_file_lock(lock_path: Path, action: Callable[[], _T]) -> _T:
    """Serialise a READ-MODIFY-WRITE over a published file.

    :func:`durable_publish` makes one write atomic. It does NOT make "read the
    file, compute a new value from it, write it back" atomic — and for the KEK
    generation map that sequence is where credentials die: two holders that both
    read version N each publish their own N+1, the second ``replace`` wins, and
    every row sealed under the loser's generation is permanently unopenable.
    Atomicity of the write cannot help, because both writes were individually
    well-formed.

    WHY AN ``O_EXCL`` SENTINEL, and not something cleverer — the design decision
    copied verbatim from the TypeScript canon:

    * It must be CROSS-PROCESS. A gateway, a CLI verb and a rotation walk are
      three processes over one directory, so an in-process lock proves nothing.
    * ``O_EXCL`` create is the one mutual-exclusion primitive every POSIX
      filesystem, every runtime and all three of our languages already have.
      ``flock(2)`` is not in Node's core ``fs``, so choosing it would put the
      three languages on different primitives for one on-disk protocol.
    * An advisory lock cannot be a CAS on the file itself: ``os.replace`` always
      clobbers, and the no-clobber ``os.link`` path cannot replace an existing
      file. There is no compare-and-swap syscall to reach for.

    STALE LOCKS FAIL LOUD, DELIBERATELY. A process killed mid-rotation leaves the
    sentinel behind, and this waits a bounded time and then RAISES, naming the
    file. The tempting alternative — treat a lock older than N seconds as dead
    and break it — trades a visible, one-command recovery (``rm`` the sentinel)
    for an invisible one: a rotation that pauses for longer than the timeout (a
    loaded host, a stopped process, a slow disk) has its lock stolen and we are
    back to two writers and a lost generation. The failure this exists to prevent
    is unrecoverable; the failure it can cause is a rotation an operator must
    retry.

    The lock is only ever held across a rotation — a read, a merge and one
    publish — so the bounded wait below is orders of magnitude above the real
    hold time.
    """
    fd: int | None = None
    for attempt in range(_LOCK_ATTEMPTS):
        try:
            fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, _LOCK_FILE_MODE)
            break
        except FileExistsError:
            if attempt + 1 < _LOCK_ATTEMPTS:
                time.sleep(_LOCK_BACKOFF_SECONDS)
    if fd is None:
        raise TimeoutError(
            f"Timed out after {_LOCK_ATTEMPTS * _LOCK_BACKOFF_SECONDS}s waiting for the lock "
            f"file {lock_path}. Another process is holding it, or a process that crashed "
            f"mid-write left it behind. If nothing is writing this file, delete {lock_path} "
            f"and retry — it is a lock, it holds no data."
        )
    try:
        return action()
    finally:
        os.close(fd)
        _unlink_quietly(lock_path)


#: ~2s total. Far above a rotation's real hold time (a read, a merge, one publish).
_LOCK_ATTEMPTS = 200
_LOCK_BACKOFF_SECONDS = 0.01
_LOCK_FILE_MODE = 0o600


def fsync_dir(directory: Path) -> None:
    """``fsync`` a directory so a just-published entry is durable.

    Best effort: not every platform lets you open a directory for ``fsync`` (it
    is not meaningful on Windows), and the file contents are already synced and
    published by the time this runs.
    """
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _unlink_quietly(path: Path) -> None:
    try:
        path.unlink()
    except OSError:
        pass  # Best effort; the real failure is the one being raised.
