// Public surface for `@tokedex/codecs/anthropic` — the single home for the
// Anthropic Messages protocol's wire⇄IR transformation, every direction it has.
// Providers import the CLIENT directions (encodeRequest=`toNative` /
// decodeResponse=`fromNative`+`narrowAnthropicResponse` / `anthropicChunkExtractor`
// / `parseSse` / `applyAnthropicCacheBreakpoints` / `extractProviderMetadata`);
// the gateway variants use canonical ingress, buffered egress, and native stream projection.
// Keyed by protocol, never provider.

// ── Client directions (provider call side) ────────────────────────────
export { toNative, fromNative, structuredOutputToolName } from './translator.js';
export type {
  AnthropicMessagesBody,
  AnthropicMessagesResponse,
  AnthropicWireMessage,
  AnthropicContentBlock,
  AnthropicResponseBlock,
  AnthropicSystemBlock,
  AnthropicImageSource,
  AnthropicToolDef,
  AnthropicToolChoice,
  AnthropicCacheControl,
  AnthropicThinkingConfig,
  AnthropicUsage,
} from './translator.js';
export { narrowAnthropicResponse } from './parse.js';
export { anthropicChunkExtractor, type AnthropicExtractorState, type AnthropicRawEvent } from './chunk-extractor.js';
export { AnthropicSseDecodingError, parseSse, type SseEvent } from './parse-sse.js';
export { applyAnthropicCacheBreakpoints, synthesizeAnthropicCacheBreakpoints } from './cache-breakpoints.js';
export { extractProviderMetadata } from './metadata.js';
export { reviewedAnthropicMessagesWire, reviewedAnthropicModel, type AnthropicMessagesWire } from './messages-wire.js';
export {
  ANTHROPIC_ERROR_TYPES,
  knownAnthropicErrorType,
} from './errors.js';
export { validateAnthropicStreamEvent, type AnthropicStreamHost } from './stream-validation.js';
export { validateAnthropicMessageResponse } from './response-validation.js';
export { isSchemaFailure, isSchemaFailureError, schemaFailureAsLength, schemaFailureError, schemaFailureMessage } from './schema-failure.js';

// ── Server directions (gateway dialect side) ──────────────────────────
export { decodeRequest } from './decode-request.js';
export { ANTHROPIC_BETA_HEADER, parseAnthropicBetaHeader } from './beta-header.js';
export { ANTHROPIC_FILES_API_BETA, sendsAnthropicFileReference, withAnthropicFilesApiBeta } from './files-api.js';
export type { AnthropicExtra, AnthropicDecoded } from './decode-request.js';
export { decodeCompiledAnthropicRequest } from './native/decode-request.js';
export { canonicalizeCompiledAnthropicRequest } from './native/cross-dialect.js';
export {
  omitCompiledAnthropicReasoning,
  compiledAnthropicOpenAiReasoning,
  withCompiledAnthropicDefaultEffort,
  withCompiledAnthropicReasoning,
} from './native/reasoning.js';
export {
  assertCompiledAnthropicRequestAdmission,
  hasNativeRequestEnvelope,
  hasCompiledAnthropicMessageEffort,
  usesBasicMessagesSearch,
  compiledNativeDefaultReasoningEffort,
  assertCompiledAnthropicCountControls,
} from './native/request-state.js';
export { encodeCompiledAnthropicResponse } from './native/encode-response.js';
export { compiledAnthropicFallbackIntent, compiledAnthropicWitnessHistory, analyzeCompiledAnthropicFallbackRequest } from './native/fallback-request.js';
export type { CompiledAnthropicResponseMeta } from './native/encode-response.js';
export type { CompiledAnthropicFallbackIntent, CompiledAnthropicFallbackTarget } from './native/fallback-request.js';
export type { NativeRequestAssociation } from './native/request-state.js';
export { encodeResponse } from './encode.js';
export { createAnthropicPublicEventProjector, createAnthropicPublicStreamProjector } from './public-canonical.js';
export type { MessagesThinkingOrigin } from './thinking-origin.js';
export type { AnthropicPublicStreamMeta, AnthropicPublicStreamProjector } from './public-canonical.js';
export {
  ANTHROPIC_ERROR_TYPE_STATUS,
  anthropicErrorTypeForStatus,
  anthropicErrorTypeOf,
  anthropicStreamFailure,
  isAnthropicErrorType,
  type AnthropicErrorType,
} from './error-types.js';
export type { AnthropicMessageWire, AnthropicContentBlockWire, AnthropicUsageWire } from './encode.js';
export { WireParseError } from '../shared/errors.js';
export { resolveAnthropicMaxOutputTokens } from './max-output-tokens.js';
export { analyzeAnthropicRequest } from './provider/analyze-request.js';
export { anthropicCustomToolNames, translatesAnthropicWebSearch } from './provider/custom-tools.js';
export { decodeAnthropicResponse } from './provider/decode-response.js';
export { encodeAnthropicRequest, type AnthropicCanonicalBody } from './provider/encode-request.js';
export { ANTHROPIC_MANUAL_THINKING_CONSTRAINTS, ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
export {
  createAnthropicStreamDecoder,
  type AnthropicStreamDecoder,
  type AnthropicStreamDecoderOptions,
} from './provider/stream-decoder.js';
export { effectiveAnthropicThinking } from './provider/thinking.js';
export { validAnthropicSearchOptions } from './web-search.js';
export { cacheControl as messagesCacheBreakpoint } from './native/cache-control.js';
export { readAnthropicFallbackMessageObservation, readAnthropicFallbackStreamObservation, type AnthropicFallbackObservation } from './fallback-observation.js';
export { CheckedAnthropicNativeProjection } from './fallback-projection.js';
