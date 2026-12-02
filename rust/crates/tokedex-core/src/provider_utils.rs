//! The stable surface for provider authors.
//!
//! A breaking change to a name here is called out in release notes. [`crate::ir`] makes
//! no such promise for the router's own helpers, so a helper reaches provider authors by being listed here.

pub mod aws_event_stream;
pub mod stream_accumulator;
pub mod tool_call_accumulator;

pub use crate::errors::encoding_provider_request;
pub use crate::ir::{
    ProviderUsageAccumulator, analyze_function_input_schemas, analyze_reasoning_effort,
    apply_provider_degradations, assert_supported, create_canonical_id_generator,
    evaluate_provider_constraints, evaluate_provider_degradations, fidelity_decision,
    fidelity_report, lossless_transform, merge_fidelity_reports, normalize_provider_usage,
    provider_egress_context, unsupported, validate_provider_degradations,
    validate_provider_profile,
};
