//! Structured-output contract suite — gated on `StructuredOutput`.
//!
//! Port of `_test-suite/src/run-structured-output-contract.ts`. Providers reach
//! structured output by wildly different routes (OpenAI: native
//! `response_format`; Anthropic: a synthesized forced tool call). The contract
//! deliberately does NOT unify the wire shape — it pins the two canonical
//! guarantees `structured()` depends on:
//!
//! 1. the request's JSON schema actually reaches the wire body, and
//! 2. the response surfaces as JSON-in-text presented as an ordinary completed
//!    turn — no leaked tool calls, `finish_reason: Stop`.
//!
//! (The TS "does not mutate the input" invariant is type-enforced in Rust.)

use serde_json::Value;
use tokedex_core::finish_reason::FinishReason;
use tokedex_core::provider::RequestContext;

use crate::fixtures::{
    ProviderFactory, StructuredOutputFixtures, assert_wire_matches_per_key_schema_aware,
    first_request_json, serve_json,
};

/// Run every structured-output invariant. Panics on the first failure.
pub async fn run_structured_output(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &StructuredOutputFixtures,
) {
    schema_reaches_the_wire(name, make_provider, fixtures).await;
    response_is_json_in_text(name, make_provider, fixtures).await;
}

/// Invariant 1: the response-format schema reaches the wire body
/// (provider-specific shape, matched exactly per pinned top-level key — modulo
/// `required` ordering, since these keys embed a JSON Schema and a
/// schemars-generated schema sorts `required` while the vectors keep
/// declaration order).
async fn schema_reaches_the_wire(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &StructuredOutputFixtures,
) {
    let ctx_label = format!("{name}/structured: wire");
    let server = serve_json(&fixtures.structured_native_response).await;
    let provider = make_provider(&server.uri());
    provider
        .chat(fixtures.structured_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));
    let body = first_request_json(&server, &ctx_label).await;
    assert_wire_matches_per_key_schema_aware(
        &body,
        &fixtures.structured_native_request,
        &ctx_label,
    );
}

/// Invariant 2: structured output round-trips as JSON-in-text and presents as a
/// plain completed turn (no leaked tool calls, `finish_reason: Stop`).
async fn response_is_json_in_text(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &StructuredOutputFixtures,
) {
    let ctx_label = format!("{name}/structured: response");
    let server = serve_json(&fixtures.structured_native_response).await;
    let provider = make_provider(&server.uri());
    let response = provider
        .chat(fixtures.structured_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));

    let parsed: Value = serde_json::from_str(&response.text).unwrap_or_else(|e| {
        panic!(
            "{ctx_label}: response.text is not valid JSON (structured() would fail): {e} — got {:?}",
            response.text
        )
    });
    assert_eq!(
        parsed, fixtures.expected_parsed,
        "{ctx_label}: parsed structured output diverged from fixture"
    );
    assert!(
        response.tool_calls.is_empty(),
        "{ctx_label}: structured output must not leak tool calls to the caller"
    );
    assert_eq!(
        response.finish_reason,
        FinishReason::Stop,
        "{ctx_label}: structured output should present as a completed turn"
    );
}
