"""Tests for the `tool()` factory (port of `tools.test.ts`).

Python divergences from the TS test:
* `parameters` is a pydantic args model (the `zod` schema analog).
* `execute` receives a validated model instance, not a raw dict.
* A dataclass `ToolDef` always has an `execute` attribute, so "omits execute"
  becomes "`execute is None`".
"""

from __future__ import annotations

from pydantic import BaseModel

from tokedex.core.tools import ToolDef, tool


class _City(BaseModel):
    city: str


class _CityCountry(BaseModel):
    city: str
    country: str


class _EchoArgs(BaseModel):
    value: str


def test_creates_tooldef_with_name_description_parameters() -> None:
    t = tool("get_weather", "Get current weather for a city.", parameters=_City)
    assert isinstance(t, ToolDef)
    assert t.name == "get_weather"
    assert t.description == "Get current weather for a city."
    assert t.parameters is _City


def test_cached_schema_is_closed_and_required() -> None:
    t = tool("x", "x", parameters=_CityCountry)
    assert isinstance(t.json_schema, dict)
    assert t.json_schema["additionalProperties"] is False
    assert sorted(t.json_schema["required"]) == ["city", "country"]
    assert t.json_schema["type"] == "object"


async def test_preserves_execute_and_passes_validated_model() -> None:
    async def _echo(args: _EchoArgs) -> str:
        return args.value.upper()

    t = tool("echo", "echo input", parameters=_EchoArgs, execute=_echo)
    assert t.execute is not None
    result = await t.execute(_EchoArgs(value="hi"))
    assert result == "HI"


def test_tooldef_equality_ignores_execute() -> None:
    # `execute` is compare=False, so two tools with the same data compare equal
    # regardless of the callback (the wire-data round-trip property).
    async def _exec(args: _City) -> str:
        return args.city

    a = tool("t", "d", parameters=_City, execute=_exec)
    b = tool("t", "d", parameters=_City)
    assert a == b
