"""A provider file reference binds every reachable route to one account."""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from tokedex.catalogue import canonical_json, single_wire_operation
from tokedex.codecs.input_sources import carries_file_references, file_references
from tokedex.core.ir import FidelityError, FidelityIssue

Json = dict[str, Any]


def bind_file_references(
    request: Json,
    groups: Iterable[Json],
    deployments: dict[str, Json],
    pinned: str | None,
) -> set[str] | None:
    references = file_references(request)
    if not references:
        return None
    accounts: set[str] = set()
    carriers: set[str] = set()
    for group in groups:
        for identity in group["deploymentIds"]:
            deployment = deployments[identity]
            operation = next(
                (
                    op
                    for op in deployment["operations"]
                    if op["operationId"] == single_wire_operation(group)["operationId"]
                ),
                None,
            )
            if operation is None or not carries_file_references(
                deployment["providerId"], operation["providerDialectId"], references
            ):
                continue
            account = [
                deployment["providerId"],
                deployment["providerTenantId"],
                deployment["credentialResolverRef"]["kind"],
                deployment["credentialResolverRef"]["reference"],
                deployment["providerApiOrigin"],
            ]
            if "slots" in deployment:
                account.extend(
                    [
                        canonical_json(deployment["slots"]),
                        canonical_json(deployment.get("slotResolverRefs")),
                    ]
                )
            accounts.add(canonical_json(account))
            carriers.add(identity)
    code = (
        "incompatible_route"
        if not accounts
        else "ambiguous_owner"
        if len(accounts) > 1
        else "affinity_conflict"
        if pinned is not None and pinned not in carriers
        else None
    )
    if code is not None:
        issue: Json = {
            "code": "router.file_reference." + code,
            "path": references[0]["path"],
            "feature": "provider file reference",
            "reason": {
                "incompatible_route": (
                    "No route of this model reaches a provider and account that can read "
                    "this provider file reference."
                ),
                "ambiguous_owner": (
                    "This model is served through more than one account that could hold "
                    "this provider file reference."
                ),
                "affinity_conflict": (
                    "The continuation is pinned to a target that cannot read this provider "
                    "file reference."
                ),
            }[code],
        }
        if len(references) > 1:
            issue["relatedPaths"] = [ref["path"] for ref in references[1:]]
        raise FidelityError([FidelityIssue.model_validate(issue)], "request")
    return carriers
