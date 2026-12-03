// Public surface for `@tokedex/codecs/responses` — the single home for the
// OpenAI Responses protocol's wire⇄IR transformation. SERVER-ONLY: no provider
// speaks the Responses API upstream, so there are no client directions and no
// provider repoint. The gateway imports the SERVER directions (`decodeRequest` /
// `encodeResponse` / `encodeStream`) + the `responsesCodec` bundle. Keyed by
// protocol, never provider.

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
export * from './canonical.js';
export * from './xai.js';
export { XAI_REASONING_ID_PREFIX, xaiReasoningOrigin, xaiReasoningReference } from './xai-origin.js';
export { assertResponsesInputReplay, IMAGE_GENERATION_REPLAY_ISSUE, IMAGE_GENERATION_REPLAY_REFUSAL } from './input-replay.js';
export {
  analyzeCanonicalResponsesResponse,
  canonicalResponsesPublicEgressCodec,
  canonicalResponsesPublicIngressCodec,
  decodeCanonicalResponsesRequest,
  encodeCanonicalResponsesEvent,
  encodeCanonicalResponsesResponse,
} from './public-canonical.js';
export type {
  ResponsesEgressOptions,
  ResponsesPublicWireEvent,
  ResponsesPublicWireRequest,
  ResponsesPublicWireResponse,
} from './public-canonical.js';
