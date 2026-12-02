//! `tokedex-bundle` — ergonomic meta-crate re-exporting `core` + providers behind
//! feature flags (`openai`, `anthropic`, `google`, `cohere`, `local`,
//! `telemetry`, `stream-utils`). One dependency for the common case. See
//! `rust/ARCHITECTURE.md` §1.
//!
//! # Features
//!
//! | Feature | Re-export | Notes |
//! |---|---|---|
//! | *(default: none)* | `core` | Always available |
//! | `openai` | `openai` | OpenAI provider client |
//! | `anthropic` | `anthropic` | Anthropic provider client |
//! | `google` | `google` | Google Gemini provider client |
//! | `cohere` | `cohere` | Cohere v2 Chat provider client |
//! | `local` | `local_llm`, `openai_compatible` | Local / OpenAI-compatible |
//! | `sdk` | `sdk` | Async `Router` SDK and direct-provider clients |
//! | `telemetry` | `telemetry` | Tokedex telemetry sink + OTEL helpers |
//! | `stream-utils` | `stream_utils` | `stream_text` / `collect_text` helpers |
//! | `full` | all of the above | Convenience bundle |
//!
//! Feature-gated re-exports are written as code spans (not intra-doc links) so
//! default-feature `cargo doc -D warnings` stays clean when those modules are
//! absent.
//!
//! ## Telemetry / OTEL
//!
//! Enabling `telemetry` re-exports the full `tokedex-telemetry` crate as
//! `telemetry`. OTEL drain helpers live under
//! `telemetry::{create_otel_http_drain, create_langfuse_otel_drain, …}` and the
//! shared OTEL types (`OtelAttributeValue`, `OtelDrain`, `OtelHttpDrain`) — they
//! are feature-gated only by the crate-level `telemetry` flag (no nested
//! `otel` feature yet; adding one would be a default-features break for
//! dependents that only need the Tokedex sink).
//!
//! ## Stream utils
//!
//! `stream-utils` is **opt-in** and not part of the default feature set: most
//! provider embeds do not need the string helpers, so they stay behind
//! an explicit feature rather than pulling an extra crate into every build.

pub use tokedex_core as core;

#[cfg(feature = "sdk")]
pub use tokedex as sdk;
#[cfg(feature = "anthropic")]
pub use tokedex_anthropic as anthropic;
#[cfg(feature = "cohere")]
pub use tokedex_cohere as cohere;
#[cfg(feature = "google")]
pub use tokedex_google as google;
#[cfg(feature = "local")]
pub use tokedex_local_llm as local_llm;
#[cfg(feature = "openai")]
pub use tokedex_openai as openai;
#[cfg(feature = "local")]
pub use tokedex_openai_compatible as openai_compatible;
#[cfg(feature = "stream-utils")]
pub use tokedex_stream_utils as stream_utils;
#[cfg(feature = "telemetry")]
pub use tokedex_telemetry as telemetry;
