import type { Codec } from '@tokedex/core';
import { decodeRequest, type OpenAiChatExtra } from './decode-request.js';
import { encodeResponse, encodeStream, type ChatCompletionWire } from './encode.js';

// The OpenAI Chat Completions SERVER-direction codec — the bundle the gateway
// composer consumes (`decodeRequest` / `encodeResponse` / `encodeStream`).
// The codec handles the base wire format. Hosts own route-specific behavior
// and HTTP status mapping.
export const openAiChatCodec: Codec<OpenAiChatExtra, ChatCompletionWire> = {
  decodeRequest,
  encodeResponse,
  encodeStream,
};
