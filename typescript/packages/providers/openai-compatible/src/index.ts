// Public surface for `@tokedex/openai-compatible`.
//
// The generic `openAiCompatible` factory for OpenAI-compatible upstreams
// — any hosted or local endpoint that speaks the OpenAI wire shape
// (Fireworks, Together, vLLM, LM Studio, Ollama, ...). The
// heavy lifting (the canonical encoder, response and stream decoders, SSE
// parsing) is reused from `@tokedex/codecs/openai-chat`; this
// package mainly contributes sensible defaults and capability shaping.
//
// Local-model presets (`lmStudio`, `ollama`) — thin convenience wrappers
// around this factory — live in `@tokedex/local-llm`.

export {
  openAiCompatible,
  type OpenAiCompatibleOptions,
  type OpenAiCompatibleDocumentInput,
  type LocalLlmDeclarativeCapability,
  type ApiKeyResolver,
} from './openai-compatible.js';
export { xai, type XaiOptions, type XaiChatCompletionsOptions, type XaiResponsesOptions } from './xai.js';
export { createCompiledOpenAiCompatibleClient, type CompiledOpenAiCompatibleClientOptions } from './compiled.js';
export { OPENAI_COMPATIBLE_HOSTS, openAiCompatibleHost, openAiCompatibleHostAtBase, type OpenAiCompatibleHost, type OpenAiCompatibleCredential, type OpenAiCompatibleHostId } from './hosts.js';
export { createCompiledXaiResponsesClient, normalizedXaiErrorBody, type CompiledXaiResponsesClientOptions } from './xai-responses.js';
