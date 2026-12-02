//! Video contract suite — runs whenever the fixtures are present (Gemini is
//! the only codec that encodes a video part; the others refuse it in their
//! own unit tests).
//!
//! Port of `_test-suite/src/run-video-contract.ts`: drives each case through
//! `chat()` and subset-matches the native body (`inlineData` for bytes,
//! `fileData` for a URL). The happy-path response is the base suite's.

use serde_json::Value;
use tokedex_core::provider::RequestContext;

use crate::fixtures::{ProviderFactory, VideoFixtures, first_request_text, serve_json};
use crate::helpers::check_json_subset;
use crate::run_tool_result_images::assert_bytes_were_encoded;

/// Run every case. Panics on the first failure.
pub async fn run_video(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &VideoFixtures,
    basic_native_response: &Value,
) {
    for case in &fixtures.cases {
        let ctx_label = format!("{name}/video: {}", case.name);
        let server = serve_json(basic_native_response).await;
        let provider = make_provider(&server.uri());
        provider
            .chat(case.request.clone(), RequestContext::new())
            .await
            .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));
        let body_text = first_request_text(&server, &ctx_label).await;
        // A URL source carries no inline bytes, so the marker applies only to
        // a body that inlines some.
        let marker = fixtures
            .base64_wire_marker
            .as_deref()
            .filter(|_| body_text.contains("inlineData"));
        assert_bytes_were_encoded(&ctx_label, &body_text, marker);
        let body: Value = serde_json::from_str(&body_text)
            .unwrap_or_else(|e| panic!("{ctx_label}: request body is not JSON: {e}"));
        check_json_subset(&body, &case.native_request_subset)
            .unwrap_or_else(|e| panic!("{ctx_label}: {e}"));
    }
}
