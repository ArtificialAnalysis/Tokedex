//! Tool-result contract suite — runs whenever the fixtures are present.
//!
//! Port of `_test-suite/src/run-tool-result-images-contract.ts`: drives each
//! request carrying an array-form `tool` message through the provider's
//! `chat()` and subset-matches the native body its encoder sent. Anthropic
//! keeps the image inside its `tool_result`; Gemini sends the attachments as
//! parts after the `functionResponse`; the OpenAI wire keeps the tool
//! message's text and moves every call's images into one user message after
//! the tool run. The exported vector carries no response, so the base suite's
//! is served.

use serde_json::Value;
use tokedex_core::provider::RequestContext;

use crate::fixtures::{ProviderFactory, ToolResultImagesFixtures, first_request_text, serve_json};
use crate::helpers::check_json_subset;

/// Run every case. Panics on the first failure.
pub async fn run_tool_result_images(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &ToolResultImagesFixtures,
    basic_native_response: &Value,
) {
    for case in &fixtures.cases {
        let ctx_label = format!("{name}/tool-result-images: {}", case.name);
        let server = serve_json(basic_native_response).await;
        let provider = make_provider(&server.uri());
        provider
            .chat(case.request.clone(), RequestContext::new())
            .await
            .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));
        let body_text = first_request_text(&server, &ctx_label).await;
        assert_bytes_were_encoded(
            &ctx_label,
            &body_text,
            fixtures.base64_wire_marker.as_deref(),
        );
        let body: Value = serde_json::from_str(&body_text)
            .unwrap_or_else(|e| panic!("{ctx_label}: request body is not JSON: {e}"));
        check_json_subset(&body, &case.native_request_subset)
            .unwrap_or_else(|e| panic!("{ctx_label}: {e}"));
    }
}

/// Bytes must reach the wire base64-encoded: never as an empty object or a
/// raw byte array, and matching the vector's marker when it has one.
pub(crate) fn assert_bytes_were_encoded(ctx_label: &str, body_text: &str, marker: Option<&str>) {
    assert!(
        !body_text.contains("\"data\":{}"),
        "{ctx_label}: wire body contains an empty object where bytes should be"
    );
    assert!(
        !body_text.contains("\"data\":["),
        "{ctx_label}: wire body contains a raw byte array where bytes should be"
    );
    if let Some(marker) = marker {
        let pattern = regex::Regex::new(marker).unwrap_or_else(|e| {
            panic!("{ctx_label}: base64_wire_marker is not a valid regex ({marker}): {e}")
        });
        assert!(
            pattern.is_match(body_text),
            "{ctx_label}: wire body should match the base64 marker /{marker}/ — got: {body_text}"
        );
    }
}
