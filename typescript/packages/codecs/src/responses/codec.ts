import type { Codec } from '@tokedex/core';
import { decodeRequest, type ResponsesExtra } from './decode-request.js';
import { encodeResponse, encodeStream, type ResponseObjectWire } from './encode.js';

// The OpenAI Responses SERVER-direction codec bundle a composer consumes
// (`decodeRequest` / `encodeResponse` / `encodeStream`). Responses is
// SERVER-ONLY + LANE-LESS: there is no client inverse and no metadata-lane
// overlay, so this bundle IS the whole transformation — the gateway egress
// re-exports it verbatim (no overlay, unlike chat/anthropic). The malformed-input
// `WireParseError` → 400 mapping + the previous_response_id store lookup + the
// store persist stay gateway-edge concerns. Keyed by PROTOCOL, never provider;
// route-blind.
export const responsesCodec: Codec<ResponsesExtra, ResponseObjectWire> = {
  decodeRequest,
  encodeResponse,
  encodeStream,
};
