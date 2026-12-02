//! Vision contract suite — gated on the `Vision` capability.
//!
//! Port of `_test-suite/src/run-vision-contract.ts`: asserts image **bytes**
//! are base64-encoded into the provider's wire carrier (a `data:` URL for
//! OpenAI; a `type:"base64"` envelope for Anthropic; `inlineData.data` for
//! Google) — i.e. the raw byte array never leaks onto the wire.

use tokedex_core::provider::RequestContext;

use crate::fixtures::{ProviderFactory, VisionFixtures, first_request_text, serve_json};

/// Run the vision invariant. Panics on failure.
pub async fn run_vision(name: &str, make_provider: &ProviderFactory, fixtures: &VisionFixtures) {
    let ctx_label = format!("{name}/vision: base64 wire");
    let server = serve_json(&fixtures.image_bytes_native_response).await;
    let provider = make_provider(&server.uri());
    provider
        .chat(fixtures.image_bytes_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: chat failed: {e}"));

    let body_text = first_request_text(&server, &ctx_label).await;
    // A `Vec<u8>` that fell through serde untransformed would appear as a raw
    // JSON number array; the TS analog guards `JSON.stringify(Uint8Array)`
    // emitting `{}`. Both shapes are wrong — the marker check below is the
    // positive assertion.
    assert!(
        !body_text.contains("\"data\":{}"),
        "{ctx_label}: wire body contains an empty object where bytes should be"
    );
    // The vector's marker is a regex SOURCE string (see conformance/VECTORS.md)
    // — recompile it here.
    let marker = regex::Regex::new(&fixtures.base64_wire_marker).unwrap_or_else(|e| {
        panic!(
            "{ctx_label}: base64_wire_marker is not a valid regex ({}): {e}",
            fixtures.base64_wire_marker
        )
    });
    assert!(
        marker.is_match(&body_text),
        "{ctx_label}: wire body should match the base64 marker /{}/ — got: {body_text}",
        fixtures.base64_wire_marker
    );
}
