"""A provider file reference binds every reachable route to one account."""

from __future__ import annotations

from collections.abc import Callable, Iterable
from typing import Any, Never

from tokedex.catalogue import canonical_json, deployment_operation
from tokedex.codecs.input_sources import carries_file_references, file_references
from tokedex.core.ir import FidelityError, FidelityIssue

Json = dict[str, Any]


def bind_file_references(
    request: Json,
    groups: Iterable[Json],
    deployments: dict[str, Json],
    pinned: str | None,
    ready: Callable[[Json], bool],
) -> set[str] | None:
    references = file_references(request)
    if not references:
        return None
    accounts: set[str] = set()
    carriers: set[str] = set()
    candidates: set[str] = set()
    for group in groups:
        for identity in group["deploymentIds"]:
            candidates.add(identity)
            deployment = deployments[identity]
            if not carries_file_references(
                deployment["providerId"],
                deployment_operation(deployment)["providerDialectId"],
                references,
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
    # A missing key never disambiguates ownership. Once ownership is fixed,
    # report the limitation of the available routes when none can read the file.
    if (
        code is None
        and pinned is None
        and not any(ready(deployments[key]) for key in carriers)
        and any(ready(deployments[key]) for key in candidates - carriers)
    ):
        code = "incompatible_route"
    if code is not None:
        refuse_file_route(request, code)
    return carriers


def refuse_file_route(request: Json, code: str = "incompatible_route") -> Never:
    references = file_references(request)
    issue: Json = {
        "code": "router.file_reference." + code,
        "path": references[0]["path"],
        "feature": "provider file reference",
        "reason": {
            "incompatible_route": (
                "No available route of this model reaches a provider and account that can read "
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
