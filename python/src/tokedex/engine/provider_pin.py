"""A request's own provider pin and provider order.

The pin is the providers allowed to serve one call. Its wire form is the
``x-tokedex-provider`` request header, which shares its name with the response
header naming the provider that served. The SDKs also take a typed ``providers``
option; given both, a call allows only the providers both name.

The order is the providers a call prefers, most preferred first. Its wire form is
the ``x-tokedex-provider-order`` request header, and the SDKs take a typed
``provider_order`` option; given both, they must name the same list.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Literal, TypeVar, cast

from tokedex.engine.errors import GatewayError

PROVIDER_PIN_HEADER = "x-tokedex-provider"
PROVIDER_ORDER_HEADER = "x-tokedex-provider-order"

_PROVIDER_ID = re.compile(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*")
_MAX_PROVIDER_ID_LENGTH = 128
# More ids than any model has providers is a malformed pin, not a wide one.
_MAX_PINNED_PROVIDERS = 64

NotServedReason = Literal["not-serving", "not-ready", "continuation", "unservable"]


_T = TypeVar("_T")


class ProviderPinError(GatewayError):
    """A pin or an order that is not a list of provider ids, refused before routing.

    ``param`` names the header that carried the value.
    """

    status = 400

    def __init__(self, message: str, header: str = PROVIDER_PIN_HEADER) -> None:
        super().__init__("BadRequest", message, code="invalid_request", path=header)
        self.param = header


class ProviderNotServedError(Exception):
    """The call named providers to serve it, and none of them can.

    The provider does not serve the model on this API, has no key, or does not
    hold the conversation a follow-up continues. Raised the same way by an
    embedded Router and through a gateway; nothing was sent to a provider.
    """

    status = 422
    code = "provider_not_served"

    def __init__(self, message: str, requested: Sequence[str], providers: Sequence[str]) -> None:
        super().__init__(message)
        self.requested: tuple[str, ...] = tuple(requested)
        """The providers the call named."""
        self.providers: tuple[str, ...] = tuple(providers)
        """The providers that can serve this call as sent, each with a key here: pin one of
        them, or drop the pin. Empty when none can; the message then says what the providers
        that have keys refuse."""


@dataclass(frozen=True)
class Served:
    """The provider that served a call, as the ``x-tokedex-provider`` headers name it."""

    provider: str
    """The provider ID, such as ``fireworks``: a value the ``providers`` option can name."""
    upstream_model: str
    """The provider's own model ID."""
    deployment: str | None = None
    """The catalogue deployment that served."""
    strategy: str | None = None
    """The routing strategy that chose it, such as ``routing.ordered.v1``."""
    api_selection: str | None = None
    """Why the call used a different provider API from the preferred one."""


def combine_header_lines(headers: Mapping[str, str] | None) -> dict[str, str]:
    """Request headers by lowercase name, repeated lines joined with ``", "`` in order.

    HTTP reads several lines of one field as one comma-separated list, so lines whose
    names differ only in case, such as ``X-Tokedex-Provider-Order: beta`` and
    ``x-tokedex-provider-order: alpha``, are the one value ``beta, alpha``.
    """
    combined: dict[str, str] = {}
    for name, value in (headers or {}).items():
        key = name.lower()
        combined[key] = value if key not in combined else f"{combined[key]}, {value}"
    return combined


def is_provider_id(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) <= _MAX_PROVIDER_ID_LENGTH
        and _PROVIDER_ID.fullmatch(value) is not None
    )


def _provider_ids(ids: Sequence[object], header: str) -> tuple[str, ...]:
    """Provider ids deduplicated in first-seen order, counted as written."""
    if len(ids) == 0:
        raise ProviderPinError(f"{header} must name at least one provider", header)
    if len(ids) > _MAX_PINNED_PROVIDERS:
        raise ProviderPinError(
            f"{header} names more than {_MAX_PINNED_PROVIDERS} providers", header
        )
    seen: dict[str, None] = {}
    for item in ids:
        if not is_provider_id(item):
            raise ProviderPinError(
                f"{header} must be provider ids separated by commas, "
                "such as fireworks or fireworks, deepinfra",
                header,
            )
        seen[str(item)] = None
    return tuple(seen)


def provider_pin(ids: Sequence[object]) -> tuple[str, ...]:
    """The provider ids a pin names, deduplicated in first-seen order."""
    return _provider_ids(ids, PROVIDER_PIN_HEADER)


def provider_pin_from_header(value: str | None) -> tuple[str, ...] | None:
    """Parse the header; a present header that is blank or malformed is refused, never ignored."""
    if value is None:
        return None
    return provider_pin([item.strip() for item in value.split(",")])


def format_provider_pin(providers: Sequence[str]) -> str:
    return ", ".join(provider_pin(providers))


def provider_order(ids: Sequence[object]) -> tuple[str, ...]:
    """The provider ids an order names, most preferred first, each at its first position."""
    return _provider_ids(ids, PROVIDER_ORDER_HEADER)


def provider_order_from_header(value: str | None) -> tuple[str, ...] | None:
    """Parse the order header: only space and tab around an id are trimmed.

    A present header that is blank or malformed is refused, never ignored.
    """
    if value is None:
        return None
    return provider_order([item.strip(" \t") for item in value.split(",")])


def format_provider_order(providers: Sequence[str]) -> str:
    return ", ".join(provider_order(providers))


def _not_an_order(value: object) -> str | None:
    """Why a value cannot be an order, or None when it is a sequence in its own order.

    Any ``Sequence`` but a string is one, such as a list, a tuple or a ``UserList``. A set
    or a mapping has no order of its own and an iterator is read once, so each is refused.
    """
    if isinstance(value, str | bytes):
        return "must be a list of provider ids, not one string"
    if not isinstance(value, Sequence):
        return f"must be a list of provider ids, most preferred first, not a {type(value).__name__}"
    return None


def call_provider_order(order: Sequence[str] | None, header: str | None) -> tuple[str, ...] | None:
    """The order a call carries: its ``provider_order`` option or its header.

    A malformed option, or one that names a different list than the header, raises
    ``ValueError`` before anything is sent. A header alone is read as a gateway reads it.
    """
    if order is None:
        return provider_order_from_header(header)
    refusal = _not_an_order(order)
    if refusal is not None:
        raise ValueError(f"provider_order {refusal}")
    try:
        typed = provider_order(list(order))
        named = None if header is None else provider_order_from_header(header)
    except ProviderPinError as error:
        raise ValueError(
            f"provider_order must be provider ids, such as ['fireworks']: {error}"
        ) from None
    if named is not None and named != typed:
        raise ValueError(f"provider_order and {PROVIDER_ORDER_HEADER} name different orders")
    return typed


def router_provider_order(
    config: object,
) -> dict[str, tuple[str, ...]]:
    """A Router's ``provider_order``: a mapping from a model id to its order.

    A malformed entry raises ``ValueError`` naming the model, when the Router is built.
    """
    if not isinstance(config, Mapping):
        raise ValueError("provider_order must map model ids to lists of provider ids")
    result: dict[str, tuple[str, ...]] = {}
    for model, ids in cast(Mapping[object, object], config).items():
        if not isinstance(model, str) or not model.strip():
            raise ValueError("provider_order must map model ids to lists of provider ids")
        refusal = _not_an_order(ids)
        if refusal is not None:
            raise ValueError(f"provider_order for {model} {refusal}")
        try:
            result[model] = provider_order(cast(Sequence[object], ids))
        except ProviderPinError as error:
            raise ValueError(f"provider_order for {model}: {error}") from None
    return result


def order_by_providers(
    items: Sequence[_T], order: Sequence[str] | None, provider_of: Callable[[_T], str]
) -> list[_T]:
    """Stable-sort items by their provider's position in an order; unnamed providers last.

    Every item of a named provider takes that provider's rank and keeps its place among
    them; items of providers the order leaves out follow in their own order.
    """
    if not order:
        return list(items)
    rank = {provider: position for position, provider in enumerate(order)}
    return sorted(items, key=lambda item: rank.get(provider_of(item), len(rank)))


def intersect_provider_pins(*pins: Sequence[str] | None) -> tuple[str, ...] | None:
    """Narrow pins named in several places to their intersection, in the first one's order."""
    result: tuple[str, ...] | None = None
    for pin in pins:
        if pin is None:
            continue
        result = tuple(pin) if result is None else tuple(item for item in result if item in pin)
    return result


def call_provider_pin(
    providers: Sequence[str] | None, header: str | None
) -> tuple[str, ...] | None:
    """The pin a call carries: its ``providers`` option, its header, or their intersection.

    A malformed ``providers`` option, or one sharing no provider with the header,
    raises ``ValueError`` before anything is sent. A header alone is read as a
    gateway reads it.
    """
    if providers is None:
        return provider_pin_from_header(header)
    if isinstance(providers, str):
        raise ValueError("providers must be a list of provider ids, not one string")
    try:
        typed = provider_pin(list(providers))
        named = None if header is None else provider_pin_from_header(header)
    except ProviderPinError as error:
        raise ValueError(
            f"providers must be provider ids, such as ['fireworks']: {error}"
        ) from None
    pinned = intersect_provider_pins(typed, named)
    if pinned is not None and len(pinned) == 0:
        raise ValueError(f"providers and {PROVIDER_PIN_HEADER} name no provider in common")
    return pinned


def not_served(
    requested: Sequence[str],
    providers: Iterable[str],
    reason: NotServedReason,
    refusal: Exception | None = None,
) -> ProviderNotServedError:
    """The refusal, worded as every host words it.

    ``providers`` are the ones the caller could pin instead. When there are none,
    ``refusal`` is why the providers that do have keys here refuse the request as sent,
    so the caller changes that setting rather than trying another provider.
    """
    alternatives = sorted(set(providers))
    named = ", ".join(requested)
    plural = len(requested) > 1
    can = (
        f"Providers that can serve it here: {', '.join(alternatives) if alternatives else 'none'}."
    )
    if reason == "not-serving":
        message = f"{named} {'do' if plural else 'does'} not serve this model on this API. {can}"
    elif reason == "not-ready":
        message = (
            f"{named} {'are' if plural else 'is'} not configured here: no ready provider key. {can}"
        )
    elif reason == "continuation":
        message = (
            f"This conversation continues on {', '.join(alternatives)}, which the request's "
            f"provider pin ({named}) leaves out."
        )
    else:
        message = f"None of the requested providers ({named}) can serve this request. {can}"
    if refusal is not None and not alternatives:
        message += f" The providers configured here refuse it as sent: {refusal}"
    return ProviderNotServedError(message, requested, alternatives)
