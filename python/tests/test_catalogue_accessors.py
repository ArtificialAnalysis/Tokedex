from __future__ import annotations

import pytest

from tokedex.catalogue import deployment_operation, member_slice, single_wire_operation


def test_member_slice_and_deployment_operation_refuse_what_they_cannot_name() -> None:
    piece = {"operationId": "chat"}
    group = {"groupId": "g", "deploymentIds": ["a", "b"], "operations": [piece]}
    assert member_slice(group, "b") is piece
    refusals = [
        (lambda: member_slice(group, "c"), "Deployment c is not a member of Deployment Group g"),
        (
            lambda: single_wire_operation({"groupId": "g", "operations": [piece, piece]}),
            "Deployment Group g has 2 wire slices; it is served from exactly one",
        ),
        (
            lambda: single_wire_operation({"groupId": "g", "operations": [None]}),
            "expected a wire slice without deploymentIds",
        ),
        (
            lambda: single_wire_operation(
                {"groupId": "g", "operations": [{"deploymentIds": ["a"]}]}
            ),
            "expected a wire slice without deploymentIds",
        ),
        (
            lambda: deployment_operation({"deploymentId": "a", "operations": []}),
            "Deployment a has 0 operations; it serves exactly one",
        ),
        (
            lambda: deployment_operation({"deploymentId": "a", "operations": [piece, piece]}),
            "Deployment a has 2 operations; it serves exactly one",
        ),
        (
            lambda: deployment_operation({"deploymentId": "a", "operations": [None]}),
            "expected a deployment operation",
        ),
    ]
    for refuse, message in refusals:
        with pytest.raises(ValueError) as refused:
            refuse()
        assert str(refused.value) == message
    assert deployment_operation({"deploymentId": "a", "operations": [piece]}) is piece
