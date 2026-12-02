"""Shared preparation and validation for structured terminal run output."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Generic, TypeVar

from pydantic import BaseModel

from tokedex.core.errors import (
    ConfigurationError,
    ConfigurationErrorData,
    StructuredOutputError,
    StructuredOutputErrorData,
)
from tokedex.core.json_schema import pydantic_to_strict_json_schema
from tokedex.core.types import ResponseFormatJsonSchema

TOutput = TypeVar("TOutput", bound=BaseModel)

OUTPUT_INSTRUCTION = "Return the final answer as JSON matching the requested schema."


@dataclass(frozen=True)
class PreparedRunOutput(Generic[TOutput]):
    schema: type[TOutput]
    response_format: ResponseFormatJsonSchema


def prepare_run_output(
    schema: type[TOutput],
    *,
    name: str | None,
    description: str | None,
) -> PreparedRunOutput[TOutput]:
    json_schema, strict_compatible = pydantic_to_strict_json_schema(schema)
    if json_schema.get("type") != "object":
        observed = json_schema.get("type", "unknown")
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig",
                message=(
                    f'run() outputSchema requires an object schema; got "{observed}". '
                    "Use an object schema with a named field for the value."
                ),
            )
        )
    return PreparedRunOutput(
        schema=schema,
        response_format=ResponseFormatJsonSchema(
            json_schema=json_schema,
            strict=strict_compatible,
            name=name,
            description=description,
        ),
    )


def parse_run_output(prepared: PreparedRunOutput[TOutput], text: str) -> TOutput:
    try:
        decoded = json.loads(text)
    except json.JSONDecodeError as exc:
        raise StructuredOutputError(
            StructuredOutputErrorData(
                subkind="InvalidJson",
                message=f"run: terminal output was not valid JSON: {exc}",
                cause=exc,
            )
        ) from exc

    try:
        return prepared.schema.model_validate(decoded)
    except Exception as exc:  # pydantic ValidationError; keep a defensive native boundary
        raise StructuredOutputError(
            StructuredOutputErrorData(
                subkind="SchemaValidationFailed",
                message=f"run: terminal output did not match outputSchema: {exc}",
                cause=exc,
            )
        ) from exc
