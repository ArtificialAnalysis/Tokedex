// Public surface for `@tokedex/google`.
//
// Just the factory. The Gemini wire⇄IR transformation lives in
// `@tokedex/codecs/google`, shared with the gateway dialect.

export { createCompiledGoogleClient, google } from './client.js';
export type { GoogleOptions, ApiKeyResolver } from './client.js';
