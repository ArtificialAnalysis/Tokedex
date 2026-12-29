"""Admit canonical reasoning through the selected Group and member's exact bindings."""

from __future__ import annotations

import sys
from typing import Any, NoReturn

from tokedex.catalogue import canonical_json
from tokedex.codecs.canonical import MESSAGES, messages_thinking
from tokedex.core._internal.json import is_array, is_object
from tokedex.core.ir import (
    FidelityDecision,
    FidelityDegradation,
    FidelityError,
    FidelityIssue,
    FidelityPolicy,
    FidelityReasoningChange,
    FidelityReasoningSettings,
)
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
) -> tuple[str, FidelityDegradation] | None:
    """A budget a member that takes only named levels serves at best effort as the nearest one."""
    levels = operation.get("thinkingBudgetLevels")
    budget = reasoning.get("budgetTokens")
    decision = next(
        (
            rule
            for rule in decisions
            if rule["degradationId"] == BUDGET_AS_LEVEL and rule["action"] == "approximate"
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


def accepts_disabled_thinking(deployment: Json) -> bool:
    native: Json = deployment.get("native") or {}
    wire: Json = native.get("messagesWire", {})
    return wire.get("disabledThinking") == "accepted"


def _forwards_ignored_effort(deployment: Json, decisions: Any, policy: str, effort: Any) -> bool:
    """Whether best effort sends this effort unchanged to a Messages model that ignores it."""
    native: Json = deployment.get("native") or {}
    wire: Json = native.get("messagesWire", {})
    return (
        policy == "best_effort"
        and isinstance(effort, str)
        and effort != "none"
        and wire.get("reasoningEffort") == "ignored"
        and any(
            rule["when"]["canonicalPath"] == "$.reasoning.effort"
            and rule["action"] == "forward_unhonoured"
            for rule in decisions
        )
    )


def _fresh_user_turn(request: Json) -> bool:
    # Leading instructions may arrive separately or as part of the input.
    def instruction(item: Any) -> bool:
        return (
            is_object(item)
            and item.get("type") == "message"
            and item.get("role") in ("system", "developer")
        )

    instructions = request.get("instructions")
    if instructions is not None and not isinstance(instructions, str):
        if not is_array(instructions) or not all(map(instruction, instructions)):
            return False
    items = request.get("input")
    if isinstance(items, str):
        return True
    if not is_array(items) or not items:
        return False
    user = items[-1]
    return (
        is_object(user)
        and user.get("type") == "message"
        and user.get("role") == "user"
        and all(map(instruction, items[:-1]))
    )


def prepare_reasoning(
    request: Json,
    group: Json,
    wire: Json,
    deployment: Json,
    definitions: Json,
    domains: Json,
    policy: FidelityPolicy,
    *,
    custom_model: bool = False,
) -> list[FidelityDegradation]:
    operation: Json = deployment["operation"]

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
        for binding in wire.get("effectiveBehaviorBindings", [])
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
    decisions = wire["fidelityAdmission"].get("degradationDecisions", [])
    if "effort" in output_config:
        if group["clientDialectId"] != operation["providerDialectId"] or not (
            _forwards_ignored_effort(deployment, decisions, policy, output_effort)
            or (
                effort_domains
                and all(_contains(output_effort, domain) for domain in effort_domains)
            )
        ):
            refuse("effort", "unadmitted Anthropic output effort")
    if not reasoning:
        return []
    original = dict(reasoning)
    pinned = any(
        rule["degradationId"] in EFFORT_PINS
        for rule in operation["fidelityAdmission"].get("degradationDecisions", [])
    )
    losses: list[FidelityDegradation] = []
    skip_domain: set[str] = set()
    levelled = _budget_as_level(original, paired, operation, decisions, policy)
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
            if field == "effort" and original[field] == "none":
                if any(
                    binding["behaviorContractId"] == "behavior.chat.reasoning-off-by-default.v1"
                    for binding in operation.get("effectiveBehaviorBindings", [])
                ):
                    # Compatible hosts can merge every raw namespace before encoding.
                    other: Json = provider_options.get("other") or {}
                    extensions: Json = request.get("extensions") or {}
                    if (
                        request.get("tools")
                        or request.get("previousResponseId") is not None
                        or provider_options.get("openai") is not None
                        or other.get(deployment["providerId"])
                        or other.get("openai")
                        or extensions.get("openai.chat")
                        or not _fresh_user_turn(request)
                    ):
                        refuse(field, "cannot guarantee reasoning off for this turn")
                if accepts_disabled_thinking(deployment) and selected:
                    # The Messages switch is independent of the named effort and budget.
                    skip_domain.add(parameter)
                    continue
                if not refs or operation["providerDialectId"] == "anthropic.messages":
                    refuse(field, "reasoning control is outside the selected deployment authority")
            if field == "effort" and _forwards_ignored_effort(
                deployment, decisions, policy, original[field]
            ):
                stated[parameter] = field
                skip_domain.add(parameter)
                continue
            switch_only = (
                field == "effort"
                and original[field] != "none"
                and policy == "best_effort"
                and (
                    accepts_disabled_thinking(deployment)
                    or any(
                        binding["behaviorContractId"]
                        in {
                            "behavior.chat.disable-thinking-switch.v1",
                            "behavior.chat.reasoning-off-by-default.v1",
                        }
                        for binding in operation.get("effectiveBehaviorBindings", [])
                    )
                )
                and any(
                    domains[ref["parameterDomainId"]]["domain"].get("values") == ["none"]
                    for ref in refs
                )
            )
            if refs and not switch_only:
                stated[parameter] = field
                continue
            path = "$.reasoning." + field
            decision = next(
                (
                    rule
                    for rule in decisions
                    if rule["when"]["canonicalPath"] == path
                    and rule["action"] not in ("approximate", "forward_unhonoured")
                ),
                None,
            )
            if policy != "best_effort" or decision is None:
                return refuse(
                    field, "reasoning control is outside the selected deployment authority"
                )
            manual = field == "budgetTokens" and original.get("mode") == "manual"
            loss = FidelityDegradation(
                code=decision["resultContract"]["reportCode"],
                path=path,
                feature="unbound reasoning control " + parameter,
                action=decision["action"],
                source=parameter,
                target="provider_default",
                reason=(
                    "This Group selects no reviewed authority for the control, "
                    "so the target decides for itself."
                ),
            )
            losses.append(
                loss.model_copy(update={"related_paths": ["$.reasoning.mode"]}) if manual else loss
            )
            skip_domain.add(parameter)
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
                if parameter not in CONTROLS or parameter in skip_domain:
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


_REASONING_PATHS = frozenset(
    "$.reasoning." + name for name in ("mode", "effort", "budgetTokens", "summary", "display")
)


def _scalar_number(value: Any) -> bool:
    return type(value) in (int, float) and abs(value) <= sys.float_info.max


def _settings(request: Json, projected: Json | None = None) -> Json:
    """Keep only known reasoning controls. Native Messages can carry effort separately."""
    reasoning: Json = request.get("reasoning") or {}
    options: Json = (request.get("providerOptions") or Json()).get("anthropic") or {}
    effort = (options.get("outputConfig") or Json()).get("effort")
    if projected is None:
        effort = reasoning.get("effort") if reasoning.get("effort") is not None else effort
        mode = reasoning.get("mode")
        budget = reasoning.get("budgetTokens")
        extension: Json = (reasoning.get("extensions") or Json()).get(MESSAGES) or {}
        if budget is None:
            budget = extension.get("budget_tokens")
        if _scalar_number(budget) and (mode is None or "budget_tokens" in extension):
            mode = "manual"
    else:
        thinking: Json = projected.get("thinking") or {}
        mode = "manual" if thinking.get("type") == "enabled" else thinking.get("type")
        budget = thinking.get("budget_tokens")
        effort = (projected.get("output_config") or Json()).get("effort", effort)
    fields: Json = {}
    if mode in ("standard", "pro", "adaptive", "manual", "disabled"):
        fields["mode"] = mode
    if effort in REASONING_EFFORTS or _scalar_number(effort):
        fields["effort"] = effort
    if _scalar_number(budget):
        fields["budgetTokens"] = budget
    if reasoning.get("summary") in ("auto", "concise", "detailed"):
        fields["summary"] = reasoning["summary"]
    if reasoning.get("display") in ("summarized", "omitted"):
        fields["display"] = reasoning["display"]
    return fields


def _describe(settings: FidelityReasoningSettings) -> str:
    fields = settings.model_dump(by_alias=True, exclude_none=True)
    return (
        ", ".join(
            f"{key}={value if isinstance(value, str) else canonical_json(value)}"
            for key, value in fields.items()
        )
        or "provider default"
    )


def report_reasoning(
    decision: FidelityDecision, original: Json, admitted: Json, deployment: Json, facts: Json
) -> FidelityDecision:
    """Describe the caller's controls and the selected member's final reasoning settings."""
    if not any(loss.path in _REASONING_PATHS for loss in decision.degradations):
        return decision
    projected = (
        messages_thinking(admitted, deployment, facts)
        if deployment["operation"]["providerDialectId"] == MESSAGES
        else None
    )
    effective = _settings(admitted, projected)
    for loss in decision.degradations:
        if loss.path == "$.reasoning.summary":
            if loss.action == "approximate" and loss.target == "xai.detailed_summary":
                effective["summary"] = "detailed"
            else:
                effective.pop("summary", None)
        elif loss.path == "$.reasoning.display" and loss.action == "omit":
            effective.pop("display", None)
        elif loss.path == "$.reasoning.mode" and loss.action == "provider_default":
            effective.pop("mode", None)
    change = FidelityReasoningChange.model_validate(
        {"requested": _settings(original), "effective": effective}
    )
    suffix = f" Requested {_describe(change.requested)}. Effective {_describe(change.effective)}."
    losses = [
        loss.model_copy(update={"reasoning": change, "reason": loss.reason + suffix})
        if loss.path in _REASONING_PATHS
        else loss
        for loss in decision.degradations
    ]
    return decision.model_copy(update={"degradations": losses})
