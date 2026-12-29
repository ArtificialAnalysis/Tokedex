// Public surface for `@tokedex/codecs/responses` — the single home for the
// OpenAI Responses protocol's wire⇄IR transformation. Keyed by protocol, never
// provider.

// ── Server directions (gateway dialect side) ──────────────────────────
export { decodeRequest } from './decode-request.js';
export type { ResponsesExtra, ResponsesDecoded } from './decode-request.js';
export { encodeResponse, encodeStream } from './encode.js';
export type {
  ResponseObjectWire,
  ResponseMeta,
  ResponseOutputItem,
  ResponsesUsageWire,
  ResponseStatus,
} from './encode.js';
export { responsesCodec } from './codec.js';
export { WireParseError } from '../shared/errors.js';
export {
  RESPONSES_FILE_NAME_OMITTED,
  responsesOmittedFileNameIssues,
  responsesDocumentIssues,
  analyzeResponsesRequest,
  analyzeCompiledResponsesRequest,
} from './provider/analyze-request.js';
export { assertCompiledResponsesCacheBreakpoints } from './provider/cache-breakpoints.js';
export {
  assertCompiledOpenAiResponsesNamespacedCustomTools,
  assertCompiledOpenAiResponsesCustomTools,
} from './provider/custom-tools.js';
export { decodeResponsesEvent } from './provider/decode-event.js';
export { decodeResponsesResponseObject, decodeResponsesResponse } from './provider/decode-response.js';
export {
  type OpenAiResponsesBody,
  encodeResponsesRequest,
  gatewayResponsesRequestCodec,
  encodeCompiledResponsesRequest,
} from './provider/encode-request.js';
export { RESPONSES_DOCUMENT_ISSUE_CODES, OPENAI_RESPONSES_PROFILE } from './provider/profile.js';
export { type CompiledResponsesCacheBreakpointPolicy, type ResponsesInlineFiles } from './provider/request-content.js';
export {
  type ResponsesStreamDecoder,
  type ResponsesStreamHost,
  createResponsesStreamDecoder,
} from './provider/stream-decoder.js';
export * from './xai.js';
export { XAI_REASONING_ID_PREFIX, xaiReasoningOrigin, xaiReasoningReference } from './xai-origin.js';
export { assertResponsesInputReplay, IMAGE_GENERATION_REPLAY_ISSUE, IMAGE_GENERATION_REPLAY_REFUSAL } from './input-replay.js';
export { analyzeCanonicalResponsesResponse, canonicalResponsesPublicEgressCodec, canonicalResponsesPublicIngressCodec } from './public/codecs.js';
export { decodeCanonicalResponsesRequest } from './public/decode-request.js';
export { encodeCanonicalResponsesEvent } from './public/encode-event.js';
export { encodeCanonicalResponsesResponse } from './public/encode-response.js';
export type { ResponsesEgressOptions } from './public/output-items.js';
export type { ResponsesPublicWireEvent, ResponsesPublicWireRequest, ResponsesPublicWireResponse } from './public/wire-values.js';
