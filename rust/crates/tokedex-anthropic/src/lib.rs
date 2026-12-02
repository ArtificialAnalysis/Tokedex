//! `tokedex-anthropic` — Anthropic Messages provider: forced-tool structured
//! output synthesis, `apply_cache_breakpoints`, the stop_reason metadata lane.
//! See `rust/ARCHITECTURE.md` §1.

pub mod client;

pub use client::{AnthropicOptions, AnthropicProvider, ApiKey, anthropic};
