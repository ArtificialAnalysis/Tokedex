"""Re-sealing a Group cannot change its derived operation tuple."""

from typing import Any

import httpx2
import pytest

from tokedex.catalogue import content_digest, load_runtime, single_wire_operation
from tokedex.engine.runtime import _group_operation_fidelity  # pyright: ignore[reportPrivateUsage]
from tokedex.sdk import AsyncRouter


@pytest.mark.parametrize(
    "field", ["replayRetentionMs", "fidelityAdmission", "reviewedDegradationApprovals"]
)
async def test_resealed_operation_tuple_is_rejected(field: str) -> None:
    authority = load_runtime()["compiled"]
    group = next(
        group
        for group in authority["deploymentGroups"]
        if single_wire_operation(group)["fidelityAdmission"]["degradationDecisions"]
    )
    operation = single_wire_operation(group)
    if field == "replayRetentionMs":
        operation[field] = operation.get(field, 0) + 1
    elif field == "fidelityAdmission":
        operation[field]["defaultMode"] = (
            "strict" if operation[field]["defaultMode"] == "best_effort" else "best_effort"
        )
    else:
        assert operation[field]
        operation.pop(field)
    authority.pop("contentDigest")
    authority["contentDigest"] = content_digest(
        "compiled-provider-configuration.v1/content", authority
    )
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: pytest.fail("no dispatch"))
    ) as http:
        with pytest.raises(ValueError, match="operation tuple is not derived from its members"):
            AsyncRouter(authority=authority, http_client=http)


def operation_of(deployment: dict[str, Any], operation_id: str) -> dict[str, Any]:
    return next(row for row in deployment["operations"] if row["operationId"] == operation_id)


async def test_resealed_later_member_operation_tuple_is_rejected() -> None:
    authority = load_runtime()["compiled"]
    deployments = {row["deploymentId"]: row for row in authority["deployments"]}
    selected = None
    for group in authority["deploymentGroups"]:
        if len(group["deploymentIds"]) != 1:
            continue
        first = deployments[group["deploymentIds"][0]]
        operation = next(
            row
            for row in first["operations"]
            if row["operationId"] == single_wire_operation(group)["operationId"]
        )
        ceiling = group["projectionContract"]["fidelityCeiling"]

        def allowed(decision: dict[str, Any]) -> bool:
            return decision["degradationId"] in ceiling["allowedDegradationIds"] and any(
                all(carrier[key] == decision[key] for key in ("clientDialectId", "reportCarrierId"))
                for carrier in ceiling["reportCarriers"]
            )

        for peer in deployments.values():
            if not peer["enabled"] or peer["modelId"] != first["modelId"]:
                continue
            other = next(
                (
                    row
                    for row in peer["operations"]
                    if row["operationId"] == operation["operationId"]
                ),
                None,
            )
            if other is None or any(
                other[key] == operation[key]
                for key in ("providerDialectId", "continuationDomainId")
            ):
                continue
            shared_decisions = [
                row
                for row in operation["fidelityAdmission"]["degradationDecisions"]
                if allowed(row) and row in other["fidelityAdmission"]["degradationDecisions"]
            ]
            shared_approvals = [
                row
                for row in operation.get("reviewedDegradationApprovals", [])
                if row["clientDialectId"] == group["clientDialectId"]
                and allowed(row)
                and row in other.get("reviewedDegradationApprovals", [])
            ]
            if not shared_decisions and not shared_approvals:
                # The forged Group needs a union admission its members can derive, so
                # only the later member's execution tuple can refuse it.
                try:
                    _group_operation_fidelity(
                        [
                            {**row, **operation_of(row, operation["operationId"])}
                            for row in (first, peer)
                        ],
                        group["projectionContract"],
                    )
                except ValueError:
                    continue
                assert "strict" in ceiling["allowedRequestModes"]
                assert all(
                    "strict" in row["fidelityAdmission"]["requestModes"]
                    for row in (operation, other)
                )
                selected = group, peer
                break
        if selected:
            break
    assert selected is not None, "installed same-model operations with incompatible execution"
    group, peer = selected
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: pytest.fail("no dispatch"))
    ) as http:
        # Valid installed mixed groups remain admitted before forging one later member.
        AsyncRouter(authority=authority, http_client=http)
        group["deploymentIds"].append(peer["deploymentId"])
        # Re-derive the union admission for both members, so only the later member's
        # incompatible execution tuple can refuse the forged Group.
        fidelity, approvals = _group_operation_fidelity(
            [
                {**row, **operation_of(row, single_wire_operation(group)["operationId"])}
                for row in (deployments[group["deploymentIds"][0]], peer)
            ],
            group["projectionContract"],
        )
        single_wire_operation(group)["fidelityAdmission"] = fidelity
        if approvals is None:
            single_wire_operation(group).pop("reviewedDegradationApprovals", None)
        else:
            single_wire_operation(group)["reviewedDegradationApprovals"] = approvals
        authority.pop("contentDigest")
        authority["contentDigest"] = content_digest(
            "compiled-provider-configuration.v1/content", authority
        )
        with pytest.raises(ValueError, match="operation tuple is not derived from its members"):
            AsyncRouter(authority=authority, http_client=http)
