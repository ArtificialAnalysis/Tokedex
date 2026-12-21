"""Own a real compiled engine in tests that exercise its internal execution contract."""

from __future__ import annotations

import copy
import json
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from pytest import MonkeyPatch

from tokedex.catalogue import load_provider_facts, load_runtime, single_wire_operation
from tokedex.catalogue.resolved_routers import Json
from tokedex.codecs.canonical import RESPONSES
from tokedex.engine.runtime import CompiledEngine


def omit_installed_router_rows(monkeypatch: MonkeyPatch) -> None:
    """Keep installed router rows out of a synthetic runtime authority."""

    def no_rows(_runtime: Json, _facts: Json) -> None:
        return None

    monkeypatch.setattr("tokedex.engine.runtime.load_installed_resolved_router_rows", no_rows)


class ManagedEngine(CompiledEngine):
    """Add test cleanup only; requests use the production engine's methods directly."""

    async def __aenter__(self) -> ManagedEngine:
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.close()


def grant_degradation(authority: Json, group: Json, rule: Json, *, replace: bool = False) -> Json:
    """Approve one invented degradation on a Group and on each of its members.

    A member serves only the degradations it admits itself, under the Group projection's
    ceiling, so a forged Group approval also reaches the members and the ceiling. With
    `replace`, it becomes the only degradation the Group and its members admit.
    """
    carrier = group["projectionContract"]["fidelityCeiling"]["reportCarriers"]
    identity = {
        "clientDialectId": group["clientDialectId"],
        "reportCarrierId": carrier[0]["reportCarrierId"],
    }
    rule = {**rule, **identity}
    ceiling = group["projectionContract"]["fidelityCeiling"]
    if "best_effort" not in ceiling["allowedRequestModes"]:
        ceiling["allowedRequestModes"].append("best_effort")
    if rule["degradationId"] not in ceiling["allowedDegradationIds"]:
        ceiling["allowedDegradationIds"].append(rule["degradationId"])
    if not any(all(entry[key] == value for key, value in identity.items()) for entry in carrier):
        carrier.append({**carrier[0], **identity})
    deployments = {row["deploymentId"]: row for row in authority["deployments"]}
    for admission in [
        single_wire_operation(group)["fidelityAdmission"],
        *(
            operation["fidelityAdmission"]
            for key in group["deploymentIds"]
            for operation in deployments[key]["operations"]
            if operation["operationId"] == single_wire_operation(group)["operationId"]
        ),
    ]:
        if "best_effort" not in admission["requestModes"]:
            admission["requestModes"].append("best_effort")
        if replace:
            admission["degradationDecisions"] = [rule]
        else:
            admission["degradationDecisions"].append(rule)
    return rule


GENERIC_AUTHORITY = Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"


def on_responses(operation: Json) -> Json:
    """The same operation on Responses, binding the Responses controls."""
    moved = copy.deepcopy(operation)
    moved.update(
        operationId="responses",
        providerDialectId=RESPONSES,
        nativeOperationId="openai.responses.create",
        requestContractId="openai.responses.request.v1",
        responseContractId="openai.responses.response.v1",
        streamContractId="openai.responses.stream.v1",
        replayContractId="openai.responses.replay.v1",
        errorContractId="openai.responses.error.v1",
    )
    for decision in [
        *moved["fidelityAdmission"]["degradationDecisions"],
        *moved.get("reviewedDegradationApprovals", []),
    ]:
        decision["operationId"] = "responses"
    for binding in moved["effectiveBehaviorBindings"]:
        binding["behaviorContractId"] = re.sub(
            r"^chat\.(tools|output)\.", r"responses.\1.", binding["behaviorContractId"]
        )
    return moved


def install_invented_providers(
    monkeypatch: MonkeyPatch,
    groups: dict[str, list[tuple[str, str]]],
    *,
    others: Sequence[str] = (),
    max_total_native_attempts: int = 2,
) -> Json:
    """Serve invented models whose Chat Groups list deployments on invented providers.

    ``groups`` maps a public model id to its members as ``(deploymentId, providerId)``
    in base order. Each deployment is the generic authority's reviewed Chat deployment
    under another provider id and upstream model (its deployment id), with an installed
    binding of its own. ``others`` are providers this configuration knows that serve
    none of those models. Every deployment reads ``OPENAI_API_KEY``.
    """
    runtime = load_runtime()
    generic: Json = json.loads(GENERIC_AUTHORITY.read_text())
    template = generic["deployments"][0]
    group_template = next(
        group for group in generic["deploymentGroups"] if len(group["deploymentIds"]) > 1
    )
    deployments: dict[str, Json] = {}
    compiled_groups: list[Json] = []
    for model, members in {
        **groups,
        **({"fixture/others": [(f"{p}-other", p) for p in others]} if others else {}),
    }.items():
        for deployment_id, provider in members:
            deployment = copy.deepcopy(template)
            deployment.update(
                deploymentId=deployment_id,
                providerId=provider,
                endpointId=deployment_id,
                upstreamModelId=deployment_id,
            )
            deployments[deployment_id] = deployment
        group = copy.deepcopy(group_template)
        ceiling = min(max_total_native_attempts, len(members))
        group.update(
            groupId=model.replace("/", "-"),
            publicModelId=model,
            deploymentIds=[deployment_id for deployment_id, _ in members],
            totalNativeAttemptCeiling=ceiling,
        )
        group["routing"]["maxTotalNativeAttempts"] = ceiling
        compiled_groups.append(group)
    generic["deployments"] = list(deployments.values())
    generic["deploymentGroups"] = compiled_groups
    runtime["compiled"] = generic
    facts = load_provider_facts()
    for provider in {deployment["providerId"] for deployment in deployments.values()}:
        facts["providerBindings"].append(
            {
                "providerId": provider,
                "trustedImplementationId": template["trustedImplementationId"],
                "origin": template["providerApiOrigin"],
                "providerTenantId": template["providerTenantId"],
                "credential": "OPENAI_API_KEY",
            }
        )
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    omit_installed_router_rows(monkeypatch)
    return generic
