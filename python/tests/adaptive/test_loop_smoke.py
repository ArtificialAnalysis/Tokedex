from __future__ import annotations

import json
import os
import subprocess
import sys

from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.adaptive.loop_detect import LoopDetector


def test_loop_state_is_stable_across_hash_seeds_and_still_escalates() -> None:
    script = (
        "import json; "
        "from tokedex.adaptive.loop_detect import _shingles; "
        "print(json.dumps(sorted(_shingles('same persisted loop state'))))"
    )

    def run(seed: str) -> str:
        environment = dict(os.environ)
        environment["PYTHONHASHSEED"] = seed
        return subprocess.check_output(
            [sys.executable, "-c", script],
            env=environment,
            text=True,
            timeout=HANG_LIMIT_SECONDS,
        ).strip()

    seed_one = run("1")
    assert json.loads(seed_one)
    assert seed_one == run("2")

    detector = LoopDetector()
    screen = "same terminal output"
    assert detector.observe("run_command", "cat README.md", screen) is False
    assert detector.observe("run_command", "cat README.md", screen) is False
    assert detector.observe("run_command", "cat README.md", screen) is True
    assert detector.reason == "repeat"
