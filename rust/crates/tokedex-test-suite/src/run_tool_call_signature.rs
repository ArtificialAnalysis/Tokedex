//! Tool-call thought-signature contract (Gemini) — runs whenever the fixtures
//! are present.
//!
//! Port of `_test-suite/src/run-tool-call-signature-contract.ts`: a call's
//! signature is read off the response onto `ToolCall.signature`, and a signed
//! call in history regains it on the wire, verbatim both ways.

use serde_json::{Value, json};
use tokedex_core::provider::RequestContext;

use crate::fixtures::{ProviderFactory, ToolCallSignatureFixtures, first_request_json, serve_json};
use crate::helpers::check_json_subset;

/// Run both directions. Panics on the first failure.
pub async fn run_tool_call_signature(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &ToolCallSignatureFixtures,
) {
    let ctx_label = format!("{name}/tool-call-signature");
    let server = serve_json(&fixtures.native_response).await;
    let provider = make_provider(&server.uri());
    let response = provider
        .chat(fixtures.request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));

    let got: Vec<Value> = response
        .tool_calls
        .iter()
        .map(|call| {
            json!({ "id": call.id, "name": call.name, "arguments": call.arguments, "signature": call.signature })
        })
        .collect();
    let want: Vec<Value> = fixtures
        .expected_tool_calls
        .iter()
        .map(|call| {
            json!({ "id": call.id, "name": call.name, "arguments": call.arguments, "signature": call.signature })
        })
        .collect();
    assert_eq!(
        got, want,
        "{ctx_label}: decoded tool calls (incl. signature) diverged from the fixture"
    );

    let body = first_request_json(&server, &ctx_label).await;
    check_json_subset(&body, &fixtures.native_request_subset)
        .unwrap_or_else(|e| panic!("{ctx_label}: re-emitted signature diverged: {e}"));
}
