//! Streaming contract suite — gated on the `Streaming` capability.
//!
//! Port of `_test-suite/src/run-streaming-contract.ts`: happy-path delta
//! emission, cancellation, and mid-stream error propagation.
//!
//! Rust adaptation notes:
//! - "Delta-or-throw" is `Result<ChatDelta, RouterError>` items — a mid-stream
//!   failure is a terminal `Err` item rather than an iterator throw.
//! - The TS abort test asserts the provider forwards `ctx.signal` to fetch by
//!   erroring the body per-record. wiremock can't trickle a body per-read, so
//!   the cancellation invariant here serves the response with a long delay and
//!   cancels the [`RequestContext`] token — a provider that ignores the token
//!   would block until the delay elapses, failing the promptness bound.

use std::time::Duration;

use futures::StreamExt;
use tokedex_core::errors::{NetworkErrorSubkind, RouterError};
use tokedex_core::provider::RequestContext;
use tokedex_core::types::ChatDelta;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, ResponseTemplate};

use crate::fixtures::{ProviderFactory, StreamingFixtures, serve_sse};

/// Run every streaming invariant. Panics on the first failure.
pub async fn run_streaming(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &StreamingFixtures,
) {
    yields_text_deltas(name, make_provider, fixtures).await;
    honors_cancellation(name, make_provider, fixtures).await;
    propagates_mid_stream_errors(name, make_provider, fixtures).await;
}

/// Invariant: `stream()` yields ≥1 delta with non-empty text from a recorded
/// happy-path SSE body, with no error items.
async fn yields_text_deltas(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &StreamingFixtures,
) {
    let ctx_label = format!("{name}/streaming: happy path");
    let server = serve_sse(&fixtures.basic_streaming_sse_body).await;
    let provider = make_provider(&server.uri());
    let mut stream = provider.stream(fixtures.basic_request.clone(), RequestContext::new());

    let mut deltas: Vec<ChatDelta> = Vec::new();
    while let Some(item) = stream.next().await {
        deltas.push(item.unwrap_or_else(|e| panic!("{ctx_label}: unexpected stream error: {e}")));
    }
    assert!(!deltas.is_empty(), "{ctx_label}: expected ≥1 delta");
    assert!(
        deltas
            .iter()
            .any(|d| d.text.as_deref().is_some_and(|t| !t.is_empty())),
        "{ctx_label}: expected at least one delta with non-empty text"
    );
}

/// Invariant: cancelling the [`RequestContext`] token tears the stream down
/// promptly **and classifies as `Network{Abort}`** — a provider that never
/// checks the token would block on the delayed response and trip the timeout
/// bound; one that surfaces a generic error fails the subkind pin. (In TS the
/// runner's `errorToData` classified the untyped `AbortError`; in Rust the
/// classification obligation lives in each provider, so the contract pins it.)
async fn honors_cancellation(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &StreamingFixtures,
) {
    let ctx_label = format!("{name}/streaming: cancellation");
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_raw(
                    fixtures.basic_streaming_sse_body.as_bytes().to_vec(),
                    "text/event-stream",
                )
                // Long enough that only cancellation can finish the test fast.
                .set_delay(Duration::from_secs(10)),
        )
        .mount(&server)
        .await;

    let provider = make_provider(&server.uri());
    let ctx = RequestContext::new();
    let cancel = ctx.cancel.clone();
    let mut stream = provider.stream(fixtures.basic_request.clone(), ctx);

    // Cancel shortly after the request is in flight.
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        cancel.cancel();
    });

    let outcome = tokio::time::timeout(Duration::from_secs(3), async {
        let mut terminal_error: Option<RouterError> = None;
        while let Some(item) = stream.next().await {
            if let Err(e) = item {
                terminal_error = Some(e);
                break;
            }
        }
        terminal_error
    })
    .await;

    match outcome {
        Err(_) => panic!(
            "{ctx_label}: stream did not terminate within 3s of cancellation — \
             the provider is not honoring the RequestContext cancel token"
        ),
        Ok(None) => panic!(
            "{ctx_label}: cancellation must surface as a terminal \
             Network{{Abort}} error item, not a silent clean close — in Rust \
             nobody classifies the abort if the provider doesn't (the TS \
             errorToData AbortError classification moved down into providers)"
        ),
        Ok(Some(err)) => {
            assert!(
                matches!(
                    err,
                    RouterError::Network {
                        subkind: NetworkErrorSubkind::Abort,
                        ..
                    }
                ),
                "{ctx_label}: cancellation must classify as Network{{Abort}}, got {err:?}"
            );
        }
    }
}

/// Invariant: a mid-stream failure after ≥1 delta surfaces as a terminal `Err`
/// item — silent truncation is a regression.
async fn propagates_mid_stream_errors(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &StreamingFixtures,
) {
    let ctx_label = format!("{name}/streaming: mid-stream error");
    let server = serve_sse(&fixtures.mid_stream_error_sse_body).await;
    let provider = make_provider(&server.uri());
    let mut stream = provider.stream(fixtures.basic_request.clone(), RequestContext::new());

    let mut ok_deltas = 0_usize;
    let mut terminal: Option<RouterError> = None;
    while let Some(item) = stream.next().await {
        match item {
            Ok(_) => ok_deltas += 1,
            Err(e) => {
                terminal = Some(e);
                break;
            }
        }
    }
    let err = terminal.unwrap_or_else(|| {
        panic!("{ctx_label}: expected the mid-stream failure to surface as an Err item")
    });
    assert!(
        ok_deltas >= 1,
        "{ctx_label}: expected ≥1 delta before the error fixture triggers"
    );
    // When the vector pins the classified result, assert it
    // byte-exactly — mid-stream sites drop upstream prose for a fixed
    // client-authored string, and every port must emit the SAME string.
    if let Some(expected) = &fixtures.mid_stream_error_expected {
        let data = serde_json::to_value(err.to_data())
            .unwrap_or_else(|e| panic!("{ctx_label}: serialize error data: {e}"));
        assert_eq!(
            data.get("subkind").and_then(|v| v.as_str()),
            Some(expected.subkind.as_str()),
            "{ctx_label}: mid-stream error subkind diverged from the vector"
        );
        assert_eq!(
            data.get("message").and_then(|v| v.as_str()),
            Some(expected.message.as_str()),
            "{ctx_label}: mid-stream error message diverged from the vector pin"
        );
    }
}
