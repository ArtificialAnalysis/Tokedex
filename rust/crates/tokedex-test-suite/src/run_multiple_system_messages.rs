//! Multiple-system-messages contract — gated on `MultipleSystemMessages`.
//!
//! Port of `_test-suite/src/run-multiple-system-messages-contract.ts`. Guards
//! against a translator that silently drops or lossily merges a second system
//! message. The destination shape is provider-specific (separate `system`
//! messages vs. a collapsed `system` block array), so the expected wire body is
//! supplied per fixture and matched exactly per pinned top-level key.

use tokedex_core::provider::RequestContext;

use crate::fixtures::{
    MultipleSystemMessagesFixtures, ProviderFactory, assert_wire_matches_per_key,
    first_request_json, serve_json,
};

/// Run the multi-system invariant. Panics on failure.
pub async fn run_multiple_system_messages(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &MultipleSystemMessagesFixtures,
) {
    let ctx_label = format!("{name}/multiple-system");
    let server = serve_json(&fixtures.multi_system_native_response).await;
    let provider = make_provider(&server.uri());
    provider
        .chat(fixtures.multi_system_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));
    let body = first_request_json(&server, &ctx_label).await;
    assert_wire_matches_per_key(&body, &fixtures.multi_system_native_request, &ctx_label);
}
