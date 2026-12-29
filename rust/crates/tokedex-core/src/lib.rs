//! `tokedex-core` — canonical types, error taxonomy, router config, call
//! surfaces, hooks/observers/sinks, retry policy, capability registry, stream
//! accumulator, JSON-Schema strict-patcher, `tool()` factory, the `Provider`
//! and `Codec` traits, and the client-side SSE parser.
//!
//! See `rust/ARCHITECTURE.md` §4/§6.

// Canonical data layer
pub mod capabilities;
pub mod continuation;
pub mod errors;
pub mod finish_reason;
pub mod ir;
pub mod messages;
pub mod schema_failure;
pub mod types;

// Pure utilities
pub mod json_schema;
pub mod retry;
pub mod sse;
pub mod tools;

// Engine traits & router
pub mod codec;
pub mod hooks;
pub mod observers;
pub mod provider;
pub mod router;
pub mod sinks;

// Call surfaces
#[cfg(feature = "provider-http")]
pub mod canonical_execution;
pub mod chat;
pub mod chat_lane;
pub mod run;
pub mod run_stream;
pub mod stream;
pub mod structured;

// Provider author helpers
#[cfg(feature = "provider-http")]
pub mod provider_http;
pub mod provider_utils;
#[cfg(feature = "provider-http")]
pub mod transport;

// Response factories
pub mod factories;

// Internal runners (crate-private)
mod internal;
mod request_deadline;

#[cfg(feature = "provider-http")]
pub mod canonical_continuation;

#[cfg(feature = "provider-http")]
pub mod documents;
