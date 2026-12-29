"""Shared pytest fixtures for the tokedex suite."""

from __future__ import annotations

import asyncio
import json
import os
import time
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import pytest

import tokedex.telemetry.fingerprint_key as fingerprint_key_module

# The installed-distribution tests build and install archives into fresh
# environments, so a plain ``pytest`` leaves them out. Name the directory to run
# them: ``pytest tests/distribution``. The parity driver is parity.yml's Python
# leg, run the same way: ``pytest tests/parity``.
collect_ignore = ["distribution", "parity"]


class _RetrySummary:
    def __init__(self, output: Path) -> None:
        self.output = output
        self.retried: set[str] = set()
        self.passed: set[str] = set()
        self.failed: set[str] = set()

    def pytest_runtest_logreport(self, report: pytest.TestReport) -> None:
        """Collect final reports from the controller, including xdist workers."""
        # pytest-rerunfailures adds this outcome beyond pytest's own typing.
        if str(report.outcome) == "rerun":
            self.retried.add(report.nodeid)
            self.passed.discard(report.nodeid)
        elif report.failed or report.skipped:
            self.failed.add(report.nodeid)
        elif report.when == "call" and report.passed:
            self.passed.add(report.nodeid)

    def pytest_sessionfinish(self) -> None:
        """Write the tests that eventually passed to the GitHub job summary."""
        passed = sorted((self.retried & self.passed) - self.failed)
        if passed:
            with self.output.open("a", encoding="utf-8") as summary:
                summary.write("\n### pytest tests that passed on retry\n\n")
                for test in passed:
                    name = json.dumps(test).replace("`", r"\u0060")
                    summary.write(f"- `{name}`\n")


def pytest_configure(config: pytest.Config) -> None:
    """Register one summary writer for the whole pytest invocation."""
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary and not hasattr(config, "workerinput"):
        config.pluginmanager.register(_RetrySummary(Path(summary)))


@pytest.fixture(autouse=True)
def fingerprint_key_stays_in_tmp(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Keep the install-local fingerprint key inside ``tmp_path`` for every test.

    The telemetry key fingerprint is an HMAC under a per-install key
    loaded (or created) from ``~/.tokedex/events/fingerprint.key``. Any test
    that fingerprints a bearer token would otherwise read — or create — the
    operator's real key file. Redirecting only the DEFAULT directory keeps the
    suite hermetic while still exercising the real load-or-create path.
    """
    monkeypatch.delenv(fingerprint_key_module.FINGERPRINT_KEY_ENV, raising=False)
    monkeypatch.setattr(
        fingerprint_key_module,
        "default_fingerprint_key_dir",
        lambda: tmp_path / "fingerprint-events",
    )
    fingerprint_key_module.reset_install_fingerprint_key_for_tests()
    yield
    fingerprint_key_module.reset_install_fingerprint_key_for_tests()


class CallClock:
    """The time a call's ``timeout_ms`` is measured against, moved only by ``advance``."""

    def __init__(self) -> None:
        # Event loops already running keep their timers on this clock's scale.
        self.now = time.monotonic()

    def advance(self, seconds: float) -> None:
        self.now += seconds


@pytest.fixture
def call_clock(monkeypatch: pytest.MonkeyPatch) -> CallClock:
    """Stop the clocks behind ``timeout_ms``, so only the test decides when a call runs out.

    A call reads its deadline from the engine's monotonic clock and is also
    ended by an event-loop timer. Stopping only the first leaves the second
    spending real time, and a slow runner ends a call the test never expired.
    The loop's clock is replaced on the class because a synchronous ``Router``
    runs a loop of its own. A timer in the test itself, such as a non-zero
    ``asyncio.sleep``, also waits for ``advance``.
    """
    clock = CallClock()

    def loop_time(_loop: asyncio.BaseEventLoop) -> float:
        return clock.now

    monkeypatch.setattr(
        "tokedex.engine.runtime.time", SimpleNamespace(monotonic=lambda: clock.now, time=time.time)
    )
    monkeypatch.setattr(asyncio.BaseEventLoop, "time", loop_time)
    return clock


# ── network egress trap ───────────────────────────────────
# Every provider client falls back to a default httpx2 client when one is not
# injected, so a test that forgets the injection reaches the real API. The
# consequences are worse than a slow test: real egress from CI, flakiness that
# tracks somebody else's uptime, a provider key leaving the box, and a failure
# that does not look like what it is — the TypeScript instance that prompted this
# guard surfaced as a puzzling assertion mismatch, because OpenAI masks keys in
# its own 401 prose.
#
# Loopback stays allowed: several suites legitimately bind a local server. The
# boundary is "nothing leaves this machine", not "no sockets".
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "0.0.0.0"})


class TestNetworkEgressError(RuntimeError):
    """Raised when a test tries to reach a non-loopback host."""


def _assert_local(request: object) -> None:
    url = getattr(request, "url", None)
    host = getattr(url, "host", "") or ""
    if host in _LOOPBACK_HOSTS or host.endswith(".localhost"):
        return
    raise TestNetworkEgressError(
        f"Blocked live network egress to {url} during tests. "
        "A client fell through to a default httpx2 client, which means an injected "
        "client is missing. Pass one explicitly, or bind a local server on 127.0.0.1."
    )


@pytest.fixture(autouse=True)
def no_live_network(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fail loudly on any un-injected HTTP call that would leave the machine."""
    try:
        import httpx2
    except ModuleNotFoundError:  # SDK-only environments
        return

    real_async = httpx2.AsyncHTTPTransport.handle_async_request
    real_sync = httpx2.HTTPTransport.handle_request

    async def guarded_async(self: object, request: object) -> object:
        _assert_local(request)
        return await real_async(self, request)  # type: ignore[arg-type]

    def guarded_sync(self: object, request: object) -> object:
        _assert_local(request)
        return real_sync(self, request)  # type: ignore[arg-type]

    monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", guarded_async)
    monkeypatch.setattr(httpx2.HTTPTransport, "handle_request", guarded_sync)
