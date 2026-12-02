"""Canonical tool definitions and the Pydantic-backed ``tool()`` factory."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Generic, TypeVar, cast

from pydantic import BaseModel
from pydantic_core import PydanticUndefined, PydanticUndefinedType

from tokedex.core.ir import PromptCacheBreakpoint
from tokedex.core.json_schema import pydantic_to_strict_json_schema

__all__ = ["ToolDef", "ToolExecute", "ToolOptions", "tool"]

# A tool's args model — the user's typed pydantic schema (the `z.infer` analog).
T = TypeVar("T", bound=BaseModel)

# `execute` may be sync OR async (the TS `MaybeAsync<TResult>`); the runner awaits
# only when the return is awaitable. It receives a VALIDATED model instance — the
# `zod.parse()`-typed-object analog — not a raw dict.
ToolExecute = Callable[[T], "Awaitable[Any] | Any"]


@dataclass(frozen=True)
class ToolDef:
    """A tool the model may call.

    A frozen dataclass (NOT a pydantic model): it carries a non-serialisable
    callable and a schema cached at construction. `execute` is excluded from
    equality/hash (`compare=False`) so two tools compare by data only — the
    `ToolDef` round-trips as data exactly like the TS wire shape. Codecs read
    `json_schema` / `name` directly; a whole `ChatRequest` is never dumped
    through pydantic at the wire boundary.
    """

    name: str
    description: str
    # The user's pydantic args model (the `zod` schema analog).
    parameters: type[BaseModel]
    # tool() caches generated values; caller-authored tools retain schema presence.
    json_schema: dict[str, Any] | None | PydanticUndefinedType = PydanticUndefined
    strict_compatible: bool | None = None
    # Present  -> `run` calls it; result becomes a tool message.
    # Absent   -> caller runs the tool; missing `execute` under the loop raises
    #             ToolExecutionError(NoExecuteCallback). Receives a *validated*
    #             model instance, not a raw dict.
    execute: ToolExecute[BaseModel] | None = field(compare=False, default=None)
    prompt_cache_breakpoint: PromptCacheBreakpoint | None = None


@dataclass(frozen=True)
class ToolOptions(Generic[T]):
    """The ``tool()`` option bag (TS ``ToolOptions`` parity).

    A typed container for authoring a tool: pass its fields as keyword arguments
    to :func:`tool` (``tool(opts.name, opts.description, parameters=opts.parameters,
    execute=opts.execute)``). ``execute`` receives a validated ``parameters``
    instance.
    """

    name: str
    description: str
    parameters: type[T]
    execute: ToolExecute[T] | None = None


def tool(
    name: str,
    description: str,
    *,
    parameters: type[T],
    execute: ToolExecute[T] | None = None,
) -> ToolDef:
    """Build a :class:`ToolDef` from a pydantic args model (the ``tool()`` factory).

    Generates ``parameters``'s JSON schema, runs canonical normalization + the
    generator-agnostic strict-patch, and **caches** the resulting ``json_schema``
    + ``strict_compatible`` on the ``ToolDef`` (translators read them directly and
    never re-derive per request). The typed ``execute`` callback is wrapped
    verbatim — ``run`` validates raw arguments via
    ``parameters.model_validate(...)`` (default ``extra="ignore"`` = zod
    strip-extras) and calls ``execute`` with the resulting model instance.
    """
    json_schema, strict_compatible = pydantic_to_strict_json_schema(parameters)
    return ToolDef(
        name=name,
        description=description,
        parameters=parameters,
        json_schema=json_schema,
        strict_compatible=strict_compatible,
        # `execute` is bivariant in TS (a ToolDef<unknown> holding a ToolDef<TArgs>
        # callback). Python has no bivariant callables, so we erase here; the
        # runtime always passes a validated `parameters` instance.
        execute=cast("ToolExecute[BaseModel] | None", execute),
    )
