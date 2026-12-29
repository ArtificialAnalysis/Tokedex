"""Explicit, conservative native protocols for caller-declared endpoints."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Literal, TypedDict, cast

from tokedex.codecs.canonical import CHAT, CONVERSE, GOOGLE, MESSAGES, RESPONSES, refuse
from tokedex.engine.credentials import (
    CustomKeyLookup,
    CustomKeyResolver,
    SecretInput,
    secret_string,
)

CustomProtocol = Literal[
    "openai.chat-completions",
    "openai.responses",
    "anthropic.messages",
    "google.generate-content",
    "bedrock.converse",
]
SERVER_CUSTOM_PROTOCOLS = (CHAT, RESPONSES, MESSAGES)
HOSTED_CUSTOM_PROTOCOLS = (*SERVER_CUSTOM_PROTOCOLS, GOOGLE, CONVERSE)
CustomInput = Literal["image", "file"]
CUSTOM_INPUTS: tuple[CustomInput, ...] = ("image", "file")
MESSAGES_API_VERSION = "2023-06-01"


class MessagesConfig(TypedDict):
    """Installed Messages version and output ceiling, also used when a call omits a limit."""

    api_version: Literal["2023-06-01"]
    max_output_tokens: int


class _CustomTokenRates(TypedDict):
    input: str
    output: str


class _CustomFreePrice(TypedDict):
    free: Literal[True]


CustomModelPrice = _CustomTokenRates | _CustomFreePrice
_TOKEN_PRICE = re.compile(r"(0|[1-9][0-9]{0,6})(?:\.([0-9]{1,6}))?")


def _token_price(value: object) -> int:
    match = _TOKEN_PRICE.fullmatch(value) if isinstance(value, str) else None
    if match is None:
        raise ValueError("custom model price requires decimal USD per million token rates")
    return int(match[1]) * 1_000_000 + int((match[2] or "").ljust(6, "0"))


def _validated_price(value: object) -> CustomModelPrice:
    if not isinstance(value, dict):
        raise ValueError("custom model price needs input and output rates or explicit free")
    fields = cast(dict[str, object], value)
    if fields.keys() == {"free"} and fields["free"] is True:
        return {"free": True}
    if fields.keys() != {"input", "output"}:
        raise ValueError("custom model price needs input and output rates or explicit free")
    input_rate = _token_price(fields["input"])
    output_rate = _token_price(fields["output"])
    if input_rate == output_rate == 0:
        raise ValueError("zero input and output rates require explicit free")
    return {"input": cast(str, fields["input"]), "output": cast(str, fields["output"])}


def hosted_price_blend(
    price: CustomModelPrice | None, input_weight: int, output_weight: int
) -> int | None:
    """A validated price in pico-USD per token, omitting the common blend divisor."""
    if price is None:
        return None
    if "free" in price:
        return 0
    return input_weight * _token_price(price["input"]) + output_weight * _token_price(
        price["output"]
    )


@dataclass(frozen=True)
class CustomModel:
    """A model served beside the catalogue: on your own server, or on a catalogue provider.

    On a server (``base_url``), a native endpoint with text, tools and typed reasoning
    controls, using Chat Completions by default. On a catalogue provider (``provider``)
    that serves a model the catalogue does not list, the provider's reviewed API on that
    protocol and its key by the name the catalogue gives it; ``upstream_model`` is the
    provider's model id. Omit ``protocol`` to prefer Messages, then Responses, then
    Chat Completions. Automatic selection skips Messages without an output limit.
    Explicit Messages requires ``messages``. Its
    output ceiling supplies the default and bounds an explicit call limit. No model
    capabilities are inferred from a name; ``inputs`` opts a provider-hosted model into
    images or files. The Router forwards typed reasoning controls that the selected adapter
    and client API can express. The upstream model decides which controls and values it accepts.
    ``price`` is an optional input/output rate in USD per million
    tokens or explicit free, used to order the providers of a shared model.
    """

    model: str
    base_url: str | None = None
    upstream_model: str | None = None
    api_key: SecretInput | CustomKeyLookup | None = None
    listed: bool = True
    protocol: CustomProtocol | None = field(default=None, kw_only=True)
    messages: MessagesConfig | None = field(default=None, kw_only=True)
    provider: str | None = field(default=None, kw_only=True)
    inputs: tuple[CustomInput, ...] = field(default=(), kw_only=True)
    price: CustomModelPrice | None = field(default=None, kw_only=True)

    def __post_init__(self) -> None:
        if (self.base_url is None) == (self.provider is None):
            raise ValueError("a custom model names exactly one of base_url and provider")
        object.__setattr__(self, "inputs", tuple(self.inputs))
        if any(value not in CUSTOM_INPUTS for value in self.inputs) or len(set(self.inputs)) != len(
            self.inputs
        ):
            raise ValueError("custom model inputs are distinct values from image and file")
        if self.provider is not None:
            self._check_provider_hosted()
            if self.price is not None:
                object.__setattr__(self, "price", _validated_price(self.price))
        elif self.price is not None:
            raise ValueError("only a provider-hosted custom model declares a price")
        elif self.inputs:
            raise ValueError("only a provider-hosted custom model declares inputs")
        elif self.protocol is None:
            object.__setattr__(self, "protocol", "openai.chat-completions")
        if isinstance(self.api_key, str):
            object.__setattr__(self, "api_key", secret_string(self.api_key))
        elif callable(self.api_key) and not isinstance(self.api_key, CustomKeyResolver):
            object.__setattr__(self, "api_key", CustomKeyResolver(self.api_key))
        protocols = SERVER_CUSTOM_PROTOCOLS if self.provider is None else HOSTED_CUSTOM_PROTOCOLS
        if self.protocol is not None and self.protocol not in protocols:
            raise ValueError("custom model protocol is not installed")
        # Without a protocol (a provider-hosted model), the router reads the provider's
        # APIs from the catalogue and checks then that messages goes with Messages.
        if self.protocol is None and self.messages is None:
            return
        if self.protocol not in (None, MESSAGES):
            if self.messages is not None:
                raise ValueError("messages configuration requires the anthropic.messages protocol")
            return
        profile = self.messages
        if (
            not isinstance(profile, dict)
            or set(profile) != {"api_version", "max_output_tokens"}
            or profile.get("api_version") != MESSAGES_API_VERSION
            or type(profile.get("max_output_tokens")) is not int
            or not 1 <= profile["max_output_tokens"] <= 1_000_000
        ):
            raise ValueError(
                "custom Messages requires api_version='2023-06-01' and "
                "max_output_tokens between 1 and 1000000"
            )

    def _check_provider_hosted(self) -> None:
        if self.api_key is not None:
            raise ValueError(
                "a provider-hosted custom model reads its provider's key; omit api_key"
            )
        if not isinstance(self.provider, str) or not self.provider.strip():
            raise ValueError("custom model provider names a catalogue provider")
        if not isinstance(self.upstream_model, str) or not self.upstream_model.strip():
            raise ValueError("a provider-hosted custom model names the provider's upstream_model")


def admit_custom_request(request: dict[str, Any], protocol: str, *, hosted: bool = False) -> None:
    """Refuse controls outside the declared text-and-function-tool profile.

    A provider-hosted model (``hosted``) answers Messages through the reviewed Messages
    projection, so only a model on a server URL is held to the Messages profile here.
    """
    text: dict[str, Any] = request.get("text") or {}
    fmt: dict[str, Any] = text.get("format") or {}
    extensions: dict[str, Any] = request.get("extensions") or {}
    reasoning: dict[str, Any] = request.get("reasoning") or {}
    if reasoning.get("extensions"):
        refuse("$.reasoning.extensions", "this custom model accepts only typed reasoning controls")
    if protocol == CHAT and fmt.get("type") in {"json_object", "json_schema"}:
        refuse("$.text.format", "custom endpoints have no structured-output authority")
    if protocol == RESPONSES:
        if not hosted:
            null_control = next((key for key, value in reasoning.items() if value is None), None)
            if null_control is not None:
                refuse(f"$.reasoning.{null_control}", "custom Responses requires an explicit value")
        # Public store/previousResponseId are Router-owned and resolved separately.
        for key in ("conversation", "previousResponseId"):
            if key in request:
                refuse(f"$.{key}", "custom Responses requires explicit history")
        extension: dict[str, Any] = extensions.get(RESPONSES) or {}
        for key in ("previous_response_id", "conversation", "store", "background"):
            if key in extension and (
                key in {"previous_response_id", "conversation"} or extension[key] is True
            ):
                refuse(
                    f"$.extensions.openai.responses.{key}",
                    "custom Responses has no provider-side stored state",
                )
    if protocol == MESSAGES and not hosted:
        named_options: dict[str, Any] = request.get("providerOptions") or {}
        options = {key: value for key, value in named_options.items() if value is not None}
        anthropic: dict[str, Any] = options.get("anthropic") or {}
        output: dict[str, Any] = anthropic.get("outputConfig") or {}
        if options and not (
            reasoning.get("effort") == "none"
            and "effort" in output
            and options == {"anthropic": {"outputConfig": {"effort": output["effort"]}}}
        ):
            refuse("$.providerOptions", "custom Messages accepts no provider transport controls")
        if extensions.get(MESSAGES):
            refuse("$.extensions.anthropic.messages", "custom Messages accepts no native overrides")
