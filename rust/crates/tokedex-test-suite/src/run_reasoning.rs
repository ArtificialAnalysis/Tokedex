//! Reasoning contract suite — gated on `Reasoning`.
//!
//! Port of `_test-suite/src/run-reasoning-contract.ts`. Reasoning surfaces
//! asymmetrically (OpenAI: only a token count; Anthropic: thinking text +
//! signature), so the runner asserts only the fields the fixture pins —
//! requiring at least one — plus the universal usage invariants: reasoning
//! tokens ⊆ output tokens, and `total == input + output`.

use tokedex_core::provider::RequestContext;

use crate::fixtures::{
    ProviderFactory, ReasoningFixtures, assert_wire_matches_per_key, first_request_json, serve_json,
};

/// Run every reasoning invariant. Panics on the first failure.
pub async fn run_reasoning(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &ReasoningFixtures,
) {
    reasoning_config_reaches_the_wire(name, make_provider, fixtures).await;
    response_surfaces_canonical_reasoning(name, make_provider, fixtures).await;
}

/// Invariant 1: the canonical reasoning config reaches the wire body
/// (provider-specific spelling, matched exactly per pinned top-level key).
async fn reasoning_config_reaches_the_wire(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &ReasoningFixtures,
) {
    let ctx_label = format!("{name}/reasoning: wire");
    let server = serve_json(&fixtures.reasoning_native_response).await;
    let provider = make_provider(&server.uri());
    provider
        .chat(fixtures.reasoning_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));
    let body = first_request_json(&server, &ctx_label).await;
    assert_wire_matches_per_key(&body, &fixtures.reasoning_native_request, &ctx_label);
}

/// Invariant 2: the response surfaces the pinned canonical reasoning fields +
/// the universal usage invariants hold.
async fn response_surfaces_canonical_reasoning(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &ReasoningFixtures,
) {
    let ctx_label = format!("{name}/reasoning: response");
    let server = serve_json(&fixtures.reasoning_native_response).await;
    let provider = make_provider(&server.uri());
    let response = provider
        .chat(fixtures.reasoning_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));

    let exp = &fixtures.expected_reasoning;
    let mut asserted_something = false;
    if let Some(expected) = &exp.reasoning {
        assert_eq!(
            response.reasoning.as_deref(),
            Some(expected.as_str()),
            "{ctx_label}: canonical reasoning text diverged"
        );
        asserted_something = true;
    }
    if let Some(expected) = &exp.reasoning_signature {
        assert_eq!(
            response.reasoning_signature.as_deref(),
            Some(expected.as_str()),
            "{ctx_label}: reasoningSignature diverged"
        );
        asserted_something = true;
    }
    if let Some(expected) = exp.reasoning_output_tokens {
        assert_eq!(
            response.usage.reasoning_output_tokens,
            Some(expected),
            "{ctx_label}: usage.reasoningOutputTokens diverged"
        );
        asserted_something = true;
    }
    if let Some(expected) = exp.output_tokens {
        assert_eq!(
            response.usage.output_tokens, expected,
            "{ctx_label}: usage.outputTokens diverged"
        );
        asserted_something = true;
    }
    assert!(
        asserted_something,
        "{ctx_label}: expectedReasoning must pin at least one canonical field"
    );

    // Universal OpenAI-compatible usage invariants: reasoning ⊆ output, and
    // total = input + output (output including reasoning).
    let usage = &response.usage;
    if let Some(reasoning_tokens) = usage.reasoning_output_tokens {
        assert!(
            reasoning_tokens <= usage.output_tokens,
            "{ctx_label}: reasoning tokens ({reasoning_tokens}) must be ≤ output tokens ({})",
            usage.output_tokens
        );
    }
    assert_eq!(
        usage.total_tokens,
        usage.input_tokens + usage.output_tokens,
        "{ctx_label}: total tokens must equal input + output (output incl. reasoning)"
    );
}
