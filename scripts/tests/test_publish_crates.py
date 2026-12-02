"""Check release retries without contacting any registry."""

import subprocess
from unittest.mock import patch

import pytest

from scripts import publish_crates


def test_rate_limit_retries_only_missing_packages() -> None:
    with (
        patch.object(publish_crates, "published_version", side_effect=[
            None, None, {"cksum": "candidate-library", "yanked": False}, None,
        ]),
        patch.object(publish_crates.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 101, "got 429 Too Many Requests\n"),
            subprocess.CompletedProcess([], 0, ""),
        ]) as run,
        patch.object(publish_crates.time, "sleep") as sleep,
    ):
        publish_crates.publish("1.2.3", {"tokedex-fixture": "candidate-library", "tokedex": "candidate-sdk"})

    assert run.call_args_list[0].args[0][-4:] == ["-p", "tokedex-fixture", "-p", "tokedex"]
    assert "tokedex-fixture" not in run.call_args_list[1].args[0]
    assert run.call_args_list[1].args[0][-2:] == ["-p", "tokedex"]
    sleep.assert_called_once()


def test_refuses_a_different_published_archive() -> None:
    with (
        patch.object(publish_crates, "published_version", return_value={
            "cksum": "already-published", "yanked": False,
        }),
        patch.object(publish_crates.subprocess, "run") as run,
        pytest.raises(SystemExit, match="different bytes"),
    ):
        publish_crates.publish("1.2.3", {"tokedex": "candidate-sdk"})
    run.assert_not_called()
