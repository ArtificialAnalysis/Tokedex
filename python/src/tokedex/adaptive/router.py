"""Runtime routing and savings simulation.

`QueryRouter` is what the harness calls per turn. The plan (`optimizer.py`) gives
the best endpoint per task class by *rate alone*, but the right runtime choice
depends on what each endpoint currently holds in cache: switching a mid-session
turn to a cold cheap model forces it to re-ingest the whole transcript at full
price, which can cost more than staying on the warm (pricier) model. So the router
scores every eligible endpoint by its **marginal** cost given live cache state and
picks the cheapest.

Output tokens are never estimated: a turn is priced on the count the caller
supplies via `TurnContext.expected_output_tokens` (0 when unknown), so cost
decisions are driven by input size and live cache state. `WorkloadSimulator`
replays a session through the router and against an always-baseline policy to
report realistic, switch-aware savings.
"""

from __future__ import annotations

from collections.abc import Iterable

from pydantic import BaseModel, Field

from tokedex.adaptive.catalog import EndpointCatalog
from tokedex.adaptive.classifier import HeuristicClassifier, TaskClassifier
from tokedex.adaptive.domain import (
    Endpoint,
    Objective,
    RouteDecision,
    RoutePlan,
    RoutingPolicy,
    TaskClass,
    TurnContext,
)
from tokedex.adaptive.optimizer import build_plan
from tokedex.adaptive.pricing import (
    CacheAwareCostModel,
    CacheStateStore,
    EndpointCacheState,
    TurnCost,
)

# Fallback prompt-prefill throughput (tokens/sec) for the latency metric when an endpoint
# reports no output speed. Prefill is typically faster than generation; a flat proxy keeps
# the term simple while still penalising a cold endpoint's whole-transcript re-ingest.
_DEFAULT_PREFILL_TPS = 1000.0


class QueryRouter:
    def __init__(
        self,
        catalog: EndpointCatalog,
        plan: RoutePlan,
        classifier: TaskClassifier | None = None,
        cost_model: CacheAwareCostModel | None = None,
        track_cache: bool = True,
    ) -> None:
        self.catalog = catalog
        self.plan = plan
        self.policy = plan.policy
        self.classifier = classifier or HeuristicClassifier()
        self.cost_model = cost_model or CacheAwareCostModel()
        self.cache: CacheStateStore | None = CacheStateStore() if track_cache else None

    @classmethod
    def from_policy(
        cls,
        catalog: EndpointCatalog,
        policy: RoutingPolicy,
        classifier: TaskClassifier | None = None,
        track_cache: bool = True,
    ) -> QueryRouter:
        return cls(catalog, build_plan(catalog, policy), classifier, track_cache=track_cache)

    def decide(self, ctx: TurnContext) -> RouteDecision:
        task_class = self.classifier.classify(ctx)
        if self.cache is None:
            chosen, reason = self._decide_by_floor(ctx, task_class)
        else:
            chosen, reason = self._decide_by_marginal_cost(ctx, task_class)
        return RouteDecision(
            task_class=task_class,
            endpoint_id=chosen,
            switched=chosen != ctx.current_endpoint_id,
            reason=reason,
        )

    def account(
        self, endpoint_id: str, input_tokens: int, output_tokens: int, now: float = 0.0
    ) -> TurnCost:
        """Record a completed turn so the chosen endpoint's warm cache grows."""
        endpoint = self.catalog.get(endpoint_id)
        store = self.cache or CacheStateStore()
        cost, new_state = self.cost_model.cost_for_turn(
            endpoint, store.get(endpoint_id), input_tokens, output_tokens, now
        )
        store.set(endpoint_id, new_state)
        return cost

    def _eligible(self, task_class: TaskClass) -> list[Endpoint]:
        min_tier = self.policy.min_tier.get(task_class)
        candidates = self.catalog.candidates_for_class(task_class, min_tier)
        eligible = list(candidates)
        if self.policy.allow_provider_failover:
            eligible = [e for e in eligible if e.healthy] or eligible
        # Drop endpoints missing the telemetry the active objective scores on. The live
        # catalog coerces an unpriced/unmeasured endpoint's price/TPS/TTFT to 0.0, which
        # cost routing would read as "free" and latency routing as "instant" - so an
        # untelemetered endpoint would always win. Keep them only as a fallback when NO
        # measured candidate survives, so a fully-unmeasured catalog still returns a pick.
        measured = [e for e in eligible if self._has_objective_telemetry(e)]
        return measured or eligible

    def _has_objective_telemetry(self, endpoint: Endpoint) -> bool:
        """True when `endpoint` carries the telemetry the active objective needs: real
        prices for COST, real output speed (and a non-negative TTFT) for LATENCY."""
        if self.policy.objective == Objective.LATENCY:
            return endpoint.output_tps > 0 and endpoint.ttft_seconds >= 0
        return endpoint.price_input > 0 and endpoint.price_output > 0

    def _decide_by_marginal_cost(self, ctx: TurnContext, task_class: TaskClass) -> tuple[str, str]:
        eligible = self._eligible(task_class)
        if not eligible:
            return self.plan.endpoint_for(
                task_class
            ), f"no eligible endpoint for {task_class}; used plan"

        metric = self._marginal_metric(ctx, ctx.expected_output_tokens)
        scores = {e.id: metric(e) for e in eligible}

        current = ctx.current_endpoint_id
        winner = min(scores, key=lambda eid: scores[eid])
        if winner == current:
            return winner, f"kept warm {winner} ({task_class}): cheapest given cache state"
        return winner, f"routed {task_class} -> {winner}: lowest marginal {self.policy.objective}"

    def _fresh_input_tokens(
        self, endpoint: Endpoint, store: CacheStateStore, ctx: TurnContext
    ) -> int:
        """Input tokens this turn NOT served from the endpoint's warm cache, using the same
        cache-aware split (valid prefix + minimum-cacheable clamp) the cost path prices on."""
        cost, _ = self.cost_model.cost_for_turn(
            endpoint,
            store.get(endpoint.id),
            ctx.input_tokens,
            0,
            ctx.elapsed_seconds,
        )
        return cost.fresh_input_tokens

    def _amortization_feasible(self, endpoint: Endpoint) -> bool:
        """Whether a cold-switch cache-fill premium could plausibly be recouped by later
        warm reuse of this endpoint. Requires it to support caching AND its cache to be
        TTL-feasible (no TTL, or a positive one), so a cache written now could still be
        read on a subsequent turn. A non-caching endpoint can never be reused warm, so its
        'premium' is fiction and it should price at actual marginal cost.

        NOTE: this is a coarse guard. Full modeling of the continuation probability and
        dwell time (how many warm reuses actually follow a switch) is future work; here we
        only gate out endpoints that could never recoup a premium at all."""
        cache = endpoint.cache
        if not cache.supports_caching:
            return False
        return cache.cache_ttl_seconds is None or cache.cache_ttl_seconds > 0

    def _marginal_metric(self, ctx: TurnContext, out_tokens: int):
        store = self.cache or CacheStateStore()

        if self.policy.objective == Objective.LATENCY:
            # Output generation + TTFT PLUS prompt prefill of the fresh (non-cache-read)
            # input given current cache state. Without the prefill term a warm 100-token
            # request and a cold 1M-token switch score identically, so the router would
            # ignore the cost of making a cold endpoint re-ingest the whole transcript.
            # Reuse the cost path's cache-aware split so a warm prefix is not charged as
            # prefill; prefill_rate proxies input throughput (output_tps, or a constant).
            def latency_metric(e: Endpoint) -> float:
                fresh_input = self._fresh_input_tokens(e, store, ctx)
                prefill_rate = e.output_tps if e.output_tps > 0 else _DEFAULT_PREFILL_TPS
                return e.latency_for(out_tokens) + fresh_input / prefill_rate

            return latency_metric
        horizon = self.policy.switch_amortization_turns

        def cost_metric(e: Endpoint) -> float:
            cost_now = self.cost_model.cost_for_turn(
                e, store.get(e.id), ctx.input_tokens, out_tokens, ctx.elapsed_seconds
            )[0].total
            # Only discount a cold-switch premium the endpoint can plausibly recoup by
            # warm reuse. If it cannot be reused warm (no caching, or a TTL-infeasible
            # cache), price its ACTUAL marginal cost - otherwise a cold endpoint could win
            # on a discount for reuses that never happen (e.g. the next class forces main).
            if horizon <= 1 or not self._amortization_feasible(e):
                return cost_now
            # Amortize the cache-fill premium over the switch horizon: price the turn
            # as if the endpoint were already fully warm, plus 1/H of the extra this
            # turn actually costs to get there. Already-warm endpoints (premium ~0) score
            # exactly as before; a COLD caching endpoint stops losing every myopic
            # comparison to a cheaper-cold rival whose cache-hit economics it could beat
            # from turn 2 on.
            warm_state = EndpointCacheState(
                cached_prefix_tokens=ctx.input_tokens, last_used_at=ctx.elapsed_seconds
            )
            cost_warm = self.cost_model.cost_for_turn(
                e, warm_state, ctx.input_tokens, out_tokens, ctx.elapsed_seconds
            )[0].total
            return cost_warm + (cost_now - cost_warm) / horizon

        return cost_metric

    def _decide_by_floor(self, ctx: TurnContext, task_class: TaskClass) -> tuple[str, str]:
        """Stateless fallback when cache tracking is off: follow the plan, with failover."""
        planned = self.plan.endpoint_for(task_class)
        chosen = self.catalog.get(planned)
        if self.policy.allow_provider_failover and not chosen.healthy:
            healthy = [e for e in self._eligible(task_class) if e.healthy]
            if healthy:
                backup = min(healthy, key=lambda e: e.price_input + e.price_output)
                return backup.id, f"failover: {planned} unhealthy -> {backup.id}"
        return planned, f"plan assignment for {task_class}"


class SavingsReport(BaseModel):
    routed_cost: float
    baseline_cost: float
    routed_latency: float
    baseline_latency: float
    cost_reduction: float
    latency_reduction: float
    retained_quality: float
    switches: int
    turns: int
    per_class_turns: dict[TaskClass, int] = Field(default_factory=dict[TaskClass, int])
    endpoint_turns: dict[str, int] = Field(default_factory=dict[str, int])


class _RunTotals(BaseModel):
    cost: float = 0.0
    latency: float = 0.0
    quality: float = 0.0
    switches: int = 0
    per_class: dict[TaskClass, int] = Field(default_factory=dict[TaskClass, int])
    endpoints: dict[str, int] = Field(default_factory=dict[str, int])


class WorkloadSimulator:
    """Replay turns through a router while tracking per-endpoint cache state."""

    def __init__(self, catalog: EndpointCatalog) -> None:
        self.catalog = catalog

    def simulate(self, router: QueryRouter, turns: Iterable[TurnContext]) -> SavingsReport:
        turns = list(turns)
        routed = self._run_routed(router, turns)
        baseline_id = router.policy.baseline_endpoint_id
        if baseline_id is None:
            raise ValueError("router plan requires a concrete baseline endpoint")
        baseline = self._run_baseline(baseline_id, turns)

        return SavingsReport(
            routed_cost=routed.cost,
            baseline_cost=baseline.cost,
            routed_latency=routed.latency,
            baseline_latency=baseline.latency,
            cost_reduction=_reduction(baseline.cost, routed.cost),
            latency_reduction=_reduction(baseline.latency, routed.latency),
            retained_quality=(routed.quality / baseline.quality) if baseline.quality > 0 else 1.0,
            switches=routed.switches,
            turns=len(turns),
            per_class_turns=routed.per_class,
            endpoint_turns=routed.endpoints,
        )

    def _run_routed(self, router: QueryRouter, turns: list[TurnContext]) -> _RunTotals:
        totals = _RunTotals()
        current: str | None = None
        for ctx in turns:
            ctx = ctx.model_copy(update={"current_endpoint_id": current})
            decision = router.decide(ctx)
            endpoint = self.catalog.get(decision.endpoint_id)
            cost = router.account(
                endpoint.id, ctx.input_tokens, ctx.expected_output_tokens, ctx.elapsed_seconds
            )
            totals.cost += cost.total
            totals.latency += endpoint.latency_for(ctx.expected_output_tokens)
            totals.quality += endpoint.quality_for(decision.task_class)
            totals.switches += int(decision.switched and current is not None)
            totals.per_class[decision.task_class] = totals.per_class.get(decision.task_class, 0) + 1
            totals.endpoints[endpoint.id] = totals.endpoints.get(endpoint.id, 0) + 1
            current = endpoint.id
        return totals

    def _run_baseline(self, baseline_id: str, turns: list[TurnContext]) -> _RunTotals:
        totals = _RunTotals()
        store = CacheStateStore()
        cost_model = CacheAwareCostModel()
        endpoint = self.catalog.get(baseline_id)
        classifier = HeuristicClassifier()
        for ctx in turns:
            cost, new_state = cost_model.cost_for_turn(
                endpoint,
                store.get(baseline_id),
                ctx.input_tokens,
                ctx.expected_output_tokens,
                ctx.elapsed_seconds,
            )
            store.set(baseline_id, new_state)
            totals.cost += cost.total
            totals.latency += endpoint.latency_for(ctx.expected_output_tokens)
            totals.quality += endpoint.quality_for(classifier.classify(ctx))
        return totals


def _reduction(baseline: float, routed: float) -> float:
    return 1.0 - (routed / baseline) if baseline > 0 else 0.0
