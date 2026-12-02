// Public surface for `@tokedex/codecs` — one module per wire protocol. The
// per-protocol surfaces are also exposed as subpath exports (e.g.
// `@tokedex/codecs/openai-chat`), which is how providers + the gateway import
// the directions they need. This root re-export is the convenience aggregate.
export * from './openai-chat/index.js';
