//! Cache-control contract suite — gated on the method-bearing
//! `CacheControlHints` capability.
//!
//! Port of `_test-suite/src/run-cache-control-contract.ts`. The provider
//! exposes `apply_cache_breakpoints(req) -> ChatRequest`, a pure transform.
//! The contract proves the hints reach the wire: feeding the transformed
//! request through `chat()` yields a body containing the provider's cache
//! markers, which the un-hinted request's body does not. (Purity — "input
//! unmutated" — is type-enforced in Rust: the method takes the request by
//! value and returns a new one.)

use tokedex_core::provider::RequestContext;

use crate::fixtures::{CacheControlFixtures, ProviderFactory, first_request_text, serve_json};

/// Run the cache-control invariant. Panics on failure.
pub async fn run_cache_control(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &CacheControlFixtures,
) {
    let ctx_label = format!("{name}/cache-control");

    // With hints: every marker must appear on the wire.
    let server = serve_json(&fixtures.cacheable_native_response).await;
    let provider = make_provider(&server.uri());
    let hinted = provider.apply_cache_breakpoints(fixtures.cacheable_request.clone());
    provider
        .chat(hinted, RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: hinted chat failed: {e}"));
    let hinted_body = first_request_text(&server, &ctx_label).await;
    for marker in &fixtures.expected_wire_markers {
        assert!(
            hinted_body.contains(marker),
            "{ctx_label}: wire body after apply_cache_breakpoints must contain {marker:?}"
        );
    }

    // Without hints: the markers must be absent.
    let server = serve_json(&fixtures.cacheable_native_response).await;
    let provider = make_provider(&server.uri());
    provider
        .chat(fixtures.cacheable_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: un-hinted chat failed: {e}"));
    let plain_body = first_request_text(&server, &ctx_label).await;
    for marker in &fixtures.expected_wire_markers {
        assert!(
            !plain_body.contains(marker),
            "{ctx_label}: wire body without hints must NOT contain {marker:?}"
        );
    }
}
