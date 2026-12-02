"""Portable configuration models for the pinned adaptive router.

Runtime configuration is limited to the five reviewed package resources:
callers select a stable config identifier, never an environment variable or filesystem path.
"""

from __future__ import annotations

import json
from importlib import resources
from typing import Any, Literal

from pydantic import BaseModel

from tokedex.adaptive.catalog import EndpointCatalog
from tokedex.adaptive.domain import (
    CachePricing,
    Endpoint,
    Objective,
    RoutingPolicy,
    TaskClass,
    Tier,
)

ConfigName = Literal[
    "2tier_astra_maxlow_jev",
    "2tier_astra_mimo_jev",
    "2tier_grok46_ds_pro",
    "2tier_kimik3_dsflash",
    "2tier_luna_dsflash",
    "2tier_opus5_luna",
    "2tier_sol_ds_mid",
    "2tier_sol_luna_high",
]

ADAPTIVE_CONFIG_NAMES: tuple[ConfigName, ...] = (
    "2tier_astra_maxlow_jev",
    "2tier_astra_mimo_jev",
    "2tier_grok46_ds_pro",
    "2tier_kimik3_dsflash",
    "2tier_luna_dsflash",
    "2tier_opus5_luna",
    "2tier_sol_ds_mid",
    "2tier_sol_luna_high",
)

_CONFIG_PACKAGE = "tokedex.adaptive.configs"
_CONFIG_RESOURCES: dict[str, str] = {name: f"{name}.json" for name in ADAPTIVE_CONFIG_NAMES}

_2TIER_FLOORS: dict[TaskClass, Tier] = {
    TaskClass.SIMPLE_EDIT: Tier.FRONTIER,
    TaskClass.MULTI_FILE_EDIT: Tier.FRONTIER,
    TaskClass.DEBUG: Tier.FRONTIER,
    TaskClass.PLANNING: Tier.FRONTIER,
    TaskClass.AGENTIC_MULTISTEP: Tier.FRONTIER,
}


class LoopV2Options(BaseModel):
    """Tunables for the source v2 loop detector."""

    repeat_strikes: int = 2
    cycle_max_period: int = 3
    cycle_strikes: int = 4
    recur_window: int = 20
    recur_hits: int = 4
    prefix_len: int = 100
    prefix_hits: int = 4
    stall_strikes: int = 4
    stall_min_sends: int = 3
    novelty_threshold: float = 0.10
    echo_threshold: float = 0.30
    action_novelty_max: float = 0.35
    novelty_base_turns: int = 4


class SizeGateOptions(BaseModel):
    """Tunables for source size-gated regeneration."""

    output_tokens_threshold: int = 4000
    max_regens_per_conversation: int = 4


class LlmFallbackOptions(BaseModel):
    """Configuration-only form of the optional source fallback classifier."""

    model: str
    api_base: str
    api_key_env: str
    timeout_s: float = 5.0
    max_context_chars: int = 1500
    max_tokens: int = 16
    price_input: float = 0.0
    price_output: float = 0.0


class JevOptions(BaseModel):
    """Route every turn by asking a decision model one fixed question.

    When set, the heuristic classifier, class assignments, cost objective and
    the loop / cheap-cap / sticky escalations no longer choose the rung. The
    model answers "which rung should take the next turn" from a trimmed
    snapshot of the conversation, with ``rung_descriptions`` as its options.
    Only the correctness guards (context window, modalities) still override it.
    """

    model: str = "jev-latest"
    api_base: str = "https://api.typesafe.ai/v1"
    api_key_env: str = "TYPESAFE_API_KEY"
    timeout_s: float = 15.0
    # Below this probability for the chosen rung the main rung is used instead,
    # the same fallback the Sentry turn router applies to its classifier.
    confidence_threshold: float = 0.75
    # One description per rung id; the decision model chooses between them.
    rung_descriptions: dict[str, str]
    instructions: str = (
        "You are routing one turn of an autonomous agent trajectory between two "
        "models. Pick the model that should generate the NEXT assistant turn. "
        "Judge from the substance of what the agent must do next, not from the "
        "length of the latest message: the task framing, what the last tool "
        "results showed, and whether the next step is routine or demanding."
    )
    # Snapshot budget: the opening task text and the most recent messages.
    task_head_chars: int = 3000
    recent_messages: int = 8
    message_chars: int = 1500


class RungConfig(BaseModel):
    """One source router rung; prices are USD per one million tokens."""

    id: str
    role: Literal["main", "cheap"]
    tier: str
    litellm_model: str
    api: Literal["chat", "responses"] = "chat"
    api_base: str | None = None
    api_key_env: str
    price_input: float
    price_output: float
    supports_caching: bool = False
    cache_hit_price: float = 0.0
    cache_write_price: float | None = None
    cache_minimum_tokens: int = 0
    cache_ttl_seconds: float | None = 300.0
    # Per-attempt upstream ceiling in seconds; None falls back to the shared
    # DEFAULT_UPSTREAM_TIMEOUT_SECONDS. High-effort reasoning rungs need more than
    # that default: a generation that outlives its ceiling can never settle, so
    # every client retry of the turn re-runs it from scratch at full price.
    upstream_timeout_seconds: float | None = None
    temperature: float | None = None
    top_p: float | None = None
    max_tokens: int
    context_window: int | None = None
    quality_prior: float = 0.85
    reasoning_effort: str | None = None
    extra_body: dict[str, Any] | None = None
    extra_headers: dict[str, str] | None = None
    echo_reasoning_history: bool = False
    # Input kinds this rung accepts, e.g. ["text", "image"]. None means unconstrained,
    # which is the behaviour every config had before the guard existed - declaring it is
    # opt-in per pairing so no existing cell changes. A rung that omits it is trusted.
    input_modalities: list[str] | None = None

    def is_anthropic_routed(self) -> bool:
        return self.litellm_model.startswith("anthropic/")


class ServerConfig(BaseModel):
    """Source rung stack and routing knobs, independent of any HTTP runtime."""

    rungs: list[RungConfig]
    switch_amortization_turns: int = 4
    heartbeat: bool = True
    heartbeat_margin_s: float = 30.0
    ping_idle_cutoff_s: float = 600.0
    request_max_tokens_floor: int | None = None
    floors: list[str] | None = None
    debug_floor_reasons: list[str] | None = None
    assignments: dict[str, str] | None = None
    exec_result_markers: list[str] | None = None
    authoring_heredoc_only: bool = False
    size_agentic_input_tokens: int | None = None
    size_debug_input_tokens: int | None = None
    demote_wait_turns: bool = False
    loop_escalation: bool = False
    repeat_strikes: int = 2
    loop_v2: LoopV2Options | None = None
    max_consecutive_cheap: int | None = None
    empty_escalation_sticky: bool = False
    ping_current_rung: bool = False
    conversation_resume: bool = True
    llm_fallback: LlmFallbackOptions | None = None
    write_intent: bool = False
    size_gate: SizeGateOptions | None = None
    verify_user_facing: bool = False
    # What happens to a previous rung's private reasoning when the conversation
    # switches.
    #
    # "inject_text" (default) carries the recoverable TEXT of that reasoning into the
    # provider-bound history as a labelled USER turn quoting it - never into the
    # transcript the client sees, and never fingerprinted, so conversation identity is
    # untouched. Only the turns since the receiving rung last spoke are carried.
    #
    # User, not system, and deliberately so: the text is model-written and may quote
    # tool output the previous model was reading, so a system turn would grant content
    # that merely influenced one model privileged authority over the next.
    #
    # Opaque payloads (encrypted Responses items, redacted_thinking) have no text and
    # are skipped:
    # nothing is ever synthesised.
    #
    # This is the default because the alternative loses context silently. The carrier
    # cannot cross - it is signed or encrypted for one model - but the reasoning
    # itself can, and discarding it means the receiving model restarts a line of
    # thought the conversation already paid for.
    #
    # "drop" restores the older behaviour: the switch is lossy and the receiving rung
    # sees only the visible transcript. Choose it to reproduce a cell measured before
    # this existed, to keep a prompt prefix byte-stable across a switch, or if a
    # provider objects to the extra turn.
    reasoning_handoff: Literal["drop", "inject_text"] = "inject_text"
    jev: JevOptions | None = None
    # Re-dispatch a turn whose previous attempt has an ambiguous outcome (lease
    # expired mid-generation, usually a Durable Object eviction) instead of
    # refusing it forever. Off by default: the abandoned attempt may have been
    # billed. On for benchmark pairings, where the client retries anyway and a
    # permanently refused turn means a lost task.
    redispatch_unknown_outcome: bool = False
    strategy: Literal["adaptive"]

    def main_rung(self) -> RungConfig:
        return next(rung for rung in self.rungs if rung.role == "main")

    def cheap_rung(self) -> RungConfig:
        return next(rung for rung in self.rungs if rung.role == "cheap")


def load_config(name: str) -> ServerConfig:
    """Load one reviewed packaged configuration by its stable identifier."""

    resource_name = _CONFIG_RESOURCES.get(name)
    if resource_name is None:
        choices = ", ".join(ADAPTIVE_CONFIG_NAMES)
        raise ValueError(f"unknown adaptive config {name!r}; expected one of: {choices}")
    payload = resources.files(_CONFIG_PACKAGE).joinpath(resource_name).read_text(encoding="utf-8")
    return ServerConfig.model_validate(json.loads(payload))


def _catalog_endpoint(rung: RungConfig) -> Endpoint:
    return Endpoint(
        id=rung.id,
        model_slug=rung.litellm_model,
        model_name=rung.litellm_model,
        provider_slug="aa-router",
        tier=Tier[rung.tier.upper()],
        price_input=rung.price_input,
        price_output=rung.price_output,
        cache=CachePricing(
            supports_caching=rung.supports_caching,
            cache_hit_price=rung.cache_hit_price,
            cache_write_price=rung.cache_write_price or 0.0,
            cache_ttl_seconds=rung.cache_ttl_seconds,
            cache_minimum_tokens=rung.cache_minimum_tokens,
        ),
        overall_quality=rung.quality_prior,
    )


def build_catalog(config: ServerConfig) -> EndpointCatalog:
    """Build the source runtime catalog from the selected rung definitions."""

    return EndpointCatalog([_catalog_endpoint(rung) for rung in config.rungs])


def build_policy(config: ServerConfig) -> RoutingPolicy:
    """Build the source cost policy, preserving assignment/floor precedence."""

    if config.assignments is not None or config.jev is not None:
        # Assignments own the class policy; a decision model owns it outright, so
        # the cost policy carries no floors in either case.
        floors: dict[TaskClass, Tier] = {}
    elif config.floors is not None:
        floors = {TaskClass(name): Tier.FRONTIER for name in config.floors}
    else:
        floors = dict(_2TIER_FLOORS)
    return RoutingPolicy(
        objective=Objective.COST,
        baseline_endpoint_id=config.main_rung().id,
        min_tier=floors,
        switch_amortization_turns=config.switch_amortization_turns,
    )


__all__ = [
    "ConfigName",
    "JevOptions",
    "LlmFallbackOptions",
    "LoopV2Options",
    "RungConfig",
    "ServerConfig",
    "SizeGateOptions",
    "ADAPTIVE_CONFIG_NAMES",
    "build_catalog",
    "build_policy",
    "load_config",
]
