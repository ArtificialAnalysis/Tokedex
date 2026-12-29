"""Shared structural native-wire validation, separate from semantic admission."""

from __future__ import annotations

import copy
import json
from functools import cache
from importlib.resources import files
from typing import Any

from jsonschema import Draft202012Validator, ValidationError

from tokedex.codecs.hosted_search import refuse_hosted_search
from tokedex.codecs.openai_chat.decode_request import GENERATION_CONTROLS
from tokedex.codecs.shared.inert_fields import (
    asked_chat_body,
    asked_messages_body,
    asked_responses_body,
)
from tokedex.core._internal.json import array_value, is_array, is_object
from tokedex.core._ir_validation import path_of


@cache
def _validator(name: str) -> Any:
    schema: dict[str, Any] = json.loads(
        files("tokedex.codecs").joinpath("_native_wire.v1.json").read_text()
    )
    if name not in schema["$defs"]:
        raise ValueError("unknown native wire contract")
    return Draft202012Validator({**schema, "$ref": "#/$defs/" + name})


def validate_wire(name: str, value: Any) -> None:
    """Validate shared wire structure without including request values in errors."""
    error: ValidationError | None = next(_validator(name).iter_errors(value), None)
    if error is not None:
        raise ValueError(
            f"{path_of(error.absolute_path)}: violates native {error.validator} constraint"
        )


@cache
def _request_validator(name: str) -> Any:
    schema = copy.deepcopy(_validator(name).schema)
    if name in {"ResponseRequest", "ChatCompletionRequest"}:
        # Responses retains unrecognized native extension keys at its canonical
        # boundary. The authoring schema is deliberately narrower than that
        # lossless runtime grammar.
        def extensions(node: Any) -> None:
            if is_object(node):
                if node.get("additionalProperties") is False:
                    node.pop("additionalProperties")
                for child in node.values():
                    extensions(child)
            elif is_array(node):
                for child in node:
                    extensions(child)

        extensions(schema)
        if name == "ResponseRequest":
            message = schema["$defs"]["ResponseMessage"]["properties"]
            message["id"] = {"type": ["string", "null"]}
    definition = dict(schema["$defs"][name])
    # Unknown fields belong to dialect admission, which may retain supported
    # extensions. Present known fields must obey the shared contract.
    definition.pop("additionalProperties", None)
    if name == "ChatCompletionRequest":
        # The Chat codec admits these controls by value and ignores other types.
        # Keep them in the payload for its alias precedence and value checks.
        for key in GENERATION_CONTROLS:
            definition["properties"].pop(key)
    return Draft202012Validator(
        {
            **schema,
            "$ref": "#/$defs/_Ingress",
            "$defs": {**schema["$defs"], "_Ingress": definition},
        }
    )


def _integer_spelling(body: dict[str, Any], *fields: str) -> dict[str, Any]:
    # Provider integer parsers distinguish e.g. 17.0 from 17 on the JSON wire.
    updates = {
        key: int(value)
        for key in fields
        if isinstance(value := body.get(key), float) and value.is_integer()
    }
    return body | updates if updates else body


def provider_body(value: dict[str, Any]) -> dict[str, Any]:
    """Consume gateway task metadata before interpreting the provider dialect."""
    if "task_type" not in value:
        return value
    if not isinstance(value["task_type"], str):
        raise ValueError("compiled router task_type must be a string")
    if value["task_type"] != "general":
        raise ValueError("compiled router task_type is unsupported")
    return {key: child for key, child in value.items() if key != "task_type"}


def admit_native_request(name: str, value: dict[str, Any]) -> dict[str, Any]:
    """Consume router metadata and validate present, protocol-owned input fields.

    A Chat or Responses body comes back without the fields that ask for nothing. A Messages
    body keeps them for a Messages provider.
    """
    value = provider_body(value)
    if name == "ChatCompletionRequest":
        value = asked_chat_body(value)
    elif name == "ResponseRequest":
        value = asked_responses_body(value)
    asked = asked_messages_body(value) if name == "MessageRequest" else value
    if name in ("ChatCompletionRequest", "MessageRequest"):
        # Keep nested search, unsupported declarations and history fail-closed.
        residual = dict(asked)
        if name == "ChatCompletionRequest" and residual.get("web_search_options") == {}:
            residual.pop("web_search_options")
        if name == "MessageRequest" and isinstance(asked.get("tools"), list):
            residual["tools"] = [
                t
                for t in asked["tools"]
                if not (
                    is_object(t)
                    and t.get("name") == "web_search"
                    and t.get("type")
                    in ("web_search_20250305", "web_search_20260209", "web_search_20260318")
                    and set(t)
                    <= {
                        "type",
                        "name",
                        "max_uses",
                        "allowed_domains",
                        "blocked_domains",
                        "cache_control",
                    }
                )
            ]
        if name == "MessageRequest":
            # The Messages decoder pairs server calls with their results. Leave
            # unpaired declarations on the ordinary unsupported path.
            residual["messages"] = [
                {**m, "content": []}
                if is_object(m)
                and m.get("role") == "assistant"
                and is_array(m.get("content"))
                and any(
                    is_object(b) and b.get("type") == "web_search_tool_result"
                    for b in array_value(m.get("content"))
                )
                else m
                for m in array_value(asked.get("messages"))
            ]
        refuse_hosted_search(residual)
    error: ValidationError | None = next(_request_validator(name).iter_errors(asked), None)
    if error is not None:
        raise ValueError(
            f"{path_of(error.absolute_path)}: violates native {error.validator} constraint"
        )
    if name in ("ResponseRequest", "MessageRequest"):
        if name == "ResponseRequest":
            value = _integer_spelling(
                value, "seed", "max_output_tokens", "top_logprobs", "max_tool_calls"
            )
            budget = "reasoning"
        else:
            value = _integer_spelling(value, "max_tokens", "top_k")
            budget = "thinking"
        if is_object(options := value.get(budget)):
            value = {**value, budget: _integer_spelling(options, "budget_tokens")}
    return value
