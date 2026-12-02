//! Cohere v2 Chat provider: a native codec and its client over canonical execution.
pub mod client;
pub use client::{ApiKey, CohereOptions, CohereProvider, cohere};
/// The codec lives with the other dialect codecs, where the compiled engine dispatches to it.
pub use tokedex_codecs::cohere as codec;
