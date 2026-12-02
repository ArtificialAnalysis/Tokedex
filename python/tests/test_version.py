"""The package, transport, and telemetry surfaces share one version source."""

from __future__ import annotations

from importlib.metadata import version

from tokedex import __version__
from tokedex.core._internal.runner_shared import DEFAULT_USER_AGENT
from tokedex.telemetry.observability import SCOPE_VERSION
from tokedex.telemetry.sink import SDK


def test_runtime_metadata_uses_the_distribution_version() -> None:
    assert version("tokedex") == __version__
    assert DEFAULT_USER_AGENT == f"tokedex/{__version__}"
    assert SDK.version == __version__
    assert SCOPE_VERSION == __version__
