"""Core domain types for the query router.

A routing target is expressed as a `RoutingPolicy` (objective against a frontier
baseline, plus optional per-class min-tier floors). The optimizer turns a policy
plus an `EndpointCatalog` into a `RoutePlan`: a per-`TaskClass` assignment of
which (model, provider) `Endpoint` to use. At runtime the `QueryRouter` consults
the plan per turn and produces a `RouteDecision`.
"""

from __future__ import annotations

from enum import IntEnum, StrEnum

from pydantic import BaseModel, ConfigDict, Field

Objective = StrEnum("Objective", {"COST": "cost", "LATENCY": "latency"})


class Tier(IntEnum):
    """Rough capability tier, ordered so cheaper/smaller < stronger."""

    NANO = 0
    SMALL = 1
    MID = 2
    FRONTIER = 3


class TaskClass(StrEnum):
    """Kind of work a single agent turn is doing.

    Cheap, high-frequency turns (navigation, search) tolerate small/nano models;
    hard, low-frequency turns (multi-file edits, planning) need frontier models.
    """

    FILE_NAV = "file_nav"
    CODE_SEARCH = "code_search"
    RETRIEVAL = "retrieval"
    SIMPLE_EDIT = "simple_edit"
    MULTI_FILE_EDIT = "multi_file_edit"
    DEBUG = "debug"
    PLANNING = "planning"
    AGENTIC_MULTISTEP = "agentic_multistep"
    OTHER = "other"


class CachePricing(BaseModel):
    """Prompt-caching economics for one endpoint.

    Prices are USD per 1M tokens. `cache_hit_price` is the cache-read rate;
    `cache_write_price` is the (usually marked-up) rate to write a new prefix.
    """

    model_config = ConfigDict(frozen=True)

    supports_caching: bool = False
    cache_hit_price: float = 0.0
    cache_write_price: float = 0.0
    cache_ttl_seconds: float | None = None
    cache_minimum_tokens: int = 0


class Endpoint(BaseModel):
    """A model served on a specific provider, with measured cost/latency/quality.

    `id` mirrors the AA `host_models.slug` (`<host>_<model>`). `quality` holds the
    measured pass-rate (0-1) on the coding-agent benchmark, broken down per task
    class where available, falling back to `overall_quality`.
    """

    model_config = ConfigDict(frozen=True)

    id: str
    model_slug: str
    model_name: str
    provider_slug: str
    tier: Tier

    price_input: float  # USD / 1M input tokens
    price_output: float  # USD / 1M output tokens
    cache: CachePricing = CachePricing()

    output_tps: float = 0.0  # output tokens / second (median)
    ttft_seconds: float = 0.0  # time to first token (median)

    overall_quality: float = 0.0  # measured pass-rate across the benchmark (0-1)
    quality_by_class: dict[TaskClass, float] = Field(default_factory=dict[TaskClass, float])

    healthy: bool = True  # provider currently serving reliably

    def quality_for(self, task_class: TaskClass) -> float:
        return self.quality_by_class.get(task_class, self.overall_quality)

    def latency_for(self, output_tokens: int) -> float:
        """End-to-end seconds to produce `output_tokens` (ttft + generation)."""
        gen = output_tokens / self.output_tps if self.output_tps > 0 else 0.0
        return self.ttft_seconds + gen


class RoutingPolicy(BaseModel):
    """What the user is asking the router to optimise for."""

    objective: Objective = Objective.COST
    # host_model slug the frontier baseline is measured against. For L1 this is an
    # optional override: when None, the baseline defaults to the measured-best model
    # (argmax pass-rate on the eval), resolved at selection time (design/DESIGN_NOTES 4.6). The
    # optimizer (L2 `build_plan`) still requires a concrete baseline.
    baseline_endpoint_id: str | None = "anthropic_claude-opus-4-8"
    # If the chosen endpoint is unhealthy, fail over to the next-best one.
    allow_provider_failover: bool = True
    # Optional hard floor on tier per class (e.g. force frontier for agentic work).
    min_tier: dict[TaskClass, Tier] = Field(default_factory=dict[TaskClass, Tier])
    # Horizon (turns) over which the marginal-cost metric amortizes a cold endpoint's
    # cache-fill premium. 1 = price each turn myopically (the historical behavior).
    # Higher values escape the cold-start trap: a caching endpoint whose cold turn is
    # pricier than an uncached rival otherwise loses every myopic comparison, so its
    # cheap cache-hit rate is never reached.
    switch_amortization_turns: int = Field(1, ge=1)


class ClassAssignment(BaseModel):
    """The optimizer's choice for a single task class."""

    task_class: TaskClass
    endpoint_id: str
    baseline_endpoint_id: str
    retained_quality: float  # endpoint pass-rate / baseline pass-rate


class RoutePlan(BaseModel):
    """A complete per-class routing table."""

    policy: RoutingPolicy
    assignments: dict[TaskClass, ClassAssignment]
    notes: list[str] = Field(default_factory=list)

    def endpoint_for(self, task_class: TaskClass) -> str:
        return self.assignments[task_class].endpoint_id


class ModelPassRate(BaseModel):
    """Measured pass-rate for one model on the L1 eval, with CIs.

    `endpoint_id` is the `host_models.slug`, equal to `Endpoint.id`. `pass_rate` is
    the treatment-A task-level point estimate by default (mean over per-task pass
    fractions); `pass_rate_lo`/`pass_rate_hi` are its Wilson score interval bounds.
    `trials` is `tasks x repeats` on the canonical (latest-`run_number`) run.
    """

    model_config = ConfigDict(frozen=True)

    endpoint_id: str
    n_tasks: int
    trials: int
    passes: int
    pass_rate: float
    pass_rate_lo: float
    pass_rate_hi: float


class TurnContext(BaseModel):
    """Everything the router knows about a single agent turn at decision time."""

    turn_index: int = 0
    task_class: TaskClass | None = None  # if None, the classifier assigns it
    input_tokens: int = 0
    expected_output_tokens: int = 0
    current_endpoint_id: str | None = None  # endpoint used on the previous turn
    tool_name: str | None = None  # last tool the agent invoked, if any
    text: str | None = None  # latest user/instruction text, for classification
    # True when `text` is a tool RESULT rather than instruction text. The keyword pass
    # skips result text (a grep hit containing "refactor" is not a refactor request);
    # the run_command exec-marker pass still reads it - that pass exists FOR result text.
    text_is_tool_result: bool = False
    # The shell command whose result the agent is now reacting to (the previous
    # assistant turn's run_command args); drives the classifier's shell-intent pass.
    last_command: str | None = None
    # Command/code payloads of EVERY tool call in that assistant turn (native-tool
    # protocol; None on the text protocol, where last_command is the whole payload).
    # The write-intent pass reads all of them: a turn that authored a deliverable in
    # code and then called a retrieval tool must not classify from the trailing call.
    peer_commands: tuple[str, ...] | None = None
    # Lagged wait evidence (text protocol): the previous assistant reply emitted no
    # command, or the terminal output is byte-identical to the one before it - a
    # "still running" poll. Consumed only by the opt-in demote_wait_turns knob.
    wait_signal: bool = False
    elapsed_seconds: float = 0.0  # wall-clock since the run started (for cache TTL)
    # Windowed trajectory features (last N tool results). Defaults keep lagged-only
    # callers and classifier goldens unchanged.
    recent_severity: float = 0.0
    tests_passed: bool = False
    recent_write_count: int = 0
    recent_edit_count: int = 0
    recent_read_count: int = 0
    recent_plan_count: int = 0


class RouteDecision(BaseModel):
    task_class: TaskClass
    endpoint_id: str
    switched: bool  # endpoint differs from current_endpoint_id
    reason: str
