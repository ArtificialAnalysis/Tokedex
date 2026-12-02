//! Tool-streaming contract suite — gated on `ToolCalling` + `Streaming`.
//!
//! Port of `_test-suite/src/run-tool-streaming-contract.ts`: tool-call deltas
//! accumulate by index — the first fragment announces identity (`id` + `name`),
//! later fragments contribute `arguments_chunk` content, and the reassembled
//! argument fragments are parseable JSON (the protocol contract for tool
//! arguments).

use futures::StreamExt;
use serde_json::Value;
use tokedex_core::provider::RequestContext;
use tokedex_core::types::ToolCallDelta;

use crate::fixtures::{ProviderFactory, ToolStreamingFixtures, serve_sse};

/// Run the tool-streaming invariant. Panics on failure.
pub async fn run_tool_streaming(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &ToolStreamingFixtures,
) {
    let ctx_label = format!("{name}/tool-streaming");
    let server = serve_sse(&fixtures.tool_call_streaming_sse_body).await;
    let provider = make_provider(&server.uri());
    let mut stream = provider.stream(fixtures.basic_request.clone(), RequestContext::new());

    let mut fragments: Vec<ToolCallDelta> = Vec::new();
    while let Some(item) = stream.next().await {
        let delta = item.unwrap_or_else(|e| panic!("{ctx_label}: unexpected stream error: {e}"));
        if let Some(fragment) = delta.tool_call_delta {
            fragments.push(fragment);
        }
    }

    assert!(
        fragments.len() >= 2,
        "{ctx_label}: expected ≥2 tool-call delta fragments, got {}",
        fragments.len()
    );
    let first = &fragments[0];
    assert!(
        first.id.is_some(),
        "{ctx_label}: first fragment must carry the call id"
    );
    assert!(
        first.name.is_some(),
        "{ctx_label}: first fragment must carry the function name"
    );
    assert!(
        fragments[1..].iter().any(|f| f.arguments_chunk.is_some()),
        "{ctx_label}: later fragments should contribute arguments_chunk content"
    );

    // Re-assembly: the concatenated fragments must be valid JSON.
    let assembled: String = fragments
        .iter()
        .filter_map(|f| f.arguments_chunk.as_deref())
        .collect();
    serde_json::from_str::<Value>(&assembled).unwrap_or_else(|e| {
        panic!("{ctx_label}: reassembled arguments must be valid JSON; got {assembled:?}: {e}")
    });
}
