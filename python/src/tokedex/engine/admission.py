"""Caller admission cannot widen a compiled candidate's reviewed decision."""

from __future__ import annotations

import copy
import inspect
from collections.abc import Callable
from typing import Any

from tokedex.catalogue import canonical_json
from tokedex.core._internal.runner_shared import admitted_error
from tokedex.core.errors import (
    ConfigurationError,
    ConfigurationErrorData,
    NetworkError,
    NetworkErrorData,
)
from tokedex.core.ir import FidelityDecision, FidelityPolicy
from tokedex.core.provider import CancelToken, FidelityAdmissionVeto
from tokedex.engine.fidelity import admit_losses
from tokedex.providers._async import CancelTokenTriggered, race_with_cancel

FidelityAdmission = Callable[[FidelityDecision], Any]


def _invalid() -> ConfigurationError:
    return ConfigurationError(
        ConfigurationErrorData(
            subkind="InvalidConfig",
            message=(
                "admitFidelity may accept the fidelity decision or raise its policy to strict, "
                "but returned a different decision"
            ),
        )
    )


def requested_policy(
    requested: FidelityPolicy | None, call: FidelityPolicy | None, default: FidelityPolicy
) -> FidelityPolicy:
    return "strict" if "strict" in (requested, call) else call or requested or default


def _losses(decision: FidelityDecision) -> str:
    value = decision.model_dump(by_alias=True, exclude_unset=True)
    value["issues"] = value.get("issues") or []
    return canonical_json(
        {key: value[key] for key in ("providerProfileId", "fidelity", "degradations", "issues")}
    )


async def caller_admitted(
    selected: FidelityDecision,
    admission: FidelityAdmission | None,
    observed: FidelityAdmission | None,
    cancel: CancelToken | None,
) -> FidelityDecision:
    try:
        if admission is not None:
            returned = admission(copy.deepcopy(selected))
            if inspect.isawaitable(returned):
                returned = await race_with_cancel(returned, cancel) if cancel else await returned
            if returned is not None:
                try:
                    offered = FidelityDecision.model_validate(
                        returned.model_dump(by_alias=True, exclude_unset=True)
                        if isinstance(returned, FidelityDecision)
                        else returned
                    )
                except (TypeError, ValueError):
                    raise _invalid() from None
                if offered.policy not in (selected.policy, "strict") or _losses(offered) != _losses(
                    selected
                ):
                    raise _invalid()
                admit_losses(selected.degradations, offered.policy)
                selected = selected.model_copy(update={"policy": offered.policy})
        if observed is not None:
            returned = observed(copy.deepcopy(selected))
            if inspect.isawaitable(returned):
                if cancel:
                    await race_with_cancel(returned, cancel)
                else:
                    await returned
        return selected
    except CancelTokenTriggered:
        raise FidelityAdmissionVeto(
            NetworkError(
                NetworkErrorData(
                    subkind="Abort", provider="tokedex", model="", message="request was cancelled"
                )
            )
        ) from None
    except Exception as error:
        raise FidelityAdmissionVeto(admitted_error(error, None)) from error
