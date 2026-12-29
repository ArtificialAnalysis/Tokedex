"""Portable structural authority and native canonical semantic validation."""

from __future__ import annotations

import json
import math
from functools import cache, lru_cache
from typing import Any, cast

from tokedex.catalogue import assert_seal, content_digest, runtime_assets
from tokedex.core._request_bounds import OPAQUE_CONTROL_LIST_PATHS, list_bound_key


class CanonicalValidationError(TypeError):
    def __init__(self, path: str, message: str):
        self.path = path
        super().__init__(f"{path}: {message}")


class SensitiveValueError(ValueError):
    def __init__(self, path: str, message: str):
        self.path = path
        super().__init__(f"{path}: {message}")


@lru_cache(maxsize=1)
def contract() -> dict[str, Any]:
    root = runtime_assets()
    value: dict[str, Any] = json.loads(root.joinpath("canonical-ir.v1.json").read_text())
    assert_seal(value, "canonical-ir.v1")
    runtime = json.loads(root.joinpath("runtime.v1.json").read_text())
    if value["revisionInputs"]["runtimeDigest"] != content_digest(
        "compiled-catalogue-runtime.v1", runtime
    ):
        raise ValueError("canonical IR contracts differ from the installed runtime")
    return value


def path_of(parts: Any) -> str:
    path = "$"
    for part in parts:
        if isinstance(part, int):
            path += f"[{part}]"
        elif str(part).isidentifier():
            path += "." + str(part)
        else:
            path += "[" + json.dumps(str(part), ensure_ascii=False) + "]"
    return path


def request_bounds_message(reason: str, maximum: int) -> str:
    return {
        "depth": f"nesting is deeper than {maximum} levels",
        "keys": f"has more than {maximum} keys",
        "number": "number must be finite",
        "token": "token id must be a non-negative safe integer",
        "items": f"has more than {maximum} items",
        "total": (
            f"brings the request past {maximum} list items in all, "
            "including any conversation history restored for this request"
        ),
    }[reason]


class RequestBoundsError(CanonicalValidationError):
    def __init__(self, path: str, reason: str, maximum: int):
        self.reason = reason
        self.maximum = maximum
        super().__init__(path, request_bounds_message(reason, maximum))


def assert_structure_bounds(value: Any, *, request: bool = False, path: str = "$") -> None:
    bounds = contract()["bounds"]
    # Each frame carries its ancestor identities, so shared values at different
    # positions still count against each position's admission limits.
    stack: list[tuple[Any, tuple[Any, ...], int, bool, frozenset[int]]] = [
        (value, (), 1, not request, frozenset())
    ]
    total = 0
    while stack:
        current, parts, depth, opaque, ancestors = stack.pop()
        shown = path + path_of(parts)[1:]
        if isinstance(current, float) and not math.isfinite(current):
            raise RequestBoundsError(shown, "number", 0)
        if not isinstance(current, (dict, list)):
            continue
        if depth > bounds["maxDepth"]:
            raise RequestBoundsError(shown, "depth", bounds["maxDepth"])
        identity = id(cast(Any, current))
        if identity in ancestors:
            raise CanonicalValidationError(shown, "cyclic value is not canonical JSON")
        ancestors = ancestors | {identity}
        if isinstance(current, list):
            current = cast(list[Any], current)
            bound_key = list_bound_key(parts, opaque=opaque)
            token_ids = bound_key == "tokenIdsMaxLength"
            maximum = bounds[bound_key] if bound_key is not None else None
            if maximum is not None and len(current) > maximum:
                raise RequestBoundsError(shown, "items", maximum)
            if token_ids:
                for index, token in enumerate(current):
                    if (
                        type(token) not in (int, float)
                        or not math.isfinite(token)
                        or (int(token) != token or token < 0 or token > 9_007_199_254_740_991)
                    ):
                        raise RequestBoundsError(shown + f"[{index}]", "token", 0)
                continue
            if not opaque:
                total += len(current)
                if total > bounds["listTotalMaxItems"]:
                    raise RequestBoundsError(shown, "total", bounds["listTotalMaxItems"])
            child_opaque = opaque or parts in OPAQUE_CONTROL_LIST_PATHS
            for index in range(len(current) - 1, -1, -1):
                stack.append((current[index], (*parts, index), depth + 1, child_opaque, ancestors))
        else:
            current = cast(dict[str, Any], current)
            if len(current) > bounds["objectMaxKeys"]:
                raise RequestBoundsError(shown, "keys", bounds["objectMaxKeys"])
            for key, child in reversed(list(current.items())):
                child_parts = (*parts, key)
                child_opaque = (
                    opaque
                    or key == "extensions"
                    or (
                        len(parts) == 2
                        and parts[0] == "tools"
                        and key in {"parameters", "outputSchema", "format"}
                    )
                    or child_parts == ("text", "format", "schema")
                )
                stack.append((child, child_parts, depth + 1, child_opaque, ancestors))


def _sensitive_keyword(validator: Any, required: Any, value: Any, schema: Any) -> Any:
    from jsonschema import ValidationError

    from tokedex.core.ir import is_sensitive_reference

    if required and not is_sensitive_reference(value):
        yield ValidationError("must be an invocation-issued sensitive reference")


@cache
def schema_validator(name: str) -> Any:
    from jsonschema import Draft202012Validator, validators

    from tokedex.core.ir import SensitiveReference

    def is_object(_checker: Any, value: Any) -> bool:
        return isinstance(value, (dict, SensitiveReference))

    # Canonical events and items have large oneOf lists. An object whose
    # string tag contradicts a branch's literal or enum cannot match it.
    # Keep overlapping and untagged branches so oneOf still checks uniqueness.
    one_of: Any = cast(Any, Draft202012Validator).VALIDATORS["oneOf"]

    def possible(branch: Any, tag: str) -> bool:
        if not isinstance(branch, dict):
            return True
        rule: Any = cast(dict[str, Any], branch).get("properties", {}).get("type")
        if not isinstance(rule, dict):
            return True
        constraint = cast(dict[str, Any], rule)
        return constraint.get("const", tag) == tag and (
            "enum" not in constraint or tag in constraint["enum"]
        )

    def tagged(validator: Any, branches: list[Any], value: Any, schema: Any) -> Any:
        if type(value) is dict and len(branches) > 1:
            tag = cast(dict[str, Any], value).get("type")
            if type(tag) is str:
                candidates = [branch for branch in branches if possible(branch, tag)]
                if 0 < len(candidates) < len(branches):
                    if next(one_of(validator, candidates, value, schema), None) is None:
                        return
        # Keep original branch positions, paths and failure diagnostics.
        yield from one_of(validator, branches, value, schema)

    checker = Draft202012Validator.TYPE_CHECKER.redefine("object", is_object)
    extend: Any = cast(Any, validators).extend
    validator: Any = extend(
        Draft202012Validator,
        {"x-aa-sensitive-reference": _sensitive_keyword, "oneOf": tagged},
        type_checker=checker,
    )
    schema = {**contract()["jsonSchema"], "$ref": "#/$defs/" + name}
    return validator(schema)


def _assistant_groups(items: list[dict[str, Any]], prefix: tuple[Any, ...]) -> None:
    closed: set[str] = set()
    current: str | None = None
    for index, item in enumerate(items):
        group = item.get("assistantMessageId")
        if item["type"] == "tool_search_output" and item.get("execution") != "server" and group:
            raise CanonicalValidationError(
                path_of((*prefix, index, "assistantMessageId")),
                "only a provider-executed tool search output belongs to an assistant message",
            )
        if group == current:
            continue
        if current is not None:
            closed.add(current)
        current = group
        if group is not None and group in closed:
            raise CanonicalValidationError(
                path_of((*prefix, index, "assistantMessageId")),
                "assistant message group members must be contiguous",
            )


def _usage(value: dict[str, Any], prefix: tuple[Any, ...] = ()) -> None:
    incoming, outgoing = value["inputTokens"], value["outputTokens"]
    if value["totalTokens"] != incoming + outgoing:
        raise CanonicalValidationError(
            path_of((*prefix, "totalTokens")), "must equal inputTokens + outputTokens"
        )
    inp = value.get("inputTokensDetails", {})
    out = value.get("outputTokensDetails", {})
    checks = [
        (
            "inputTokensDetails",
            any(type(v) in (int, float) and v > incoming for v in inp.values())
            or inp.get("cachedTokens", 0) + inp.get("cacheWriteTokens", 0) > incoming,
        ),
        (
            "outputTokensDetails",
            any(type(v) in (int, float) and v > outgoing for v in out.values())
            or out.get("reasoningTokens", 0) + out.get("answerTokens", 0) > outgoing
            or out.get("acceptedPredictionTokens", 0) + out.get("rejectedPredictionTokens", 0)
            > outgoing,
        ),
    ]
    for key, invalid in checks:
        if invalid:
            raise CanonicalValidationError(
                path_of((*prefix, key)), "token details must be subsets of their normalized total"
            )


def _response(value: dict[str, Any], prefix: tuple[Any, ...] = ()) -> None:
    _assistant_groups(value["output"], (*prefix, "output"))
    ids: set[str] = set()
    for index, item in enumerate(value["output"]):
        if item["id"] in ids:
            raise CanonicalValidationError(
                path_of((*prefix, "output", index, "id")), "must be unique"
            )
        ids.add(item["id"])
    if value.get("usage") is not None:
        _usage(value["usage"], (*prefix, "usage"))


def _result(value: dict[str, Any], prefix: tuple[Any, ...] = ()) -> None:
    responses, coordinates = value["responses"], value["coordinates"]
    if len(responses) != len(coordinates):
        raise CanonicalValidationError(
            path_of((*prefix, "coordinates")), "must contain one coordinate per response"
        )
    if len(responses) > 1 and "invocation" not in value:
        raise CanonicalValidationError(
            path_of((*prefix, "invocation")), "is required for a multi-response invocation"
        )
    seen: set[tuple[int, int]] = set()
    for index, coordinate in enumerate(coordinates):
        if coordinate["responseIndex"] != index:
            raise CanonicalValidationError(
                path_of((*prefix, "coordinates", index, "responseIndex")),
                "must equal its response index",
            )
        key = (coordinate["inputIndex"], coordinate["candidateIndex"])
        if key in seen:
            raise CanonicalValidationError(
                path_of((*prefix, "coordinates", index)), "must be unique"
            )
        seen.add(key)
    for index, response in enumerate(responses):
        if len(responses) > 1 and response.get("usage") is not None:
            raise CanonicalValidationError(
                path_of((*prefix, "responses", index, "usage")),
                "aggregate usage belongs to invocation",
            )
        _response(response, (*prefix, "responses", index))
    if value.get("invocation", {}).get("usage") is not None:
        _usage(value["invocation"]["usage"], (*prefix, "invocation", "usage"))


def _event(value: dict[str, Any], prefix: tuple[Any, ...] = ()) -> None:
    kind = value["type"]
    if "response" in value:
        if value["response"]["id"] != value["responseId"]:
            raise CanonicalValidationError(
                path_of((*prefix, "responseId")), "must equal response.id"
            )
        _response(value["response"], (*prefix, "response"))
    payload = {
        "response.output_text.done",
        "response.reasoning_text.done",
        "response.reasoning_summary_text.done",
    }
    tool = {
        "response.function_call_arguments.done",
        "response.custom_tool_call_input.done",
        "response.mcp_call_arguments.done",
        "response.code_interpreter_call_code.done",
    }
    required = (
        "delta"
        if kind.endswith(".delta")
        else (
            "text"
            if kind in payload
            else "value"
            if kind in tool
            else ("refusal" if kind == "response.refusal.done" else None)
        )
    )
    if required is not None and required not in value:
        raise CanonicalValidationError(path_of((*prefix, required)), f"is required for {kind}")
    if kind == "response.function_call_arguments.done" and "name" not in value:
        raise CanonicalValidationError(
            path_of((*prefix, "name")), "is required for function-call arguments done"
        )
    if kind != "response.function_call_arguments.done" and "name" in value:
        raise CanonicalValidationError(
            path_of((*prefix, "name")), "is only valid for function-call arguments done"
        )


def validate(name: str, value: Any) -> None:
    assert_structure_bounds(value, request=name == "CanonicalResponseRequestSchema")
    error = next(schema_validator(name).iter_errors(value), None)
    if error is not None:
        # Provider options can contain credentials. Never repeat an instance's
        # representation (jsonschema's default error message does).
        raise CanonicalValidationError(
            path_of(error.absolute_path), f"violates canonical {error.validator} constraint"
        )
    if name == "CanonicalResponseRequestSchema":
        if isinstance(value["input"], list):
            _assistant_groups(value["input"], ("input",))
        if value.get("previousResponseId") is not None and value.get("conversation") is not None:
            raise CanonicalValidationError(
                "$", "previousResponseId and conversation are mutually exclusive"
            )
        count = value.get("candidateCount")
        if count is not None and (count < 1 or int(count) != count):
            raise CanonicalValidationError("$.candidateCount", "must be a positive integer")
        logprobs = value.get("logprobs")
        if logprobs and logprobs.get("topLogprobs") is not None and not logprobs["enabled"]:
            raise CanonicalValidationError("$.logprobs.topLogprobs", "requires logprobs.enabled")
        if value.get("audio") is not None and "audio" not in (value.get("modalities") or []):
            raise CanonicalValidationError("$.audio", "requires the audio modality")
        choice = value.get("toolChoice")
        if isinstance(choice, dict):
            choice = cast(dict[str, Any], choice)
            targets: list[dict[str, Any]] = (
                choice["tools"] if choice["type"] == "allowed_tools" else [choice]
            )
            for target in targets:

                def matches(tool: dict[str, Any]) -> bool:
                    kind = target["type"]
                    return tool["type"] == kind and (
                        tool.get("name") == target.get("name")
                        if kind in {"function", "custom"}
                        else tool.get("serverLabel") == target.get("serverLabel")
                        if kind == "mcp"
                        else True
                    )

                tools: list[dict[str, Any]] = value.get("tools") or []
                if not any(matches(tool) for tool in tools):
                    raise CanonicalValidationError("$.toolChoice", "must name a declared tool")
    elif name == "CanonicalResponseSchema":
        _response(value)
    elif name == "CanonicalUsageSchema":
        _usage(value)
    elif name == "CanonicalStreamEventSchema":
        _event(value)
    elif name == "ModelInvocationResultSchema":
        _result(value)
    elif name == "ModelStreamEventSchema":
        event = value["event"]
        if event["type"] == "invocation.completed":
            result = event["result"]
            _result(result, ("event", "result"))
            if (
                event["sequenceNumber"] != 0
                or "invocation" not in result
                or result["responses"]
                or result["coordinates"]
                or not result.get("extensions")
            ):
                raise CanonicalValidationError(
                    "$.event.result", "invalid candidate-less invocation terminal"
                )
        else:
            _event(event, ("event",))
            if value.get("invocation", {}).get("usage") is not None:
                _usage(value["invocation"]["usage"], ("invocation", "usage"))
