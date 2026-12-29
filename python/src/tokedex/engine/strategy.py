"""Rank reviewed ModelGroup members at the request's measured reasoning slot."""

from __future__ import annotations

import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any, Literal, TypeVar

from tokedex.catalogue import deployment_operation, member_slice
from tokedex.core.ir import FidelityError, FidelityIssue
from tokedex.engine.errors import GatewayError
from tokedex.engine.reasoning_admission import accepts_disabled_thinking

Json = dict[str, Any]
T = TypeVar("T")
EFFORTS = ("low", "medium", "high", "xhigh", "max")
TASK_FACTS = ("cost-per-task", "time-per-task")
METRIC_FACTS = ("intelligence", *TASK_FACTS)


def permitted_providers(model_group: Json, member: Json) -> frozenset[str] | None:
    """Intersect every authored provider selection, preserving an empty intersection."""
    layers: list[set[str]] = []

    def visit(predicate: Json) -> None:
        if "provider" in predicate:
            layers.append(set(predicate["provider"]["in"]))
        for child in predicate.get("and", []):
            visit(child)

    if "providers" in model_group:
        layers.append(set(model_group["providers"]))
    for step in model_group["modelGroupStrategy"]["strategy"]["pipeline"]:
        if "filter" in step:
            visit(step["filter"])
    if "providers" in member:
        layers.append(set(member["providers"]))
    return frozenset(layers[0].intersection(*layers[1:])) if layers else None


def provider_confined(model_group: Json) -> FidelityError:
    return FidelityError(
        [
            FidelityIssue(
                path="$.model",
                code="router.provider.confined",
                feature=f"provider limit: router {model_group['publicModelId']} provider limit",
            )
        ],
        "request",
    )


@dataclass(frozen=True)
class Placement:
    """A measured score and the request change, if any, that makes it applicable.

    ``tasks`` holds each task metric the strategy reads, measured at the same variant as
    the score; a member placed without measured slots reads them at its pinned variant.
    """

    value: float | None = None
    send: str | None = None
    note: bool = False
    tasks: tuple[tuple[str, float | None], ...] = ()


@dataclass(frozen=True)
class Basis:
    kind: Literal["best", "effort", "disabled", "default"] = "best"
    effort: str | None = None


def measured(index: Json | None) -> float | None:
    if index is None or index.get("estimated") is not False:
        return None
    value = index.get("value")
    return (
        float(value)
        if isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)
        else None
    )


def task_metric(variant: Json, key: str) -> float | None:
    metric, field = ("costPerTask", "usd") if key == "cost-per-task" else ("timePerTask", "seconds")
    measurement = variant.get(metric)
    if measurement is None or measurement.get(field) is None:
        return None
    value = float(measurement[field])
    return value if math.isfinite(value) else None


def select(
    pipeline: Sequence[Json],
    items: Sequence[T],
    fact: Callable[[T, str], float | None],
) -> list[T]:
    """Apply a compiled strategy's filters, then its sort, keeping authored order on ties."""
    references: set[str] = set()

    def reference(predicate: Json) -> None:
        if "and" in predicate:
            for child in predicate["and"]:
                reference(child)
        else:
            references.update(predicate.keys() - {"provider"})

    ordering: list[Json] = []
    for step in pipeline:
        if "filter" in step:
            reference(step["filter"])
        if "sort" in step:
            ordering = step["sort"]
            references.update(key for order in ordering for key in order)

    def accepts(item: T, predicate: Json) -> bool:
        if "and" in predicate:
            return all(accepts(item, child) for child in predicate["and"])
        if "provider" in predicate:
            return True
        key, threshold = next(iter(predicate.items()))
        actual = fact(item, key)
        if actual is None:
            return False
        comparison, value = next(iter(threshold.items()))
        if comparison == ">=":
            return actual >= value
        if comparison == "<=":
            return actual <= value
        if comparison == ">":
            return actual > value
        if comparison == "<":
            return actual < value
        raise GatewayError("Configuration", "unsupported compiled strategy comparison")

    result = [
        item
        for item in items
        if all(fact(item, key) is not None for key in references)
        and all(accepts(item, step["filter"]) for step in pipeline if "filter" in step)
    ]
    for order in reversed(ordering):
        key, direction = next(iter(order.items()))
        result.sort(key=lambda item: fact(item, key) or 0, reverse=direction == "desc")
    return result


def placement(
    member: Json,
    variants: Sequence[Json],
    reviewed: bool,
    accepted: set[str],
    basis: Basis,
    tasks: Sequence[str] = (),
    first: Callable[[Sequence[Placement]], int | None] | None = None,
) -> Placement:
    """Use a single measured variant per slot; ambiguous or estimated slots are absent.

    Each slot carries the task metrics named in ``tasks`` from that same variant. ``first``,
    given only for a strategy that ranks by a task metric, names the slot that strategy
    ranks first among the member's accepted efforts.
    """
    if "rankingVariantId" in member:
        return Placement(
            next(
                (
                    measured(v.get("intelligenceIndex"))
                    for v in variants
                    if v["variantId"] == member["rankingVariantId"]
                ),
                None,
            )
        )
    if not reviewed:
        return Placement()

    def slot(predicate: Callable[[Json], bool]) -> Placement | None:
        selected = [variant for variant in variants if predicate(variant)]
        if not selected:
            return None
        single = selected[0] if len(selected) == 1 else None
        return Placement(
            measured(single.get("intelligenceIndex")) if single else None,
            tasks=tuple((key, task_metric(single, key) if single else None) for key in tasks),
        )

    labelled = {
        effort: found
        for effort in EFFORTS
        for found in [slot(lambda v: v.get("reasoning") is True and v.get("effort") == effort)]
        if found is not None
    }
    default = (
        slot(lambda v: v.get("reasoning") is True and v.get("effort") is None)
        if not labelled
        else None
    )
    disabled = slot(lambda v: v.get("reasoning") is False) or Placement()
    if not labelled and default is None:
        return disabled
    if basis.kind == "disabled":
        return disabled
    if basis.kind == "default":
        return replace(default or labelled.get(basis.effort or "") or Placement(), note=True)
    if basis.kind == "effort":
        if default is not None:
            return replace(default, note=True) if not accepted else Placement()
        if basis.effort not in accepted:
            return Placement()
        return labelled.get(basis.effort or "") or Placement()
    if default is not None:
        return replace(default, note=True)
    efforts = [effort for effort in labelled if effort in accepted]
    # Scores decide, never the effort's level; a tie keeps the lower effort, earlier in order.
    top: tuple[str, float] | None = None
    for effort in efforts:
        value = labelled[effort].value
        if value is not None and (top is None or value > top[1]):
            top = (effort, value)
    # A task-metric strategy chooses the effort as it ranks members, so a threshold then a cost
    # sort takes the cheapest effort that meets the threshold. One that ranks none of them
    # leaves the highest-scoring effort, unsent, to name the exclusion.
    if first is None:
        chosen = top[0] if top else None
    else:
        index = first([labelled[effort] for effort in efforts])
        chosen = None if index is None else efforts[index]
    if chosen is not None:
        return replace(labelled[chosen], send=chosen)
    fallback = top[0] if top else next(iter(efforts), None)
    return labelled[fallback] if fallback is not None else Placement()


def _serves_messages(group: Json) -> bool:
    return any(wire["providerDialectId"] == "anthropic.messages" for wire in group["operations"])


def accepted_efforts(
    group: Json,
    deployments: Mapping[str, Json],
    domains: Mapping[str, Json],
    ids: list[str] | None = None,
) -> set[str]:
    """Efforts admitted by the Group ceiling and at least one selected deployment."""

    def values(operation: Json) -> set[str]:
        sets: list[set[str]] = [
            set(domain["values"]) if domain["kind"] == "enum" else set[str]()
            for binding in operation.get("effectiveBehaviorBindings", [])
            for ref in binding["parameterBindings"]
            if ref["parameterId"] == "reasoning.effort"
            for domain in [domains[ref["parameterDomainId"]]["domain"]]
        ]
        return sets[0].intersection(*sets[1:]) if sets else set()

    supported: set[str] = set()
    for key in ids if ids is not None else group["deploymentIds"]:
        deployment = deployments[key]
        ceiling = values(member_slice(group, deployment))
        own = values(deployment_operation(deployment))
        if accepts_disabled_thinking(deployment) and ceiling and own:
            supported.add("none")
        supported.update(ceiling & own)
    return supported


def request_basis(request: Json | None) -> Basis:
    reasoning = (request or Json()).get("reasoning") or Json()
    effort = reasoning.get("effort")
    if effort == "none":
        return Basis("disabled")
    if effort is not None:
        return Basis("effort", effort if isinstance(effort, str) else None)
    output = ((request or Json()).get("providerOptions") or Json()).get("anthropic") or Json()
    if (
        reasoning.get("mode") is not None
        or reasoning.get("budgetTokens") is not None
        or "effort" in (output.get("outputConfig") or {})
    ):
        return Basis("default")
    return Basis()


def _effort_refusal(error: object) -> bool:
    return (
        isinstance(error, FidelityError)
        and bool(error.issues)
        and all(
            issue.path == "$.reasoning.effort"
            and (
                issue.code == "reasoning-effort-value-unadmitted"
                or issue.feature
                in {
                    "reasoning control is outside the selected deployment authority",
                    "reasoning control is outside the selected deployment domain",
                }
            )
            for issue in error.issues
        )
    )


def rank(
    groups: list[Json],
    model_group: Json,
    metadata: Json,
    deployments: Mapping[str, Json],
    domains: Mapping[str, Json],
    *,
    request: Json | None,
    pinned: str | None,
    prepare: Callable[[Json, Json], Json],
    order: Callable[[Mapping[str, Placement], list[Json]], list[Json]],
    native_default: str | None = None,
    ready_ids: Callable[[Json], list[str]] | None = None,
) -> list[Json]:
    members = {member["modelId"]: member for member in model_group["models"]}
    variants = {model["modelId"]: model["variants"] for model in metadata["models"]}
    reviewed = model_group.get("strategySource") == "reviewed"
    # A strategy that reads any measured fact ranks unpinned members at the request's effort.
    reads_metric = any(
        key in model_group["modelGroupStrategy"].get("facts", {}) for key in METRIC_FACTS
    )
    aware = (
        reviewed
        and reads_metric
        and any("rankingVariantId" not in member for member in members.values())
    )
    accepted = {
        group["groupId"]: accepted_efforts(
            group, deployments, domains, (ready_ids(group) or None) if aware and ready_ids else None
        )
        for group in groups
    }
    requested = request_basis(request)
    dropped_budget: set[str] = set()
    dropped_effort: set[str] = set()
    preparation: dict[str, Json | Exception] = {}

    def admission(group: Json) -> Json | Exception | None:
        if not aware or request is None:
            return None
        key = group["groupId"]
        if key in preparation:
            return preparation[key]
        try:
            prepared = prepare(group, request)
            preparation[key] = prepared
            if prepared.get("fidelity") == "best_effort":
                original = request.get("reasoning") or Json()
                admitted = prepared.get("reasoning") or Json()
                if (
                    original.get("budgetTokens") is not None
                    and admitted.get("budgetTokens") is None
                ):
                    dropped_budget.add(key)
                if original.get("effort") not in (None, "none") and admitted.get("effort") is None:
                    dropped_effort.add(key)
        except Exception as error:
            preparation[key] = error
        return preparation[key]

    # A dropped budget can change the first ranking. A dropped effort can
    # change only a second ranking, after the entire requested slot refused.
    reasoning: Json = (request or {}).get("reasoning") or {}
    if requested.kind == "default" and reasoning.get("budgetTokens") is not None:
        for group in groups:
            admission(group)

    def basis_of(group: Json) -> Basis:
        if (
            native_default is not None
            and requested.kind not in {"effort", "disabled"}
            and _serves_messages(group)
        ):
            return Basis("default", native_default)
        return (
            Basis()
            if requested.kind == "default" and group["groupId"] in dropped_budget
            else requested
        )

    tasks = [key for key in TASK_FACTS if key in model_group["modelGroupStrategy"].get("facts", {})]

    def first(group: Json) -> Callable[[Sequence[Placement]], int | None] | None:
        """Rank one member's own slots as if each were a separate member."""
        if not tasks:
            return None

        def ranked(slots: Sequence[Placement]) -> int | None:
            keys = [str(index) for index in range(len(slots))]
            result = order(
                dict(zip(keys, slots, strict=True)), [{**group, "groupId": key} for key in keys]
            )
            return int(result[0]["groupId"]) if result else None

        return ranked

    def at(basis: Callable[[Json], Basis]) -> list[Json]:
        return order(
            {
                group["groupId"]: placement(
                    members.get(group.get("canonicalModelId"), {}),
                    variants.get(group.get("canonicalModelId"), []),
                    reviewed,
                    accepted[group["groupId"]],
                    basis(group),
                    tasks,
                    first(group),
                )
                if reads_metric
                else Placement()
                for group in groups
            },
            groups,
        )

    ranked = at(basis_of)
    if (
        aware
        and ready_ids is not None
        and request is not None
        and requested.kind == "best"
        and (request.get("reasoning") or Json()).get("summary") is None
        and not any(ready_ids(group) for group in ranked)
    ):
        # A score measured with reasoning off is usable only on deployments that
        # accept the switch. An available member in any other slot keeps precedence.
        off = at(lambda _: Basis("disabled"))
        if off:
            ready = {group["groupId"]: ready_ids(group) for group in groups}
            if not any(
                ready[group["groupId"]]
                for effort in (None, *EFFORTS)
                for group in at(lambda _, effort=effort: Basis("effort", effort))
            ):
                candidates: list[Json] = []
                for group in off:
                    if native_default and _serves_messages(group):
                        continue
                    ids: list[str] = []
                    for key in ready[group["groupId"]]:
                        if "none" in accepted_efforts(group, deployments, domains, [key]):
                            ids.append(key)
                    if ids:
                        candidates.append(
                            {
                                **group,
                                "deploymentIds": ids,
                                "_rankedEffort": "none",
                                "_rankedEffortNote": False,
                            }
                        )
                if candidates:
                    ranked = candidates

    by_id = {group["groupId"]: group for group in groups}
    slot_servable = requested.kind not in {"effort", "disabled"} or any(
        not _effort_refusal(admission(by_id[group["groupId"]])) for group in ranked
    )
    if not slot_servable and requested.kind == "effort":
        for group in groups:
            admission(group)
    if not slot_servable and dropped_effort:
        ranked = at(
            lambda group: Basis() if group["groupId"] in dropped_effort else basis_of(group)
        )

    # A continuation stays on its pinned member at a new effort, unless the strategy
    # filters it out or the caller requires a verified off score.
    continued = None if pinned is None else deployments[pinned]["modelId"]
    if (
        aware
        and request is not None
        and continued is not None
        and (
            requested.kind == "disabled"
            or any(
                "filter" in step
                for step in model_group["modelGroupStrategy"]["strategy"]["pipeline"]
            )
        )
        and all(group.get("canonicalModelId") != continued for group in ranked)
    ):
        raise GatewayError(
            "UnsupportedRequest",
            f"ModelGroup ranks no member for the request's reasoning: the continued member "
            f"{continued} fails the strategy filter there",
            code="reasoning-effort-value-unadmitted",
        )

    def append_unique(additions: list[Json]) -> None:
        seen = {group["groupId"] for group in ranked}
        ranked.extend(group for group in additions if group["groupId"] not in seen)

    if (request is None or pinned is not None) and aware:
        for effort in ("none", *EFFORTS):
            basis = Basis("disabled") if effort == "none" else Basis("effort", effort)
            append_unique(
                [
                    group
                    for group in at(lambda _: basis)
                    if effort != "none" or "none" in accepted[group["groupId"]]
                ]
            )
    if (
        aware
        and request is not None
        and (
            not ranked
            or (
                not slot_servable
                and not dropped_effort
                and pinned is None
                and requested.kind in {"effort", "disabled"}
            )
        )
    ):
        offered: list[str] = []
        qualifies = bool(at(lambda _: Basis()) or at(lambda _: Basis("effort")))
        for effort in ("none", *EFFORTS):
            basis = Basis("disabled") if effort == "none" else Basis("effort", effort)
            for group in at(lambda _: basis):
                key = group["groupId"]
                qualifies |= effort != "none" or "none" in accepted[key]
                member = members.get(group.get("canonicalModelId"), {})
                if (effort == "none" and "none" in accepted[key]) or (
                    effort != "none"
                    and "rankingVariantId" not in member
                    and any(
                        v.get("reasoning") is True and v.get("effort") in EFFORTS
                        for v in variants.get(group.get("canonicalModelId"), [])
                    )
                ):
                    offered.append(effort)
                    break
        if not qualifies:
            return []
        raise GatewayError(
            "UnsupportedRequest",
            "ModelGroup ranks no member for the request's reasoning; offered efforts: "
            + ", ".join(offered),
            code="reasoning-effort-value-unadmitted",
        )
    return ranked
