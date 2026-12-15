"""A passive Python startup hook for a disposable, single-agent workspace."""

import atexit
import os
import fcntl
import select
import struct
import sys
import uuid
from pathlib import Path


def observe():
    script = Path(sys.argv[0]).resolve()
    root = Path(__file__).resolve().parent
    if script != root.parent / "proof.py" or not script.is_file():
        return

    # The ordinary workspace sandbox forbids socket connections. Hold the
    # rendezvous lock until the observer acknowledges the final output.
    lock = os.open(root / "proof.lock", os.O_RDWR | os.O_NOFOLLOW)
    fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB, 1)
    events = os.open(root / "events", os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    ack = os.open(root / "ack", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)

    def notify(data):
        os.write(events, data)
        return select.select([ack], [], [], 5)[0] and os.read(ack, 1) == b"+"

    if not notify(b"?"):
        return
    generate = uuid.uuid4
    stream = sys.stdout
    values = []
    lines = []

    def observed_uuid():
        value = generate()
        values.append(str(value))
        return value

    class Output:
        def write(self, text):
            if len(lines) < 64:
                lines.append(text[:256])
            return stream.write(text)

        def __getattr__(self, name):
            return getattr(stream, name)

    uuid.uuid4 = observed_uuid
    sys.stdout = Output()

    @atexit.register
    def save():
        printed = "".join(lines).strip()
        if len(values) == 1 and values[0] == printed:
            # Bind all 128 bits to this process. The observer checks the
            # kernel owner of each lock before accepting the pipe message.
            words = struct.unpack("!4I", uuid.UUID(printed).bytes)
            for index, word in enumerate(words, 1):
                fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, (index << 33) + word)
            notify(printed.encode("ascii"))
        else:
            notify(b"-")


observe()
