"""Stop sequences on a member whose route refuses them, on an invented authority.

The route's ``stopSequencesRefused`` fact says the upstream refuses them. Best effort sends
the request without its stop sequences and reports it only with the member's own reviewed
omission; strict, or a member without that omission (a strict fidelity policy leaves it
none), refuses the member. The TypeScript reference is the engine's
``compiled-groups.test.ts`` cases for the same behavior.
"""

from __future__ import annotations

import copy
from typing import Any

import pytest

from tokedex.core.ir import FidelityError, FidelityPolicy
from tokedex.engine.request_admission import omit_refused_stop

Json = dict[str, Any]

OMISSION: Json = {
    "degradationId": "omit-refused-stop-sequences",
    "operationId": "chat.completions",
    "defaultEligible": False,
    "when": {"semanticFeatureId": "operational.stop-sequences", "canonicalPath": "$.stop"},
    "action": "omit",
    "semanticClass": "operational",
    "resultContract": {
        "kind": "reported-degradation",
        "reportCode": "provider.degradation.output.stop_sequences_omitted",
    },
    "clientDialectId": "fixture.chat",
    "reportCarrierId": "fidelity-report-header",
}
MEMBER: Json = {
    "operation": {
        "stopSequencesRefused": True,
        "fidelityAdmission": {"degradationDecisions": [OMISSION]},
    }
}
OWN: Json = {"operation": {"fidelityAdmission": {"degradationDecisions": [OMISSION]}}}
# A strict fidelity policy leaves the member's own admission no decisions.
STRICT_OWN: Json = {"operation": {"fidelityAdmission": {"degradationDecisions": []}}}


def _admit(
    policy: FidelityPolicy, stop: object, member: Json = MEMBER, own: Json = OWN
) -> tuple[Json, Any]:
    request: Json = {"input": "hi", "stop": stop}
    loss = omit_refused_stop(request, copy.deepcopy(member), copy.deepcopy(own), policy)
    return request, loss


def test_stop_sequences_a_member_upstream_refuses_are_left_out_at_best_effort() -> None:
    request, loss = _admit("best_effort", ["</block>"])
    assert request == {"input": "hi"}
    assert loss is not None
    assert (loss.code, loss.path, loss.action) == (
        "provider.degradation.output.stop_sequences_omitted",
        "$.stop",
        "omit",
    )
    with pytest.raises(FidelityError):
        _admit("strict", "END")
    # An empty stop list asks for nothing, and a route that honours stop is left alone.
    assert _admit("strict", [])[1] is None
    honours: Json = {"operation": {"fidelityAdmission": {"degradationDecisions": []}}}
    request, loss = _admit("strict", ["</block>"], honours, STRICT_OWN)
    assert loss is None and request["stop"] == ["</block>"]


def test_stop_sequences_never_reach_a_refusing_member_under_a_strict_policy() -> None:
    strict_member: Json = {
        "operation": {
            "stopSequencesRefused": True,
            "fidelityAdmission": {"degradationDecisions": []},
        }
    }
    for policy in ("strict", "best_effort"):
        with pytest.raises(FidelityError):
            _admit(policy, ["</block>"], strict_member, STRICT_OWN)
