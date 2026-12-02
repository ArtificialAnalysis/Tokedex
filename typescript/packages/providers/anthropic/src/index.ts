// Public surface for `@tokedex/anthropic`.
//
// Just the factory. The Anthropic Messages wire⇄IR transformation now lives in
// `@tokedex/codecs/anthropic` (the single home shared with the gateway
// dialect); this package is the thin client-transport + provider-policy layer
// that re-imports the codec's client directions.

export { anthropic, createCompiledAnthropicClient, classifyAnthropicErrorEvent } from './client.js';
export type { AnthropicOptions, ApiKeyResolver } from './client.js';
export type { AnthropicMessagesWire } from '@tokedex/codecs/anthropic';
