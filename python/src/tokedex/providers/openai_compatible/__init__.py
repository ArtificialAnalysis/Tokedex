"""OpenAI-compatible provider."""

from __future__ import annotations

from tokedex.providers.openai_compatible.client import (
    ApiKeyResolver,
    LocalLlmDeclarativeCapability,
    OpenAiCompatibleDocumentInput,
    OpenAiCompatibleOptions,
    openai_compatible,
)
from tokedex.providers.openai_compatible.xai import XAI_BASE_URL, XaiOptions, xai

__all__ = [
    "XAI_BASE_URL",
    "ApiKeyResolver",
    "LocalLlmDeclarativeCapability",
    "OpenAiCompatibleDocumentInput",
    "OpenAiCompatibleOptions",
    "XaiOptions",
    "openai_compatible",
    "xai",
]
