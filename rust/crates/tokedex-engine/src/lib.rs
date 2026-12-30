//! Native compiled catalogue execution. HTTP hosts and the SDK compose this layer.
//! No gateway, persistence driver or SDK enters this crate's dependency graph.

mod admission;
mod answer_report;
pub use answer_report::reports_answer;
mod catalogue;
mod response_projection;
pub use response_projection::has_output_omission;
mod unrequested_output;
pub use unrequested_output::RequestedOutput;
mod resources;
pub use resources::{BatchDriver, BatchTarget};
mod aws_sigv4;
mod aws_sts;
mod bedrock_converse;
mod carried_history;
mod catalogue_cache;
mod cohere_direct;
mod config;
mod continuation;
mod count;
mod custom_models;
mod engine;

#[cfg(feature = "parity-fixtures")]
tokio::task_local! {
    /// Narrow availability within one embedded parity trial. Multiple members
    /// can share a key, so a credential lookup alone cannot exercise each path.
    /// The normal credential and endpoint checks still have to pass.
    #[doc(hidden)]
    pub static PARITY_READY: std::collections::BTreeSet<String>;
}
mod error;
mod follow_up;
mod lifecycle;
mod messages_policy;
mod native_request;
mod oauth;
mod preparation;
mod provider_pin;
mod punycode_label;
mod reasoning_admission;
mod routing;
mod schema_failure;
mod search_replay;
mod serving;
mod snowflake_hosts;
mod snowflake_keypair;
mod stop_emulation;
mod strategy;
mod stream_failure;
mod tenant_slots;
mod tool_admission;
mod tool_custody;
mod tool_namespace;
mod vertex_hosts;
mod workload_identity;

#[cfg(test)]
mod auth_profile_tests;
#[cfg(test)]
mod aws_sigv4_engine_tests;
#[cfg(test)]
mod bedrock_converse_engine_tests;
#[cfg(test)]
mod bedrock_invoke_engine_tests;
#[cfg(test)]
mod classified_loss_tests;
#[cfg(test)]
mod cohere_engine_tests;
#[cfg(test)]
mod reference_tests;
#[cfg(test)]
mod refused_stop_tests;
#[cfg(test)]
mod responses_member_tests;
#[cfg(test)]
mod reviewed_chat_tests;
#[cfg(test)]
mod snowflake_engine_tests;
#[cfg(test)]
mod tool_effort_tests;
#[cfg(test)]
mod vertex_engine_tests;

pub use config::{
    CallOptions, CanonicalStream, Clock, ContinuationOptions, CredentialLookup, CustomInput,
    CustomModel, CustomModelPrice, CustomProtocol, EngineOptions, IdentitySource,
    IdentityTokenRead, LifecycleObserver, ServedEvent, ServedStream, Sleep,
};
pub use continuation::{
    ContinuationStoreError, DEFAULT_CONTINUATION_TTL_MS, InMemoryResponseContinuationStore,
    MAX_RESPONSE_CONTINUATION_RECORD_BYTES, ResponseContinuationStore, StoredContinuationAuthority,
    StoredResponse, create_in_memory_response_continuation_store,
};
pub use count::InputTokenCount;
pub use engine::CompiledEngine;
pub use error::{EngineError, GatewayError, GatewayErrorKind, gateway_error};
pub use follow_up::{
    FollowUpRetry, MAX_NATIVE_CALLS_PER_REQUEST, RetryAttempt, RetryFailure, RetryOperation,
    follow_up_retry_wait, is_follow_up_turn,
};
pub use provider_pin::{
    PROVIDER_ORDER_HEADER, PROVIDER_PIN_HEADER, ProviderNotServed, Served, ServedObserver,
    effective_provider_order, format_provider_order, format_provider_pin, intersect_provider_pins,
    is_provider_id, order_by_providers, provider_order, provider_order_from_header, provider_pin,
    provider_pin_from_header,
};
pub use tokedex_core::transport;
