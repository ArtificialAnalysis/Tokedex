"""A turn carrying images must reach a rung that can read them.

Before this guard there was no capability check anywhere in the adaptive package.
Worse, `content_text` projects only `.text` from a content list, so an image part
was invisible to classification and fingerprinting while still being forwarded to
whichever rung happened to win the turn - a text-only cheap rung would take it and
fail upstream, mid-conversation, with nothing on the trace to explain why.
"""

from __future__ import annotations

import inspect
import re

import pytest

from tokedex.adaptive.config import ADAPTIVE_CONFIG_NAMES, RungConfig, load_config
from tokedex.adaptive.lifecycle import accepts_modalities, route_turn
from tokedex.adaptive.ports import JsonObject
from tokedex.adaptive.turns import required_modalities
from tokedex.core.types import ImagePart, UrlSource


def _rung(modalities: list[str] | None) -> RungConfig:
    base = load_config("2tier_sol_ds_mid").main_rung()
    return base.model_copy(update={"input_modalities": modalities})


def test_a_declared_text_only_rung_refuses_images() -> None:
    assert accepts_modalities(_rung(["text"]), {"image"}) is False
    assert accepts_modalities(_rung(["text"]), set()) is True


def test_multimodal_now_reaches_the_guard_instead_of_being_refused() -> None:
    """This replaces the test that pinned the old refusal.

    The guard used to be unreachable: `_content_to_json` rejected every non-text
    part before `required_modalities` ran. Now the part is preserved in chat shape,
    so detection sees it and the wire encoders re-spell it per rung.
    """
    from tokedex.adaptive.projection import (
        _content_to_json,  # pyright: ignore[reportPrivateUsage]
    )

    projected = _content_to_json([ImagePart(source=UrlSource(url="https://example.test/a.png"))])
    assert isinstance(projected, list)
    messages: list[JsonObject] = [{"role": "user", "content": projected}]
    assert required_modalities(messages) == {"image"}


def test_eligibility_requires_both_constraints() -> None:
    """Two independent guards can each undo the other: the modality guard moves to a
    capable rung, then the context guard moves off it to one that fits the window but
    cannot read the turn. Only a candidate satisfying both is a valid route."""
    from tokedex.adaptive.lifecycle import fits_context, rung_is_eligible

    text_only = _rung(["text"])
    multimodal = _rung(["text", "image"])
    assert text_only.context_window is not None
    fits = int(text_only.context_window * 0.5)
    overflows = int(text_only.context_window * 0.9)

    assert rung_is_eligible(multimodal, {"image"}, fits) is True
    assert rung_is_eligible(text_only, {"image"}, fits) is False, "modality ignored"
    assert rung_is_eligible(multimodal, {"image"}, overflows) is False, "window ignored"
    assert rung_is_eligible(multimodal, set(), overflows) is False
    assert fits_context(multimodal, fits) is True


@pytest.mark.parametrize("name", ADAPTIVE_CONFIG_NAMES)
def test_every_shipped_rung_declares_its_modalities(name: str) -> None:
    """An undeclared rung accepts everything, so an unset field makes the guard inert -
    which is worse than no guard, because it looks like protection.

    Verified by probe on 2026-08-21: DeepSeek V4 Pro and Flash reject the image_url
    variant outright ("unknown variant `image_url`, expected `text`"); Sol, Luna and
    Kimi K3 accept it; Grok 4.6 rejects only on pixel count, i.e. it parsed the part.
    """
    for rung in load_config(name).rungs:
        assert rung.input_modalities is not None, f"{rung.id} declares no modalities"
        assert "text" in rung.input_modalities


def test_deepseek_rungs_are_text_only() -> None:
    """The defect #125 exists to prevent: an image turn routed to a text-only rung."""
    for name in ("2tier_sol_ds_mid", "2tier_grok46_ds_pro", "2tier_luna_dsflash"):
        cheap = next(r for r in load_config(name).rungs if r.role == "cheap")
        if "deepseek" in cheap.litellm_model:
            assert cheap.input_modalities == ["text"], cheap.litellm_model
            assert accepts_modalities(cheap, {"image"}) is False


@pytest.mark.asyncio
async def test_a_failed_turn_still_reports_the_modality_guard() -> None:
    """The guard's own failure mode has to be legible in telemetry.

    When no rung accepts the modality the turn deliberately stays where it is and lets
    the provider reject it. Recording the flag only in `settle()` - which runs for
    successful results - left that exact case unmarked, so the failure the guard exists
    to explain looked like any other provider error.
    """
    from tokedex.adaptive.lifecycle import _TurnRuntime  # pyright: ignore[reportPrivateUsage]

    assert "modality_guard" in inspect.signature(_TurnRuntime).parameters
    body = re.sub(r"\s+", " ", inspect.getsource(route_turn))
    error_block = body[body.index('status="cancelled"') :]
    assert '"modality_guard"' in error_block[:600], "error settlement omits the guard"
