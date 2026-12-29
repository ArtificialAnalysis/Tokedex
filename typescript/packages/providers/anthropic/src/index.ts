// Public surface for `@tokedex/anthropic`.
//
// Just the factory: this package is the thin client-transport + provider-policy
// layer over `@tokedex/codecs/anthropic`, the single home of the Anthropic
// Messages wire⇄IR transformation.

export { anthropic, createCompiledAnthropicClient, classifyAnthropicErrorEvent } from './client.js';
export type { AnthropicOptions, ApiKeyResolver } from './client.js';
export type { AnthropicMessagesWire } from '@tokedex/codecs/anthropic';
