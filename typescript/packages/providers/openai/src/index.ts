// Public surface for `@tokedex/openai`.
//
// Just the factory. The OpenAI Chat Completions wire⇄IR transformation lives
// in `@tokedex/codecs/openai-chat` — the shared home both this provider's
// client and the gateway dialect import.

export { createCompiledOpenAiClient, createCompiledOpenAiResponsesClient, openai } from './client.js';
export type { CompiledOpenAiResponsesPolicy, OpenAiOptions, ApiKeyResolver } from './client.js';
