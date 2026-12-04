"""Presets for local models (port of ``@tokedex/local-llm``).

The local-model presets — :func:`lm_studio` and :func:`ollama` — built on top of
the canonical :func:`openai_compatible` factory. Each preset is a thin wrapper
that wires the right local defaults (base URL, no-auth-by-default) onto the
generic factory. The factory and its option / capability types are re-exported
here for convenience and back-compat (mirroring the TS ``local-llm`` surface).
"""

from __future__ import annotations

from tokedex.providers.local.lm_studio import LmStudioOptions, lm_studio
from tokedex.providers.local.ollama import OllamaOptions, ollama
from tokedex.providers.openai_compatible import (
    ApiKeyResolver,
    LocalLlmDeclarativeCapability,
    OpenAiCompatibleOptions,
    openai_compatible,
)

__all__ = [
    "ApiKeyResolver",
    "LmStudioOptions",
    "LocalLlmDeclarativeCapability",
    "OllamaOptions",
    "OpenAiCompatibleOptions",
    "lm_studio",
    "ollama",
    "openai_compatible",
]
