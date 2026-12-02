"""Pin the config invariants that reviewers keep re-deriving by hand.

Three separate reviews of this repo each re-established the same facts from
source: which v4 gates are on, that idle keepalive is bounded, and that the
Grok pairing changes only its main rung. Encoding them means the next reviewer
reads a test instead of inferring - and a silent drift fails CI.
"""

from __future__ import annotations

import pytest

from tokedex.adaptive.config import ADAPTIVE_CONFIG_NAMES, load_config

# demote_wait_turns is deliberately uneven: it is on for the four pairs whose
# measured v4 cells ran with it, and off for sol-dspro, whose cells did not.
_WAIT_DEMOTION_OFF = {"2tier_sol_ds_mid", "2tier_grok46_ds_pro"}
# Decision-model configs route every turn by one question and ship none of the
# heuristic v4 gates; `test_jev_config_has_no_heuristic_policy` pins that.
_JEV_DECIDED = {"2tier_astra_maxlow_jev", "2tier_astra_mimo_jev"}
_JEV_RUNGS = {
    "2tier_astra_maxlow_jev": ("astramax", "openai/gpt-6-astra", "low"),
    "2tier_astra_mimo_jev": ("astra", "openai/mimo-v2.6-pro", None),
}
_HEURISTIC_CONFIGS = tuple(name for name in ADAPTIVE_CONFIG_NAMES if name not in _JEV_DECIDED)


@pytest.mark.parametrize("name", _HEURISTIC_CONFIGS)
def test_every_config_ships_the_v4_gates(name: str) -> None:
    config = load_config(name)
    assert config.write_intent is True
    assert config.verify_user_facing is True
    assert config.size_gate is not None
    assert config.size_gate.output_tokens_threshold == 4000
    assert config.size_gate.max_regens_per_conversation == 4
    assert config.switch_amortization_turns == 4


@pytest.mark.parametrize("name", _HEURISTIC_CONFIGS)
def test_wait_demotion_matches_the_measured_cells(name: str) -> None:
    assert load_config(name).demote_wait_turns is (name not in _WAIT_DEMOTION_OFF)


@pytest.mark.parametrize("name", ADAPTIVE_CONFIG_NAMES)
def test_idle_keepalive_is_bounded(name: str) -> None:
    """An abandoned conversation must stop scheduling pings, not ping forever."""
    config = load_config(name)
    assert config.heartbeat is True
    assert config.heartbeat_margin_s == 30.0
    # Bounded above so abandonment stops pings within minutes. A cutoff below
    # cache_ttl - margin (270s for the shipped 300/30) means the alarm candidate
    # always lands outside the activity window and the heartbeat never fires at
    # all; configs that want a functional keepalive need the cutoff above that.
    assert 0.0 < config.ping_idle_cutoff_s <= 600.0


def test_grok_pairing_differs_from_sol_dspro_only_in_its_main_rung() -> None:
    """The pairing is an A/B on the main model, so the cheap rung must be identical."""
    grok = load_config("2tier_grok46_ds_pro")
    sol = load_config("2tier_sol_ds_mid")

    assert grok.rungs[1].model_dump() == sol.rungs[1].model_dump()
    assert grok.main_rung().id == "grok"
    assert grok.main_rung().litellm_model == "openai/grok-4.6"
    # Chat, not Responses: Grok supports both, and chat keeps this pairing off the
    # encrypted-reasoning-item path entirely.
    assert grok.main_rung().api == "chat"
    assert grok.main_rung().reasoning_effort == "xhigh"
    # xhigh generations regularly outlive the shared 540s default; a ceiling below
    # the generation time means the turn can never settle and every client retry
    # re-runs it from scratch (the gdpval convoy). The cheap rung keeps the default
    # so it stays byte-identical with the sol pairing above.
    assert grok.main_rung().upstream_timeout_seconds == 1800.0
    assert sol.assignments is not None
    assert grok.assignments == {
        key: ("grok" if value == "sol" else value) for key, value in sol.assignments.items()
    }


@pytest.mark.parametrize("name", sorted(_JEV_DECIDED))
def test_jev_config_has_no_heuristic_policy(name: str) -> None:
    """The decision model is the only router: no gates, pins, loops or cheap caps."""
    config = load_config(name)
    assert config.jev is not None
    assert set(config.jev.rung_descriptions) == {rung.id for rung in config.rungs}
    assert config.assignments is None
    assert config.write_intent is False
    assert config.verify_user_facing is False
    assert config.size_gate is None
    assert config.loop_escalation is False
    assert config.max_consecutive_cheap is None
    assert config.empty_escalation_sticky is False
    assert config.redispatch_unknown_outcome is True
    assert config.jev.confidence_threshold == 0.5
    main_id, cheap_model, cheap_effort = _JEV_RUNGS[name]
    assert config.main_rung().id == main_id
    assert config.main_rung().api == "responses"
    assert config.main_rung().reasoning_effort == "max"
    assert config.cheap_rung().litellm_model == cheap_model
    assert config.cheap_rung().reasoning_effort == cheap_effort
