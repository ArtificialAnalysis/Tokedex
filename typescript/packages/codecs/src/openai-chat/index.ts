// Public surface for `@tokedex/codecs/openai-chat` — the single home for the
// OpenAI Chat Completions protocol's wire⇄IR transformation, every direction it
// has. Providers import the CLIENT directions (`encodeOpenAiChatRequest` /
// `decodeOpenAiChatResponse` / `createOpenAiChatStreamDecoder`) and serve their
// Chat-lane `chat()`/`stream()` through the same encoder (`chatThroughCanonical`
// / `streamThroughCanonical`); the gateway imports the SERVER directions
// (`decodeRequest` / `encodeResponse` / `encodeStream`) + the `openAiChatCodec`
// bundle. Keyed by protocol, never provider.

// ── Client directions (provider call side) ────────────────────────────
export { extractProviderMetadata } from './metadata.js';
export { chatThroughCanonical, refuseSeveralCandidates, streamThroughCanonical } from './chat-lane.js';
export { ADDRESSED_ELSEWHERE, LEGACY_CHAT_SHAPE, scopeChatRequest } from './chat-scope.js';
export type { ScopedRequest } from './chat-scope.js';
export type { CanonicalChatOptions, CanonicalChatTarget } from './chat-lane.js';

// ── Shared sub-codecs (used by both directions) ───────────────────────
export { parseSse, type SseEvent } from '../shared/sse.js';

// ── Server directions (gateway dialect side) ──────────────────────────
export { CHAT_REASONING_DETAILS_KEY, CHAT_ROUTING_EXTENSION_KEYS, chatPublicIngress, decodeRequest, hasUnrepresentableAssistantFields, unsupportedProviderParamsError, withChatPublicIngress } from './decode-request.js';
export type { OpenAiChatExtra, OpenAiChatDecoded } from './decode-request.js';
export { encodeResponse, encodeStream } from './encode.js';
export type { ChatCompletionWire, WireMessage, WireToolCall, WireUsage } from './encode.js';
export { createOpenAiChatPublicEventProjector, createOpenAiChatPublicStreamProjector, encodeOpenAiChatPublicResponse } from './public-canonical.js';
export type { OpenAiChatPublicStreamMeta, OpenAiChatPublicStreamProjector } from './public-canonical.js';
export { openAiChatCodec } from './codec.js';
export { chatReasoningCarrier, chatReasoningDetailItems, type ChatReasoningDetail } from './reasoning-details.js';
export { REASONING_ORIGIN_EXTENSION, reasoningOrigin, sameReasoningOrigin, withReasoningOrigin, withoutReasoningOrigin, type ReasoningOrigin } from '../shared/reasoning-origin.js';
export { WireParseError } from '../shared/errors.js';
export * from './canonical.js';
export * from './provider-canonical.js';
