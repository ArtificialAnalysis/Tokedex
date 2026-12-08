//! `tokedex-test-suite` — reusable provider **contract** harness plus the
//! shared conformance-vector loader. Pulled in as a dev-dependency by each
//! provider crate. See `rust/ARCHITECTURE.md` §5.

pub mod fixtures;
pub mod helpers;
pub mod vectors;

pub mod run_base;
pub mod run_cache_control;
pub mod run_multiple_system_messages;
pub mod run_parallel_tool_calls;
pub mod run_provider_contract;
pub mod run_reasoning;
pub mod run_rotating_resolver;
pub mod run_streaming;
pub mod run_structured_output;
pub mod run_tool_call_signature;
pub mod run_tool_result_images;
pub mod run_tool_streaming;
pub mod run_video;
pub mod run_vision;

mod consumer;
#[doc(hidden)]
pub use consumer::{RETRY_HINT_MAX_MS, captured_body, fixture_response_bytes, retry_info_ms};
