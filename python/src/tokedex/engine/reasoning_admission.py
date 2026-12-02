"""Admit canonical reasoning through the selected Group and member's exact bindings."""

from __future__ import annotations

from typing import Any, NoReturn

from tokedex.core.ir import FidelityDegradation, FidelityError, FidelityIssue, FidelityPolicy
from tokedex.core.types import REASONING_EFFORTS

Json = dict[str, Any]
CONTROLS = {
    "reasoning.mode": "mode",
    "reasoning.effort": "effort",
    "reasoning.summary": "summary",
    "reasoning.context": "context",
    "reasoning.thinking-budget-tokens": "budgetTokens",
    "reasoning.include-thoughts": "includeThoughts",
}


EFFORT_PINS = frozenset(
    {"pin-reasoning-effort-none-with-tools", "pin-reasoning-effort-none-with-forced-tool-choice"}
)
BUDGET_AS_LEVEL = "approximate-thinking-budget-as-level"


def nearest_thinking_level(levels: list[Json], budget: int) -> str:
    """The level whose budget is nearest; a tie goes to the lower level (a budget is a ceiling)."""
    nearest = levels[0]
    for level in levels[1:]:
        if abs(level["budgetTokens"] - budget) < abs(nearest["budgetTokens"] - budget):
            nearest = level
    return nearest["effort"]


def _budget_as_level(
    reasoning: Json,
    paired: list[Json],
    operation: Json,
    decisions: list[Json],
    policy: FidelityPolicy,
    defaulted: bool,
) -> tuple[str, FidelityDegradation] | None:
    """A budget a member that takes only named levels serves at best effort as the nearest one."""
    levels = operation.get("thinkingBudgetLevels")
    budget = reasoning.get("budgetTokens")
    decision = next(
        (
            rule
            for rule in decisions
            if rule["degradationId"] == BUDGET_AS_LEVEL
            and rule["action"] == "approximate"
            and not (defaulted and rule.get("defaultEligible") is False)
        ),
        None,
    )
    if (
        levels is None
        or not isinstance(budget, int)
        or isinstance(budget, bool)
        or reasoning.get("effort") is not None
        or decision is None
        or policy != "best_effort"
        or any(
            ref["parameterId"] == "reasoning.thinking-budget-tokens"
            for binding in paired
            for ref in binding["parameterBindings"]
        )
    ):
        return None
    effort = nearest_thinking_level(levels, budget)
    return effort, FidelityDegradation(
        code=decision["resultContract"]["reportCode"],
        path=decision["when"]["canonicalPath"],
        feature="thinking budget as level",
        action="approximate",
        source=str(budget),
        target=effort,
        reason=(
            "This model takes named thinking levels here but no token budget, "
            "so the budget is sent as the level it is nearest."
        ),
    )


def _contains(value: Any, domain: Json) -> bool:
    if domain["kind"] == "enum":
        return any(
            value == member and isinstance(value, bool) == isinstance(member, bool)
            for member in domain["values"]
        )
    return (
        isinstance(value, int | float)
        and not isinstance(value, bool)
        and domain["minimum"] <= value <= domain["maximum"]
        and (value - domain["minimum"]) % domain.get("step", 1) == 0
    )


def prepare_reasoning(
    request: Json,
    group: Json,
    operation: Json,
    definitions: Json,
    domains: Json,
    policy: FidelityPolicy,
    *,
    defaulted: bool = False,
    custom_model: bool = False,
) -> list[FidelityDegradation]:
    def refuse(field: str, feature: str) -> NoReturn:
        raise FidelityError(
            [
                FidelityIssue(
                    path="$.reasoning." + field,
                    feature=feature,
                    code="provider.parameter.unsupported",
                )
            ],
            "request",
        )

    reasoning: Json = request.get("reasoning") or {}
    if (
        operation.get("requestContractId") == "google.generate-content.request.v2"
        and "effort" in reasoning
        and "budgetTokens" in reasoning
    ):
        refuse("budgetTokens", "simultaneous Google thinking level and token budget")
    ceiling = {
        binding["behaviorContractId"]: binding
        for binding in group["operation"].get("effectiveBehaviorBindings", [])
    }
    paired: list[Json] = []
    for binding in operation.get("effectiveBehaviorBindings", []):
        restriction = ceiling.get(binding["behaviorContractId"])
        if restriction is None:
            continue
        member_ids = {ref["parameterId"] for ref in binding["parameterBindings"]}
        group_ids = {ref["parameterId"] for ref in restriction["parameterBindings"]}
        parameters: list[Json] = []
        for ref in [*binding["parameterBindings"], *restriction["parameterBindings"]]:
            if ref["parameterId"] in member_ids & group_ids and ref not in parameters:
                parameters.append(ref)
        paired.append({**binding, "parameterBindings": parameters})
    provider_options: Json = request.get("providerOptions") or {}
    anthropic_options: Json = provider_options.get("anthropic") or {}
    output_config: Json = anthropic_options.get("outputConfig") or {}
    output_effort = output_config.get("effort")
    effort_domains = [
        domains[ref["parameterDomainId"]]["domain"]
        for binding in paired
        for ref in binding["parameterBindings"]
        if ref["parameterId"] == "reasoning.effort"
    ]
    if custom_model and effort_domains:
        offered = [
            effort
            for effort in REASONING_EFFORTS
            if all(_contains(effort, domain) for domain in effort_domains)
        ]
        for effort in (reasoning.get("effort"), output_effort):
            if effort is not None and effort not in offered:
                available = ", ".join(f'"{level}"' for level in offered)
                raise FidelityError(
                    [
                        FidelityIssue(
                            path="$.reasoning.effort",
                            feature=(
                                f"this route can forward only {available}. "
                                "Send one of those or omit it"
                            ),
                            code="reasoning-effort-value-unadmitted",
                        )
                    ],
                    "request",
                )
    if "effort" in output_config:
        if (
            group["clientDialectId"] != operation["providerDialectId"]
            or not effort_domains
            or not all(_contains(output_effort, domain) for domain in effort_domains)
        ):
            refuse("effort", "unadmitted Anthropic output effort")
    if not reasoning:
        return []
    original = dict(reasoning)
    decisions = group["operation"]["fidelityAdmission"].get("degradationDecisions", [])
    pinned = any(
        rule["degradationId"] in EFFORT_PINS
        for rule in operation["fidelityAdmission"].get("degradationDecisions", [])
    )
    losses: list[FidelityDegradation] = []
    dropped: set[str] = set()
    levelled = _budget_as_level(original, paired, operation, decisions, policy, defaulted)
    if levelled is not None:
        effort, loss = levelled
        losses.append(loss)
        original.pop("budgetTokens", None)
        if original.get("mode") == "manual":
            original.pop("mode")
        original["effort"] = effort
        reasoning.clear()
        reasoning.update(original)
    for capability in ("reasoning.control", "reasoning.include-thoughts"):
        requested = {
            parameter: field
            for parameter, field in CONTROLS.items()
            if (field == "includeThoughts") == (capability == "reasoning.include-thoughts")
            and original.get(field) is not None
            and not (
                field == "mode"
                and original.get("mode") == "manual"
                and original.get("budgetTokens") is not None
            )
        }
        if not requested:
            continue
        selected = [
            binding
            for binding in paired
            if definitions[binding["behaviorContractId"]]["capabilityId"] == capability
        ]
        stated: dict[str, str] = {}
        for parameter, field in requested.items():
            refs = [
                ref
                for binding in selected
                for ref in binding["parameterBindings"]
                if ref["parameterId"] == parameter
            ]
            off = (
                field == "effort"
                and original[field] == "none"
                and not any(
                    any(ref["parameterId"] == parameter for ref in binding["parameterBindings"])
                    and all(
                        _contains(original[field], domains[ref["parameterDomainId"]]["domain"])
                        for ref in binding["parameterBindings"]
                        if ref["parameterId"] == parameter
                    )
                    for binding in selected
                )
            )
            if refs and not off:
                stated[parameter] = field
                continue
            path = "$.reasoning." + field
            decision = next(
                (
                    rule
                    for rule in decisions
                    if rule["when"]["canonicalPath"] == path and rule["action"] != "approximate"
                ),
                None,
            )
            if policy != "best_effort" or decision is None:
                refuse(field, "reasoning control is outside the selected deployment authority")
            manual = field == "budgetTokens" and original.get("mode") == "manual"
            loss = FidelityDegradation(
                code=decision["resultContract"]["reportCode"],
                path=path,
                feature="reasoning off switch" if off else "unbound reasoning control " + parameter,
                action=decision["action"],
                source=parameter,
                target="provider_default",
                reason=(
                    "This Group selects no reviewed way to ask this target for no reasoning, "
                    "so the target decides for itself."
                    if off
                    else "This Group selects no reviewed authority for the control, "
                    "so the target decides for itself."
                ),
            )
            losses.append(
                loss.model_copy(update={"related_paths": ["$.reasoning.mode"]}) if manual else loss
            )
            dropped.add(parameter)
            reasoning.pop(field, None)
            if manual:
                reasoning.pop("mode", None)
        if not stated:
            continue
        exercised = [
            binding
            for binding in selected
            if any(ref["parameterId"] in stated for ref in binding["parameterBindings"])
        ]
        for binding in exercised or selected:
            required = {
                ref["parameterId"]
                for ref in definitions[binding["behaviorContractId"]]["parameterRequirements"]
                if ref["required"]
            }
            for ref in binding["parameterBindings"]:
                parameter = ref["parameterId"]
                if parameter not in CONTROLS or parameter in dropped:
                    continue
                field = CONTROLS[parameter]
                value = original.get(field)
                if value is None and parameter not in required:
                    continue
                if value is None or not _contains(
                    value, domains[ref["parameterDomainId"]]["domain"]
                ):
                    refuse(field, "reasoning control is outside the selected deployment domain")
        for parameter, field in stated.items():
            if pinned and field == "effort":
                continue
            path = "$.reasoning." + field
            decision = next(
                (
                    rule
                    for rule in decisions
                    if rule["when"]["canonicalPath"] == path and rule["action"] == "approximate"
                ),
                None,
            )
            if decision is not None:
                if policy != "best_effort":
                    refuse(field, "reviewed reasoning approximation requires best effort")
                losses.append(
                    FidelityDegradation(
                        code=decision["resultContract"]["reportCode"],
                        path=path,
                        feature="reasoning control " + parameter,
                        action="approximate",
                        source=parameter,
                        reason="This Group serves the control only approximately on its target.",
                    )
                )
    if reasoning:
        request["reasoning"] = reasoning
    else:
        request.pop("reasoning", None)
    if (
        operation["providerDialectId"] == "google.generate-content"
        and reasoning.get("mode") == "manual"
        and reasoning.get("budgetTokens") is not None
    ):
        reasoning.pop("mode")
    return losses
