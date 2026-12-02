// Public surface for `@tokedex/codecs/bedrock-converse`: Amazon Bedrock's
// Converse API as a provider dialect (request encoding, response and stream
// decoding). No client speaks it to the gateway.
export {
  BEDROCK_CONVERSE_PROFILE,
  analyzeConverseRequest,
  createConverseStreamDecoder,
  decodeConverseResponse,
  encodeConverseRequest,
  type ConverseBody,
  type ConverseStreamDecoder,
  type ConverseWire,
} from './canonical.js';
