"""Turn a `RoutingPolicy` into a `RoutePlan`.

For each task class we keep endpoints that meet the optional min-tier floor, then
pick the cheapest (or fastest) of those. The result is a per-class routing table.

Selection here ranks endpoints by *rate* - cold input price for COST, TTFT for
LATENCY - never by a priced nominal turn, because the plan is built offline and
has no real token counts to price with. The realistic, switch-aware cost of
running the plan - which prices actual turns against live cache state and
penalises bouncing between models - comes from `router.py`.
"""

from __future__ import annotations

from collections.abc import Callable

from tokedex.adaptive.catalog import EndpointCatalog
from tokedex.adaptive.domain import (
    ClassAssignment,
    Endpoint,
    Objective,
    RoutePlan,
    RoutingPolicy,
    TaskClass,
)


def _cold_input_rate(endpoint: Endpoint) -> float:
    """USD per 1M input tokens for a turn that hits no cache.

    Ranking COST candidates by this rate is equivalent to ranking them by the price of
    a nominal cold turn: that turn costs `input_tokens x cold_rate`, so a shared
    nominal input size is a positive constant that cancels out of the comparison - the
    plan never has to invent one. A caching endpoint bills fresh tokens at its (usually
    marked-up) cache-write rate, which is what a cold prompt actually pays.
    """
    if endpoint.cache.supports_caching:
        return endpoint.cache.cache_write_price or endpoint.price_input
    return endpoint.price_input


def build_plan(catalog: EndpointCatalog, policy: RoutingPolicy) -> RoutePlan:
    if policy.baseline_endpoint_id is None:
        raise ValueError(
            "build_plan requires policy.baseline_endpoint_id (L2 has no measured-best fallback)"
        )
    baseline = catalog.find(policy.baseline_endpoint_id)
    if baseline is None:
        raise ValueError(f"baseline endpoint {policy.baseline_endpoint_id!r} not in catalog")

    assignments: dict[TaskClass, ClassAssignment] = {}
    notes: list[str] = []

    for task_class in TaskClass:
        base_quality = baseline.quality_for(task_class)

        chosen = _choose_endpoint(catalog, policy, task_class)
        if chosen is None:
            chosen = baseline
            notes.append(f"{task_class}: no eligible endpoint; kept baseline.")

        assignments[task_class] = ClassAssignment(
            task_class=task_class,
            endpoint_id=chosen.id,
            baseline_endpoint_id=baseline.id,
            retained_quality=(chosen.quality_for(task_class) / base_quality)
            if base_quality > 0
            else 1.0,
        )

    return RoutePlan(
        policy=policy,
        assignments=assignments,
        notes=notes,
    )


def _choose_endpoint(
    catalog: EndpointCatalog,
    policy: RoutingPolicy,
    task_class: TaskClass,
) -> Endpoint | None:
    min_tier = policy.min_tier.get(task_class)
    candidates = catalog.candidates_for_class(task_class, min_tier)
    eligible = list(candidates)
    if policy.allow_provider_failover:
        eligible = [e for e in eligible if e.healthy] or eligible
    if not eligible:
        return None

    def cost_key(endpoint: Endpoint) -> tuple[float, float]:
        return _cold_input_rate(endpoint), -endpoint.quality_for(task_class)

    def latency_key(endpoint: Endpoint) -> tuple[float, float]:
        return endpoint.ttft_seconds, -endpoint.quality_for(task_class)

    key: Callable[[Endpoint], tuple[float, float]] = (
        cost_key if policy.objective == Objective.COST else latency_key
    )
    return min(eligible, key=key)
