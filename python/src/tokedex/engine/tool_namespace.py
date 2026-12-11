"""Flatten a Responses tool namespace for a target that has none, as its Group reviews it.

Each nested function tool keeps its identity in the name ``<namespace>__<tool>``, and the
namespaced history takes the same names. TypeScript's ``projectUnsupportedToolFamilies`` is
the reference.
"""

from __future__ import annotations

import copy
import re
from dataclasses import dataclass, field
from typing import Any

from tokedex.core._internal.json import is_array, is_object
from tokedex.core.ir import FidelityDegradation, FidelityError, FidelityIssue, FidelityPolicy
from tokedex.engine.errors import GatewayError
from tokedex.engine.tool_admission import admit_namespaced_responses_tools

Json = dict[str, Any]

TOOLS = "$.tools"
FEATURE = "operational.tool-namespace"
SEPARATOR = "__"
_CALLER_TOOL = re.compile(r"^\$\.tools\[(\d+)\](.*)$", re.DOTALL)
_INPUT_ITEM = re.compile(r"^\$\.input\[(\d+)\](.*)$", re.DOTALL)


def _unsupported(message: str, code: str | None = None, index: int | None = None) -> GatewayError:
    return GatewayError(
        "UnsupportedRequest",
        "compiled public group: " + message,
        code=code,
        path=None if index is None else f"$.tools[{index}]",
    )


@dataclass
class Flattening:
    """What flattening changed in one request."""

    degradations: list[FidelityDegradation] = field(default_factory=list[FidelityDegradation])
    reshaped: int | None = None
    """The first caller tool the projection reshaped, which a strict caller is told about."""
    caller_tools: list[Json] | None = None
    """The caller's own tool list, kept when flattening replaced it."""

    def caller_position(self, error: FidelityError, projected: list[Json] | None) -> FidelityError:
        """A refusal of a projected tool names the caller's tool, or no tool when the
        projection made it. A tool that passed through unchanged is found in the caller's list
        as the same occurrence of an equal declaration."""
        caller_tools = self.caller_tools
        if caller_tools is None or projected is None:
            return error

        def caller(path: str) -> str:
            match = _CALLER_TOOL.match(path)
            if match is None:
                return path
            index = int(match.group(1))
            if index >= len(projected):
                return TOOLS
            tool = projected[index]
            occurrence = sum(1 for earlier in projected[:index] if earlier == tool)
            positions = [at for at, declared in enumerate(caller_tools) if declared == tool]
            if occurrence >= len(positions):
                return TOOLS
            return f"$.tools[{positions[occurrence]}]{match.group(2)}"

        moved = FidelityError(
            [issue.model_copy(update={"path": caller(issue.path)}) for issue in error.issues],
            "request",
        )
        moved.__cause__ = error
        return moved

    def admit(self, policy: FidelityPolicy, group: Json, own: Json) -> None:
        """Strict keeps the caller's tools, so a reshaped tool is refused naming it; best effort
        admits only what the selected member reviewed itself."""
        if not self.degradations:
            return
        if policy != "best_effort" and self.reshaped is not None:
            raise _unsupported(
                f"Group {group['groupId']} reshapes tool {self.reshaped} only at best effort",
                "tool-requires-best-effort",
                self.reshaped,
            )
        decisions: list[Json] = own["operation"]["fidelityAdmission"].get(
            "degradationDecisions", []
        )
        unowned = [
            loss
            for loss in self.degradations
            if policy != "best_effort" or not _admitted(decisions, loss)
        ]
        if unowned:
            raise FidelityError(
                [
                    FidelityIssue(
                        code=loss.code, path=loss.path, feature=loss.feature, reason=loss.reason
                    )
                    for loss in unowned
                ],
                "request",
            )


def _admitted(decisions: list[Json], loss: FidelityDegradation) -> bool:
    return any(
        rule["resultContract"]["reportCode"] == loss.code
        and rule["action"] == loss.action
        and rule["when"]["canonicalPath"] in (loss.path, *(loss.related_paths or []))
        for rule in decisions
    )


def _projection_decision(decisions: list[Json], feature: str) -> Json | None:
    return next(
        (
            rule
            for rule in decisions
            if rule["when"].get("canonicalPath") == TOOLS
            and rule["when"].get("semanticFeatureId") == feature
        ),
        None,
    )


def _degradation(
    decision: Json, path: str, feature: str, target: str, reason: str
) -> FidelityDegradation:
    loss = FidelityDegradation(
        code=decision["resultContract"]["reportCode"],
        path=path,
        feature=feature,
        action=decision["action"],
        source=feature,
        target=target,
        reason=reason,
    )
    if path != TOOLS:
        loss = loss.model_copy(update={"related_paths": [TOOLS]})
    return loss


def _reshapes(tool: Json, decisions: list[Json]) -> bool:
    """A tool the projection reshapes in place of the caller's declaration."""
    kind = tool.get("type")
    if kind == "namespace":
        return True
    if kind == "custom":
        return _projection_decision(decisions, "operational.custom-tool") is not None
    if kind in {"web_search", "web_search_preview"}:
        extension: Json = (tool.get("extensions") or Json()).get("openai.responses") or Json()
        return extension.get("external_web_access") is False
    return False


def replayed_declarations(items: list[Json]) -> list[int]:
    """Namespaces declared before the previous turn: the target has only a current tool list,
    so they are never promoted into it."""
    user = next(
        (
            index
            for index in range(len(items) - 1, -1, -1)
            if items[index].get("type") == "message" and items[index].get("role") == "user"
        ),
        0,
    )
    previous_turn = next(
        (
            index
            for index in range(user - 1, -1, -1)
            if items[index].get("type") in {"function_call", "custom_tool_call"}
            or items[index].get("type") == "message"
            and items[index].get("role") == "assistant"
        ),
        -1,
    )
    return [
        index
        for index, item in enumerate(items[: max(previous_turn, 0)])
        if item.get("type") == "additional_tools"
        and item.get("role") == "developer"
        and is_array(item.get("tools"))
        and item["tools"]
        and all(is_object(tool) and tool.get("type") == "namespace" for tool in item["tools"])
    ]


def flatten_item(item: Json) -> Json:
    """A client may echo a call in the flattened name it was given or in the namespace and name
    it declared; both name the same target tool."""
    if item.get("type") not in {"function_call", "function_call_output", "custom_tool_call"}:
        return item
    namespace = item.get("namespace")
    if not isinstance(namespace, str) or not namespace:
        return item
    flattened = {key: value for key, value in item.items() if key != "namespace"}
    name = flattened.get("name")
    if isinstance(name, str) and not name.startswith(namespace + SEPARATOR):
        flattened["name"] = namespace + SEPARATOR + name
    return flattened


def flatten_tool_namespaces(request: Json, group: Json, policy: FidelityPolicy) -> Flattening:
    """Flatten the caller's namespace tools and the history that names them, in place, as the
    Group reviews it. A target speaking the client's protocol keeps the caller's tools unless
    its Group declares a tool reshaping."""
    operation = group["operation"]
    decisions: list[Json] = operation["fidelityAdmission"].get("degradationDecisions", [])
    same_protocol = operation["providerDialectId"] == group["clientDialectId"]
    if same_protocol and not any(rule["when"].get("canonicalPath") == TOOLS for rule in decisions):
        return Flattening()
    decision = _projection_decision(decisions, FEATURE)
    flattening = Flattening()
    tools: list[Json] = []
    flattened: set[str] = set()
    declared: list[Json] = request.get("tools") or []
    for index, tool in enumerate(declared):
        if flattening.reshaped is None and _reshapes(tool, decisions):
            flattening.reshaped = index
        if tool.get("type") != "namespace":
            tools.append(tool)
            continue
        if decision is None:
            raise _unsupported(
                "Group request has an unadmitted tool family", "unadmitted-tool", index
            )
        if not flattening.degradations:
            flattening.degradations.append(
                _degradation(
                    decision,
                    TOOLS,
                    "tool namespace",
                    "name_prefixed_function_tools",
                    "The target declares no tool namespace, so each nested tool keeps its "
                    "identity in a prefixed name.",
                )
            )
        config = tool.get("config")
        namespace = config.get("name") if is_object(config) else None
        nested = config.get("tools") if is_object(config) else None
        if not isinstance(namespace, str) or not namespace or not is_array(nested):
            raise _unsupported(f"Group request tool {index} declares an incomplete tool namespace")
        for entry in nested:
            if not is_object(entry) or entry.get("type") != "function":
                kind = entry.get("type") if is_object(entry) else None
                raise _unsupported(
                    f"Group request tool {index} nests an unadmitted {kind} tool",
                    "unadmitted-nested-tool",
                    index,
                )
            name = namespace + SEPARATOR + entry["name"]
            flattened.add(name)
            tools.append({**entry, "name": name})
    items = request.get("input")
    replayed = False
    if decision is not None and not same_protocol and policy == "best_effort" and is_array(items):
        indices = replayed_declarations(items)
        if indices:
            try:
                admit_namespaced_responses_tools(
                    {"input": [items[index] for index in indices]}, same_native=True
                )
            except FidelityError as error:

                def declared_at(path: str) -> str:
                    match = _INPUT_ITEM.match(path)
                    if match is None or int(match.group(1)) >= len(indices):
                        return path
                    return f"$.input[{indices[int(match.group(1))]}]{match.group(2)}"

                raise FidelityError(
                    [
                        issue.model_copy(update={"path": declared_at(issue.path)})
                        for issue in error.issues
                    ],
                    "request",
                ) from error
            flattening.degradations.append(
                _degradation(
                    decision,
                    f"$.input[{indices[0]}].tools",
                    "replayed tool namespaces",
                    "name_prefixed_tool_history",
                    "The target has no declaration carrier in replayed turns, so historical "
                    "calls keep prefixed names and only current tools can be called.",
                )
            )
            dropped = set(indices)
            items = [item for index, item in enumerate(items) if index not in dropped]
            replayed = True
    if not flattening.degradations:
        return Flattening()
    # Two tools of one name reach the target as one ambiguous declaration.
    names = [tool["name"] for tool in tools if isinstance(tool.get("name"), str)]
    collision = next(
        (
            name
            for index, name in enumerate(names)
            if name in flattened and names.index(name) != index
        ),
        None,
    )
    if collision is not None:
        raise _unsupported(
            f"Group request declares tool {collision} twice once its namespace is flattened"
        )
    if (flattened or replayed) and is_array(items):
        items = [flatten_item(item) for item in items]
    if is_array(items):
        request["input"] = items
    if request.get("tools") is not None:
        flattening.caller_tools = copy.deepcopy(declared)
        request["tools"] = tools
    return flattening
