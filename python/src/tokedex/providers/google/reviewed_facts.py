"""Google views of the sealed, packaged provider facts used by every SDK path."""

from collections.abc import Mapping

from tokedex.catalogue import load_provider_facts

_google = load_provider_facts()["google"]
REVIEWED_GEMINI_THINKING_LEVELS: Mapping[str, tuple[str, ...]] = {
    model: tuple(levels) for model, levels in _google["thinkingLevels"]
}
CATALOGUE_GEMINI_MODELS: tuple[str, ...] = tuple(_google["geminiModels"])
