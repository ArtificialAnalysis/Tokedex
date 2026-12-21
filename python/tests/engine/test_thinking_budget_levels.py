"""A thinking budget on a member that takes only named levels, on an invented authority.

The Group binds a level and a budget through one contract; the member binds the level alone,
with the budget each level stands for and the reviewed budget-as-level approximation. The
TypeScript reference is the engine's ``compiled-groups.test.ts`` case of the same name.
"""

from __future__ import annotations

import copy
from typing import Any

import pytest

from tokedex.core.ir import FidelityError, FidelityPolicy
from tokedex.engine.reasoning_admission import prepare_reasoning

Json = dict[str, Any]

CONTRACT = "behavior.fixture.reasoning.v1"
EFFORT: Json = {"parameterId": "reasoning.effort", "parameterDomainId": "domain.fixture.effort"}
BUDGET: Json = {
    "parameterId": "reasoning.thinking-budget-tokens",
    "parameterDomainId": "domain.fixture.budget",
}
DEFINITIONS: Json = {
    CONTRACT: {
        "capabilityId": "reasoning.control",
        "parameterRequirements": [
            {"parameterId": "reasoning.effort", "required": False},
            {"parameterId": "reasoning.thinking-budget-tokens", "required": False},
        ],
    }
}
DOMAINS: Json = {
    "domain.fixture.effort": {"domain": {"kind": "enum", "values": ["low", "high"]}},
    "domain.fixture.budget": {
        "domain": {"kind": "integer-range", "minimum": 0, "maximum": 8192, "step": 1}
    },
}
APPROXIMATION: Json = {
    "degradationId": "approximate-thinking-budget-as-level",
    "operationId": "chat.completions",
    "defaultEligible": False,
    "when": {
        "semanticFeatureId": "advisory.reasoning-budget",
        "canonicalPath": "$.reasoning.budgetTokens",
    },
    "action": "approximate",
    "semanticClass": "advisory",
    "resultContract": {
        "kind": "reported-degradation",
        "reportCode": "provider.degradation.fixture.thinking_budget_as_level",
    },
    "clientDialectId": "fixture.chat",
    "reportCarrierId": "fidelity-report-header",
}
OPERATION: Json = {
    "providerDialectId": "fixture.native",
    "requestContractId": "fixture.request.v1",
    "effectiveBehaviorBindings": [{"behaviorContractId": CONTRACT, "parameterBindings": [EFFORT]}],
    "thinkingBudgetLevels": [
        {"effort": "low", "budgetTokens": 1024},
        {"effort": "high", "budgetTokens": 4096},
    ],
    "fidelityAdmission": {"degradationDecisions": [APPROXIMATION]},
}
GROUP: Json = {
    "clientDialectId": "fixture.chat",
    "operations": [
        {
            "effectiveBehaviorBindings": [
                {"behaviorContractId": CONTRACT, "parameterBindings": [EFFORT, BUDGET]}
            ],
            "fidelityAdmission": {"degradationDecisions": [APPROXIMATION]},
        }
    ],
}


def _admit(policy: FidelityPolicy, *, defaulted: bool = False) -> tuple[Json, list[Any]]:
    request: Json = {"reasoning": {"mode": "manual", "budgetTokens": 3000}}
    losses = prepare_reasoning(
        request,
        copy.deepcopy(GROUP),
        copy.deepcopy(GROUP["operations"][0]),
        {"operation": copy.deepcopy(OPERATION), "providerId": "fixture"},
        DEFINITIONS,
        DOMAINS,
        policy,
        defaulted=defaulted,
    )
    return request, losses


def test_a_budget_on_a_levels_only_member_is_sent_as_the_nearest_level_at_best_effort() -> None:
    request, losses = _admit("best_effort")
    # 3000 is nearer 4096 than 1024.
    assert request["reasoning"] == {"effort": "high"}
    assert [(loss.code, loss.path, loss.action, loss.source, loss.target) for loss in losses] == [
        (
            "provider.degradation.fixture.thinking_budget_as_level",
            "$.reasoning.budgetTokens",
            "approximate",
            "3000",
            "high",
        )
    ]
    # Strict, and a caller who named no mode, are not given the permission-only approximation.
    refused: tuple[tuple[FidelityPolicy, bool], ...] = (("strict", False), ("best_effort", True))
    for policy, defaulted in refused:
        with pytest.raises(FidelityError):
            _admit(policy, defaulted=defaulted)
