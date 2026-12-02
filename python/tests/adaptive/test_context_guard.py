"""Context overflow is checked on whichever rung was selected.

The guard used to skip the main rung entirely. That was harmless while every
shipped pair had a main window at least as large as its cheap one, and silently
wrong the moment one did not - Grok 4.6 at 500k paired with DeepSeek V4 Pro at
1M is the first such pairing.
"""

from __future__ import annotations

from tokedex.adaptive.config import RungConfig, load_config
from tokedex.adaptive.lifecycle import fits_context


def test_the_guard_reserves_the_rungs_actual_output_budget() -> None:
    """A flat fraction is not the question the provider asks. On a 500k window with a
    128k output cap, 375k input passed a 75% test and then needed 503k - the guard
    admitted a request the provider must reject."""
    config = load_config("2tier_sol_ds_mid")
    main = config.main_rung()
    assert main.context_window is not None

    exactly_fits = main.context_window - main.max_tokens
    assert fits_context(main, exactly_fits)
    assert not fits_context(main, exactly_fits + 1)

    # A smaller per-request cap buys back input room, and only up to the rung's own.
    assert fits_context(main, exactly_fits + 1, output_reserve=main.max_tokens - 1)
    assert not fits_context(main, exactly_fits + 1, output_reserve=main.max_tokens * 2)


def test_regeneration_paths_all_share_the_window_test() -> None:
    """The initial decision is not the only route to the main rung.

    An empty reply, the size gate and the verify gate each re-invoke main after the
    fact. On a pairing whose main window is the smaller one, an unguarded regeneration
    recreates exactly the overflow the guard exists to prevent - and does it after the
    cheap response has already been paid for.
    """
    import inspect
    import re

    from tokedex.adaptive import lifecycle

    # Collapse whitespace: the formatter wraps these calls across lines, and a
    # literal substring count silently reads as zero when it does.
    body = re.sub(r"\s+", " ", inspect.getsource(lifecycle.route_turn))
    escalations = body.count("rung.id != main.id")
    # rung_is_eligible composes the window test with the modality test, so a
    # regeneration cannot escalate to a rung that fits but cannot read the turn.
    guarded = body.count("rung_is_eligible(main, needed, sized_for(main), request_max_tokens)")
    assert guarded >= 3, f"only {guarded} of {escalations} main-rung paths are guarded"


def test_the_reserve_follows_the_request_not_the_rung() -> None:
    """`build_provider_kwargs` sends min(rung.max_tokens, request_max_tokens), so
    reserving the rung's full configured cap over-reserves whenever the caller asked
    for less - and reroutes a request off a rung it actually fits."""
    rung = RungConfig(
        id="wide",
        role="main",
        tier="frontier",
        litellm_model="x/y",
        api_key_env="K",
        max_tokens=128_000,
        context_window=200_000,
        price_input=1.0,
        price_output=1.0,
    )
    prompt = 100_000

    assert fits_context(rung, prompt) is False, "the rung's own cap does not fit"
    assert fits_context(rung, prompt, 64_000) is True, "but what will be sent does"


def test_candidate_sizing_is_anchored_to_the_raw_transcript() -> None:
    """`sized_for` must not read a `context` that has already been rebound.

    route_turn augments context.input_tokens with the SELECTED rung's handoff, then
    later escalation checks call sized_for(main). A late-bound closure would add main's
    handoff on top of the selected rung's, so a main rung that actually fits could be
    judged ineligible - and an empty cheap reply would stand instead of being
    regenerated on main.
    """
    import inspect
    import re

    from tokedex.adaptive import lifecycle

    body = re.sub(r"\s+", " ", inspect.getsource(lifecycle.route_turn))
    assert "raw_input_tokens = context.input_tokens" in body
    assert "return raw_input_tokens + handoff_overhead_tokens(" in body
    assert "return context.input_tokens + handoff_overhead_tokens(" not in body, (
        "sized_for reads the rebound context"
    )
    # and the capture must precede the rebinding it exists to survive
    assert body.index("raw_input_tokens = context.input_tokens") < body.index(
        'context = context.model_copy(update={"input_tokens": sized_for(rung)})'
    )


def test_the_usage_fallback_follows_the_rung_that_ran() -> None:
    """A regeneration can run on a different rung than the one first selected, and each
    rung is sent a different handoff. A single fixed fallback would account the main
    attempt using the cheap rung's overhead whenever the provider omits input usage,
    misstating billed usage, cache state and routing cost."""
    import inspect
    import re
    from dataclasses import fields

    from tokedex.adaptive import lifecycle

    runtime = lifecycle._TurnRuntime  # pyright: ignore[reportPrivateUsage]
    declared = {field.name: field.type for field in fields(runtime)}
    assert "Callable" in str(declared["fallback_input_tokens"]), (
        "a fixed int cannot follow the rung that actually ran"
    )
    body = re.sub(r"\s+", " ", inspect.getsource(runtime.invoke))
    assert "fallback_input_tokens=self.fallback_input_tokens(rung)" in body
