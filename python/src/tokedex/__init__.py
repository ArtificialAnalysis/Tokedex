"""Tokedex Python SDK for routing requests to language models across providers.

The package root and :mod:`tokedex.sdk` expose the same primary API. Advanced
functions and models remain in their dedicated namespaces.
"""

from __future__ import annotations

from importlib import import_module
from typing import TYPE_CHECKING, Any

from tokedex._version import __version__

if TYPE_CHECKING:
    from tokedex.sdk import (
        AsyncRouter as AsyncRouter,
    )
    from tokedex.sdk import (
        AsyncRouterOptions as AsyncRouterOptions,
    )
    from tokedex.sdk import (
        AsyncStream as AsyncStream,
    )
    from tokedex.sdk import ProviderNotServedError as ProviderNotServedError
    from tokedex.sdk import (
        Router as Router,
    )
    from tokedex.sdk import (
        RouterContinuationOptions as RouterContinuationOptions,
    )
    from tokedex.sdk import (
        RouterCredentials as RouterCredentials,
    )
    from tokedex.sdk import (
        RouterCustomModel as RouterCustomModel,
    )
    from tokedex.sdk import (
        RouterCustomProtocol as RouterCustomProtocol,
    )
    from tokedex.sdk import (
        RouterIdentitySource as RouterIdentitySource,
    )
    from tokedex.sdk import (
        RouterMessagesConfig as RouterMessagesConfig,
    )
    from tokedex.sdk import (
        RouterOptions as RouterOptions,
    )
    from tokedex.sdk import Served as Served
    from tokedex.sdk import (
        SyncStream as SyncStream,
    )
    from tokedex.sdk import run_tools as run_tools
    from tokedex.sdk import stream_tools as stream_tools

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


def __getattr__(name: str) -> Any:
    if name not in __all__:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(import_module("tokedex.sdk"), name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))
