"""Profile-owned semantic admission and explicit degradation reporting."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Set
from typing import Any

from tokedex.core.ir import (
    FidelityDegradation,
    FidelityIssue,
    FidelityPolicy,
    canonical_value,
    fidelity_report,
)

Json = dict[str, Any]
_MANDATORY = set(
    (
        "id itemId callId assistantMessageId providerState encryptedContent arguments output "
        "toolChoice tools name reasoning summary refusal annotation annotations phase hosted "
        "continuation stream usage secrets responseIndex inputIndex candidateIndex outputIndex "
        "contentIndex sequenceNumber"
    ).split()
)
_ADVISORY_REASONING = {("reasoning", "summary"), ("reasoning", "mode"), ("reasoning", "display")}
# A forced tool choice is never forwarded unhonoured: a text answer cannot stand
# in for the tool call the caller required.
_FORWARD_UNHONOURED_CONTROLS = {
    "provider.degradation.tools.parallel_false_unhonoured": "$.parallelToolCalls",
    "provider.degradation.output.stop_sequences_unhonoured": "$.stop",
    "provider.degradation.reasoning.thinking_budget_unhonoured": "$.reasoning.budgetTokens",
    "provider.degradation.reasoning.effort_unhonoured": "$.reasoning.effort",
}


def _path_segments(path: str) -> tuple[str, ...]:
    if not path.startswith("$"):
        raise TypeError("path must begin with $")
    segments: list[str] = []
    while path != "$":
        match = re.match(r"^\$\.([A-Za-z_$][A-Za-z0-9_$]*)", path)
        if match is not None:
            segments.append(match[1])
        else:
            match = re.match(r"^\$\[(0|[1-9][0-9]*)\]", path)
            if match is not None:
                segments.append(match[1])
            else:
                match = re.match(r"""^\$\[((?:"(?:[^"\\]|\\.)*")|(?:'(?:[^'\\]|\\.)*'))\]""", path)
                if match is None:
                    raise TypeError("invalid canonical path syntax")
                literal = match[1]
                if literal.startswith("'"):
                    literal = '"' + literal[1:-1].replace('"', '\\"') + '"'
                try:
                    value = json.loads(literal)
                except ValueError as error:
                    raise TypeError("invalid canonical path segment") from error
                if not isinstance(value, str) or not value:
                    raise TypeError("invalid canonical path segment")
                segments.append(value)
        path = "$" + path[match.end() :]
    return tuple(segments)


def _predicate(predicate: Json) -> None:
    clauses = [predicate[key] for key in ("all", "any", "none") if key in predicate]
    if not clauses or any(not clause for clause in clauses):
        raise TypeError("provider predicate must contain non-empty clauses")


def _matches(predicate: Json, features: Set[str]) -> bool:
    return (
        all(feature in features for feature in predicate.get("all", []))
        and ("any" not in predicate or any(feature in features for feature in predicate["any"]))
        and all(feature not in features for feature in predicate.get("none", []))
    )


def validate_provider_degradations(profile: Mapping[str, Any]) -> None:
    seen: set[str] = set()
    for rule in profile.get("degradations", []):
        _predicate(rule["when"])
        code = rule["code"]
        if (
            not isinstance(code, str)
            or not code.startswith("provider.degradation.")
            or code in seen
        ):
            raise TypeError("provider degradation code must be valid and unique")
        seen.add(code)
        if rule["semantic"] not in {"advisory", "operational"} or rule["action"] not in {
            "omit",
            "approximate",
            "provider_default",
            "serialize",
            "forward_unhonoured",
        }:
            raise TypeError("provider degradation semantic or action is invalid")
        if any(not rule[key] for key in ("feature", "source", "reason")):
            raise TypeError("provider degradation has an empty descriptor")
        if rule["action"] == "forward_unhonoured":
            if (
                code not in _FORWARD_UNHONOURED_CONTROLS
                or rule["path"] != _FORWARD_UNHONOURED_CONTROLS[code]
                or rule["semantic"] != "operational"
                or "relatedPaths" in rule
            ):
                raise TypeError("forwarded control is outside the closed list")
            continue
        for path in [rule["path"], *rule.get("relatedPaths", [])]:
            segments = _path_segments(path)
            advisory = rule["semantic"] == "advisory" and segments in _ADVISORY_REASONING
            if not advisory and any(segment in _MANDATORY for segment in segments):
                raise TypeError("provider degradation targets mandatory semantics")


def validate_provider_profile(profile: Mapping[str, Any]) -> None:
    if "continuationDomain" in profile and not profile["continuationDomain"].strip():
        raise TypeError("provider profile has an empty continuationDomain")
    tools = profile["capabilities"].get("function_tools")
    if tools is not None and tools != "unsupported" and "functionInputSchema" not in profile:
        raise TypeError("provider profile advertises function tools without input-schema semantics")
    if any(rule["fidelity"] != "unsupported" for rule in profile.get("constraints", [])):
        raise TypeError("provider constraints must be unsupported")
    validate_provider_degradations(profile)


def evaluate_provider_degradations(
    profile: Mapping[str, Any], features: Set[str], policy: FidelityPolicy = "strict"
) -> list[FidelityDegradation]:
    validate_provider_degradations(profile)
    if policy == "strict":
        return []
    return [
        FidelityDegradation.model_validate(
            {
                **{
                    key: value
                    for key, value in rule.items()
                    if key not in {"when", "semantic", "namesRelatedPaths"}
                },
                "providerProfileId": profile["id"],
            }
        )
        for rule in profile.get("degradations", [])
        if _matches(rule["when"], features)
    ]


def apply_provider_degradations(
    profile: Mapping[str, Any],
    features: Set[str],
    issues: list[FidelityIssue],
    policy: FidelityPolicy = "strict",
) -> Json:
    # What some rules give up is known only from the request, so the report names it.
    naming = {
        rule["code"] for rule in profile.get("degradations", []) if rule.get("namesRelatedPaths")
    }
    approved: list[FidelityDegradation] = []
    for entry in evaluate_provider_degradations(profile, features, policy):
        for issue in issues:
            if (
                issue.fidelity == "unsupported"
                and issue.code == entry.code
                and (issue.path == entry.path or issue.path in (entry.related_paths or []))
            ):
                if entry.code in naming and issue.related_paths is not None:
                    entry = entry.model_copy(update={"related_paths": issue.related_paths})
                approved.append(entry)
                break
    by_code = {entry.code: entry for entry in approved}
    remaining = [
        issue
        for issue in issues
        if (entry := by_code.get(issue.code or "")) is None
        or (issue.path != entry.path and issue.path not in (entry.related_paths or []))
    ]
    return fidelity_report(remaining, policy, approved)


def evaluate_provider_constraints(profile: Mapping[str, Any], features: Set[str]) -> Json:
    issues: list[FidelityIssue] = []
    for constraint in profile.get("constraints", []):
        _predicate(constraint["when"])
        if _matches(constraint["when"], features):
            issues.append(
                FidelityIssue.model_validate(
                    {
                        "code": constraint["code"],
                        **constraint["diagnostic"],
                        "fidelity": constraint["fidelity"],
                        "providerProfileId": profile["id"],
                    }
                )
            )
    return fidelity_report(issues)


def analyze_reasoning_effort(request: Any, profile: Mapping[str, Any]) -> Json:
    reasoning: Json = canonical_value(request).get("reasoning") or {}
    effort = reasoning.get("effort")
    if effort is None:
        return fidelity_report()
    semantics = profile.get("reasoningEffort", {})
    supported = effort in semantics.get("named", []) if isinstance(effort, str) else False
    numeric = semantics.get("numeric")
    if type(effort) in (int, float) and numeric is not None:
        supported = numeric["minimum"] <= effort <= numeric["maximum"] and (
            not numeric.get("integer") or int(effort) == effort
        )
    if supported:
        return fidelity_report()
    return fidelity_report(
        [
            FidelityIssue(
                code="provider.reasoning_effort.unsupported",
                path="$.reasoning.effort",
                feature="reasoning effort",
                reason=(
                    "the selected provider profile does not declare an exact mapping "
                    "for this effort"
                ),
                provider_profile_id=profile["id"],
            )
        ]
    )


def analyze_function_input_schemas(profile: Mapping[str, Any], targets: list[Json]) -> Json:
    validate_provider_profile(profile)
    semantics = profile.get("functionInputSchema")
    issues: list[FidelityIssue] = []
    if semantics is None:
        return fidelity_report()
    for target in targets:
        tool = target["tool"]
        code: str | None = None
        feature = "function input schema"
        reason = "the selected provider profile requires a function input schema"
        if "parameters" not in tool:
            if semantics["presence"] == "required":
                code = "provider.tool_schema.input_schema_required"
        elif tool["parameters"] is None:
            if semantics["nullability"] == "non_null":
                code = "provider.tool_schema.input_schema_non_null_required"
                feature = "function input schema nullability"
                reason = "the selected provider profile requires a non-null function input schema"
        elif semantics["topLevel"] == "object" and tool["parameters"].get("type") != "object":
            code = "provider.tool_schema.top_level_object_required"
            feature = "function input schema top-level type"
            reason = 'the selected provider profile requires a literal top-level type of "object"'
        if code is not None:
            issues.append(
                FidelityIssue(
                    code=code,
                    path=target["path"],
                    feature=feature,
                    reason=reason,
                    provider_profile_id=profile["id"],
                    **(
                        {"relatedPaths": target["relatedPaths"]} if "relatedPaths" in target else {}
                    ),
                )
            )
    return fidelity_report(issues)


def unsupported(path: str, feature: str, reason: str | None = None) -> FidelityIssue:
    if reason is None:
        return FidelityIssue(path=path, feature=feature)
    return FidelityIssue(path=path, feature=feature, reason=reason)


def lossless_transform(path: str, feature: str, reason: str | None = None) -> FidelityIssue:
    if reason is None:
        return FidelityIssue(path=path, feature=feature, fidelity="lossless_transform")
    return FidelityIssue(
        path=path,
        feature=feature,
        fidelity="lossless_transform",
        reason=reason,
    )
