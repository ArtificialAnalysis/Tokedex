"""Keep execution receipts in the harness, outside the agent's writable tree."""

import hashlib
import json
import os
import select
import fcntl
import struct
import subprocess
import sys
import uuid
from pathlib import Path

work = Path.cwd()
script = work / "proof.py"
directory = Path(sys.argv[1])
hook = Path(__file__).with_name("uuid-witness.py").read_bytes()

# A login shell can reset PATH to the system Python while the observer runs
# under the CI toolchain. Pin both file identities before starting the agent.
# Never resolve an executable from the peer's PATH or from its argv.
interpreters = [Path(sys.executable).stat()]
trusted_commands = {sys.executable}
if sys.platform == "linux":
    try:
        system_python = Path("/usr/bin/python3").stat()
    except FileNotFoundError:
        pass
    else:
        if system_python.st_uid == 0 and not system_python.st_mode & 0o022:
            interpreters.append(system_python)
            trusted_commands.add("/usr/bin/python3")
elif sys.platform == "darwin":
    import ctypes

    lib = ctypes.CDLL("/usr/lib/libproc.dylib")
    PROC_PIDVNODEPATHINFO = 9
    MAXPATHLEN = 1024

    def executable(process):
        path = ctypes.create_string_buffer(4096)
        if lib.proc_pidpath(process, path, len(path)) <= 0:
            raise OSError("Unknown executable")
        return path.value

    def working_directory(process):
        # PROC_PIDVNODEPATHINFO returns two vnode_info_path records (cwd, root).
        # Each ends with vip_path[MAXPATHLEN]. Never rely on the caller's PWD.
        info = ctypes.create_string_buffer(4096)
        size = lib.proc_pidinfo(process, PROC_PIDVNODEPATHINFO, 0, info, len(info))
        end = size // 2
        if end < MAXPATHLEN:
            raise OSError("Unknown working directory")
        path = info.raw[end - MAXPATHLEN : end].partition(b"\0")[0]
        if not path.startswith(b"/"):
            raise OSError("Unknown working directory")
        return Path(os.fsdecode(path))

    # The Apple shim runs the selected developer toolchain's framework
    # executable, not /usr/bin/python3 itself. Resolve it before the agent runs.
    trusted_paths = {executable(os.getpid())}
    try:
        native = subprocess.check_output(
            ["/usr/bin/python3", "-I", "-S", "-c",
             "import ctypes, os; buf = ctypes.create_string_buffer(4096); "
             "ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidpath(os.getpid(), buf, 4096); "
             "os.write(1, buf.value)"],
            stderr=subprocess.DEVNULL, env={}, timeout=5,
        )
        if native:
            stat = os.stat(native)
            if stat.st_uid == 0 and not stat.st_mode & 0o022:
                trusted_paths.add(native)
                trusted_commands.add("/usr/bin/python3")
    except (OSError, subprocess.SubprocessError):
        pass


# Mirror forwards the disposable HOME to its worker but drops PYTHONPATH.
# Load the very same hook after system sitecustomize, including when a
# login shell resolves python3 to the trusted system interpreter.
if sys.argv[2:] == ["--user-site"]:
    home = work.parent
    sites = set()
    for python in trusted_commands:
        site = subprocess.check_output(
            [python, "-I", "-S", "-c", "import site; print(site.getusersitepackages())"],
            env={"HOME": str(home)}, text=True, timeout=5,
        )
        path = Path(site.strip()).resolve()
        if home not in path.parents:
            raise ValueError("Python user site must be inside the disposable home")
        sites.add(path)
    for path in sites:
        path.mkdir(parents=True, exist_ok=True)
        (path / "usercustomize.py").symlink_to(directory / "sitecustomize.py")


def direct_launch(args):
    # Allow output/bytecode flags without accepting -c, -m or a second script.
    return len(args) >= 2 and all(arg in (b"-u", b"-B") for arg in args[1:-1])


def running_proof(pid):
    # Authenticate the local sender before accepting any output. Never take
    # the interpreter, program path or digest from a client-supplied message.
    if sys.platform == "linux":
        proc = Path("/proc") / str(pid)
        args = (proc / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
        peer_executable = (proc / "exe").stat()
        return (
            proc.stat().st_uid == os.getuid()
            and any(os.path.samestat(peer_executable, trusted) for trusted in interpreters)
            and direct_launch(args)
            and ((proc / "cwd") / os.fsdecode(args[-1])).resolve() == script
        )
    if sys.platform == "darwin":
        if executable(pid) not in trusted_paths:
            return False
        # KERN_PROCARGS2 gives the exact argument boundaries even with spaces.
        mib = (ctypes.c_int * 3)(1, 49, pid)
        data = ctypes.create_string_buffer(262144)
        size = ctypes.c_size_t(len(data))
        if ctypes.CDLL(None).sysctl(mib, 3, data, ctypes.byref(size), None, 0) != 0:
            return False
        raw = data.raw[:size.value]
        count = int.from_bytes(raw[:4], sys.byteorder)
        args = raw[4:].partition(b"\0")[2].lstrip(b"\0").split(b"\0", count)[:count]
        return direct_launch(args) and (
            working_directory(pid) / os.fsdecode(args[-1])
        ).resolve(strict=True) == script
    return False


# A sandboxed command can write its workspace but cannot connect even to
# local sockets. The pipes carry notifications, never a trusted identity.
# Query the kernel for the owner of each byte-range lock (struct flock).
def owner(offset):
    if sys.platform == "darwin":
        fmt = "qqihh"
        query = struct.pack(fmt, offset, 1, 0, fcntl.F_WRLCK, os.SEEK_SET)
        start, length, pid, kind, _ = struct.unpack(fmt, fcntl.fcntl(lock, fcntl.F_GETLK, query))
    else:
        fmt = "hhqqi"
        query = struct.pack(fmt, fcntl.F_WRLCK, os.SEEK_SET, offset, 1, 0)
        kind, _, start, length, pid = struct.unpack(fmt, fcntl.fcntl(lock, fcntl.F_GETLK, query))
    if kind == fcntl.F_WRLCK and start == offset and length == 1 and pid > 0:
        return pid
    return None


def begin():
    pid = owner(0)
    if not pid or not running_proof(pid) or script.is_symlink() or not script.is_file():
        return None
    installed = directory / "sitecustomize.py"
    if installed.is_symlink() or not installed.is_file() or installed.read_bytes() != hook:
        return None
    return pid, hashlib.sha256(script.read_bytes()).hexdigest()


def finish(started, message):
    pid, digest = started
    value = uuid.UUID(message.decode("ascii"))
    if value.version != 4 or owner(0) != pid or not running_proof(pid):
        return None
    # Each 32-bit word has its own disjoint lock range. Another process
    # cannot authenticate a different value by writing to the pipe.
    for index, word in enumerate(struct.unpack("!4I", value.bytes), 1):
        if owner((index << 33) + word) != pid:
            return None
    return [str(value), digest]


def pipe(name):
    path = directory / name
    os.mkfifo(path, 0o600)
    return os.open(path, os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW)


lock = os.open(directory / "proof.lock", os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
events = pipe("events")
ack = pipe("ack")
receipt = started = rejection = None
print("ready", flush=True)
while True:
    readable, _, _ = select.select([events, sys.stdin], [], [])
    if events in readable:
        data = os.read(events, 64)
        receipt = rejection = None
        try:
            if data == b"?":
                started = begin()
            elif started:
                if len(data) == 36:
                    receipt = finish(started, data)
                elif data in (b"none", b"multiple", b"output"):
                    # Diagnostics can only explain a failure, never certify a value.
                    if owner(0) == started[0] and running_proof(started[0]):
                        rejection = data.decode("ascii")
                started = None
        except (OSError, ValueError):
            started = None
        os.write(ack, b"+" if started or receipt else b"-")
    if sys.stdin in readable:
        if not sys.stdin.readline():
            break
        print(json.dumps(receipt or rejection), flush=True)
