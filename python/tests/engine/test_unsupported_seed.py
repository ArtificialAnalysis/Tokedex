"""A seed on a member whose native operation has none, on an invented authority.

The member's own omission decision is matched by its feature, path and action, not its id.
Best effort leaves the seed out and reports it when that decision survives the Group's
ceiling; strict, or a ceiling that does not admit it, refuses before egress. The TypeScript
reference is the engine's ``compiled-groups.test.ts`` cases for the same behavior.
"""

from __future__ import annotations

import copy
from typing import Any

import pytest

from tokedex.core.ir import FidelityError, FidelityPolicy
from tokedex.engine.request_admission import omit_unsupported_seed

Json = dict[str, Any]

OMISSION: Json = {
    "degradationId": "drop-unsupported-seed",
    "operationId": "chat.completions",
    "when": {"semanticFeatureId": "operational.seed", "canonicalPath": "$.seed"},
    "action": "omit",
    "semanticClass": "operational",
    "resultContract": {
        "kind": "reported-degradation",
        "reportCode": "provider.degradation.request.seed_omitted",
    },
    "clientDialectId": "fixture.chat",
    "reportCarrierId": "fidelity-report-header",
}
MEMBER: Json = {"operation": {"fidelityAdmission": {"degradationDecisions": [OMISSION]}}}
# The Group's ceiling admits the member's omission, or narrows it away.
ADMITTED: Json = MEMBER["operation"]
NARROWED: Json = {"fidelityAdmission": {"degradationDecisions": []}}


def _admit(
    policy: FidelityPolicy, seed: object, member: Json = MEMBER, own: Json = ADMITTED
) -> tuple[Json, Any]:
    request: Json = {"input": "hi", "seed": seed}
    loss = omit_unsupported_seed(request, copy.deepcopy(member), copy.deepcopy(own), policy)
    return request, loss


def _unsupported(error: FidelityError) -> bool:
    return any(
        issue.code == "provider.parameter.unsupported" and issue.path == "$.seed"
        for issue in error.issues
    )


def test_a_seed_is_left_out_and_reported_at_best_effort() -> None:
    request, loss = _admit("best_effort", 7)
    assert request == {"input": "hi"}
    assert loss is not None
    assert (loss.code, loss.path, loss.feature, loss.action) == (
        "provider.degradation.request.seed_omitted",
        "$.seed",
        "seed",
        "omit",
    )


def test_a_seed_is_refused_under_strict_or_without_the_ceiling_admitting_it() -> None:
    with pytest.raises(FidelityError) as strict:
        _admit("strict", 7)
    assert _unsupported(strict.value)
    with pytest.raises(FidelityError) as narrowed:
        _admit("best_effort", 7, own=NARROWED)
    assert _unsupported(narrowed.value)
    # A request without a seed is served, and a member that takes one is left alone.
    assert _admit("strict", None)[1] is None
    honours: Json = {"operation": {"fidelityAdmission": {"degradationDecisions": []}}}
    request, loss = _admit("strict", 7, honours, NARROWED)
    assert loss is None and request["seed"] == 7
