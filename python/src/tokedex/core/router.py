"""Immutable router configuration and construction."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from tokedex.core.errors import ConfigurationError, ConfigurationErrorData
from tokedex.core.hooks import Hooks
from tokedex.core.observers import Observer
from tokedex.core.provider import Provider, aclose_provider, validate_provider_capabilities
from tokedex.core.retry import DEFAULT_RETRY_POLICY, RetryPolicy
from tokedex.core.sinks import Sink

__all__ = [
    "TokedexRouter",
    "Route",
    "RouterConfig",
    "aclose_router",
    "create_router",
]


@dataclass(frozen=True)
class Route:
    """One provider and model pair a router may call, with optional tags and a deployment id."""

    provider: Provider
    model: str
    tags: Sequence[str] | None = None
    deployment_id: str | None = None


@dataclass(frozen=True)
class RouterConfig:
    """Authoring-time config (the TS `RouterConfig` interface). `create_router`
    also accepts these as keyword arguments directly."""

    routes: Sequence[Route]
    hooks: Hooks | None = None
    sinks: Sequence[Sink] | None = None
    observers: Sequence[Observer] | None = None
    retries: RetryPolicy | None = None


@dataclass(frozen=True)
class TokedexRouter:
    """Immutable, fully defaulted router configuration."""

    routes: Sequence[Route]
    hooks: Hooks
    sinks: Sequence[Sink]
    observers: Sequence[Observer]
    retries: RetryPolicy


async def aclose_router(router: TokedexRouter) -> None:
    """Close each distinct provider, attempting every close before reporting failures.

    One failure is re-raised directly; multiple failures form an ``ExceptionGroup``.
    Task cancellation propagates normally.
    """
    seen: set[int] = set()
    failures: list[Exception] = []
    for route in router.routes:
        provider = route.provider
        identity = id(provider)
        if identity in seen:
            continue
        seen.add(identity)
        try:
            await aclose_provider(provider)
        except Exception as error:
            failures.append(error)
    if len(failures) == 1:
        raise failures[0]
    if failures:
        raise ExceptionGroup("Failed to close router providers", failures)


def create_router(
    *,
    routes: Sequence[Route],
    hooks: Hooks | None = None,
    sinks: Sequence[Sink] | None = None,
    observers: Sequence[Observer] | None = None,
    retries: RetryPolicy | None = None,
) -> TokedexRouter:
    """Validate the config and freeze it into an `TokedexRouter` (port of
    `createRouter`):

    * ≥1 route, else `ConfigurationError(InvalidConfig)`.
    * the capability backstop runs for EVERY route's provider (not just the
      first) — a declared-but-unimplemented capability raises here.
    * hooks/sinks/observers default to empty; `retries` is stored opaquely
      (defaulting to `DEFAULT_RETRY_POLICY`).
    """
    if len(routes) == 0:
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig",
                message="create_router: routes must contain at least one Route",
            )
        )
    for route in routes:
        validate_provider_capabilities(route.provider)
    return TokedexRouter(
        routes=tuple(routes),
        hooks=hooks if hooks is not None else Hooks(),
        sinks=tuple(sinks) if sinks is not None else (),
        observers=tuple(observers) if observers is not None else (),
        retries=retries if retries is not None else DEFAULT_RETRY_POLICY,
    )
