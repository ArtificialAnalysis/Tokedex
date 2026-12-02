"""structured() entrypoint — typed structured output via pydantic.

Port of `structured.ts`. v0.1 is non-streaming. The TS Zod schema becomes a
**pydantic model type** (`schema: type[T]`): its JSON Schema is generated +
strict-patched (`pydantic_to_strict_json_schema`), placed into
`response_format`, and `chat()` runs the call. The model text is parsed with
`schema.model_validate(json.loads(text))` — pydantic's `.parse()` analog (default
`extra="ignore"` = zod strip-extras); validation failures raise
`pydantic.ValidationError` un-wrapped (the user wraps in try/except; JSON-repair /
model-retry is out of scope).

The TS overload `normalize*Args` surface is GONE: the first positional **is** the
prompt-or-messages, `schema` and everything else are keyword-only — the
slot-confusion the runtime guards defended against cannot arise.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Generic, TypeVar

from pydantic import BaseModel

from tokedex.core.chat import ChatCallOptions
from tokedex.core.chat_lane import ChatLane, chat_lane
from tokedex.core.errors import ConfigurationError, ConfigurationErrorData
from tokedex.core.ir import FidelityDecision, FidelityPolicy
from tokedex.core.json_schema import pydantic_to_strict_json_schema
from tokedex.core.provider import CancelToken
from tokedex.core.router import TokedexRouter
from tokedex.core.types import (
    ChatRequest,
    ChatResponse,
    Message,
    ResponseFormatJsonSchema,
    UserMessage,
)

__all__ = ["StructuredOptions", "StructuredResponse", "structured"]

T = TypeVar("T", bound=BaseModel)


@dataclass(frozen=True)
class StructuredResponse(Generic[T]):
    """The structured result: the validated `parsed` model + the `raw`
    `ChatResponse` it was decoded from."""

    parsed: T
    raw: ChatResponse


@dataclass(frozen=True)
class StructuredOptions(Generic[T]):
    """Authoring-time option bag (TS `StructuredOptions` parity). `structured()`
    itself takes these as keyword arguments — this type is exported for callers
    that prefer to build the bag explicitly."""

    schema: type[T]
    messages: Sequence[Message] | None = None
    schema_name: str | None = None
    description: str | None = None
    temperature: float | None = None
    max_output_tokens: int | None = None
    provider_options: dict[str, dict[str, Any]] | None = None
    extra: dict[str, dict[str, Any]] | None = None
    tags: Sequence[str] | None = None


async def structured(
    router: TokedexRouter | ChatLane,
    prompt_or_messages: str | Sequence[Message],
    /,
    *,
    schema: type[T],
    schema_name: str | None = None,
    description: str | None = None,
    temperature: float | None = None,
    max_output_tokens: int | None = None,
    provider_options: dict[str, dict[str, Any]] | None = None,
    extra: dict[str, dict[str, Any]] | None = None,
    tags: Sequence[str] | None = None,
    cancel: CancelToken | None = None,
    request_id_override: str | None = None,
    fidelity: FidelityPolicy | None = None,
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None,
) -> StructuredResponse[T]:
    """Run a typed structured-output call. The first positional is the
    prompt-string or message list; `schema` (a pydantic model type) and the rest
    are keyword-only."""
    lane = chat_lane(router)
    if lane.model is None:
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig", message="structured: router has no routes"
            )
        )
    model = lane.model

    json_schema, strict_compatible = pydantic_to_strict_json_schema(schema)

    # Provider strict modes only accept an OBJECT as the top-level response
    # schema. Catch bare primitives / arrays (e.g. a `RootModel[str]`) up-front
    # with an actionable error rather than a cryptic provider 400.
    if json_schema.get("type") != "object":
        observed = json_schema.get("type", "unknown")
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig",
                message=(
                    f'structured() requires an object schema; got "{observed}". Wrap your schema '
                    "in a model with a single field, or use chat() and parse manually."
                ),
            )
        )

    messages: list[Message] = (
        [UserMessage(content=prompt_or_messages)]
        if isinstance(prompt_or_messages, str)
        else list(prompt_or_messages)
    )

    response_format = ResponseFormatJsonSchema(
        json_schema=json_schema,
        strict=strict_compatible,
        name=schema_name,
        description=description,
    )

    request = ChatRequest(
        model=model,
        messages=messages,
        response_format=response_format,
        temperature=temperature,
        max_output_tokens=max_output_tokens,
        provider_options=provider_options,
        extra=extra,
        tags=list(tags) if tags is not None else None,
    )

    raw = await lane.chat(
        request,
        ChatCallOptions(
            cancel=cancel,
            request_id_override=request_id_override,
            fidelity=fidelity,
            admit_fidelity=admit_fidelity,
        ),
    )

    # `.model_validate` not a safe variant — let pydantic raise with full
    # diagnostic detail (the TS `schema.parse(JSON.parse(text))` semantics).
    parsed = schema.model_validate(json.loads(raw.text))
    return StructuredResponse(parsed=parsed, raw=raw)
