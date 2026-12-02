// Public surface for `@tokedex/codecs/cohere`: Cohere's v2 Chat API as a
// provider dialect (request encoding, response and stream decoding). Cohere
// is a provider dialect only; no client speaks it to the gateway.
export {
  COHERE_CHAT_EXTENSION,
  COHERE_PROFILE,
  analyzeCohereRequest,
  createCohereStreamDecoder,
  decodeCohereResponse,
  encodeCohereRequest,
  type CohereChatBody,
  type CohereStreamDecoder,
} from './canonical.js';
