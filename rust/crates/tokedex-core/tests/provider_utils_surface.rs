//! `tokedex_core::provider_utils` is the path promised to provider authors.

// Naming these compiles only while they stay on that path.
use tokedex_core::ir::FidelityPolicy;
#[allow(unused_imports)]
use tokedex_core::provider_utils::{
    ProviderUsageAccumulator, analyze_function_input_schemas, analyze_reasoning_effort,
    apply_provider_degradations, assert_supported, create_canonical_id_generator,
    encoding_provider_request, evaluate_provider_constraints, evaluate_provider_degradations,
    fidelity_decision, fidelity_report, lossless_transform, merge_fidelity_reports,
    normalize_provider_usage, provider_egress_context, stream_accumulator, tool_call_accumulator,
    unsupported, validate_provider_degradations, validate_provider_profile,
};

#[test]
fn a_provider_can_build_and_check_a_fidelity_report_from_this_path() {
    let lossless = fidelity_report(
        vec![lossless_transform("$.tools", "tools", None)],
        FidelityPolicy::Strict,
        Vec::new(),
    );
    let refused = fidelity_report(
        vec![unsupported("$.tools", "tools", None)],
        FidelityPolicy::Strict,
        Vec::new(),
    );

    assert!(assert_supported(&lossless).is_ok());
    assert!(assert_supported(&refused).is_err());
    assert!(assert_supported(&merge_fidelity_reports(&[lossless, refused])).is_err());
}
