// Public surface for `@tokedex/local-llm`.
//
// The local-model presets — `lmStudio` and `ollama` — built on top of the
// canonical `openAiCompatible` factory from `@tokedex/openai-compatible`.
// Each preset is a thin convenience wrapper that wires the right local
// defaults (base URL, no-auth-by-default) onto the generic factory.
//
// The `openAiCompatible` factory and its option/capability types are
// re-exported here for convenience and back-compat, so existing
// `@tokedex/local-llm` imports keep resolving the same factory.

export { lmStudio, type LmStudioOptions } from './lm-studio.js';
export { ollama, type OllamaOptions } from './ollama.js';
export {
  openAiCompatible,
  type OpenAiCompatibleOptions,
  type LocalLlmDeclarativeCapability,
  type ApiKeyResolver,
} from '@tokedex/openai-compatible';
