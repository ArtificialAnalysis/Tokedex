"""Load or atomically install the private receipt secret shared by embedded SDKs."""

from __future__ import annotations

import os
import re
import secrets
import stat
from pathlib import Path

_FILENAME = "batch-receipt.key"


def _private(info: os.stat_result, *, directory: bool, state_root: bool = False) -> None:
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if (
        not expected(info.st_mode)
        or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    ):
        raise ValueError("Expected a private receipt key directory or regular file")
    if os.name == "posix" and (
        info.st_uid != os.getuid() or info.st_mode & (0o022 if state_root else 0o077)
    ):
        raise ValueError(
            "Receipt key storage must be owned by the current user with private permissions"
        )


def load_batch_secret() -> str:
    """Read a complete receipt key or create one without replacing another process's key."""
    state_home = os.environ.get("XDG_STATE_HOME")
    if not state_home and os.name == "nt":
        state_home = os.environ["LOCALAPPDATA"]
    root = Path(state_home) if state_home else Path.home() / ".local" / "state"
    if not root.is_absolute():
        raise ValueError("Embedded Batch state directory must be absolute")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    _private(root.lstat(), directory=True, state_root=True)

    # Pin both the state root and the private directory before reading or publishing.
    # Windows uses the private user state directory and rejects reparse points.
    relative = root / "tokedex"
    if os.name == "posix":
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        root_fd = os.open(root, flags)
        try:
            _private(os.fstat(root_fd), directory=True, state_root=True)
            try:
                os.mkdir("tokedex", 0o700, dir_fd=root_fd)
            except FileExistsError:
                pass
            descriptor = os.open("tokedex", flags, dir_fd=root_fd)
        finally:
            os.close(root_fd)
        try:
            _private(os.fstat(descriptor), directory=True)
            return _read_or_create(Path(), descriptor)
        finally:
            os.close(descriptor)
    relative.mkdir(mode=0o700, exist_ok=True)
    _private(relative.lstat(), directory=True)
    return _read_or_create(relative, None)


def _read_or_create(relative: Path, descriptor: int | None) -> str:
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    target = relative / _FILENAME

    def read() -> str:
        if descriptor is None:
            _private(target.lstat(), directory=False)
        fd = os.open(
            target, os.O_RDONLY | nofollow | getattr(os, "O_NONBLOCK", 0), dir_fd=descriptor
        )
        with os.fdopen(fd, "rb") as source:
            _private(os.fstat(fd), directory=False)
            data = source.read(66)
            if not re.fullmatch(rb"[0-9a-f]{64}\n", data):
                raise ValueError("Invalid embedded Batch receipt key")
            return data[:-1].decode("ascii")

    try:
        return read()
    except FileNotFoundError:
        pass
    temp = relative / (".batch-receipt-" + secrets.token_hex(16))
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | nofollow, 0o600, dir_fd=descriptor)
    try:
        with os.fdopen(fd, "wb") as dest:
            dest.write(secrets.token_hex(32).encode("ascii") + b"\n")
            dest.flush()
            os.fsync(fd)
        try:
            os.link(temp, target, src_dir_fd=descriptor, dst_dir_fd=descriptor)
        except FileExistsError:
            pass
        else:
            if descriptor is not None:
                os.fsync(descriptor)
    finally:
        os.unlink(temp, dir_fd=descriptor)
    return read()
