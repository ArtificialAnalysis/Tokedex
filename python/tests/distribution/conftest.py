"""Options for the installed-distribution tests."""

from __future__ import annotations

import pytest


def pytest_addoption(parser: pytest.Parser) -> None:
    """Accept already-built archives, so a release tests the files it publishes."""
    parser.addoption(
        "--distribution-archives",
        metavar="DIR",
        help="Directory holding the tokedex wheel and source distribution to install. "
        "Without it, the tests build both from this checkout.",
    )
