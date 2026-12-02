//! Anthropic gateway ingress/framing and shared cache/metadata helpers.
//! Native provider execution uses the shared canonical codecs.

pub mod cache_breakpoints;
pub mod codec;
pub mod decode_request;
pub mod encode;
pub(crate) mod history;
pub mod metadata;

// ── Public surface (port of anthropic/index.ts) ──────────────────────────────

pub use cache_breakpoints::apply_anthropic_cache_breakpoints;
pub use codec::{ANTHROPIC_CODEC, AnthropicCodec};
pub use decode_request::{AnthropicDecoded, AnthropicExtra, decode_request};
pub use encode::{
    AnthropicContentBlockWire, AnthropicMessageWire, AnthropicUsageWire, encode_response,
    encode_stream,
};
pub use metadata::extract_provider_metadata;
