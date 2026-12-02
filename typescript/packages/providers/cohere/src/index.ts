// Public surface for `@tokedex/cohere`.
//
// Just the factory. The Cohere v2 Chat wire⇄IR transformation lives in
// `@tokedex/codecs/cohere`.

export { cohere, createCompiledCohereClient } from './client.js';
export type { CohereOptions, ApiKeyResolver } from './client.js';
