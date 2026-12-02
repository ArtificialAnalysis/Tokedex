"""Install the built wheel and source distribution into fresh environments.

Each test creates a new virtual environment, installs one archive, alone or with
the ``telemetry`` extra, and runs ``installed_checks.py`` with that environment's
interpreter in isolated mode, so the checks import the installed package and
never the checkout. ``--distribution-archives DIR`` tests prebuilt archives;
otherwise the tests build both from this checkout.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import cast

import pytest

PROJECT = Path(__file__).resolve().parents[2]
CHECKS = Path(__file__).with_name("installed_checks.py")
KINDS = ["wheel", "sdist"]


def _run(command: Sequence[str | Path], cwd: Path | None = None) -> None:
    # The checks must see only the installed package: drop anything that points
    # tokedex back at the checkout or another environment.
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("TOKEDEX_", "PYTHON", "VIRTUAL_ENV"))
    }
    result = subprocess.run(
        [str(part) for part in command],
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        command_line = " ".join(str(part) for part in command)
        pytest.fail(f"{command_line} exited {result.returncode}:\n{result.stdout}")


@pytest.fixture(scope="module")
def uv() -> str:
    """The uv running pytest under ``uv run``, else the one on PATH."""
    found = os.environ.get("UV") or shutil.which("uv")
    if not found:
        pytest.fail("the installed-distribution tests need uv on PATH")
    return found


@pytest.fixture(scope="module")
def archives(
    request: pytest.FixtureRequest, uv: str, tmp_path_factory: pytest.TempPathFactory
) -> dict[str, Path]:
    """The wheel and source distribution under test, keyed by kind."""
    given = cast("str | None", request.config.getoption("--distribution-archives"))
    if given is None:
        directory = tmp_path_factory.mktemp("dist")
        _run([uv, "build", "--python", sys.executable, "--out-dir", directory, PROJECT])
    else:
        directory = Path(given).resolve()
    wheels = sorted(directory.glob("tokedex-*.whl"))
    sdists = sorted(directory.glob("tokedex-*.tar.gz"))
    assert len(wheels) == 1 and len(sdists) == 1, (
        f"expected one tokedex wheel and one source distribution in {directory}, "
        f"found {sorted(path.name for path in directory.iterdir())}"
    )
    return {"wheel": wheels[0], "sdist": sdists[0]}


def _install(uv: str, directory: Path, requirement: str) -> Path:
    environment = directory / "venv"
    _run([uv, "venv", "--no-project", "--python", sys.executable, environment])
    python = environment / "bin" / "python"
    _run([uv, "pip", "install", "--python", python, requirement])
    return python


@pytest.mark.parametrize("kind", KINDS)
def test_installed_package_ships_its_data_and_serves_requests(
    kind: str, archives: dict[str, Path], uv: str, tmp_path: Path
) -> None:
    python = _install(uv, tmp_path, str(archives[kind]))
    _run([python, "-I", CHECKS], cwd=tmp_path)


@pytest.mark.parametrize("kind", KINDS)
def test_installed_package_with_the_telemetry_extra_runs_the_sdk_recorder(
    kind: str, archives: dict[str, Path], uv: str, tmp_path: Path
) -> None:
    python = _install(uv, tmp_path, f"{archives[kind]}[telemetry]")
    _run([python, "-I", CHECKS, "--sdk"], cwd=tmp_path)
