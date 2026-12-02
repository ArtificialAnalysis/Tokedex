//! Parallel-tool-calls contract — gated on `ParallelToolCalls`.
//!
//! Port of `_test-suite/src/run-parallel-tool-calls-contract.ts`. A model can
//! emit several tool calls in one assistant turn; the provider must surface ALL
//! of them, order-preserving, with `arguments` compared after the provider's
//! native parsing — returning only the first call is a silent correctness bug
//! for any tool-loop caller.

use tokedex_core::provider::RequestContext;

use crate::fixtures::{ParallelToolCallsFixtures, ProviderFactory, serve_json};

/// Run the parallel-tool-calls invariant. Panics on failure.
pub async fn run_parallel_tool_calls(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &ParallelToolCallsFixtures,
) {
    let ctx_label = format!("{name}/parallel-tools");
    let server = serve_json(&fixtures.parallel_tool_calls_native_response).await;
    let provider = make_provider(&server.uri());
    let response = provider
        .chat(fixtures.tool_call_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));

    assert_eq!(
        response.tool_calls.len(),
        fixtures.expected_tool_calls.len(),
        "{ctx_label}: expected {} tool calls, got {} (provider may return only the first)",
        fixtures.expected_tool_calls.len(),
        response.tool_calls.len()
    );
    for (i, (got, expected)) in response
        .tool_calls
        .iter()
        .zip(&fixtures.expected_tool_calls)
        .enumerate()
    {
        assert_eq!(got.id, expected.id, "{ctx_label}: tool call [{i}] id");
        assert_eq!(got.name, expected.name, "{ctx_label}: tool call [{i}] name");
        assert_eq!(
            got.arguments, expected.arguments,
            "{ctx_label}: tool call [{i}] arguments"
        );
    }
}
