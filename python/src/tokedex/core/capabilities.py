"""Provider capability registry (data) + the method-bearing backstop table.

Port of `provider-utils/capabilities.ts` + the table half of
`internal/validate-provider.ts`.

TS links a declared capability to its required strategy method *at the type
level* (`CapabilityRequirements` + `RequirementsFor<Caps>`). Python's type system
cannot express "this method is required *iff* this string is in the set" cheaply,
so — as in the Rust port — the invariant moves to a runtime backstop. This module
provides the **data** that backstop needs:

* `ProviderCapability` — the 14 capability strings (camelCase *wire* spellings;
  these are data, not Python identifiers, so the wire spelling is preserved).
* `MethodBearingCapability` — the 6 capabilities that require a method.
* `METHOD_CHECKS` — capability -> required (snake_case) method name.

The backstop function itself lives in :mod:`tokedex.core.provider`.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Literal, cast, get_args

# ── method-bearing capabilities (each requires a strategy method) ───────────
MethodBearingCapability = Literal[
    "streaming",
    "cacheControlHints",
    "contextRecovery",
    "tokenEstimation",
    "emptyContentPatching",
    "reasoningEffortMap",
]

# ── full capability set (method-bearing + declarative-only), 14 total ───────
ProviderCapability = Literal[
    # method-bearing
    "streaming",
    "cacheControlHints",
    "contextRecovery",
    "tokenEstimation",
    "emptyContentPatching",
    "reasoningEffortMap",
    # declarative-only (a flag, no method)
    "toolCalling",
    "structuredOutput",
    "vision",
    "audioInput",
    "logprobs",
    "reasoning",
    "parallelToolCalls",
    "multipleSystemMessages",
]

PROVIDER_CAPABILITIES: frozenset[ProviderCapability] = frozenset(get_args(ProviderCapability))
"""Every capability, as a set (the `ReadonlySet`/`frozenset` lane providers
declare a subset of)."""

# capability -> the (snake_case) method a provider MUST expose to honour it.
# Mirrors `METHOD_CHECKS` in `internal/validate-provider.ts`; the backstop uses
# `callable(getattr(provider, method, None))`. Declarative-only caps are absent
# (a `.get(cap)` miss => skip), matching the TS `Partial<Record<…>>` table.
METHOD_CHECKS: Mapping[ProviderCapability, str] = {
    "streaming": "stream",
    "cacheControlHints": "apply_cache_breakpoints",
    "contextRecovery": "recover_from_context_overflow",
    "tokenEstimation": "estimate_input_tokens",
    "emptyContentPatching": "patch_empty_content",
    "reasoningEffortMap": "map_reasoning_effort",
}


def validate_provider_capabilities(provider: object) -> None:
    """Compatibility entry point for the provider capability backstop."""
    from tokedex.core.provider import Provider
    from tokedex.core.provider import validate_provider_capabilities as validate

    validate(cast(Provider, provider))
