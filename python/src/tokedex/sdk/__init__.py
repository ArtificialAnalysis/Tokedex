"""Synchronous and asynchronous clients for the native gateway interfaces.

Integrator execution, provider factories, telemetry and batches live
in their explicit ``tokedex.core``, ``tokedex.providers``,
``tokedex.telemetry`` and ``tokedex.sdk.batch`` namespaces.
"""

from tokedex._version import __version__
from tokedex.engine.provider_pin import ProviderNotServedError, Served
from tokedex.sdk.router import (
    AsyncRouter,
    AsyncRouterOptions,
    AsyncStream,
    Router,
    RouterContinuationOptions,
    RouterCredentials,
    RouterCustomModel,
    RouterCustomProtocol,
    RouterIdentitySource,
    RouterMessagesConfig,
    RouterOptions,
    SyncStream,
)
from tokedex.sdk.tool_runs import run_tools, stream_tools

__all__ = [
    "Router",
    "AsyncRouter",
    "RouterOptions",
    "AsyncRouterOptions",
    "RouterCustomModel",
    "RouterCustomProtocol",
    "RouterMessagesConfig",
    "RouterContinuationOptions",
    "RouterCredentials",
    "RouterIdentitySource",
    "SyncStream",
    "AsyncStream",
    "run_tools",
    "stream_tools",
    "ProviderNotServedError",
    "Served",
    "__version__",
]
